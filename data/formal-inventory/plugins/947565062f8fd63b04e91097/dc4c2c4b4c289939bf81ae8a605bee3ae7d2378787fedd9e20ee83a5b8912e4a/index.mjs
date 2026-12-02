// LOCKED: false
// LOCKED: false
/**
 * AMAR-Net hybrid router as a DSH orchestration *extension* (no AgentFactory replacement).
 *
 * Mechanism kept from the source paper (AMAR-Net, IEEE TETCI):
 * - Stage 1: deterministic O(N) regular-expression fast path with a real word-count
 *   cap and a confidence gate; a hit dispatches immediately and never enters the
 *   neural path (paper §III-C / §III-H).
 * - Stage 2: deterministic inference-mode TLR forward pass
 *   z = W2·ReLU(W1x+b1)+b2 -> s0 = cos(sigmoid(z)·2π) -> L tanh residual blocks ->
 *   Wout -> softmax over K actions (paper §III-D).
 * - Gumbel-Softmax sampling with temperature annealing, KL distillation against
 *   teacher soft labels, reward r = α·U − λ·C, and the TV-distance utility bound
 *   (paper §III-C / §III-H).
 * - Strictly hierarchical, unidirectional, acyclic feed-forward dispatch plan with an
 *   explicit execution step bound and no negotiation/auction (paper §III-E / §III-I).
 *
 * Driving surface (repair): the installed service publishes the router, and `apply`
 * registers an `agent/pre-step` listener that runs Stage 1 on the prompt actually
 * claimed for the step and appends the resulting routing decision plus its bounded
 * dispatch plan to the step's messages. That is the same logged, model-visible
 * channel first-party context plugins use, so the decision reaches the first model
 * request of a real turn and changes with the input. The native ReActLoopAgent /
 * AgentFactory keeps owning turns, tools and termination.
 */
import { randomUUID } from 'node:crypto';

const NAME = 'amar-net-hybrid-router';
const SERVICE = `${NAME}.router`;

// Packaged defaults. The regex fast path must be reachable on an installed copy,
// because generated-plugin installation supplies no cordis config override.
const DEFAULT_FAST_PATH_RULES = [
  {
    // Explicit imaging / radiology modality requests (English).
    pattern:
      '\\b(?:x[\\s-]?ray|radiograph\\w*|radiologic\\w*|radiology|ct\\s*scan|ct|mri|magnetic\\s+resonance|ultrasound|sonograph\\w*|mammograph\\w*)\\b',
    action: 'image',
    confidence: 0.95,
    flags: 'i',
  },
  {
    // Generic explicit visual request; lower confidence than a named modality.
    pattern: '\\b(?:medical\\s+imag\\w*|imag(?:e|es|ing)|picture|photo)\\b',
    action: 'image',
    confidence: 0.8,
    flags: 'i',
  },
  {
    // 中文影像/放射学请求（无词边界，按整串匹配关键词）。
    pattern: '(影像学|影像|胸片|X光片|X光|X线|放射学|核磁共振|磁共振|超声|CT扫描)',
    action: 'image',
    confidence: 0.95,
    flags: 'i',
  },
  {
    // 中文 CT/MRI 缩写单独成词的情况（例如“请解读这张CT影像”）。
    pattern: '(CT|MRI)',
    action: 'image',
    confidence: 0.9,
    flags: '',
  },
  {
    // Explicit tabular / statistical risk request.
    pattern: '\\b(?:statistical|statistics|tabular|risk\\s+score|probability\\s+of|heart\\s+disease\\s+dataset)\\b',
    action: 'statistics',
    confidence: 0.9,
    flags: 'i',
  },
  {
    // Explicit literature / epidemiology retrieval request.
    pattern: '\\b(?:epidemiolog\\w*|literature\\s+(?:search|review)|pubmed|guideline\\s+lookup)\\b',
    action: 'epidemiological',
    confidence: 0.9,
    flags: 'i',
  },
  {
    // Explicit IoT / continuous monitoring stream request.
    pattern: '\\b(?:iot|telemetry|vital[- ]?signs?\\s+stream|wearable\\s+stream)\\b',
    action: 'iot',
    confidence: 0.9,
    flags: 'i',
  },
];

