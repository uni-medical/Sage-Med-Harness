// LOCKED: false
// LOCKED: false
// POPPER falsification evaluation-feedback as a model-visible evaluation tool
// inside the native ReAct Agent loop.
//
// The paper's loop (Figure 1 / Algorithm 1) is:
//   design proposal -> self-refine critic -> relevance checker (R < r0 is
//   discarded and the designer must propose again) -> execution p-value ->
//   e_i = kappa * p_i^(kappa-1) -> E_i = product e_s -> stop at E_i >= 1/alpha
//   or at the finite test/proposal budget.
//
// This Plugin does not replace the Agent loop or orchestrate sub-agents. It
// keeps the native ReAct loop and adds exactly one model-visible tool whose
// structured JSON decisions carry the evaluator's verdict back into the model
// context. Per-session state is keyed by the real Agent/session id.

const NAME = 'popper-eval-feedback';
const PREFIX = 'popperEvalFeedback';
const TOOL_NAME = 'popper_evaluate';

const DEFAULT_CONFIG = {
  alpha: 0.1,
  kappa: 0.5,
  relevanceThreshold: 0.7,
  maxTests: 5,
  maxProposals: 20,
};

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function assertConfig(config) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  if (!isFiniteNumber(cfg.alpha) || cfg.alpha <= 0 || cfg.alpha >= 1) {
    throw new Error(`${PREFIX}: alpha must be in (0,1)`);
  }
  if (!isFiniteNumber(cfg.kappa) || cfg.kappa <= 0 || cfg.kappa >= 1) {
    throw new Error(`${PREFIX}: kappa must be in (0,1)`);
  }
  if (!isFiniteNumber(cfg.relevanceThreshold) || cfg.relevanceThreshold <= 0 || cfg.relevanceThreshold > 1) {
    throw new Error(`${PREFIX}: relevanceThreshold must be in (0,1]`);
  }
  if (!Number.isInteger(cfg.maxTests) || cfg.maxTests < 1) {
    throw new Error(`${PREFIX}: maxTests must be a positive integer`);
  }
  if (!Number.isInteger(cfg.maxProposals) || cfg.maxProposals < 1 || cfg.maxProposals > 100) {
    throw new Error(`${PREFIX}: maxProposals must be a positive integer <= 100`);
  }
  return cfg;
}

// p-to-e calibrator: e = kappa * p^(kappa - 1), kappa in (0,1).
// Valid p in (0,1]; p=0 is clamped to a tiny positive value to keep e finite.
function pToE(p, kappa) {
  if (!isFiniteNumber(p) || p < 0 || p > 1) {
    throw new Error(`${PREFIX}: p-value must be a finite number in [0,1]`);
  }
  if (!isFiniteNumber(kappa) || kappa <= 0 || kappa >= 1) {
    throw new Error(`${PREFIX}: kappa must be in (0,1)`);
  }
  const safeP = p === 0 ? Number.MIN_VALUE : p;
  return kappa * Math.pow(safeP, kappa - 1);
}

// Aggregate e-values by product. Returns {eValue, threshold, rejected}.
function aggregateEValues(eValues, alpha) {
  if (!Array.isArray(eValues)) {
    throw new Error(`${PREFIX}: eValues must be an array`);
  }
  if (!isFiniteNumber(alpha) || alpha <= 0 || alpha >= 1) {
    throw new Error(`${PREFIX}: alpha must be in (0,1)`);
  }
  let product = 1;
  for (const e of eValues) {
    if (!isFiniteNumber(e) || e < 0) {
      throw new Error(`${PREFIX}: each e-value must be a finite non-negative number`);
    }
    product *= e;
  }
  const threshold = 1 / alpha;
  return { eValue: product, threshold, rejected: product >= threshold };
}

// Deterministic rubric scoring for a proposal. Inputs are structured fields
// the caller supplies; no model call. Score in [0,1].
// rubric: implication (0..1), mechanism (0..1), predictive (0..1), feasibility (0..1)
function scoreProposal(proposal) {
  if (!proposal || typeof proposal !== 'object') {
    throw new Error(`${PREFIX}: proposal must be an object`);
  }
  const fields = ['implication', 'mechanism', 'predictive', 'feasibility'];
  for (const f of fields) {
    const v = proposal[f];
    if (!isFiniteNumber(v) || v < 0 || v > 1) {
      throw new Error(`${PREFIX}: proposal.${f} must be a number in [0,1]`);
    }
  }
  // Weighted rubric: implication dominates (Popperian falsifiability),
  // then mechanism, predictive value, feasibility.
  const score =
    0.4 * proposal.implication +
    0.25 * proposal.mechanism +
    0.2 * proposal.predictive +
    0.15 * proposal.feasibility;
  return Math.max(0, Math.min(1, score));
}

