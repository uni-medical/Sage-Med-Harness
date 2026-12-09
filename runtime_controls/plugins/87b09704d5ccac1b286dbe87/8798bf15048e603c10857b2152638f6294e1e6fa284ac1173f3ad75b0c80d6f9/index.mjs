// LOCKED: false
// LOCKED: false
const NAME = 'planner-auditor-pipeline';
const PREFIX = 'plannerAuditorPipeline';
const REQUIRED_CATEGORIES = ['follow_up', 'medication_reconciliation', 'patient_education', 'symptom_monitoring'];
const CATEGORY_ALIASES = {
  follow_up: 'follow_up',
  'follow-up': 'follow_up',
  followup: 'follow_up',
  appointment: 'follow_up',
  appointments: 'follow_up',
  medication_reconciliation: 'medication_reconciliation',
  medication: 'medication_reconciliation',
  medications: 'medication_reconciliation',
  meds: 'medication_reconciliation',
  patient_education: 'patient_education',
  education: 'patient_education',
  symptom_monitoring: 'symptom_monitoring',
  monitoring: 'symptom_monitoring',
  monitor: 'symptom_monitoring'
};
// Non-enumerable marker so a repeated apply (or a second loader pass on the same
// ctx) can recognise this plugin's own live service instead of re-registering it.
const SERVICE_MARKER = Symbol.for('dsh-med.planner-auditor-pipeline/service');

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function normalizeCategory(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase().replace(/\s+/g, '_');
  return CATEGORY_ALIASES[key] || null;
}

function normalizeDeadlineHours(raw) {
  if (raw === undefined || raw === null) return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function normalizeAction(raw, index) {
  if (!isPlainObject(raw)) {
    return { ok: false, index, error: 'action must be an object' };
  }
  const category = normalizeCategory(raw.type);
  if (!category) {
    return { ok: false, index, error: 'unknown action type: ' + String(raw.type) };
  }
  const details = typeof raw.details === 'string' ? raw.details.trim() : '';
  if (!details) {
    return { ok: false, index, error: 'action details must be a non-empty string' };
  }
  return {
    ok: true,
    action: {
      type: category,
      details,
      deadline_hours: normalizeDeadlineHours(raw.deadline_hours)
    }
  };
}

function normalizeConfidence(raw) {
  if (raw === undefined || raw === null) return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) return null;
  return n;
}

function normalizePlan(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'plan must be an object', actions: [], confidence: null, errors: ['plan must be an object'] };
  }
  const rawActions = asArray(raw.actions);
  const actions = [];
  const errors = [];
  rawActions.forEach((a, i) => {
    const r = normalizeAction(a, i);
    if (r.ok) actions.push(r.action);
    else errors.push(r.error);
  });
  const confidence = normalizeConfidence(raw.confidence);
  if (raw.confidence !== undefined && raw.confidence !== null && confidence === null) {
    errors.push('confidence must be a number in [0,1]');
  }
  return { ok: errors.length === 0, actions, confidence, errors };
}

function coverageOf(actions) {
  const present = new Set();
  for (const a of asArray(actions)) {
    if (isPlainObject(a)) {
      const c = normalizeCategory(a.type);
      if (c) present.add(c);
    }
  }
  const missing = REQUIRED_CATEGORIES.filter((c) => !present.has(c));
  return {
    present: REQUIRED_CATEGORIES.filter((c) => present.has(c)),
    missing,
    coverageAll: missing.length === 0
  };
}