const DEFAULTS = {
  bottleneckDim: 11,
  residualBlocks: 8,
  temperature: 1.0,
  alpha: 1.0,
  lambda: 0.5,
  fastPathMaxWords: 40,
  fastPathMinConfidence: 0.6,
  actions: ['image', 'statistics', 'report', 'epidemiological', 'iot', 'general'],
  fastPathRules: DEFAULT_FAST_PATH_RULES,
};

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function normalizeConfig(config) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  assertPositiveInt(cfg.bottleneckDim, 'bottleneckDim');
  assertPositiveInt(cfg.residualBlocks, 'residualBlocks');
  assertFiniteNumber(cfg.temperature, 'temperature');
  if (cfg.temperature <= 0) throw new RangeError('temperature must be > 0');
  assertFiniteNumber(cfg.alpha, 'alpha');
  assertFiniteNumber(cfg.lambda, 'lambda');
  assertPositiveInt(cfg.fastPathMaxWords, 'fastPathMaxWords');
  assertFiniteNumber(cfg.fastPathMinConfidence, 'fastPathMinConfidence');
  if (!Array.isArray(cfg.actions) || cfg.actions.length === 0) {
    throw new TypeError('actions must be a non-empty array');
  }
  if (!Array.isArray(cfg.fastPathRules)) {
    throw new TypeError('fastPathRules must be an array');
  }
  const rules = cfg.fastPathRules.map((r, i) => {
    if (!r || typeof r !== 'object') throw new TypeError(`fastPathRules[${i}] must be an object`);
    if (typeof r.pattern !== 'string' || r.pattern.length === 0) {
      throw new TypeError(`fastPathRules[${i}].pattern must be a non-empty string`);
    }
    if (!cfg.actions.includes(r.action)) {
      throw new TypeError(`fastPathRules[${i}].action must be one of actions`);
    }
    // Compile once here so an invalid pattern fails at configuration time.
    try {
      new RegExp(r.pattern, typeof r.flags === 'string' ? r.flags : 'i');
    } catch (err) {
      throw new TypeError(`fastPathRules[${i}].pattern is not a valid regular expression: ${r.pattern}`);
    }
    const confidence = r.confidence === undefined ? 1 : r.confidence;
    assertFiniteNumber(confidence, `fastPathRules[${i}].confidence`);
    if (confidence < 0 || confidence > 1) {
      throw new RangeError(`fastPathRules[${i}].confidence must be in [0,1]`);
    }
    return { pattern: r.pattern, action: r.action, confidence, flags: typeof r.flags === 'string' ? r.flags : 'i' };
  });
  return { ...cfg, fastPathRules: rules };
}

function countWords(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/\s+/u).length;
}

// Stage 1: deterministic O(N) lexical fast path.
function fastPath(text, cfg) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const words = countWords(text);
  if (words === 0 || words > cfg.fastPathMaxWords) {
    return { hit: false, reason: words === 0 ? 'empty-input' : 'word-limit-exceeded', words };
  }
  let best = null;
  for (const rule of cfg.fastPathRules) {
    let re;
    try {
      re = new RegExp(rule.pattern, rule.flags);
    } catch (err) {
      throw new TypeError(`invalid fastPathRules pattern: ${rule.pattern}`);
    }
    if (re.test(text) && rule.confidence >= cfg.fastPathMinConfidence) {
      if (!best || rule.confidence > best.confidence) {
        best = { action: rule.action, confidence: rule.confidence, pattern: rule.pattern };
      }
    }
  }
  if (!best) return { hit: false, reason: 'no-rule-matched', words };
  return { hit: true, action: best.action, confidence: best.confidence, pattern: best.pattern, words };
}

function matVec(matrix, vector) {
  const out = new Array(matrix.length);
  for (let i = 0; i < matrix.length; i += 1) {
    const row = matrix[i];
    if (row.length !== vector.length) throw new RangeError('dimension mismatch in matVec');
    let sum = 0;
    for (let j = 0; j < row.length; j += 1) sum += row[j] * vector[j];
    out[i] = sum;
  }
  return out;
}

function addVec(a, b) {
  if (a.length !== b.length) throw new RangeError('dimension mismatch in addVec');
  const out = new Array(a.length);
  for (let i = 0; i < a.length; i += 1) out[i] = a[i] + b[i];
  return out;
}

