// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'cxragent-director';
export const inject = ['systemPrompt'];

const SERVICE_KEY = 'cxragentDirector';
const PROMPT_SECTION = 'cxragent-director/state';
const CONFIDENCE_LEVELS = ['High', 'Medium', 'Low'];
const STRATEGIES = ['Skip', 'Relay', 'Dispatch', 'Probe'];
const MAX_LOG_ENTRIES = 256;
const MAX_ITERATIONS = 8;
const MAX_TEAM_SIZE = 8;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertFunction(v, label) {
  if (typeof v !== 'function') {
    throw new TypeError(`${label} must be a function`);
  }
  return v;
}

function normalizeConfidence(value) {
  if (typeof value !== 'string') return 'Low';
  const v = value.trim().toLowerCase();
  if (v === 'high') return 'High';
  if (v === 'medium' || v === 'mid') return 'Medium';
  if (v === 'low') return 'Low';
  return 'Low';
}

function asStringArray(value) {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') {
    const t = value.trim();
    return t === '' ? [] : [t];
  }
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim() !== '') out.push(item.trim());
  }
  return out;
}

/**
 * Normalize one raw tool output into the EDV structured record.
 * Pure function; no model calls.
 */
export function normalizeEdvRecord(raw, toolName) {
  if (!isPlainObject(raw)) {
    throw new TypeError('raw tool output must be an object');
  }
  const tool = assertNonEmptyString(
    typeof toolName === 'string' && toolName.trim() !== '' ? toolName : raw.tool,
    'toolName',
  );
  const conclusion = assertNonEmptyString(raw.conclusion, 'conclusion');
  const supportive = asStringArray(raw.supportiveEvidence);
  const refuting = asStringArray(raw.refutingEvidence);
  const confidence = normalizeConfidence(raw.confidence);
  return Object.freeze({
    tool,
    conclusion,
    supportiveEvidence: Object.freeze(supportive),
    refutingEvidence: Object.freeze(refuting),
    confidence,
  });
}

/**
 * Deterministic confidence downgrade rule from the paper's EDV protocol:
 * significant refuting evidence forces at most Medium; refuting outweighing
 * supportive forces Low.
 */
export function effectiveConfidence(record) {
  if (!isPlainObject(record)) throw new TypeError('record must be an object');
  const base = normalizeConfidence(record.confidence);
  const sup = asStringArray(record.supportiveEvidence).length;
  const ref = asStringArray(record.refutingEvidence).length;
  if (ref > 0 && ref >= sup) return 'Low';
  if (ref > 0 && base === 'High') return 'Medium';
  return base;
}

/**
 * Decide whether a validated record needs re-invocation / conflict handling.
 */
export function needsRevalidation(record) {
  if (!isPlainObject(record)) throw new TypeError('record must be an object');
  const eff = effectiveConfidence(record);
  const ref = asStringArray(record.refutingEvidence).length;
  return eff === 'Low' || ref > 0;
}

/**
 * Group validated records by normalized conclusion text and report conflicts.
 * Returns { groups, conflicts } where conflicts list conclusion pairs that
 * disagree on the same tool family or on the same normalized claim.
 */
export function detectConflicts(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const groups = new Map();
  for (const rec of records) {
    if (!isPlainObject(rec)) throw new TypeError('each record must be an object');
    const key = String(rec.conclusion ?? '').trim().toLowerCase();
    if (key === '') continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(rec);
  }
  const conflicts = [];
  const keys = [...groups.keys()];
  for (let i = 0; i < keys.length; i += 1) {
    for (let j = i + 1; j < keys.length; j += 1) {
      const a = groups.get(keys[i]);
      const b = groups.get(keys[j]);
      const aTools = new Set(a.map((r) => r.tool));
      const bTools = new Set(b.map((r) => r.tool));
      let shared = false;
      for (const t of aTools) if (bTools.has(t)) shared = true;
      if (shared) {
        conflicts.push(Object.freeze({
          left: keys[i],
          right: keys[j],
          leftConfidence: a.map((r) => effectiveConfidence(r)),
          rightConfidence: b.map((r) => effectiveConfidence(r)),
        }));
      }
    }
  }
  return Object.freeze({ groups, conflicts: Object.freeze(conflicts) });
}

/**
 * Resolve a conflict by picking the side with strictly stronger evidence.
 * Returns { winner, loser, cautious } or null when undecidable.
 */
export function resolveConflict(conflict) {
  if (!isPlainObject(conflict)) throw new TypeError('conflict must be an object');
  const rank = { High: 3, Medium: 2, Low: 1 };
  const score = (levels) => {
    if (!Array.isArray(levels) || levels.length === 0) return 0;
    let best = 0;
    for (const l of levels) best = Math.max(best, rank[normalizeConfidence(l)] ?? 0);
    return best;
  };
  const l = score(conflict.leftConfidence);
  const r = score(conflict.rightConfidence);
  if (l === r) {
    return Object.freeze({ winner: null, loser: null, cautious: true });
  }
  return Object.freeze({
    winner: l > r ? conflict.left : conflict.right,
    loser: l > r ? conflict.right : conflict.left,
    cautious: false,
  });
}

