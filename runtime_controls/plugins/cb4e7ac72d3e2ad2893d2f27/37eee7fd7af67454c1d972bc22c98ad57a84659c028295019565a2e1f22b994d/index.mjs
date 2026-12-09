// LOCKED: false
// LOCKED: false
// PlanningCopilot optional Learner (contextMemory): offline deterministic
// trajectory-memory synthesizer. It turns prior planning trajectories
// (per-step evaluation `met` + Planner rationale + result metrics) into
// generalizable experience entries grouped as effective action patterns,
// cautionary tradeoffs, and inefficient strategies, and injects the resulting
// prompt addendum through `ctx.systemPrompt.context` for later planner steps.
// The current case report always remains the primary basis; the addendum is
// withheld when there is not enough support or the target geometry does not
// match the recorded trajectories. It never calls a model and never decides
// plan actions, retries, or termination.
import { createHash } from 'node:crypto';

export const name = 'planningcopilot-learner-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'planningcopilotLearnerMemory';
export const SERVICE_NAME = `${PREFIX}Service`;
export const CONTEXT_NAME = `${PREFIX}Addendum`;
const MAX_ADDENDUM_CHARS = 4000;
const MIN_SUPPORT = 2;
const MIN_ENTRIES = 1;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function str(v) {
  return typeof v === 'string' ? v : null;
}

function normKey(s) {
  return String(s).trim().toLowerCase().replace(/\s+/g, ' ');
}

function round(x, d = 4) {
  const f = Math.pow(10, d);
  return Math.round(x * f) / f;
}

/**
 * Validate and normalize a single trajectory record.
 * record = {
 *   caseId: string,
 *   geometry: { ptvVolumeCc?: number, site?: string },
 *   steps: [{ index, action, rationale, metrics: {name: number}, met: boolean }]
 * }
 * Any invalid input throws before the caller mutates state.
 */
export function normalizeTrajectory(record) {
  if (!isPlainObject(record)) throw new TypeError('trajectory must be an object');
  const caseId = str(record.caseId);
  if (!caseId || caseId.trim() === '') throw new TypeError('trajectory.caseId must be a non-empty string');
  const stepsIn = record.steps;
  if (!Array.isArray(stepsIn) || stepsIn.length === 0) throw new TypeError('trajectory.steps must be a non-empty array');
  const steps = stepsIn.map((s, i) => {
    if (!isPlainObject(s)) throw new TypeError(`steps[${i}] must be an object`);
    const action = str(s.action);
    if (!action || action.trim() === '') throw new TypeError(`steps[${i}].action must be a non-empty string`);
    const rationale = str(s.rationale) ?? '';
    const metrics = {};
    if (s.metrics !== undefined) {
      if (!isPlainObject(s.metrics)) throw new TypeError(`steps[${i}].metrics must be an object`);
      for (const [k, v] of Object.entries(s.metrics)) {
        const n = num(v);
        if (n === null) throw new TypeError(`steps[${i}].metrics.${k} must be a finite number`);
        metrics[normKey(k)] = n;
      }
    }
    const met = typeof s.met === 'boolean' ? s.met : null;
    return { index: i, action: action.trim(), rationale, metrics, met };
  });
  const geometry = {};
  if (isPlainObject(record.geometry)) {
    const v = num(record.geometry.ptvVolumeCc);
    if (v !== null) geometry.ptvVolumeCc = v;
    const site = str(record.geometry.site);
    if (site) geometry.site = normKey(site);
  }
  return { caseId: caseId.trim(), geometry, steps };
}

/**
 * Compute per-step metric deltas relative to the previous step.
 * Returns array of { index, action, rationale, met, deltas: {metric: delta} }
 */
export function computeStepDeltas(trajectory) {
  const t = normalizeTrajectory(trajectory);
  const out = [];
  let prev = null;
  for (const step of t.steps) {
    const deltas = {};
    if (prev) {
      const keys = new Set([...Object.keys(prev.metrics), ...Object.keys(step.metrics)]);
      for (const k of keys) {
        const a = prev.metrics[k];
        const b = step.metrics[k];
        if (typeof a === 'number' && typeof b === 'number') deltas[k] = round(b - a, 6);
      }
    }
    out.push({ index: step.index, action: step.action, rationale: step.rationale, met: step.met, deltas });
    prev = step;
  }
  return out;
}

/**
 * Classify each step into one of: effective | cautionary | inefficient | neutral.
 * Rules (deterministic):
 *  - effective: step.met === true, or all deltas <= 0 (no metric worsened) and at least one delta < 0
 *  - inefficient: all deltas >= 0 and at least one delta > 0 (nothing improved)
 *  - cautionary: mixed deltas (some improved, some worsened)
 *  - neutral: no deltas available
 */
export function classifyStep(stepDelta) {
  if (!isPlainObject(stepDelta)) throw new TypeError('stepDelta must be an object');
  const deltas = isPlainObject(stepDelta.deltas) ? stepDelta.deltas : {};
  const values = Object.values(deltas).filter((v) => typeof v === 'number');
  if (stepDelta.met === true) return 'effective';
  if (values.length === 0) return 'neutral';
  const anyWorse = values.some((v) => v > 0);
  const anyBetter = values.some((v) => v < 0);
  if (!anyWorse && anyBetter) return 'effective';
  if (anyWorse && !anyBetter) return 'inefficient';
  if (anyWorse && anyBetter) return 'cautionary';
  return 'neutral';
}

