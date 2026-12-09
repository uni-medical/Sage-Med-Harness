// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'medrsi-experience-ledger';
export const inject = ['systemPrompt'];

const PREFIX = 'medrsi-experience-ledger';
const SERVICE = `${PREFIX}-ledger`;
const MAX_TEXT_CHARS = 6000;

// One ledger per host root. cordis gives each plugin its own context proxy, but every
// context shares ctx.root. Re-applying the plugin after the profile already mounted it
// (for example a host self-check) must reuse that ledger instead of registering a second
// systemPrompt context with the same name, which the prompt registry rejects.
const hostLedgers = new WeakMap();

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

// Deterministic JSON canonicalization: sorted keys, no undefined, stable arrays.
export function canonicalize(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number in canonicalize');
    return JSON.stringify(value);
  }
  if (t === 'string' || t === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalize(v === undefined ? null : v)).join(',') + ']';
  }
  if (t === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
  }
  throw new TypeError(`unsupported type in canonicalize: ${t}`);
}

export function contentHash(value) {
  return createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
}

// Normalize one execution record (tau_i).
export function normalizeExecutionRecord(input) {
  if (!isPlainObject(input)) throw new TypeError('execution record must be an object');
  assertString(input.caseId, 'caseId');
  const toolCalls = Array.isArray(input.toolCalls) ? input.toolCalls : [];
  const calls = toolCalls.map((c, i) => {
    if (!isPlainObject(c)) throw new TypeError(`toolCalls[${i}] must be an object`);
    assertString(c.tool, `toolCalls[${i}].tool`);
    assertString(c.version, `toolCalls[${i}].version`);
    const args = c.args === undefined ? null : c.args;
    return { tool: c.tool, version: c.version, args };
  });
  const measurements = Array.isArray(input.measurements) ? input.measurements : [];
  const meas = measurements.map((m, i) => {
    if (!isPlainObject(m)) throw new TypeError(`measurements[${i}] must be an object`);
    assertString(m.name, `measurements[${i}].name`);
    assertFiniteNumber(m.value, `measurements[${i}].value`);
    const unit = typeof m.unit === 'string' ? m.unit : null;
    return { name: m.name, value: m.value, unit };
  });
  const evidence = Array.isArray(input.evidenceSummaries)
    ? input.evidenceSummaries.filter((e) => typeof e === 'string')
    : [];
  const prediction = input.prediction === undefined ? null : input.prediction;
  const record = {
    caseId: input.caseId,
    toolCalls: calls,
    measurements: meas,
    evidenceSummaries: evidence,
    prediction,
  };
  return { ...record, recordHash: contentHash(record) };
}

// Freeze a candidate artifact into an immutable package.
export function freezeArtifact(input) {
  if (!isPlainObject(input)) throw new TypeError('artifact must be an object');
  assertString(input.candidateId, 'candidateId');
  assertString(input.code, 'code');
  assertString(input.callingDescription, 'callingDescription');
  const weightsRef = input.weightsRef === undefined ? null : input.weightsRef;
  if (weightsRef !== null) assertString(weightsRef, 'weightsRef');
  const inputSchema = input.inputSchema === undefined ? null : input.inputSchema;
  const outputSchema = input.outputSchema === undefined ? null : input.outputSchema;
  const dependencies = Array.isArray(input.dependencies)
    ? input.dependencies.map((d, i) => {
        if (!isPlainObject(d)) throw new TypeError(`dependencies[${i}] must be an object`);
        assertString(d.name, `dependencies[${i}].name`);
        assertString(d.version, `dependencies[${i}].version`);
        return { name: d.name, version: d.version };
      })
    : [];
  const developmentRecord = input.developmentRecord === undefined ? null : input.developmentRecord;
  const body = {
    candidateId: input.candidateId,
    code: input.code,
    weightsRef,
    inputSchema,
    outputSchema,
    callingDescription: input.callingDescription,
    dependencies,
    developmentRecord,
  };
  const versionHash = contentHash(body);
  return Object.freeze({ ...body, versionHash });
}

// Registration decision from trial cohorts.
export function evaluateRegistration(trials, options = {}) {
  if (!Array.isArray(trials)) throw new TypeError('trials must be an array');
  const delta = options.delta === undefined ? 0.005 : options.delta;
  assertFiniteNumber(delta, 'delta');
  const requiredCohorts = options.requiredCohorts === undefined ? 3 : options.requiredCohorts;
  if (!Number.isInteger(requiredCohorts) || requiredCohorts < 1) {
    throw new TypeError('requiredCohorts must be a positive integer');
  }
  const parsed = trials.map((t, i) => {
    if (!isPlainObject(t)) throw new TypeError(`trials[${i}] must be an object`);
    assertFiniteNumber(t.deltaP, `trials[${i}].deltaP`);
    assertFiniteNumber(t.deltaC, `trials[${i}].deltaC`);
    return { deltaP: t.deltaP, deltaC: t.deltaC };
  });
  if (parsed.length < requiredCohorts) {
    return { decision: 'pending', meanDeltaP: null, meanDeltaC: null, cohorts: parsed.length };
  }
  const used = parsed.slice(0, requiredCohorts);
  const meanDeltaP = used.reduce((s, t) => s + t.deltaP, 0) / used.length;
  const meanDeltaC = used.reduce((s, t) => s + t.deltaC, 0) / used.length;
  const decision = meanDeltaP > delta && meanDeltaC <= 0 ? 'register' : 'discard';
  return { decision, meanDeltaP, meanDeltaC, cohorts: used.length };
}