// Critic checks. Returns {ok, reasons:[]}.
// - nullImplication: if main H0 true, sub-hypothesis must also be null
// - redundant: overlaps an already accepted proposal
// - dataAvailable: required data present
function criticCheck(proposal, accepted) {
  if (!proposal || typeof proposal !== 'object') {
    throw new Error(`${PREFIX}: proposal must be an object`);
  }
  const reasons = [];
  if (proposal.nullImpliedByMainNull !== true) {
    reasons.push('sub-hypothesis not implied null under main null');
  }
  if (proposal.dataAvailable !== true) {
    reasons.push('required data not available');
  }
  const list = Array.isArray(accepted) ? accepted : [];
  if (proposal.key && list.some((a) => a && a.key === proposal.key)) {
    reasons.push('redundant with accepted proposal');
  }
  return { ok: reasons.length === 0, reasons };
}

// Full gate: critic then rubric. Returns decision object.
function gateProposal(proposal, accepted, cfg) {
  const c = assertConfig(cfg);
  const critic = criticCheck(proposal, accepted);
  if (!critic.ok) {
    return { accepted: false, stage: 'critic', reasons: critic.reasons, score: null };
  }
  const score = scoreProposal(proposal);
  if (score < c.relevanceThreshold) {
    return { accepted: false, stage: 'relevance', reasons: ['below relevance threshold'], score };
  }
  return { accepted: true, stage: 'accepted', reasons: [], score };
}

// Sequential state machine over accepted p-values.
function createSequentialState(cfg) {
  const c = assertConfig(cfg);
  return { cfg: c, pValues: [], eValues: [], eValue: 1, rejected: false, done: false };
}

function stepSequential(state, p) {
  if (!state || typeof state !== 'object') {
    throw new Error(`${PREFIX}: state required`);
  }
  if (state.done) {
    return { ...state, added: false, reason: 'already terminated' };
  }
  const e = pToE(p, state.cfg.kappa);
  const pValues = state.pValues.concat([p]);
  const eValues = state.eValues.concat([e]);
  const agg = aggregateEValues(eValues, state.cfg.alpha);
  const done = agg.rejected || pValues.length >= state.cfg.maxTests;
  return {
    ...state,
    pValues,
    eValues,
    eValue: agg.eValue,
    rejected: agg.rejected,
    done,
    added: true,
  };
}

// Per-session evaluator. Shared by apply() and the deterministic self-tests;
// it owns one independent state record per real Agent/session id.
function createEvaluator(config) {
  const cfg = assertConfig(config);
  const sessions = new Map();

  function stateFor(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error(`${PREFIX}: a real session id is required`);
    }
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, {
        seq: createSequentialState(cfg),
        accepted: [],
        rejectedProposals: [],
        events: 0,
        proposalDone: false,
      });
    }
    return sessions.get(sessionId);
  }

  function observeEvent(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    stateFor(sessionId).events += 1;
  }

  const service = {
    config: cfg,
    scoreProposal,
    criticCheck,
    gateProposal: (proposal, accepted) => gateProposal(proposal, accepted, cfg),
    pToE: (p) => pToE(p, cfg.kappa),
    aggregateEValues: (eValues) => aggregateEValues(eValues, cfg.alpha),
    // Record a proposal decision for a session. The outer design loop is
    // finite: after maxProposals rejected designs, and after the e-value
    // sequence terminates, every later proposal is refused as terminal.
    recordProposal(sessionId, proposal) {
      const st = stateFor(sessionId);
      const key = proposal && typeof proposal === 'object' ? proposal.key ?? null : null;
      if (st.seq.done) {
        return {
          accepted: false,
          stage: 'terminal',
          score: null,
          reasons: ['evaluation loop already terminal: hypothesis rejected or test budget exhausted'],
          done: true,
        };
      }
      if (st.proposalDone || st.rejectedProposals.length >= cfg.maxProposals) {
        st.proposalDone = true;
        const reasons = [`proposal budget exhausted (${cfg.maxProposals} rejected designs); no further proposals evaluated`];
        st.rejectedProposals.push({ key, stage: 'budget', reasons });
        return { accepted: false, stage: 'budget', score: null, reasons, done: true };
      }
      const decision = gateProposal(proposal, st.accepted, cfg);
      if (decision.accepted) {
        st.accepted.push({ key, score: decision.score });
      } else {
        st.rejectedProposals.push({ key, stage: decision.stage, reasons: decision.reasons });
        if (st.rejectedProposals.length >= cfg.maxProposals) st.proposalDone = true;
      }
      return { ...decision, done: st.seq.done || st.proposalDone };
    },
    // Record a p-value from an executed experiment. A terminated sequence
    // refuses the value without aggregating it.
    recordPValue(sessionId, p) {
      const st = stateFor(sessionId);
      if (st.seq.done) {
        return {
          added: false,
          pValue: p,
          eValue: st.seq.eValue,
          rejected: st.seq.rejected,
          done: true,
          tests: st.seq.pValues.length,
          maxTests: cfg.maxTests,
          reason: 'evaluation loop already terminal: p-value not aggregated',
        };
      }
      const next = stepSequential(st.seq, p);
      st.seq = next;
      return {
        added: true,
        pValue: p,
        eValue: next.eValue,
        rejected: next.rejected,
        done: next.done,
        tests: next.pValues.length,
        maxTests: cfg.maxTests,
        reason: next.rejected
          ? 'e-value product reached 1/alpha: null hypothesis rejected'
          : next.done
            ? `test budget exhausted (${cfg.maxTests} tests) without rejection`
            : 'sequence continues',
      };
    },
    snapshot(sessionId) {
      const st = stateFor(sessionId);
      return {
        accepted: st.accepted.slice(),
        rejectedProposals: st.rejectedProposals.slice(),
        pValues: st.seq.pValues.slice(),
        eValues: st.seq.eValues.slice(),
        eValue: st.seq.eValue,
        threshold: 1 / cfg.alpha,
        rejected: st.seq.rejected,
        done: st.seq.done || st.proposalDone,
        events: st.events,
        maxTests: cfg.maxTests,
        maxProposals: cfg.maxProposals,
      };
    },
  };

  return { service, stateFor, observeEvent };
}