function summarizeSnapshot(snapshot) {
  if (!isPlainObject(snapshot)) {
    return { ok: false, error: 'snapshot must be an object', text: '', counts: {}, empty: true };
  }
  const conditions = asArray(snapshot.conditions).filter((x) => typeof x === 'string' && x.trim());
  const medications = asArray(snapshot.medications).filter((x) => typeof x === 'string' && x.trim());
  const observations = asArray(snapshot.observations).filter((x) => typeof x === 'string' && x.trim());
  const procedures = asArray(snapshot.procedures).filter((x) => typeof x === 'string' && x.trim());
  const encounters = asArray(snapshot.encounters).filter((x) => typeof x === 'string' && x.trim());
  const counts = {
    conditions: conditions.length,
    medications: medications.length,
    observations: observations.length,
    procedures: procedures.length,
    encounters: encounters.length
  };
  const empty = Object.values(counts).every((n) => n === 0);
  const lines = [];
  if (typeof snapshot.patientId === 'string' && snapshot.patientId.trim()) {
    lines.push('Patient: ' + snapshot.patientId.trim());
  }
  if (conditions.length) lines.push('Active conditions: ' + conditions.join('; '));
  if (medications.length) lines.push('Active medications: ' + medications.join('; '));
  if (observations.length) lines.push('Recent observations: ' + observations.join('; '));
  if (procedures.length) lines.push('Procedures: ' + procedures.join('; '));
  if (encounters.length) lines.push('Encounters: ' + encounters.join('; '));
  return { ok: true, text: lines.join('\n'), counts, empty };
}

function buildPlannerContext({ snapshotText, guidelines, priorPlan } = {}) {
  const parts = [];
  if (typeof snapshotText === 'string' && snapshotText.trim()) {
    parts.push('PATIENT SNAPSHOT\n' + snapshotText.trim());
  }
  const g = asArray(guidelines).filter((x) => typeof x === 'string' && x.trim());
  if (g.length) {
    parts.push('GUIDELINE SNIPPETS\n' + g.map((s, i) => '[' + (i + 1) + '] ' + s.trim()).join('\n'));
  }
  if (isPlainObject(priorPlan)) {
    const norm = normalizePlan(priorPlan);
    parts.push('PRIOR DRAFT\n' + JSON.stringify({ actions: norm.actions, confidence: norm.confidence }));
  }
  parts.push('REQUIRED CATEGORIES: ' + REQUIRED_CATEGORIES.join(', '));
  return parts.join('\n\n');
}

function decideNextStep({ plan, enableSelfImprove, regenerationsUsed, maxRegenerations, confidenceThreshold } = {}) {
  const norm = normalizePlan(plan);
  const cov = coverageOf(norm.actions);
  const confidence = norm.confidence;
  const threshold = typeof confidenceThreshold === 'number' && confidenceThreshold >= 0 && confidenceThreshold <= 1 ? confidenceThreshold : 0.8;
  const maxRegen = Number.isInteger(maxRegenerations) && maxRegenerations >= 0 ? maxRegenerations : 1;
  const used = Number.isInteger(regenerationsUsed) && regenerationsUsed >= 0 ? regenerationsUsed : 0;
  const highConfidence = confidence !== null && confidence >= threshold;
  const bufferFlag = highConfidence && !cov.coverageAll;
  let decision;
  if (cov.coverageAll) {
    decision = 'accept';
  } else if (enableSelfImprove === true && used < maxRegen) {
    decision = 'regenerate';
  } else {
    decision = 'flag';
  }
  return {
    decision,
    coverageAll: cov.coverageAll,
    missing: cov.missing,
    present: cov.present,
    confidence,
    highConfidence,
    bufferFlag,
    regenerationsUsed: used,
    maxRegenerations: maxRegen,
    planErrors: norm.errors
  };
}

function createPipelineState(config = {}) {
  const maxRegenerations = Number.isInteger(config.maxRegenerations) && config.maxRegenerations >= 0 ? config.maxRegenerations : 1;
  const confidenceThreshold = typeof config.confidenceThreshold === 'number' && config.confidenceThreshold >= 0 && config.confidenceThreshold <= 1 ? config.confidenceThreshold : 0.8;
  return {
    maxRegenerations,
    confidenceThreshold,
    enableSelfImprove: config.enableSelfImprove === true,
    buffer: [],
    episodes: 0,
    lastDecision: null
  };
}