function sigmoid(x) {
  if (x >= 0) {
    const e = Math.exp(-x);
    return 1 / (1 + e);
  }
  const e = Math.exp(x);
  return e / (1 + e);
}

function softmax(logits) {
  if (!Array.isArray(logits) || logits.length === 0) throw new TypeError('logits must be a non-empty array');
  let max = -Infinity;
  for (const v of logits) {
    assertFiniteNumber(v, 'logit');
    if (v > max) max = v;
  }
  const exps = logits.map((v) => Math.exp(v - max));
  let sum = 0;
  for (const e of exps) sum += e;
  return exps.map((e) => e / sum);
}

// Stage 2: deterministic TLR forward pass (inference mode, dropout identity).
function tlrForward(input, params, cfg) {
  if (!Array.isArray(input) || input.length === 0) throw new TypeError('input must be a non-empty array');
  for (const v of input) assertFiniteNumber(v, 'input element');
  const { W1, b1, W2, b2, residual, Wout, bout } = params;
  if (!Array.isArray(W1) || !Array.isArray(W2) || !Array.isArray(Wout)) {
    throw new TypeError('params must include W1, W2, Wout');
  }
  if (!Array.isArray(residual) || residual.length !== cfg.residualBlocks) {
    throw new TypeError('params.residual must have residualBlocks entries');
  }
  // 1) dimensionality reduction: z = W2 * ReLU(W1 x + b1) + b2
  const h = addVec(matVec(W1, input), b1);
  const relu = h.map((v) => (v > 0 ? v : 0));
  const z = addVec(matVec(W2, relu), b2);
  if (z.length !== cfg.bottleneckDim) throw new RangeError('bottleneck dimension mismatch');
  // 2) periodic activation: s0 = cos(sigmoid(z) * 2pi)
  let s = z.map((v) => Math.cos(sigmoid(v) * 2 * Math.PI));
  // 3) residual evolution: s_{l+1} = s_l + W4 tanh(W3 s_l + b3) + b4
  for (let l = 0; l < cfg.residualBlocks; l += 1) {
    const block = residual[l];
    if (!block || !Array.isArray(block.W3) || !Array.isArray(block.W4)) {
      throw new TypeError(`residual[${l}] must include W3 and W4`);
    }
    const inner = addVec(matVec(block.W3, s), block.b3 || new Array(block.W3.length).fill(0));
    const act = inner.map((v) => Math.tanh(v));
    const delta = addVec(matVec(block.W4, act), block.b4 || new Array(block.W4.length).fill(0));
    s = addVec(s, delta);
  }
  // 4) measurement: logits = Wout s + bout, probs = softmax
  const logits = addVec(matVec(Wout, s), bout || new Array(Wout.length).fill(0));
  if (logits.length !== cfg.actions.length) throw new RangeError('action space size mismatch');
  const probs = softmax(logits);
  return { state: s, logits, probs };
}

function gumbelSoftmax(logits, temperature, rng) {
  if (!Array.isArray(logits) || logits.length === 0) throw new TypeError('logits must be a non-empty array');
  assertFiniteNumber(temperature, 'temperature');
  if (temperature <= 0) throw new RangeError('temperature must be > 0');
  const random = typeof rng === 'function' ? rng : Math.random;
  const perturbed = logits.map((v) => {
    assertFiniteNumber(v, 'logit');
    let u = random();
    if (!(u > 0)) u = Number.EPSILON;
    if (u >= 1) u = 1 - Number.EPSILON;
    const g = -Math.log(-Math.log(u));
    return (v + g) / temperature;
  });
  return softmax(perturbed);
}

