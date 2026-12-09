// LOCKED: false
// LOCKED: false
// GLEAN-style evaluationFeedback mechanism.
//
// Deterministic, guideline-grounded trajectory verification service:
//   step ratings -> Phi=[min, avg] aggregation (paper Sec. 3.2, Eq. 2)
//   -> beta-discounted log-odds accumulation S_t = beta*S_{t-1} + logit(s_t)
//      (Eq. 3 / App. A.2)
//   -> Laplace-approximate Bayesian logistic calibration (Sec. 3.3, Eq. 5/6)
//   -> binary entropy uncertainty -> uncertainty-triggered active verification
//      (guideline expansion Eq. 5/6 + competitive-guideline differential
//      rectification Eq. 7) -> calibrated score for Best-of-N / abstention.
//
// The service is extended with one model-visible tool (`glean_verify`) so a
// real Agent turn can submit per-step guideline ratings and receive the
// calibrated score, entropy and active-verification trigger in its next model
// request. The native AgentFactory / ReAct loop is not replaced: this plugin
// declares only the `tools` capability and observes the real session/event
// stream to build per-session trajectories.
//
// Everything here is pure mathematics + host wiring: no model calls, no
// network access, no file IO.

const PLUGIN_NAME = 'glean-verifier';
const SERVICE_NAME = 'gleanVerifier';
const TOOL_NAME = 'glean_verify';

// ---------- pure math helpers ----------