/**
 * Aggregate trajectories into experience entries.
 * Returns { entries: [{ category, action, support, cases, note }], sites, stats }
 * Aggregation is order-independent: buckets are keyed by category+action, case
 * lists are sorted, and the retained rationale is the lexicographically first
 * distinct rationale so recording order cannot change the output.
 */
export function synthesizeExperience(trajectories, options = {}) {
  if (!Array.isArray(trajectories)) throw new TypeError('trajectories must be an array');
  const minSupport = Number.isInteger(options.minSupport) ? options.minSupport : MIN_SUPPORT;
  if (minSupport < 1) throw new RangeError('minSupport must be >= 1');
  const buckets = new Map();
  const sites = new Set();
  let totalSteps = 0;
  for (const raw of trajectories) {
    const t = normalizeTrajectory(raw);
    if (t.geometry.site) sites.add(t.geometry.site);
    const deltas = computeStepDeltas(t);
    for (const d of deltas) {
      totalSteps += 1;
      const category = classifyStep(d);
      if (category === 'neutral') continue;
      const key = `${category}::${normKey(d.action)}`;
      let b = buckets.get(key);
      if (!b) {
        b = { category, action: d.action, support: 0, cases: new Set(), rationales: new Set() };
        buckets.set(key, b);
      }
      b.support += 1;
      b.cases.add(t.caseId);
      if (d.rationale) b.rationales.add(d.rationale);
    }
  }
  const entries = [];
  for (const b of buckets.values()) {
    if (b.support < minSupport) continue;
    const rationales = [...b.rationales].sort();
    entries.push({
      category: b.category,
      action: b.action,
      support: b.support,
      cases: [...b.cases].sort(),
      note: rationales.length > 0 ? rationales[0].slice(0, 200) : '',
    });
  }
  entries.sort((a, b) => {
    if (a.category !== b.category) return a.category < b.category ? -1 : 1;
    if (b.support !== a.support) return b.support - a.support;
    return a.action < b.action ? -1 : a.action > b.action ? 1 : 0;
  });
  return {
    entries,
    sites: [...sites].sort(),
    stats: {
      trajectories: trajectories.length,
      totalSteps,
      keptEntries: entries.length,
      minSupport,
      cases: new Set(trajectories.map((raw) => str(raw && raw.caseId) ?? '')).size,
    },
  };
}

/**
 * Build a prompt addendum string from experience entries.
 * Deterministic ordering; bounded length; the addendum opens with an explicit
 * statement that the current case report takes precedence, and carries the
 * Planner rationale of each entry so the lesson, not just the action, reaches
 * the planner prompt.
 */
export function buildAddendum(experience, options = {}) {
  if (!isPlainObject(experience) || !Array.isArray(experience.entries)) {
    throw new TypeError('experience must be an object with entries array');
  }
  const maxChars = Number.isInteger(options.maxChars) ? options.maxChars : MAX_ADDENDUM_CHARS;
  if (maxChars < 0) throw new RangeError('maxChars must be >= 0');
  const groups = { effective: [], cautionary: [], inefficient: [] };
  for (const e of experience.entries) {
    if (groups[e.category]) groups[e.category].push(e);
  }
  const lines = [];
  const header =
    'Learned planning experience (generalizable patterns from prior trajectories; current case report takes precedence):';
  lines.push(header);
  const labels = {
    effective: 'Effective action patterns',
    cautionary: 'Cautionary tradeoffs',
    inefficient: 'Inefficient strategies to avoid',
  };
  for (const cat of ['effective', 'cautionary', 'inefficient']) {
    const list = groups[cat];
    if (list.length === 0) continue;
    lines.push(`- ${labels[cat]}:`);
    for (const e of list) {
      const note = typeof e.note === 'string' && e.note !== '' ? `: ${e.note}` : '';
      lines.push(`  * ${e.action} (observed ${e.support}x across ${e.cases.length} case(s))${note}`);
    }
  }
  let text = lines.join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars);
  return text;
}

/**
 * Applicability check: decide whether the addendum should be injected for a target case.
 * Returns { applicable: boolean, reason: string }.
 *
 * Fallback conditions (deterministic, no model involved):
 *  - not enough aggregated experience entries -> `insufficient ...`
 *  - target PTV geometry is not a positive volume -> `invalid ...`
 *  - target site is known and none of the recorded trajectories has that site
 *    -> `geometry mismatch ...` (the generalized lesson need not map to this anatomy)
 */