// Ledger: versioned experience + artifact store.
export function createLedger() {
  const rounds = [];
  const artifacts = new Map();
  const registry = [];
  const archive = [];

  function addRound(input) {
    if (!isPlainObject(input)) throw new TypeError('round must be an object');
    if (!Number.isInteger(input.round) || input.round < 0) {
      throw new TypeError('round must be a non-negative integer');
    }
    const records = Array.isArray(input.records) ? input.records.map(normalizeExecutionRecord) : [];
    const entry = { round: input.round, records };
    rounds.push(entry);
    return entry;
  }

  function addArtifact(input) {
    const frozen = freezeArtifact(input);
    if (artifacts.has(frozen.versionHash)) {
      throw new Error(`artifact already frozen: ${frozen.versionHash}`);
    }
    artifacts.set(frozen.versionHash, frozen);
    return frozen;
  }

  function recordTrial(versionHash, trial) {
    if (!artifacts.has(versionHash)) throw new Error(`unknown artifact: ${versionHash}`);
    if (!isPlainObject(trial)) throw new TypeError('trial must be an object');
    assertFiniteNumber(trial.deltaP, 'trial.deltaP');
    assertFiniteNumber(trial.deltaC, 'trial.deltaC');
    const art = artifacts.get(versionHash);
    const trials = Array.isArray(art.trials) ? art.trials.slice() : [];
    trials.push({ deltaP: trial.deltaP, deltaC: trial.deltaC });
    const updated = Object.freeze({ ...art, trials });
    artifacts.set(versionHash, updated);
    return updated;
  }

  function decide(versionHash, options = {}) {
    if (!artifacts.has(versionHash)) throw new Error(`unknown artifact: ${versionHash}`);
    const art = artifacts.get(versionHash);
    const result = evaluateRegistration(art.trials || [], options);
    if (result.decision === 'register') {
      const prev = registry.length > 0 ? registry[registry.length - 1].versionHash : null;
      registry.push({ versionHash, predecessor: prev, meanDeltaP: result.meanDeltaP, meanDeltaC: result.meanDeltaC });
    } else if (result.decision === 'discard') {
      archive.push({ versionHash, meanDeltaP: result.meanDeltaP, meanDeltaC: result.meanDeltaC });
    }
    return result;
  }

  function snapshot() {
    return {
      rounds: rounds.map((r) => ({ round: r.round, count: r.records.length })),
      artifacts: artifacts.size,
      registry: registry.map((r) => ({ versionHash: r.versionHash, predecessor: r.predecessor })),
      archived: archive.length,
    };
  }

  function renderText() {
    const lines = [];
    lines.push(`rounds recorded: ${rounds.length}`);
    for (const r of rounds.slice(-3)) {
      lines.push(`  round ${r.round}: ${r.records.length} execution records`);
    }
    lines.push(`frozen artifacts: ${artifacts.size}`);
    lines.push(`stable registry entries: ${registry.length}`);
    for (const e of registry.slice(-3)) {
      lines.push(`  ${e.versionHash.slice(0, 12)} (predecessor ${e.predecessor ? e.predecessor.slice(0, 12) : 'none'})`);
    }
    lines.push(`archived rejected candidates: ${archive.length}`);
    let text = lines.join('\n');
    if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS);
    return text;
  }

  return { addRound, addArtifact, recordTrial, decide, snapshot, renderText };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('contextMemory plugin requires ctx.systemPrompt.context');
  }
  // Cordis forks a context per plugin; every fork shares ctx.root. Keying the mounted
  // ledger by the host root makes apply() idempotent for that host while keeping
  // different hosts/sessions isolated from each other.
  const host = ctx.root && typeof ctx.root === 'object' ? ctx.root : ctx;
  const mounted = hostLedgers.get(host);
  if (mounted) return mounted;

  const ledger = createLedger();
  const order = Number.isInteger(config.order) ? config.order : 40;
  ctx.systemPrompt.context({
    name: SERVICE,
    order,
    text: () => ledger.renderText(),
  });
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE, ledger);
  }
  hostLedgers.set(host, ledger);
  return ledger;
}