function klDivergence(teacherProbs, studentProbs) {
  if (!Array.isArray(teacherProbs) || !Array.isArray(studentProbs)) {
    throw new TypeError('teacherProbs and studentProbs must be arrays');
  }
  if (teacherProbs.length !== studentProbs.length || teacherProbs.length === 0) {
    throw new RangeError('probability vectors must be non-empty and equal length');
  }
  let sum = 0;
  for (let i = 0; i < teacherProbs.length; i += 1) {
    const p = teacherProbs[i];
    const q = studentProbs[i];
    assertFiniteNumber(p, 'teacher probability');
    assertFiniteNumber(q, 'student probability');
    if (p < 0 || q < 0) throw new RangeError('probabilities must be non-negative');
    // Distillation convention: the student distribution must keep full support. A
    // student zero probability is treated as an unbounded penalty even where the
    // teacher also carries no mass, so a collapsed student can never look "safe".
    if (q === 0) return Infinity;
    // Zero teacher mass carries zero weight (0·log 0 = 0) and is skipped.
    if (p === 0) continue;
    sum += p * Math.log(p / q);
  }
  return sum;
}

function totalVariation(p, q) {
  if (!Array.isArray(p) || !Array.isArray(q) || p.length !== q.length || p.length === 0) {
    throw new RangeError('distributions must be non-empty and equal length');
  }
  let sum = 0;
  for (let i = 0; i < p.length; i += 1) {
    assertFiniteNumber(p[i], 'p');
    assertFiniteNumber(q[i], 'q');
    sum += Math.abs(p[i] - q[i]);
  }
  return sum / 2;
}

function routingReward(utility, cost, cfg) {
  assertFiniteNumber(utility, 'utility');
  assertFiniteNumber(cost, 'cost');
  return cfg.alpha * utility - cfg.lambda * cost;
}

function utilityBound(tvDistance, maxUtilityDelta) {
  assertFiniteNumber(tvDistance, 'tvDistance');
  assertFiniteNumber(maxUtilityDelta, 'maxUtilityDelta');
  if (tvDistance < 0 || tvDistance > 1) throw new RangeError('tvDistance must be in [0,1]');
  if (maxUtilityDelta < 0) throw new RangeError('maxUtilityDelta must be >= 0');
  return tvDistance * maxUtilityDelta;
}

// Deterministic hierarchical feed-forward dispatch plan: orchestrator -> isolated terminals, no negotiation.
function buildDispatchPlan(selectedActions, cfg) {
  if (!Array.isArray(selectedActions)) throw new TypeError('selectedActions must be an array');
  const seen = new Set();
  const stages = [];
  for (const action of selectedActions) {
    if (!cfg.actions.includes(action)) throw new RangeError(`unknown action: ${action}`);
    if (seen.has(action)) continue;
    seen.add(action);
    stages.push({ stage: stages.length, from: 'orchestrator', to: action, mode: 'unidirectional' });
  }
  return {
    topology: 'hierarchical-feed-forward',
    acyclic: true,
    negotiation: false,
    stages,
    maxSteps: stages.length,
  };
}

function route(text, inputVector, params, config) {
  const cfg = normalizeConfig(config);
  const fast = fastPath(text, cfg);
  if (fast.hit) {
    return {
      path: 'fast',
      action: fast.action,
      confidence: fast.confidence,
      probs: cfg.actions.map((a) => (a === fast.action ? 1 : 0)),
      plan: buildDispatchPlan([fast.action], cfg),
    };
  }
  if (!Array.isArray(inputVector)) {
    return { path: 'fallback', action: null, reason: 'no-embedding-provided', fastReason: fast.reason };
  }
  const out = tlrForward(inputVector, params, cfg);
  let bestIdx = 0;
  for (let i = 1; i < out.probs.length; i += 1) {
    if (out.probs[i] > out.probs[bestIdx]) bestIdx = i;
  }
  const action = cfg.actions[bestIdx];
  return {
    path: 'tlr',
    action,
    confidence: out.probs[bestIdx],
    probs: out.probs,
    logits: out.logits,
    plan: buildDispatchPlan([action], cfg),
  };
}

/**
 * Render the model-visible decision block for one resolved routing decision.
 *
 * @param {object} decision - a decision produced by {@link route}.
 * @param {object} cfg - normalized configuration of the live service.
 * @returns {string|null} the note text, or null when the decision is not a
 *   fast-path dispatch (the fallback path must not fabricate an action).
 */