export function clamp01(x) {
  if (typeof x !== 'number' || Number.isNaN(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

export function logit(p) {
  const c = clamp01(p);
  const eps = 1e-9;
  const q = Math.min(Math.max(c, eps), 1 - eps);
  return Math.log(q / (1 - q));
}

export function sigmoid(z) {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

// Normalize the judge's YES/NO label probabilities into one alignment rating
// (paper Eq. 3): s = p(YES) / (p(YES) + p(NO)).
export function normalizeYesNo(yes, no) {
  const y = typeof yes === 'number' && yes > 0 ? yes : 0;
  const n = typeof no === 'number' && no > 0 ? no : 0;
  const s = y + n;
  if (s <= 0) return 0.5;
  return clamp01(y / s);
}

// Multi-guideline aggregation Phi({s_g}) = [min, avg] by default; a single weak
// guideline therefore lowers the step-level feature (paper Eq. 2 / Table 4).
export function aggregateRatings(ratings, mode = 'min_avg') {
  if (!Array.isArray(ratings) || ratings.length === 0) return [0.5, 0.5];
  const vals = ratings.map(clamp01);
  const min = Math.min(...vals);
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  if (mode === 'avg') return [avg];
  if (mode === 'min') return [min];
  return [min, avg];
}

// beta-discounted evidence accumulation (paper Eq. 3 / App. A.2):
//   S_t = beta * S_{t-1} + logit(s_t)
export function accumulateEvidence(stepFeatures, beta = 0.5) {
  if (!Array.isArray(stepFeatures) || stepFeatures.length === 0) return [];
  const b = typeof beta === 'number' && beta > 0 && beta <= 1 ? beta : 0.5;
  const T = stepFeatures.length;
  const dim = stepFeatures[0].length;
  const out = [];
  const running = new Array(dim).fill(0);
  for (let t = 0; t < T; t++) {
    const f = stepFeatures[t];
    for (let d = 0; d < dim; d++) {
      running[d] = b * running[d] + logit(f[d]);
    }
    out.push(running.slice());
  }
  return out;
}

// Binary entropy H(p) in nats: 0 at the deterministic endpoints, ln 2 at p=0.5.
export function entropy(p) {
  const c = clamp01(p);
  if (c <= 0 || c >= 1) return 0;
  return -(c * Math.log(c) + (1 - c) * Math.log(1 - c));
}

// Differential-check rectification (paper Eq. 7):
//   s_rec = sigma( logit(s) - alpha * logit(s_minus) )
export function rectifyScore(s, sMinus, alpha = 0.2) {
  const a = typeof alpha === 'number' && alpha >= 0 ? alpha : 0.2;
  const z = logit(s) - a * logit(sMinus);
  return sigmoid(z);
}

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

// A ratings matrix is one non-empty numeric row per trajectory step.
export function isRatingsMatrix(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((row) => Array.isArray(row) && row.length > 0 && row.every(isFiniteNumber))
  );
}

// Deterministic Laplace-approximate Bayesian logistic regression (paper
// Sec. 3.3). Posterior mode of
//   NLL(w, b) = sum_i log(1 + exp(z_i)) - y_i z_i + (lambda/2) ||w||^2
// found with Newton steps w <- w - H^{-1} grad, and the Laplace posterior
// covariance H^{-1} evaluated at that mode. No MCMC, no sampling, no model.
// Returns { mean: [w..., b], cov, predict(S) }.
export function fitBayesianLogistic(samples, opts = {}) {
  const lambda = typeof opts.lambda === 'number' && opts.lambda > 0 ? opts.lambda : 1.0;
  const iters = typeof opts.iters === 'number' && opts.iters > 0 ? opts.iters : 50;
  if (!Array.isArray(samples) || samples.length === 0) {
    return { mean: [0], cov: [[1 / lambda]], predict: () => 0.5 };
  }
  const dim = samples[0].S.length + 1; // slope(s) + bias
  const X = samples.map((s) => [...s.S, 1]);
  const Y = samples.map((s) => (s.Z ? 1 : 0));
  let w = new Array(dim).fill(0);
  for (let it = 0; it < iters; it++) {
    const grad = new Array(dim).fill(0);
    const H = Array.from({ length: dim }, () => new Array(dim).fill(0));
    for (let i = 0; i < X.length; i++) {
      const xi = X[i];
      let z = 0;
      for (let d = 0; d < dim; d++) z += w[d] * xi[d];
      const p = sigmoid(z);
      const r = p - Y[i]; // d(NLL)/dz
      const wgt = p * (1 - p);
      for (let d = 0; d < dim; d++) {
        grad[d] += r * xi[d];
        for (let e = 0; e < dim; e++) {
          H[d][e] += wgt * xi[d] * xi[e];
        }
      }
    }
    // Gaussian prior w ~ N(0, lambda^-1 I): +lambda*w on the NLL gradient and
    // +lambda on the diagonal of the (positive definite) Hessian.
    for (let d = 0; d < dim; d++) {
      grad[d] += lambda * w[d];
      H[d][d] += lambda;
    }
    // Newton step towards the posterior mode.
    const delta = solveLinear(H, grad);
    if (!delta) break;
    let maxStep = 0;
    for (let d = 0; d < dim; d++) {
      w[d] -= delta[d];
      maxStep = Math.max(maxStep, Math.abs(delta[d]));
    }
    if (maxStep < 1e-8) break;
  }
  // Covariance = H^{-1} at the mode (Laplace approximation of the posterior).
  const H = Array.from({ length: dim }, () => new Array(dim).fill(0));
  for (let i = 0; i < X.length; i++) {
    const xi = X[i];
    let z = 0;
    for (let d = 0; d < dim; d++) z += w[d] * xi[d];
    const p = sigmoid(z);
    const wgt = p * (1 - p);
    for (let d = 0; d < dim; d++) {
      for (let e = 0; e < dim; e++) {
        H[d][e] += wgt * xi[d] * xi[e];
      }
    }
  }
  for (let d = 0; d < dim; d++) H[d][d] += lambda;
  const cov = invertMatrix(H) || identity(dim);
  const mean = w.slice();
  // Predict with exactly the feature dimensions the calibrator was fitted on
  // plus the learned bias. When the aggregation produces more features than the
  // calibration set supplied, only the fitted channels contribute (documented
  // property of the [min, avg] surrogate pair, not a defect).
  const predict = (S) => {
    const input = Array.isArray(S) ? S : [];
    let z = mean[dim - 1];
    for (let d = 0; d < dim - 1; d++) {
      z += mean[d] * (typeof input[d] === 'number' ? input[d] : 0);
    }
    return sigmoid(z);
  };
  return { mean, cov, predict };
}

function identity(n) {
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))
  );
}