export function checkApplicability(experience, target, options = {}) {
  if (!isPlainObject(experience) || !Array.isArray(experience.entries)) {
    throw new TypeError('experience must be an object with entries array');
  }
  const minEntries = Number.isInteger(options.minEntries) ? options.minEntries : MIN_ENTRIES;
  if (minEntries < 0) throw new RangeError('minEntries must be >= 0');
  if (experience.entries.length < minEntries) {
    return { applicable: false, reason: `insufficient experience entries (${experience.entries.length} < ${minEntries})` };
  }
  if (target === undefined || target === null) {
    return { applicable: true, reason: 'no target constraints provided' };
  }
  if (!isPlainObject(target)) throw new TypeError('target must be an object when provided');
  const targetSite = str(target.site);
  if (targetSite) {
    const ts = normKey(targetSite);
    const sites = Array.isArray(experience.sites) ? experience.sites : [];
    if (sites.length > 0 && !sites.includes(ts)) {
      return {
        applicable: false,
        reason: `geometry mismatch: target site "${ts}" is not represented in recorded trajectories (${sites.join(', ')})`,
      };
    }
  }
  if (target.ptvVolumeCc !== undefined && target.ptvVolumeCc !== null) {
    const ptv = num(target.ptvVolumeCc);
    if (ptv === null) return { applicable: false, reason: 'invalid target ptvVolumeCc' };
    if (ptv <= 0) return { applicable: false, reason: 'invalid target ptvVolumeCc' };
  }
  return { applicable: true, reason: 'applicable' };
}

/**
 * Full pipeline: trajectories -> { experience, addendum, applicable, reason }
 */
export function synthesize(trajectories, target, options = {}) {
  const experience = synthesizeExperience(trajectories, options);
  const applicability = checkApplicability(experience, target, options);
  const addendum = applicability.applicable ? buildAddendum(experience, options) : '';
  return { experience, addendum, applicable: applicability.applicable, reason: applicability.reason };
}

function digestOf(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function existingService(ctx) {
  const reflect = ctx && ctx.reflect;
  if (!reflect || typeof reflect.get !== 'function') return null;
  let found;
  try {
    found = reflect.get(SERVICE_NAME);
  } catch {
    return null;
  }
  if (!found || typeof found !== 'object') return null;
  if (typeof found.recordTrajectory !== 'function') return null;
  return found;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (typeof ctx.systemPrompt !== 'object' || ctx.systemPrompt === null) {
    throw new TypeError('ctx.systemPrompt is required');
  }
  const cfg = isPlainObject(config) ? config : {};
  if (cfg.minSupport !== undefined && (!Number.isInteger(cfg.minSupport) || cfg.minSupport < 1)) {
    throw new RangeError('config.minSupport must be an integer >= 1');
  }
  if (cfg.maxChars !== undefined && (!Number.isInteger(cfg.maxChars) || cfg.maxChars < 0)) {
    throw new RangeError('config.maxChars must be an integer >= 0');
  }

  // Re-activation on a live context (for example re-running runtimeCheck, or a
  // duplicated loader effect) must reuse the registered service instead of
  // providing the service or the named context twice.
  const already = existingService(ctx);
  if (already) return already;

  const state = {
    trajectories: [],
    target: null,
    experience: { entries: [], sites: [], stats: { trajectories: 0, totalSteps: 0, keptEntries: 0, minSupport: MIN_SUPPORT } },
    addendum: '',
    applicable: false,
    reason: 'no trajectories recorded',
    version: 0,
  };

  function recompute() {
    const result = synthesize(state.trajectories, state.target, cfg);
    state.experience = result.experience;
    state.addendum = result.addendum;
    state.applicable = result.applicable;
    state.reason = result.reason;
    state.version += 1;
  }

  const service = {
    recordTrajectory(record) {
      const t = normalizeTrajectory(record);
      state.trajectories.push(t);
      recompute();
      return { recorded: t.caseId, trajectories: state.trajectories.length };
    },
    setTarget(target) {
      if (target !== null && target !== undefined && !isPlainObject(target)) {
        throw new TypeError('target must be an object or null');
      }
      if (isPlainObject(target)) {
        if (target.ptvVolumeCc !== undefined && target.ptvVolumeCc !== null && num(target.ptvVolumeCc) === null) {
          throw new TypeError('target.ptvVolumeCc must be a finite number');
        }
        if (target.site !== undefined && target.site !== null) {
          const site = str(target.site);
          if (site === null || site.trim() === '') throw new TypeError('target.site must be a non-empty string');
        }
      }
      state.target = target ? { ...target } : null;
      recompute();
      return { target: state.target };
    },
    getExperience() {
      return {
        entries: state.experience.entries.map((e) => ({ ...e, cases: [...e.cases] })),
        sites: [...(state.experience.sites ?? [])],
        stats: { ...state.experience.stats },
      };
    },
    getAddendum() {
      return state.addendum;
    },
    getStatus() {
      return {
        trajectories: state.trajectories.length,
        entries: state.experience.entries.length,
        applicable: state.applicable,
        reason: state.reason,
        version: state.version,
        digest: digestOf(state.addendum),
      };
    },
    reset() {
      state.trajectories = [];
      state.target = null;
      recompute();
      return { reset: true };
    },
  };

  recompute();

  ctx.provide(SERVICE_NAME, service);

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    text: () => {
      if (!state.applicable || state.addendum === '') return '';
      return state.addendum;
    },
  });

  return service;
}