/**
 * Deterministic strategy selection from accumulated evidence state.
 * Mirrors the paper's planning stage semantics without a learned policy.
 */
export function selectStrategy(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  const records = Array.isArray(state.records) ? state.records : [];
  const conflicts = Array.isArray(state.conflicts) ? state.conflicts : [];
  const ambiguous = state.ambiguous === true;
  const multiFacet = state.multiFacet === true;
  const straightforward = state.straightforward === true;

  if (records.length === 0) return 'Skip';
  if (straightforward && conflicts.length === 0 && !ambiguous) return 'Skip';
  if (ambiguous || conflicts.length > 0) return 'Probe';
  if (multiFacet) return 'Dispatch';
  return 'Relay';
}

/**
 * Build the team plan for a strategy. Pure; missions are derived from the
 * caller-supplied roles, never invented clinical answers.
 */
export function buildTeamPlan(strategy, roles) {
  if (!STRATEGIES.includes(strategy)) {
    throw new TypeError(`strategy must be one of ${STRATEGIES.join(', ')}`);
  }
  if (!Array.isArray(roles)) throw new TypeError('roles must be an array');
  const cleaned = [];
  for (const r of roles) {
    if (!isPlainObject(r)) throw new TypeError('each role must be an object');
    const role = assertNonEmptyString(r.role, 'role.role');
    const mission = assertNonEmptyString(r.mission, 'role.mission');
    cleaned.push(Object.freeze({ role, mission }));
  }
  if (cleaned.length > MAX_TEAM_SIZE) {
    throw new RangeError(`team size must be <= ${MAX_TEAM_SIZE}`);
  }
  if (strategy === 'Skip') {
    return Object.freeze({ strategy, members: Object.freeze([]) });
  }
  return Object.freeze({ strategy, members: Object.freeze(cleaned) });
}

/**
 * Append observations to a bounded log. Pure.
 */
export function appendLog(log, entries) {
  if (!Array.isArray(log)) throw new TypeError('log must be an array');
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const next = log.slice();
  for (const e of entries) {
    if (!isPlainObject(e)) throw new TypeError('each log entry must be an object');
    next.push(Object.freeze({ ...e }));
  }
  if (next.length > MAX_LOG_ENTRIES) {
    return Object.freeze(next.slice(next.length - MAX_LOG_ENTRIES));
  }
  return Object.freeze(next);
}

/**
 * Synthesize a cautious-aware summary from validated records and team output.
 * Pure; produces a structured object, not a clinical claim.
 */
export function synthesize(records, teamOutput, memory) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const accepted = [];
  const rejected = [];
  const cautious = [];
  for (const rec of records) {
    if (!isPlainObject(rec)) throw new TypeError('each record must be an object');
    const eff = effectiveConfidence(rec);
    if (eff === 'Low') {
      rejected.push(Object.freeze({ tool: rec.tool, conclusion: rec.conclusion, confidence: eff }));
    } else if (needsRevalidation(rec)) {
      cautious.push(Object.freeze({ tool: rec.tool, conclusion: rec.conclusion, confidence: eff }));
    } else {
      accepted.push(Object.freeze({ tool: rec.tool, conclusion: rec.conclusion, confidence: eff }));
    }
  }
  return Object.freeze({
    accepted: Object.freeze(accepted),
    cautious: Object.freeze(cautious),
    rejected: Object.freeze(rejected),
    teamOutput: teamOutput === undefined ? null : teamOutput,
    memory: memory === undefined ? null : memory,
    cautiousWording: cautious.length > 0 || rejected.length > 0,
  });
}

/**
 * Run the full Director loop. All model/tool/team work is delegated to
 * caller-injected callbacks; this function only sequences and validates.
 */