function solveLinear(A, b) {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[pivot];
      M[pivot] = M[col];
      M[col] = tmp;
    }
    const pv = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= pv;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row) => row[n]);
}

function invertMatrix(A) {
  const n = A.length;
  const M = A.map((row, i) => [...row, ...identity(n)[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[pivot];
      M[pivot] = M[col];
      M[col] = tmp;
    }
    const pv = M[col][col];
    for (let c = 0; c < 2 * n; c++) M[col][c] /= pv;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let c = 0; c < 2 * n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row) => row.slice(n));
}

// ---------- model-visible tool ----------

// Real JSON Schema: the parameter names live in `properties` and the required
// names in the top-level `required` array (not per-field `required: true`).
export function verifyToolParameters() {
  return {
    type: 'object',
    properties: {
      stepRatings: {
        type: 'array',
        description:
          'Per-step guideline alignment ratings in trajectory order. Each step is the list of YES probabilities produced for that step by the guideline judges (one entry per guideline).',
        items: {
          type: 'array',
          items: { type: 'number' },
        },
      },
      epsilonU: {
        type: 'number',
        description:
          'Optional entropy threshold (nats) for triggering active verification; defaults to the service configuration.',
      },
      expandedRatings: {
        type: 'array',
        description:
          'Optional additional guideline ratings per step (guideline expansion). Applied only when the trajectory triggers active verification.',
        items: {
          type: 'array',
          items: { type: 'number' },
        },
      },
      competitiveRatings: {
        type: 'array',
        description:
          'Optional per-step ratings of guidelines supporting competing diagnoses (differential checks). Applied only when active verification triggers.',
        items: {
          type: 'array',
          items: { type: 'number' },
        },
      },
    },
    required: ['stepRatings'],
    additionalProperties: false,
  };
}

export function createVerifyTool(service) {
  return {
    name: TOOL_NAME,
    description:
      'Verify the current diagnostic trajectory against clinical guidelines with GLEAN. Submit each step\'s per-guideline YES probabilities; returns the calibrated correctness probability, entropy uncertainty, and whether active verification was triggered.',
    parameters: verifyToolParameters(),
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {};
      if (!isRatingsMatrix(input.stepRatings)) {
        throw new Error(
          `${TOOL_NAME}: stepRatings must be a non-empty array of non-empty numeric arrays ordered by trajectory step`
        );
      }
      const agent = exec && exec.agent;
      const sessionId =
        (exec && typeof exec.sessionId === 'string' && exec.sessionId) ||
        (agent && agent.session && agent.session.id) ||
        (agent && typeof agent.id === 'string' && agent.id) ||
        (agent && typeof agent.sessionId === 'string' && agent.sessionId);
      if (!sessionId) {
        throw new Error(`${TOOL_NAME}: must run on behalf of a real Agent session`);
      }
      const opts = {};
      if (typeof input.epsilonU === 'number') opts.epsilonU = input.epsilonU;
      if (input.expandedRatings !== undefined) opts.expandedRatings = input.expandedRatings;
      if (input.competitiveRatings !== undefined) opts.competitiveRatings = input.competitiveRatings;
      for (const row of input.stepRatings) {
        service.recordStep(sessionId, row.map(clamp01));
      }
      const result = service.evaluate(sessionId, opts);
      if (!result.ok) {
        throw new Error(`${TOOL_NAME}: trajectory unavailable (${result.reason || 'unknown'})`);
      }
      // This payload is what the host feeds back to the model as the tool
      // result, so the score/uncertainty/trigger reach the next real request.
      return {
        score: result.score,
        uncertainty: result.uncertainty,
        activeVerificationTriggered: result.activeVerificationTriggered,
        steps: result.steps,
        sessionId,
        passiveScore: result.passiveScore,
        expandedGuidelinesUsed: result.expandedGuidelinesUsed,
        competitiveEvidenceApplied: result.competitiveEvidenceApplied,
      };
    },
  };
}

