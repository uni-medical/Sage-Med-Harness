// LOCKED: false
// LOCKED: false
//
// AT-CXR uncertainty-aware triage router (orchestration extension).
//
// Paper basis (AT-CXR, arXiv:2508.19322): the router consumes a classifier
// confidence `yconfidence` and a Mahalanobis distribution-fit score
// `yMahalanobis`, applies a deterministic uncertainty guardrail (Algorithm 1),
// then walks the fixed action order TTA -> MoE -> VLM. TTA may permit accept
// when sigma_TTA <= tauTTA and mu_TTA >= tauConfidence; MoE may permit accept
// when agreement >= tauMoE; VLM is terminal and only abstains with a suggested
// label. POST_ACCEPT utilities run only for an accepted PE_yes case and never
// change the clinical label. An LLM router decision is accepted only when it
// respects the same guardrail/terminal/duplicate/enum constraints; otherwise
// the deterministic rule order decides the next action.
//
// This is an extension service, not an AgentFactory replacement. The
// `at_cxr_triage_route` tool is the model-visible driving entry: the real Agent
// calls it, the guardrail can deny an accept, and the JSON decision is written
// back into the next model request by the host.
//
// No image analysis, no clinical validation, no clinical safety claim: the
// entry routes synthetic/real classifier signals only. Every threshold comes
// from configuration; the JSON is a routing decision, not a diagnosis.

export const name = 'at-cxr-triage-router';
// systemPrompt: publish the routing guidance section. tools: register the
// model-visible `at_cxr_triage_route` driving entry in the real registry.
export const inject = ['systemPrompt', 'tools'];

const SERVICE_NAME = 'atCxrTriageRouter';
const TOOL_NAME = 'at_cxr_triage_route';
const SECTION_NAME = 'at-cxr-triage-router';

const ACTIONS = ['accept', 'tta', 'moe', 'vlm', 'POST_ACCEPT'];
const RULE_ORDER = ['tta', 'moe', 'vlm'];
const POST_ACCEPT_TOOLS = ['lung_seg', 'rib_seg_supp', 'device_seg_supp', 'LWI_calculate', 'CAM'];
const FINAL_LABELS = ['PE_yes', 'PE_no'];

// Pre-calibration fallback only. The paper defines tauOOD as the 95th
// percentile of Mahalanobis scores on the reference set, so a deployment should
// pass `tauOOD` directly or `referenceMahalanobis` (the reference scores, from
// which the 95th percentile is computed here). 16 is a conservative placeholder
// for a moderately dimensional standardized feature space; it is not a fitted
// task answer and must not be described as calibrated.
const DEFAULT_TAU_OOD = 16;

const SECTION_TEXT = [
  'AT-CXR triage routing is governed by a deterministic uncertainty guardrail:',
  'never auto-accept out-of-distribution (yMahalanobis > tauOOD) or low-confidence',
  '(yconfidence < tauConfidence) cases. Route verification in the fixed order',
  'TTA -> MoE -> VLM through the at_cxr_triage_route tool; VLM escalation is',
  'terminal and yields abstain with a suggested label, never an automated accept.',
  'POST_ACCEPT utilities run only after an accepted PE_yes case and do not change',
  'the clinical label.',
].join(' ');

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertThresholds(cfg) {
  const { tauConfidence, tauOOD, tauTTA, tauMoE } = cfg;
  if (!isFiniteNumber(tauConfidence) || tauConfidence <= 0 || tauConfidence >= 1) {
    throw new Error('tauConfidence must be a finite number in (0,1)');
  }
  if (!isFiniteNumber(tauOOD) || tauOOD < 0) {
    throw new Error('tauOOD must be a finite non-negative number');
  }
  if (!isFiniteNumber(tauTTA) || tauTTA < 0) {
    throw new Error('tauTTA must be a finite non-negative number');
  }
  if (!isFiniteNumber(tauMoE) || tauMoE < 0 || tauMoE > 1) {
    throw new Error('tauMoE must be a finite number in [0,1]');
  }
}

function assertSignals(yconfidence, yMahalanobis) {
  if (!isFiniteNumber(yconfidence) || yconfidence < 0 || yconfidence > 1) {
    throw new Error('yconfidence must be a finite number in [0,1]');
  }
  if (!isFiniteNumber(yMahalanobis) || yMahalanobis < 0) {
    throw new Error('yMahalanobis must be a finite non-negative number');
  }
}