export async function runDirectorLoop(options) {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  const query = assertNonEmptyString(options.query, 'query');
  const image = options.image;
  const think = assertFunction(options.think, 'think');
  const invoke = assertFunction(options.invoke, 'invoke');
  const team = options.team === undefined ? null : assertFunction(options.team, 'team');
  const maxIterations = options.maxIterations === undefined ? MAX_ITERATIONS : options.maxIterations;
  if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > MAX_ITERATIONS) {
    throw new RangeError(`maxIterations must be an integer between 1 and ${MAX_ITERATIONS}`);
  }
  const roles = Array.isArray(options.roles) ? options.roles : [];
  const memory = options.memory;

  let log = Object.freeze([]);
  const allRecords = [];
  const iterations = [];
  let explicitStrategy = null;
  let strategy = null;
  let teamPlan = null;
  let teamOutput = null;

  for (let i = 0; i < maxIterations; i += 1) {
    const thought = await think({ iteration: i, image, query, log });
    if (!isPlainObject(thought)) {
      throw new TypeError('think must return an object');
    }
    const shouldContinue = thought.continue === true;
    if (!shouldContinue) {
      if (thought.strategy !== undefined) {
        if (typeof thought.strategy !== 'string' || !STRATEGIES.includes(thought.strategy)) {
          throw new TypeError(`thought.strategy must be one of ${STRATEGIES.join(', ')}`);
        }
        explicitStrategy = thought.strategy;
      }
      iterations.push(Object.freeze({ iteration: i, thought, continued: false }));
      break;
    }
    const toolNames = asStringArray(thought.tools);
    if (toolNames.length === 0) {
      throw new TypeError('thought.tools must list at least one tool when continue is true');
    }
    const rawOutputs = await invoke({ iteration: i, tools: toolNames, image, query, thought, log });
    if (!Array.isArray(rawOutputs)) {
      throw new TypeError('invoke must return an array of tool outputs');
    }
    const records = [];
    for (const raw of rawOutputs) {
      const rec = normalizeEdvRecord(raw, raw && raw.tool);
      records.push(rec);
      allRecords.push(rec);
    }
    const observations = records.map((r) => Object.freeze({
      tool: r.tool,
      conclusion: r.conclusion,
      confidence: effectiveConfidence(r),
      needsRevalidation: needsRevalidation(r),
    }));
    log = appendLog(log, observations);
    iterations.push(Object.freeze({
      iteration: i,
      thought,
      continued: true,
      tools: Object.freeze(toolNames),
      observations: Object.freeze(observations),
    }));
  }

  const { conflicts } = detectConflicts(allRecords);
  const resolved = conflicts.map((c) => Object.freeze({ conflict: c, resolution: resolveConflict(c) }));
  const ambiguous = resolved.some((r) => r.resolution.cautious);
  const multiFacet = allRecords.length > 1 && conflicts.length === 0;
  const straightforward = allRecords.length === 1 && conflicts.length === 0 && !ambiguous;

  // The final Thought is authoritative when it names a strategy; the derived
  // rule only fills the gap for callers that stop without an explicit plan.
  strategy = explicitStrategy ?? selectStrategy({ records: allRecords, conflicts, ambiguous, multiFacet, straightforward });
  teamPlan = buildTeamPlan(strategy, roles);

  if (strategy !== 'Skip' && teamPlan.members.length > 0) {
    if (team === null) {
      throw new TypeError('team callback is required when strategy is not Skip and roles are provided');
    }
    teamOutput = await team({ strategy, plan: teamPlan, image, query, records: allRecords, log, memory });
  }

  const synthesis = synthesize(allRecords, teamOutput, memory);

  return Object.freeze({
    query,
    iterations: Object.freeze(iterations),
    log,
    records: Object.freeze(allRecords),
    conflicts: Object.freeze(resolved),
    strategy,
    teamPlan,
    teamOutput,
    synthesis,
  });
}

/**
 * Create a per-session Director state holder exposed via the service.
 */
export function createDirectorSession(options) {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  const id = typeof options.id === 'string' && options.id.trim() !== '' ? options.id : randomUUID();
  const state = {
    id,
    query: options.query ?? null,
    log: Object.freeze([]),
    records: Object.freeze([]),
    strategy: null,
    result: null,
  };
  return Object.freeze({
    id,
    getState: () => Object.freeze({ ...state }),
    setResult: (result) => {
      state.result = result;
      state.strategy = result && result.strategy ? result.strategy : null;
      state.records = result && Array.isArray(result.records) ? Object.freeze(result.records.slice()) : Object.freeze([]);
      state.log = result && Array.isArray(result.log) ? Object.freeze(result.log.slice()) : Object.freeze([]);
      return state.result;
    },
  });
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!isPlainObject(config)) throw new TypeError('config must be an object');

  const sessions = new Map();

  const service = Object.freeze({
    createSession: (opts) => {
      const s = createDirectorSession(opts || {});
      sessions.set(s.id, s);
      return s;
    },
    getSession: (id) => sessions.get(id) ?? null,
    run: async (opts) => {
      const result = await runDirectorLoop(opts);
      return result;
    },
    normalizeEdvRecord,
    effectiveConfidence,
    needsRevalidation,
    detectConflicts,
    resolveConflict,
    selectStrategy,
    buildTeamPlan,
    appendLog,
    synthesize,
  });

  ctx.provide(SERVICE_KEY, service);

  ctx.systemPrompt.section({
    name: PROMPT_SECTION,
    order: 40,
    text: () => {
      const active = [...sessions.values()].filter((s) => s.getState().result !== null);
      if (active.length === 0) {
        return 'CXRAgent Director: no active orchestration session. Use the cxragentDirector service to run a tool-invocation, EDV validation, planning and team-synthesis cycle before concluding.';
      }
      const lines = ['CXRAgent Director state:'];
      for (const s of active.slice(-3)) {
        const st = s.getState();
        lines.push(`- session ${st.id}: strategy=${st.strategy ?? 'pending'}, validatedRecords=${st.records.length}`);
      }
      return lines.join('\n');
    },
  });

  ctx.effect(() => () => {
    sessions.clear();
  });
}