function recordEpisode(state, { plan, guidelines, snapshot } = {}) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  const summary = summarizeSnapshot(snapshot);
  const decision = decideNextStep({
    plan,
    enableSelfImprove: state.enableSelfImprove,
    regenerationsUsed: 0,
    maxRegenerations: state.maxRegenerations,
    confidenceThreshold: state.confidenceThreshold
  });
  state.episodes += 1;
  state.lastDecision = decision;
  if (decision.bufferFlag) {
    state.buffer.push({
      episode: state.episodes,
      confidence: decision.confidence,
      missing: decision.missing.slice(),
      guidelineCount: asArray(guidelines).length,
      snapshotEmpty: summary.empty
    });
  }
  return { decision, summary, bufferSize: state.buffer.length };
}

function drainBuffer(state) {
  if (!isPlainObject(state) || !Array.isArray(state.buffer)) throw new TypeError('state must be an object with buffer array');
  const drained = state.buffer.slice();
  state.buffer = [];
  return drained;
}

function renderSection(state) {
  if (!isPlainObject(state)) return 'pipeline state unavailable';
  const d = state.lastDecision;
  const lines = [
    'episodes=' + state.episodes,
    'buffered=' + (Array.isArray(state.buffer) ? state.buffer.length : 0),
    'selfImprove=' + (state.enableSelfImprove === true),
    'maxRegenerations=' + state.maxRegenerations,
    'confidenceThreshold=' + state.confidenceThreshold
  ];
  if (d) {
    lines.push('lastDecision=' + d.decision);
    lines.push('lastCoverageAll=' + d.coverageAll);
    if (d.missing && d.missing.length) lines.push('lastMissing=' + d.missing.join(','));
  }
  return lines.join('\n');
}

/** Read this plugin's already-registered service without requiring an active fiber. */
function installedService(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  const reflect = ctx.reflect;
  if (!reflect || typeof reflect.get !== 'function') return null;
  try {
    return reflect.get(PREFIX, false) || null;
  } catch {
    return null;
  }
}

export const name = NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  // The host loader already applies this plugin. A second apply on the same ctx
  // (for example from the entry's own runtimeCheck) must reuse the live service:
  // cordis throws when the same service name is provided twice.
  const existing = installedService(ctx);
  if (existing) {
    if (existing[SERVICE_MARKER] === true) return existing;
    throw new Error('service "' + PREFIX + '" is already registered by another plugin');
  }
  const state = createPipelineState(config);
  const service = {
    state,
    requiredCategories: REQUIRED_CATEGORIES.slice(),
    summarizeSnapshot,
    buildPlannerContext,
    normalizePlan,
    coverageOf,
    decideNextStep: (args = {}) => decideNextStep({
      ...args,
      enableSelfImprove: args.enableSelfImprove === undefined ? state.enableSelfImprove : args.enableSelfImprove,
      maxRegenerations: args.maxRegenerations === undefined ? state.maxRegenerations : args.maxRegenerations,
      confidenceThreshold: args.confidenceThreshold === undefined ? state.confidenceThreshold : args.confidenceThreshold
    }),
    recordEpisode: (args = {}) => recordEpisode(state, args),
    drainBuffer: () => drainBuffer(state),
    render: () => renderSection(state)
  };
  Object.defineProperty(service, SERVICE_MARKER, { value: true, enumerable: false });
  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: PREFIX + '.state',
      order: 900,
      text: () => renderSection(state)
    });
  }
  return service;
}

export const __test__ = {
  REQUIRED_CATEGORIES,
  normalizeCategory,
  normalizeDeadlineHours,
  normalizeAction,
  normalizeConfidence,
  normalizePlan,
  coverageOf,
  summarizeSnapshot,
  buildPlannerContext,
  decideNextStep,
  createPipelineState,
  recordEpisode,
  drainBuffer,
  renderSection,
  installedService
};