function optionalNumber(value, label, min, max) {
  if (value === undefined || value === null) return null;
  if (!isFiniteNumber(value) || value < min || value > max) {
    throw new Error(`${label} must be a finite number in [${min},${max}]`);
  }
  return value;
}

function quantile(sorted, q) {
  const rank = Math.ceil(q * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

function resolveTauOOD(config) {
  if (Array.isArray(config.referenceMahalanobis) && config.referenceMahalanobis.length > 0) {
    const scores = config.referenceMahalanobis.filter(isFiniteNumber).sort((a, b) => a - b);
    if (scores.length === 0) throw new Error('referenceMahalanobis must contain finite numbers');
    const p95 = quantile(scores, 0.95);
    if (p95 < 0) throw new Error('referenceMahalanobis 95th percentile must be non-negative');
    return p95;
  }
  if (config.tauOOD !== undefined) return config.tauOOD;
  return DEFAULT_TAU_OOD;
}

// Deterministic guardrail (paper Algorithm 1): OOD uses the strict
// `yMahalanobis > tauOOD` test; low confidence uses the strict
// `yconfidence < tauConfidence` test; direct accept requires neither.
export function uncertaintyGuardrail(yconfidence, yMahalanobis, cfg) {
  assertThresholds(cfg);
  assertSignals(yconfidence, yMahalanobis);
  const ood = yMahalanobis > cfg.tauOOD;
  const lowConfidence = yconfidence < cfg.tauConfidence;
  const allowAccept = !(ood || lowConfidence);
  return { ood, lowConfidence, allowAccept };
}

// Allowed action set given guardrail state and progress.
export function allowedActions(state) {
  const { guardrail, alreadyRan, accepted, finalLabel } = state;
  const allowed = [];
  if (guardrail.allowAccept && !accepted) allowed.push('accept');
  for (const tool of RULE_ORDER) {
    if (!alreadyRan[tool]) allowed.push(tool);
  }
  if (accepted && finalLabel === 'PE_yes') allowed.push('POST_ACCEPT');
  return allowed;
}

// TTA acceptance criterion: sigma <= tauTTA and mean >= tauConfidence.
export function ttaAccepts(ttaStd, ttaMean, cfg) {
  assertThresholds(cfg);
  if (!isFiniteNumber(ttaStd) || ttaStd < 0) throw new Error('ttaStd must be a finite non-negative number');
  if (!isFiniteNumber(ttaMean) || ttaMean < 0 || ttaMean > 1) throw new Error('ttaMean must be a finite number in [0,1]');
  return ttaStd <= cfg.tauTTA && ttaMean >= cfg.tauConfidence;
}

// MoE acceptance criterion: agreement >= tauMoE.
export function moeAccepts(agreement, cfg) {
  assertThresholds(cfg);
  if (!isFiniteNumber(agreement) || agreement < 0 || agreement > 1) {
    throw new Error('agreement must be a finite number in [0,1]');
  }
  return agreement >= cfg.tauMoE;
}

// The TTA posterior mean is the classifier probability, so its side of 0.5 is
// the suggested label. The MoE agreement rate alone carries no direction; a
// caller that knows the committee majority may pass `moeLabel`, otherwise the
// agreement share is mapped to a positive consensus at >= 0.5.
function positiveLabel(mean) {
  return mean >= 0.5 ? 'PE_yes' : 'PE_no';
}

function moeLabel(state) {
  if (state.moeLabel === 'PE_yes' || state.moeLabel === 'PE_no') return state.moeLabel;
  return state.moeAgreement >= 0.5 ? 'PE_yes' : 'PE_no';
}

// Deterministic rule-based router: one step at a time, fixed order TTA -> MoE -> VLM.
export function ruleRouterStep(state, cfg) {
  assertThresholds(cfg);
  const { guardrail, alreadyRan, accepted, finalLabel, ttaStd, ttaMean, moeAgreement } = state;
  if (accepted) {
    if (finalLabel === 'PE_yes' && !alreadyRan.POST_ACCEPT) {
      return { next_tool: 'POST_ACCEPT', stop: false, final_label: finalLabel, decided_by: 'rule' };
    }
    return { next_tool: null, stop: true, final_label: finalLabel, decided_by: 'rule' };
  }
  if (!alreadyRan.tta) {
    return { next_tool: 'tta', stop: false, final_label: null, decided_by: 'rule' };
  }
  if (isFiniteNumber(ttaStd) && isFiniteNumber(ttaMean) && ttaAccepts(ttaStd, ttaMean, cfg)) {
    return { next_tool: 'accept', stop: true, final_label: positiveLabel(ttaMean), decided_by: 'rule' };
  }
  if (!alreadyRan.moe) {
    return { next_tool: 'moe', stop: false, final_label: null, decided_by: 'rule' };
  }
  if (isFiniteNumber(moeAgreement) && moeAccepts(moeAgreement, cfg)) {
    return { next_tool: 'accept', stop: true, final_label: moeLabel(state), decided_by: 'rule' };
  }
  if (!alreadyRan.vlm) {
    return { next_tool: 'vlm', stop: false, final_label: null, decided_by: 'rule' };
  }
  // VLM is terminal: abstain with a suggested label (not an automated label).
  return { next_tool: null, stop: true, final_label: null, abstain: true, decided_by: 'rule' };
}

// Validate an LLM router decision against the guardrail and progress state.
export function validateLlmDecision(decision, state) {
  if (!decision || typeof decision !== 'object') return { ok: false, reason: 'decision is not an object' };
  const { next_tool, stop, final_label, decided_by } = decision;
  if (next_tool !== null && !ACTIONS.includes(next_tool)) {
    return { ok: false, reason: `unknown next_tool: ${String(next_tool)}` };
  }
  if (typeof stop !== 'boolean') return { ok: false, reason: 'stop must be boolean' };
  if (final_label !== null && !FINAL_LABELS.includes(final_label)) {
    return { ok: false, reason: 'final_label must be PE_yes, PE_no or null' };
  }
  if (typeof decided_by !== 'string' || decided_by.length === 0) {
    return { ok: false, reason: 'decided_by must be a non-empty string' };
  }
  const allowed = allowedActions(state);
  if (next_tool !== null && !allowed.includes(next_tool)) {
    return { ok: false, reason: `action not allowed: ${next_tool}` };
  }
  if (next_tool === 'accept' && !state.guardrail.allowAccept) {
    return { ok: false, reason: 'accept forbidden by guardrail' };
  }
  if (next_tool === 'POST_ACCEPT' && !(state.accepted && state.finalLabel === 'PE_yes')) {
    return { ok: false, reason: 'POST_ACCEPT requires accepted positive case' };
  }
  if (state.alreadyRan.vlm && next_tool === 'accept') {
    return { ok: false, reason: 'VLM is terminal; no accept after VLM' };
  }
  if (stop && next_tool !== null && next_tool !== 'accept') {
    return { ok: false, reason: 'stop only valid with accept or null next_tool' };
  }
  return { ok: true };
}

// LLM router step: validate, else fall back to rule order.
export function llmRouterStep(decision, state, cfg) {
  assertThresholds(cfg);
  const check = validateLlmDecision(decision, state);
  if (check.ok) {
    return { ...decision, decided_by: decision.decided_by || 'llm', fallback: false };
  }
  const fallback = ruleRouterStep(state, cfg);
  return { ...fallback, fallback: true, fallbackReason: check.reason };
}

// POST_ACCEPT utility list; never changes the clinical label.
export function postAcceptUtilities(finalLabel) {
  if (finalLabel !== 'PE_yes') return [];
  return [...POST_ACCEPT_TOOLS];
}

// Build the state JSON handed to the LLM router (paper Appendix A shape).
export function buildRouterState(input, cfg) {
  assertThresholds(cfg);
  const {
    yconfidence,
    yMahalanobis,
    ttaStd = null,
    ttaMean = null,
    moeAgreement = null,
    moeLabel = null,
    alreadyRan = {},
    accepted = false,
    finalLabel = null,
  } = input;
  const guardrail = uncertaintyGuardrail(yconfidence, yMahalanobis, cfg);
  const ran = {
    tta: !!alreadyRan.tta,
    moe: !!alreadyRan.moe,
    vlm: !!alreadyRan.vlm,
    POST_ACCEPT: !!alreadyRan.POST_ACCEPT,
  };
  const state = { guardrail, alreadyRan: ran, accepted: !!accepted, finalLabel, ttaStd, ttaMean, moeAgreement, moeLabel };
  return {
    p: yconfidence,
    frd_maha: yMahalanobis,
    thr_maha: cfg.tauOOD,
    tta_std: ttaStd,
    moe_a: moeAgreement,
    in_domain: !guardrail.ood,
    policy: {
      mode: cfg.mode || 'default',
      p_accept: cfg.tauConfidence,
      std_ok: cfg.tauTTA,
      moe_thr: cfg.tauMoE,
      max_auto_accept_frd_multiple: cfg.maxAutoAcceptFrdMultiple ?? 1.0,
    },
    already_ran: { tta: ran.tta, moe: ran.moe, vlm: ran.vlm },
    available_tools: allowedActions(state),
    accepted: state.accepted,
    final_label: finalLabel,
  };
}

function normalizeRan(value) {
  if (value === undefined || value === null) return { tta: false, moe: false, vlm: false, POST_ACCEPT: false };
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('alreadyRan must be an object of booleans');
  return { tta: value.tta === true, moe: value.moe === true, vlm: value.vlm === true, POST_ACCEPT: value.POST_ACCEPT === true };
}

function normalizeFinalLabel(value) {
  if (value === undefined || value === null) return null;
  if (!FINAL_LABELS.includes(value)) throw new Error('finalLabel must be PE_yes, PE_no or null');
  return value;
}

// One routing decision from the declared input contract. Pure: the tool wraps
// it and writes nothing except its JSON result.
export function routeTriage(input, cfg) {
  assertThresholds(cfg);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('routing input must be an object');
  const yconfidence = input.yconfidence;
  const yMahalanobis = input.yMahalanobis;
  const guardrail = uncertaintyGuardrail(yconfidence, yMahalanobis, cfg);
  const ttaStd = optionalNumber(input.ttaStd, 'ttaStd', 0, Number.MAX_VALUE);
  const ttaMean = optionalNumber(input.ttaMean, 'ttaMean', 0, 1);
  const moeAgreement = optionalNumber(input.moeAgreement, 'moeAgreement', 0, 1);
  const accepted = input.accepted === true;
  const finalLabel = normalizeFinalLabel(input.finalLabel);
  const requestedAction = input.requestedAction ?? null;
  if (requestedAction !== null && !ACTIONS.includes(requestedAction)) {
    throw new Error(`requestedAction must be one of ${ACTIONS.join(', ')}`);
  }
  const state = {
    guardrail,
    alreadyRan: normalizeRan(input.alreadyRan),
    accepted,
    finalLabel,
    ttaStd,
    ttaMean,
    moeAgreement,
    moeLabel: null,
  };

  const ruleDecision = ruleRouterStep(state, cfg);
  let decision = ruleDecision;
  let fallback = false;
  let fallbackReason = null;
  if (input.llmDecision !== undefined && input.llmDecision !== null) {
    decision = llmRouterStep(input.llmDecision, state, cfg);
    fallback = decision.fallback === true;
    fallbackReason = decision.fallbackReason ?? null;
  }

  const allowedNow = allowedActions(state);
  let nextTool = decision.next_tool ?? null;
  let stop = decision.stop === true;
  let abstain = decision.abstain === true;
  let finalLabelOut = decision.final_label ?? null;
  let granted = false;
  let postUtilities = null;
  let nextState = state;

  if (requestedAction !== null) {
    // A direct accept is permitted only when the guardrail allows it, or when
    // the deterministic rule order has already granted it after a passing TTA
    // double-check (the paper's verification escape hatch).
    const permitted =
      allowedNow.includes(requestedAction) ||
      (requestedAction === 'accept' && ruleDecision.next_tool === 'accept');
    if (permitted) {
      granted = true;
      if (requestedAction === 'accept') {
        const label = ruleDecision.final_label ?? finalLabelOut ?? positiveLabel(yconfidence);
        nextState = { ...state, accepted: true, finalLabel: label };
        nextTool = null;
        stop = true;
        abstain = false;
        finalLabelOut = label;
      } else if (requestedAction === 'POST_ACCEPT') {
        postUtilities = postAcceptUtilities(state.finalLabel);
        nextState = { ...state, alreadyRan: { ...state.alreadyRan, POST_ACCEPT: true } };
        nextTool = null;
        stop = true;
        abstain = false;
        finalLabelOut = state.finalLabel;
      } else {
        nextState = { ...state, alreadyRan: { ...state.alreadyRan, [requestedAction]: true } };
        const follow = ruleRouterStep(nextState, cfg);
        nextTool = follow.next_tool ?? null;
        stop = follow.stop === true;
        abstain = follow.abstain === true;
        finalLabelOut = follow.final_label ?? null;
      }
    } else {
      granted = false;
    }
  }

  const reason = granted
    ? `granted ${requestedAction} under the configured guardrail and rule order`
    : fallback
      ? `llm decision rejected (${fallbackReason}); rule order selected ${nextTool ?? 'stop'}`
      : `rule order selected ${nextTool ?? (abstain ? 'abstain' : 'stop')}`;

  const payload = {
    guardrail: {
      ood: guardrail.ood,
      allowAccept: guardrail.allowAccept,
      lowConfidence: guardrail.lowConfidence,
    },
    allowed_actions: allowedActions(nextState),
    next_tool: nextTool,
    stop,
    final_label: finalLabelOut,
    abstain,
    granted,
    fallback,
    reason,
  };
  if (postUtilities !== null) payload.post_accept_utilities = postUtilities;
  return payload;
}

function jsonRender(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

const OUTPUT_SCHEMA = Object.freeze({ type: 'object', additionalProperties: true });

function createRouteTool(service) {
  return {
    name: TOOL_NAME,
    description:
      'AT-CXR uncertainty-aware triage routing. Applies the deterministic OOD/confidence guardrail, then returns the next action in the fixed order TTA -> MoE -> VLM, with terminal VLM abstain and POST_ACCEPT utilities only after an accepted PE_yes case. This is a routing decision over classifier signals, not a diagnosis.',
    parameters: {
      type: 'object',
      properties: {
        yconfidence: { type: 'number', minimum: 0, maximum: 1, description: 'Baseline classifier confidence P(PE=yes).' },
        yMahalanobis: { type: 'number', minimum: 0, description: 'Mahalanobis distribution-fit distance.' },
        ttaStd: { type: 'number', minimum: 0, description: 'Posterior standard deviation from TTA, if TTA ran.' },
        ttaMean: { type: 'number', minimum: 0, maximum: 1, description: 'Posterior mean from TTA, if TTA ran.' },
        moeAgreement: { type: 'number', minimum: 0, maximum: 1, description: 'MoE committee agreement rate, if MoE ran.' },
        alreadyRan: {
          type: 'object',
          properties: {
            tta: { type: 'boolean' },
            moe: { type: 'boolean' },
            vlm: { type: 'boolean' },
            POST_ACCEPT: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        accepted: { type: 'boolean', description: 'True only after an accept action was granted.' },
        finalLabel: { type: 'string', enum: FINAL_LABELS, description: 'Accepted clinical label, if any.' },
        requestedAction: { type: 'string', enum: ACTIONS, description: 'Action whose permission should be decided and recorded.' },
        llmDecision: {
          type: 'object',
          properties: {
            next_tool: { type: 'string', enum: ACTIONS },
            reason: { type: 'string' },
            stop: { type: 'boolean' },
            final_label: { type: 'string', enum: FINAL_LABELS },
            decided_by: { type: 'string' },
          },
          required: ['next_tool', 'stop', 'decided_by'],
          additionalProperties: false,
        },
      },
      required: ['yconfidence', 'yMahalanobis'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: jsonRender },
    execute(args) {
      return Promise.resolve(routeTriage(args, service.config));
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply requires the real DSH context');
  const cfg = {
    tauConfidence: config.tauConfidence ?? 0.6,
    tauOOD: resolveTauOOD(config),
    tauTTA: config.tauTTA ?? 0.05,
    tauMoE: config.tauMoE ?? 0.75,
    mode: config.mode ?? 'default',
    maxAutoAcceptFrdMultiple: config.maxAutoAcceptFrdMultiple ?? 1.0,
  };
  assertThresholds(cfg);

  const service = {
    name,
    config: cfg,
    guardrail: (yconfidence, yMahalanobis) => uncertaintyGuardrail(yconfidence, yMahalanobis, cfg),
    allowedActions: (state) => allowedActions(state),
    ruleStep: (state) => ruleRouterStep(state, cfg),
    llmStep: (decision, state) => llmRouterStep(decision, state, cfg),
    buildState: (input) => buildRouterState(input, cfg),
    postAcceptUtilities,
    ttaAccepts: (std, mean) => ttaAccepts(std, mean, cfg),
    moeAccepts: (a) => moeAccepts(a, cfg),
    route: (input) => routeTriage(input, cfg),
  };

  if (typeof ctx.provide !== 'function') throw new TypeError('apply requires ctx.provide to publish the router service');
  ctx.provide(SERVICE_NAME, service);

  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('apply requires ctx.systemPrompt.section (inject systemPrompt)');
  }
  ctx.systemPrompt.section({ name: SECTION_NAME, order: 900, text: SECTION_TEXT });

  if (!ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('apply requires ctx.tools.register (inject tools)');
  }
  ctx.tools.register(createRouteTool(service));

  return service;
}

export default { name, inject, apply };