const EVALUATION_TOOL_DESCRIPTION =
  'POPPER falsification evaluation feedback: gate a hypothesis falsification proposal through the '
  + 'deterministic relevance rubric and critic, or submit an executed p-value so the evaluator '
  + 'accumulates the calibrated e-value evidence and stops at the 1/alpha boundary or the finite '
  + 'test/proposal budget. Returns a structured JSON decision; no model call.';

function evaluationToolParameters() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ['propose', 'test'],
        description:
          'propose: submit a falsification experiment design for critic and relevance gating. '
          + 'test: submit the p-value of one executed experiment for e-value aggregation.',
      },
      key: { type: 'string', description: 'Stable identifier of the candidate proposal.' },
      nullImpliedByMainNull: {
        type: 'boolean',
        description: 'True only when the sub-hypothesis is also null whenever the main null holds.',
      },
      dataAvailable: {
        type: 'boolean',
        description: 'True only when the data needed to run the proposed experiment exists.',
      },
      implication: { type: 'number', minimum: 0, maximum: 1, description: 'Rubric score for falsifiable implication (0-1).' },
      mechanism: { type: 'number', minimum: 0, maximum: 1, description: 'Rubric score for mechanism evidence (0-1).' },
      predictive: { type: 'number', minimum: 0, maximum: 1, description: 'Rubric score for predictive content (0-1).' },
      feasibility: { type: 'number', minimum: 0, maximum: 1, description: 'Rubric score for experimental feasibility (0-1).' },
      pValue: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description: 'Observed p-value of the executed experiment (test action).',
      },
    },
    required: ['action'],
  };
}

// One model-visible evaluation tool. It never runs the experiment itself; it
// only returns the evaluator's structured decision for the calling Agent.
function createEvaluationTool(service) {
  return {
    name: TOOL_NAME,
    description: EVALUATION_TOOL_DESCRIPTION,
    parameters: evaluationToolParameters(),
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const sessionId = exec && exec.agent && exec.agent.id;
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error(`${PREFIX}: the evaluation tool must run on behalf of a real Agent session`);
      }
      const input = args && typeof args === 'object' ? args : {};
      if (input.action === 'propose') {
        const proposal = {
          key: input.key,
          nullImpliedByMainNull: input.nullImpliedByMainNull,
          dataAvailable: input.dataAvailable,
          implication: input.implication,
          mechanism: input.mechanism,
          predictive: input.predictive,
          feasibility: input.feasibility,
        };
        const decision = service.recordProposal(sessionId, proposal);
        return {
          action: 'propose',
          key: proposal.key ?? null,
          accepted: decision.accepted,
          stage: decision.stage,
          score: decision.score,
          reasons: decision.reasons,
          done: decision.done === true,
        };
      }
      if (input.action === 'test') {
        const p = input.pValue ?? input.p_value ?? input.p;
        const result = service.recordPValue(sessionId, p);
        return {
          action: 'test',
          pValue: p,
          added: result.added,
          eValue: result.eValue,
          threshold: 1 / service.config.alpha,
          rejected: result.rejected,
          done: result.done,
          reason: result.reason ?? null,
        };
      }
      throw new Error(`${PREFIX}: tool action must be "propose" or "test"`);
    },
  };
}

function apply(ctx, config) {
  const evaluator = createEvaluator(config);
  const service = evaluator.service;

  ctx.provide(`${PREFIX}`, service);

  // Observe real session events; never fabricate them.
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session) => {
      evaluator.observeEvent(session && session.id);
    });
  }

  // Extend the native ReAct loop with one model-visible evaluation tool.
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    const dispose = ctx.tools.register(createEvaluationTool(service));
    if (typeof ctx.effect === 'function' && typeof dispose === 'function') {
      ctx.effect(() => () => {
        try {
          dispose();
        } catch {
          // best-effort unregistration during unload
        }
      });
    }
  }

  return service;
}

export const name = NAME;
export const inject = ['tools'];
export { apply };
export default { name, inject, apply };
export const __test__ = {
  pToE,
  aggregateEValues,
  scoreProposal,
  criticCheck,
  gateProposal,
  createSequentialState,
  stepSequential,
  assertConfig,
  DEFAULT_CONFIG,
  TOOL_NAME,
  EVALUATION_TOOL_DESCRIPTION,
  evaluationToolParameters,
  createEvaluationTool,
  createEvaluator,
};