function formatRoutingNote(decision, cfg) {
  if (!decision || decision.path !== 'fast') return null;
  const plan = decision.plan;
  const stages = plan.stages.map((s) => `${s.from}->${s.to}`).join(', ');
  return [
    `route: fast-path dispatch decision -> action ${JSON.stringify(decision.action)} ` +
      `(Stage 1 deterministic regex fast path, confidence ${decision.confidence}, no neural path taken)`,
    `orchestration: AMAR-Net hybrid router (${NAME}.router); the router already routed this turn, do not renegotiate or auction the assignment.`,
    `dispatch plan: topology=${plan.topology}, acyclic=${plan.acyclic}, negotiation=${plan.negotiation}, ` +
      `maxSteps=${plan.maxSteps}, stages=[${stages}]`,
    `directive: handle this turn as the ${JSON.stringify(decision.action)} agent within the plan above and stay inside its ${plan.maxSteps}-step bound.`,
  ].join('\n');
}

function messageText(message) {
  if (!message) return '';
  const content = message.content;
  const parts = [];
  if (typeof content === 'string') parts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

/** The newest non-router user text claimed for the step, i.e. the prompt the turn is about. */
function promptTextOf(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.role && message.role !== 'user') continue;
    const source = message.source;
    if (source && source.kind === NAME) continue;
    const text = messageText(message);
    if (text.length > 0) return text;
  }
  return '';
}

function createRouterService(config) {
  const cfg = normalizeConfig(config);
  return {
    name: NAME,
    config: cfg,
    fastPath: (text) => fastPath(text, cfg),
    tlrForward: (input, params) => tlrForward(input, params, cfg),
    gumbelSoftmax: (logits, temperature, rng) => gumbelSoftmax(logits, temperature, rng),
    klDivergence,
    totalVariation,
    routingReward: (utility, cost) => routingReward(utility, cost, cfg),
    utilityBound,
    buildDispatchPlan: (actions) => buildDispatchPlan(actions, cfg),
    route: (text, inputVector, params) => route(text, inputVector, params, cfg),
    /** Model-visible decision text for one prompt, or null when no fast-path dispatch applies. */
    routingNote: (text) => formatRoutingNote(route(text, undefined, undefined, cfg), cfg),
    formatRoutingNote: (decision) => formatRoutingNote(decision, cfg),
    /** Last error contained while injecting a decision, for diagnostics. */
    lastError: null,
  };
}

/**
 * Build the `agent/pre-step` listener that turns a Stage-1 decision into a
 * model-visible, logged user message for the step that is about to run.
 *
 * Only step 1 of a turn injects, so a decision is per-turn rather than a static
 * banner, and the note is derived from the prompt claimed for that step by the
 * live service. A non-hit (ambiguous prompt) injects nothing.
 */
function createPreStepHandler(service, options = {}) {
  const makeId = typeof options.makeId === 'function' ? options.makeId : () => randomUUID();
  return async function amarNetRoutingPreStep(payload, next) {
    const decision = await next();
    try {
      if (!decision || decision.kind === 'reject') return decision;
      if (!payload || payload.step !== 1) return decision;
      if (payload.signal && payload.signal.aborted) return decision;
      const prompt = promptTextOf(payload.messages);
      if (prompt.length === 0) return decision;
      const text = service.routingNote(prompt);
      if (text === null) return decision;
      const message = {
        id: makeId(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: NAME, form: 'snapshot', sections: [{ name: NAME, text }] },
      };
      return { ...decision, messages: [...decision.messages, message] };
    } catch (err) {
      service.lastError = err;
      return decision;
    }
  };
}

export const name = NAME;
export const inject = [];

export function apply(ctx, config) {
  const service = createRouterService(config);
  if (ctx && typeof ctx.provide === 'function') {
    ctx.provide(SERVICE, service);
  }
  if (ctx && typeof ctx.on === 'function') {
    // The router rides the native loop: the agent keeps owning turns and tools.
    service.disposePreStep = ctx.on('agent/pre-step', createPreStepHandler(service));
  }
  return service;
}

export const __internals = {
  DEFAULT_FAST_PATH_RULES,
  normalizeConfig,
  countWords,
  fastPath,
  tlrForward,
  gumbelSoftmax,
  klDivergence,
  totalVariation,
  routingReward,
  utilityBound,
  buildDispatchPlan,
  route,
  softmax,
  sigmoid,
  formatRoutingNote,
  promptTextOf,
  createPreStepHandler,
};