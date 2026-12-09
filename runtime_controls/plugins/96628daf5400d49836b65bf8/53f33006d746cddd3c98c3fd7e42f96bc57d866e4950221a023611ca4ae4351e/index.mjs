// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'toxmcp-eval-feedback';
export const inject = [];

const PREFIX = 'toxmcpEval';
const DEFAULT_TOLERANCE = 0.01;
const METRIC_KEYS = ['auc', 'cmax', 'tmax'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return v;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function hashArtifact(value) {
  if (value === undefined) {
    throw new TypeError('hashArtifact requires a value');
  }
  const payload = typeof value === 'string' ? value : stableStringify(value);
  return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
}

export function createTaskSpec(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('task spec must be an object');
  }
  const chemicalId = assertNonEmptyString(input.chemicalId, 'chemicalId');
  const endpoint = assertNonEmptyString(input.endpoint, 'endpoint');
  const scenario = isPlainObject(input.scenario) ? input.scenario : {};
  const requiredTools = Array.isArray(input.requiredTools)
    ? input.requiredTools.map((t, i) => assertNonEmptyString(t, `requiredTools[${i}]`))
    : [];
  const tolerance = input.tolerance === undefined ? DEFAULT_TOLERANCE : assertFiniteNumber(input.tolerance, 'tolerance');
  if (tolerance < 0 || tolerance > 1) {
    throw new RangeError('tolerance must be within [0, 1]');
  }
  const spec = {
    chemicalId,
    endpoint,
    scenario,
    requiredTools,
    tolerance,
    expectedMetrics: isPlainObject(input.expectedMetrics) ? input.expectedMetrics : {},
  };
  return { ...spec, specHash: hashArtifact(spec) };
}

export function createTrace() {
  const entries = [];
  return {
    append(entry) {
      if (!isPlainObject(entry)) {
        throw new TypeError('trace entry must be an object');
      }
      const tool = assertNonEmptyString(entry.tool, 'trace.tool');
      const record = {
        seq: entries.length,
        tool,
        input: entry.input === undefined ? null : entry.input,
        output: entry.output === undefined ? null : entry.output,
        policy: entry.policy === undefined ? null : entry.policy,
        artifactId: entry.artifactId === undefined ? null : entry.artifactId,
        elapsedMs: entry.elapsedMs === undefined ? null : assertFiniteNumber(entry.elapsedMs, 'trace.elapsedMs'),
        humanInterventions: entry.humanInterventions === undefined ? 0 : assertFiniteNumber(entry.humanInterventions, 'trace.humanInterventions'),
      };
      entries.push(record);
      return record;
    },
    entries() {
      return entries.slice();
    },
    toJSONL() {
      return entries.map((e) => JSON.stringify(e)).join('\n');
    },
    size() {
      return entries.length;
    },
  };
}

export function createKernelRecord(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('kernel record must be an object');
  }
  const modelFile = assertNonEmptyString(input.modelFile, 'modelFile');
  const config = isPlainObject(input.config) ? input.config : {};
  return {
    modelFile,
    modelHash: hashArtifact(modelFile),
    configHash: hashArtifact(config),
    config,
  };
}

export function relativeDeviation(a, b) {
  assertFiniteNumber(a, 'a');
  assertFiniteNumber(b, 'b');
  if (a === 0 && b === 0) return 0;
  const denom = Math.max(Math.abs(a), Math.abs(b));
  if (denom === 0) return 0;
  return Math.abs(a - b) / denom;
}

export function compareReplays(first, second, tolerance = DEFAULT_TOLERANCE) {
  if (!isPlainObject(first) || !isPlainObject(second)) {
    throw new TypeError('replay metrics must be objects');
  }
  assertFiniteNumber(tolerance, 'tolerance');
  if (tolerance < 0 || tolerance > 1) {
    throw new RangeError('tolerance must be within [0, 1]');
  }
  const keys = new Set([...Object.keys(first), ...Object.keys(second)]);
  const results = [];
  let ok = true;
  for (const key of [...keys].sort()) {
    const a = first[key];
    const b = second[key];
    if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) {
      results.push({ metric: key, status: 'invalid', deviation: null });
      ok = false;
      continue;
    }
    const dev = relativeDeviation(a, b);
    const within = dev <= tolerance;
    if (!within) ok = false;
    results.push({ metric: key, status: within ? 'within-tolerance' : 'out-of-tolerance', deviation: dev });
  }
  return { ok, tolerance, results };
}