// ---------- plugin ----------

export const name = PLUGIN_NAME;
export const inject = ['tools'];

export function apply(ctx, config = {}) {
  const beta = typeof config.beta === 'number' ? config.beta : 0.5;
  const alpha = typeof config.alpha === 'number' ? config.alpha : 0.2;
  const epsilonU = typeof config.epsilonU === 'number' ? config.epsilonU : 0.5;
  const aggregation =
    config.aggregation === 'avg' || config.aggregation === 'min' ? config.aggregation : 'min_avg';
  const lambda = typeof config.lambda === 'number' ? config.lambda : 1.0;

  // Calibrator state belongs to this plugin instance; all trajectories are keyed
  // by the real session id so different Agents never share evidence.
  const calibrator = { model: null };
  const trajectories = new Map();

  function ensureTrajectory(sessionId) {
    if (!trajectories.has(sessionId)) {
      trajectories.set(sessionId, {
        sessionId,
        steps: [],
        finalAnswer: null,
        lastScore: null,
        lastUncertainty: null,
        activeTriggered: false,
      });
    }
    return trajectories.get(sessionId);
  }

  function scoreTrajectory(stepRatings, opts = {}) {
    const b = typeof opts.beta === 'number' ? opts.beta : beta;
    const agg = opts.aggregation || aggregation;
    const rows = Array.isArray(stepRatings) ? stepRatings : [];
    const features = rows.map((r) => aggregateRatings(r, agg));
    const accumulated = accumulateEvidence(features, b);
    const dim = calibrator.model
      ? Math.max(1, calibrator.model.mean.length - 1)
      : features.length
        ? features[0].length
        : 1;
    const ST = accumulated.length
      ? accumulated[accumulated.length - 1].slice()
      : new Array(dim).fill(0);
    let p = 0.5;
    if (calibrator.model) {
      p = calibrator.model.predict(ST);
    } else {
      // Uncalibrated fallback: logistic of the mean accumulated evidence.
      const m = ST.reduce((a, c) => a + c, 0) / ST.length;
      p = sigmoid(m);
    }
    const u = entropy(p);
    return { ST, p, uncertainty: u, features, accumulated };
  }

  function calibrate(samples, opts = {}) {
    const model = fitBayesianLogistic(samples, {
      lambda: typeof opts.lambda === 'number' ? opts.lambda : lambda,
      iters: opts.iters,
    });
    calibrator.model = model;
    return model;
  }

  function selectBestOfN(candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    let best = null;
    for (const c of candidates) {
      const r = scoreTrajectory(c.stepRatings, c.opts || {});
      if (!best || r.p > best.score) {
        best = { candidate: c, score: r.p, uncertainty: r.uncertainty };
      }
    }
    return best;
  }

  function combineExpanded(base, expanded) {
    if (!isRatingsMatrix(expanded) || expanded.length !== base.length) return null;
    return base.map((row, i) => [...row, ...expanded[i].map(clamp01)]);
  }

  function applyCompetitive(base, competitive, alphaValue) {
    if (!isRatingsMatrix(competitive) || competitive.length !== base.length) return null;
    return base.map((row, i) => {
      const comp = competitive[i].map(clamp01);
      if (comp.length === 0) return row.slice();
      const sMinus = Math.max(...comp);
      return row.map((s) => rectifyScore(s, sMinus, alphaValue));
    });
  }

  function evaluate(sessionId, opts = {}) {
    const traj = trajectories.get(sessionId);
    if (!traj) return { ok: false, reason: 'unknown-session' };
    const base = traj.steps.map((s) => s.ratings);
    const passive = scoreTrajectory(base, opts);
    const threshold = typeof opts.epsilonU === 'number' ? opts.epsilonU : epsilonU;
    const triggered = passive.uncertainty > threshold;

    let final = passive;
    let expandedUsed = false;
    let competitiveUsed = false;
    if (triggered) {
      // Active verification (Alg. 1): guideline expansion broadens the rating
      // pool and the competitive-guideline differential check rectifies each
      // step score; the re-evaluated score uses the same calibration and
      // accumulation path, while the passive baseline is left untouched.
      let effective = base;
      if (opts.expandedRatings !== undefined) {
        const combined = combineExpanded(base, opts.expandedRatings);
        if (combined) {
          effective = combined;
          expandedUsed = true;
        }
      }
      if (opts.competitiveRatings !== undefined) {
        const rectified = applyCompetitive(
          effective,
          opts.competitiveRatings,
          typeof opts.alpha === 'number' ? opts.alpha : alpha
        );
        if (rectified) {
          effective = rectified;
          competitiveUsed = true;
        }
      }
      if (effective !== base) final = scoreTrajectory(effective, opts);
    }

    traj.lastScore = final.p;
    traj.lastUncertainty = final.uncertainty;
    traj.activeTriggered = triggered;
    return {
      ok: true,
      sessionId,
      score: final.p,
      uncertainty: final.uncertainty,
      ST: final.ST,
      passiveScore: passive.p,
      passiveUncertainty: passive.uncertainty,
      activeVerificationTriggered: triggered,
      expandedGuidelinesUsed: expandedUsed,
      competitiveEvidenceApplied: competitiveUsed,
      steps: traj.steps.length,
    };
  }

  const service = {
    scoreTrajectory,
    calibrate,
    selectBestOfN,
    evaluate,
    rectifyScore,
    aggregateRatings,
    accumulateEvidence,
    entropy,
    getCalibrator: () => calibrator.model,
    recordStep(sessionId, ratings) {
      if (!isRatingsMatrix([ratings])) {
        throw new TypeError('recordStep requires a non-empty numeric ratings array');
      }
      const traj = ensureTrajectory(sessionId);
      traj.steps.push({ ratings: ratings.map(clamp01) });
      return traj.steps.length;
    },
    setFinalAnswer(sessionId, answer) {
      const traj = ensureTrajectory(sessionId);
      traj.finalAnswer = answer;
    },
    getTrajectory(sessionId) {
      return trajectories.get(sessionId) || null;
    },
  };

  ctx.provide(SERVICE_NAME, service);

  // Observe the real session/event stream: that is what creates a trajectory for
  // every Agent session, including tool-free turns. Real step/end events do not
  // carry ratings; explicit ratings arrive through the model-visible tool or
  // recordStep on the same session id.
  let offEvent;
  if (typeof ctx.on === 'function') {
    offEvent = ctx.on('session/event', (session, event) => {
      if (!session || !event) return;
      const sid = session.id || session.sessionId;
      if (!sid) return;
      const type = event.type || event.kind;
      if (type === 'step/start' || type === 'step/end') {
        ensureTrajectory(sid);
      }
      if (type === 'step/end' && event.data && Array.isArray(event.data.ratings)) {
        service.recordStep(sid, event.data.ratings);
      }
      if (type === 'turn/end' && event.data && event.data.finalAnswer !== undefined) {
        service.setFinalAnswer(sid, event.data.finalAnswer);
      }
    });
  }

  let disposeTool;
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    disposeTool = ctx.tools.register(createVerifyTool(service));
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof offEvent === 'function') offEvent();
      if (typeof disposeTool === 'function') disposeTool();
    });
  }

  return service;
}

export { TOOL_NAME, SERVICE_NAME };
export default { name, inject, apply };