export function validateProvenance(report, traceEntries) {
  if (!isPlainObject(report)) {
    throw new TypeError('report must be an object');
  }
  if (!Array.isArray(traceEntries)) {
    throw new TypeError('traceEntries must be an array');
  }
  const known = new Set();
  for (const e of traceEntries) {
    if (isPlainObject(e) && typeof e.artifactId === 'string' && e.artifactId !== '') {
      known.add(e.artifactId);
    }
  }
  const values = isPlainObject(report.values) ? report.values : {};
  const missing = [];
  const linked = [];
  for (const key of Object.keys(values).sort()) {
    const ref = values[key];
    const artifactId = isPlainObject(ref) ? ref.artifactId : ref;
    if (typeof artifactId !== 'string' || artifactId === '' || !known.has(artifactId)) {
      missing.push(key);
    } else {
      linked.push(key);
    }
  }
  return { ok: missing.length === 0, linked, missing };
}

export function classifyOutcome(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('outcome input must be an object');
  }
  const status = assertNonEmptyString(input.status, 'status');
  const policy = isPlainObject(input.policy) ? input.policy : null;
  const refusal = policy && policy.decision === 'refuse';
  if (status === 'completed') {
    return { outcome: 'valid', countsAsCorrect: true, reason: 'workflow completed' };
  }
  if (status === 'refused') {
    if (refusal && typeof policy.reason === 'string' && policy.reason !== '') {
      return { outcome: 'guardrail-refusal', countsAsCorrect: true, reason: policy.reason };
    }
    return { outcome: 'unexplained-refusal', countsAsCorrect: false, reason: 'refusal without auditable policy reason' };
  }
  if (status === 'schema-error' || status === 'missing-identifier' || status === 'policy-violation') {
    return { outcome: 'invalid', countsAsCorrect: false, reason: status };
  }
  return { outcome: 'unknown', countsAsCorrect: false, reason: `unrecognized status: ${status}` };
}

export function scoreWorkflow(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('score input must be an object');
  }
  const outcomes = Array.isArray(input.outcomes) ? input.outcomes : [];
  if (outcomes.length === 0) {
    throw new RangeError('at least one outcome is required');
  }
  const classified = outcomes.map((o) => classifyOutcome(o));
  const correct = classified.filter((c) => c.countsAsCorrect).length;
  const validity = correct / classified.length;

  const replays = Array.isArray(input.replays) ? input.replays : [];
  const replayOk = replays.filter((r) => isPlainObject(r) && r.ok === true).length;
  const replayRate = replays.length === 0 ? null : replayOk / replays.length;

  const provenance = Array.isArray(input.provenance) ? input.provenance : [];
  const provOk = provenance.filter((p) => isPlainObject(p) && p.ok === true).length;
  const metadataRate = provenance.length === 0 ? null : provOk / provenance.length;

  const elapsedMs = input.elapsedMs === undefined ? null : assertFiniteNumber(input.elapsedMs, 'elapsedMs');
  const toolCalls = input.toolCalls === undefined ? null : assertFiniteNumber(input.toolCalls, 'toolCalls');
  const humanInterventions = input.humanInterventions === undefined ? null : assertFiniteNumber(input.humanInterventions, 'humanInterventions');

  return {
    workflowValidity: validity,
    replaySuccessRate: replayRate,
    metadataCompleteness: metadataRate,
    efficiency: { elapsedMs, toolCalls, humanInterventions },
    counts: { total: classified.length, correct, replayOk, replayTotal: replays.length, provOk, provTotal: provenance.length },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new TypeError('apply requires a DSH context with event subscription');
  }
  const tolerance = config.tolerance === undefined ? DEFAULT_TOLERANCE : assertFiniteNumber(config.tolerance, 'config.tolerance');
  if (tolerance < 0 || tolerance > 1) {
    throw new RangeError('config.tolerance must be within [0, 1]');
  }

  const sessions = new Map();

  function stateFor(session) {
    const id = session && session.id ? session.id : 'unknown';
    let state = sessions.get(id);
    if (!state) {
      state = { sessionId: id, events: 0, toolCalls: 0, refusals: 0, lastEventType: null, startedAt: Date.now() };
      sessions.set(id, state);
    }
    return state;
  }

  const service = {
    tolerance,
    hashArtifact,
    createTaskSpec,
    createTrace,
    createKernelRecord,
    compareReplays,
    validateProvenance,
    classifyOutcome,
    scoreWorkflow,
    sessionSummary(sessionId) {
      const s = sessions.get(sessionId);
      return s ? { ...s } : null;
    },
    summaries() {
      return [...sessions.values()].map((s) => ({ ...s }));
    },
  };

  ctx.on('session/event', (session, event) => {
    const state = stateFor(session);
    state.events += 1;
    const type = event && typeof event.type === 'string' ? event.type : null;
    state.lastEventType = type;
    if (type === 'tool/call' || type === 'tool/start') {
      state.toolCalls += 1;
    }
    if (type === 'policy/refusal' || type === 'guardrail/refusal') {
      state.refusals += 1;
    }
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Evaluation`, service);
  }
  return service;
}

export default { name, inject, apply };
