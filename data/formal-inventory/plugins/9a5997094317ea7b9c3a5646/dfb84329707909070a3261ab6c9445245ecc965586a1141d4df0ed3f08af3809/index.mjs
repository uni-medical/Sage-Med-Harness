// LOCKED: false
// LOCKED: false
/**
 * ToxMCP guardrailed orchestration extension (DSH role: orchestration).
 *
 * Pure extension of the host orchestration surface; it does NOT replace the
 * native agent-loop or AgentFactory. The host keeps ownership of turn
 * structure, model requests and tool dispatch; this plugin supplies the
 * policy-bearing control layer the paper describes and registers it through
 * the two surfaces the paper itself relies on:
 *
 *   1. `ctx.provide('toxmcpOrchestratorService', service)` — the four-stage
 *      lifecycle (identity normalization -> policy verification -> execution
 *      with hashed inputs -> audit bundling), the asynchronous job state
 *      machine, the claim-check store, deterministic downsampling and the
 *      Algorithm-1 cross-server workflow with stop-on-first-refusal.
 *   2. `ctx.tools.register(...)` — the model-callable `invoke` / `workflow`
 *      tools, so the model's decisions are dispatched by the real host and the
 *      guardrail decides whether a scientific kernel actually runs.
 *   3. `ctx.systemPrompt.section/context` — the fail-closed policy contract
 *      the model reads before composing calls.
 *
 * Scope limits: no network, no MCP transport, no external registry; identity
 * resolution uses the bundled deterministic seed table (paper case-study
 * chemicals) plus an optional injected resolver. No clinical or regulatory
 * validity is claimed.
 */
import { createHash, randomUUID } from 'node:crypto';

export const name = 'toxmcp-guardrailed-orchestrator';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'toxmcpOrchestrator';
const SERVICE_NAME = PREFIX + 'Service';
const INVOKE_TOOL = 'toxmcp_orchestrate_invoke';
const WORKFLOW_TOOL = 'toxmcp_orchestrate_workflow';

const DEFAULT_RATE_LIMIT = 60;
const DEFAULT_RATE_WINDOW_MS = 60_000;
const DEFAULT_JOB_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_DOWNSAMPLE_POINTS = 200;

const JOB_STATES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired'];
const TERMINAL_STATES = new Set(['succeeded', 'failed', 'cancelled', 'expired']);

/** Policy contract assembled into the system prompt (registry section). */
const GUARDRAIL_SECTION_TEXT = [
  'ToxMCP guardrailed orchestration: tool calls follow a four-stage guardrailed lifecycle',
  '(identity normalization -> policy verification -> execution with hashed inputs -> audit bundling).',
  'Refusals are fail-closed: an unconfirmed critical action, an applicability-domain denial, an invalid',
  'chemical identifier or an exhausted rate budget stops the call before the scientific kernel runs and must be',
  'reported to the user, never bypassed. Every decision, including a refusal, is appended to an audit bundle',
  'with SHA-256 input and output hashes; long-running kernels are handled as asynchronous jobs (submit -> poll by',
  'jobId -> result by resultId) and large payloads are returned as claim-check references.',
].join(' ');

/** Operational reminder materialized as durable model-visible context. */
const GUARDRAIL_CONTEXT_TEXT = [
  'ToxMCP orchestration rules (fail-closed guardrails).',
  `Call ${INVOKE_TOOL} with {tool, args, policy, rateBucket} to run one registered scientific kernel.`,
  `Call ${WORKFLOW_TOOL} with {steps:[{tool, args, policy, as}]} to run the cross-server order`,
  'identity -> hazard -> HTTK -> optional PBPK -> metric extraction -> evidence bundle; the workflow stops at the',
  'first guardrail refusal and reports stoppedAt with the machine-readable reason.',
  'A critical action (for example a PBPK simulation) requires explicit confirmation via policy: {confirmed: true};',
  'without it the call is refused before execution. An applicability-domain denial (policy: {applicabilityDomain:',
  '{allowed: false, reason}}) refuses the call before the kernel runs. Rate-limit and identity refusals are',
  'equally fail-closed. Report refusals with their reason (for example critical-action-confirmation or',
  'applicability-domain); do not retry around a guardrail, do not invent kernel outputs, and pass the returned',
  'audit SHA-256 hashes (inputsHash/outputHash) on to the user. Long-running kernels return a jobId; poll the job',
  'until it reaches a terminal state and fetch the payload by resultId. Large payloads come back as claim-check',
  'references; request a downsampled series for inspection instead of the full resolution output.',
].join(' ');

const CASRN_RE = /^\d{2,7}-\d{2}-\d$/;
const INCHIKEY_RE = /^[A-Z]{14}-[A-Z]{10}-[A-Z]$/;
const SMILES_CHARS_RE = /^[A-Za-z0-9@+\-\[\]()=#$:/.%\\*]+$/;

/**
 * Bundled deterministic identity seeds: the paper's two case-study chemicals.
 * They are a fixture, not a registry lookup; an injected `identityResolver`
 * (config.identityResolver) takes precedence when configured.
 */
const IDENTITY_SEEDS = new Map([
  ['casrn:2921-88-2', { dtxsid: 'DTXSID4020458', inchikey: 'RYYVLZVUVIJVGH-UHFFFAOYSA-N', name: 'chlorpyrifos' }],
  ['name:chlorpyrifos', { dtxsid: 'DTXSID4020458', inchikey: 'RYYVLZVUVIJVGH-UHFFFAOYSA-N', name: 'chlorpyrifos' }],
  ['casrn:103-90-2', { dtxsid: 'DTXSID2020006', inchikey: 'RZVAJINKPMORJF-UHFFFAOYSA-N', name: 'acetaminophen' }],
  ['name:acetaminophen', { dtxsid: 'DTXSID2020006', inchikey: 'RZVAJINKPMORJF-UHFFFAOYSA-N', name: 'acetaminophen' }],
  ['name:paracetamol', { dtxsid: 'DTXSID2020006', inchikey: 'RZVAJINKPMORJF-UHFFFAOYSA-N', name: 'acetaminophen' }],
]);

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asJsonValue(value) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(label + ' must be a non-empty string');
  }
  return value.trim();
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(label + ' must be a plain object');
  }
  return value;
}

/**
 * Classify a raw chemical query into a candidate identifier kind.
 * Pure function; no I/O.
 */
export function classifyChemicalQuery(query) {
  const q = assertNonEmptyString(query, 'query');
  if (INCHIKEY_RE.test(q)) return { kind: 'inchikey', value: q };
  if (CASRN_RE.test(q)) return { kind: 'casrn', value: q };
  if (/^DTXSID\d+$/i.test(q)) return { kind: 'dtxsid', value: q.toUpperCase() };
  if (q.includes('=') || q.includes('(') || q.includes('[') || q.includes('#')) {
    if (!SMILES_CHARS_RE.test(q)) {
      throw new TypeError('query looks like SMILES but contains unsupported characters');
    }
    return { kind: 'smiles', value: q };
  }
  if (/^[A-Za-z0-9 ,.\-']+$/.test(q)) return { kind: 'name', value: q };
  throw new TypeError('query is not a recognizable chemical identifier');
}

/**
 * Validate a CASRN check digit (identity normalization guardrail).
 * Pure function.
 */
export function isValidCasrn(casrn) {
  const q = assertNonEmptyString(casrn, 'casrn');
  if (!CASRN_RE.test(q)) return false;
  const digits = q.replace(/-/g, '');
  const check = Number(digits[digits.length - 1]);
  const body = digits.slice(0, -1).split('').reverse();
  let sum = 0;
  for (let i = 0; i < body.length; i += 1) sum += Number(body[i]) * (i + 1);
  return sum % 10 === check;
}

/**
 * Build a canonical identity record from a resolver result.
 * Fails closed when no canonical key is present.
 */
export function normalizeIdentity(query, resolverResult) {
  const classified = classifyChemicalQuery(query);
  const result = assertPlainObject(resolverResult, 'resolverResult');
  const dtxsid = typeof result.dtxsid === 'string' && result.dtxsid.trim() !== '' ? result.dtxsid.trim() : null;
  const inchikey = typeof result.inchikey === 'string' && result.inchikey.trim() !== '' ? result.inchikey.trim() : null;
  if (!dtxsid && !inchikey) {
    return {
      ok: false,
      stage: 'identity',
      refusal: 'no-canonical-identifier',
      reason: 'no-canonical-identifier',
      query: classified,
      resolutionPath: [classified.kind + ':' + classified.value],
    };
  }
  const resolutionPath = [classified.kind + ':' + classified.value];
  if (classified.kind === 'casrn' && !isValidCasrn(classified.value)) {
    return {
      ok: false,
      stage: 'identity',
      refusal: 'invalid-casrn-check-digit',
      reason: 'invalid-casrn-check-digit',
      detail: 'the CASRN check digit does not match the body digits',
      query: classified,
      resolutionPath,
    };
  }
  const canonical = {
    dtxsid,
    inchikey,
    name: typeof result.name === 'string' && result.name.trim() !== '' ? result.name.trim() : null,
  };
  if (canonical.dtxsid) resolutionPath.push('dtxsid:' + canonical.dtxsid);
  if (canonical.inchikey) resolutionPath.push('inchikey:' + canonical.inchikey);
  return {
    ok: true,
    stage: 'identity',
    query: classified,
    canonical,
    resolutionPath,
    canonicalKey: resolutionPath[resolutionPath.length - 1],
  };
}

/**
 * Resolve one raw query into a canonical identity before any kernel runs.
 * Fails closed: an unrecognizable query, a CASRN whose check digit does not
 * match, or an unresolvable name yields `ok: false` with a machine-readable
 * refusal instead of falling through to execution.
 *
 * Self-canonical identifier kinds (CASRN with a valid check digit, DTXSID,
 * InChIKey, SMILES) are their own canonical key; the seed table (or an
 * injected resolver) adds the cross-walked DTXSID/InChIKey when known.
 */
export async function resolveChemicalIdentity(query, resolver) {
  let classified;
  try {
    classified = classifyChemicalQuery(query);
  } catch (error) {
    return {
      ok: false,
      stage: 'identity',
      refusal: 'unrecognized-identifier',
      reason: 'unrecognized-identifier',
      detail: String(error?.message ?? error),
      query: null,
      resolutionPath: [],
    };
  }
  const resolutionPath = [classified.kind + ':' + classified.value];
  if (classified.kind === 'casrn' && !isValidCasrn(classified.value)) {
    return {
      ok: false,
      stage: 'identity',
      refusal: 'invalid-casrn-check-digit',
      reason: 'invalid-casrn-check-digit',
      detail: 'the CASRN check digit does not match the body digits',
      query: classified,
      resolutionPath,
    };
  }

  let provided = null;
  if (typeof resolver === 'function') {
    try {
      provided = await resolver(query, classified);
    } catch (error) {
      return {
        ok: false,
        stage: 'identity',
        refusal: 'identity-resolution-failed',
        reason: 'identity-resolution-failed',
        detail: String(error?.message ?? error),
        query: classified,
        resolutionPath,
      };
    }
  } else {
    provided = IDENTITY_SEEDS.get(classified.kind + ':' + classified.value) ?? null;
    if (!provided && classified.kind === 'name') {
      provided = IDENTITY_SEEDS.get('name:' + classified.value.toLowerCase()) ?? null;
    }
  }

  const canonical = {
    dtxsid: typeof provided?.dtxsid === 'string' && provided.dtxsid.trim() !== '' ? provided.dtxsid.trim() : null,
    inchikey: typeof provided?.inchikey === 'string' && provided.inchikey.trim() !== '' ? provided.inchikey.trim() : null,
    name: typeof provided?.name === 'string' && provided.name.trim() !== '' ? provided.name.trim() : null,
  };
  if (!canonical.dtxsid && !canonical.inchikey) {
    if (classified.kind === 'dtxsid') canonical.dtxsid = classified.value;
    else if (classified.kind === 'inchikey') canonical.inchikey = classified.value;
    else if (classified.kind === 'name') {
      return {
        ok: false,
        stage: 'identity',
        refusal: 'no-canonical-identifier',
        reason: 'no-canonical-identifier',
        query: classified,
        resolutionPath,
      };
    }
  }
  if (canonical.dtxsid) resolutionPath.push('dtxsid:' + canonical.dtxsid);
  if (canonical.inchikey) resolutionPath.push('inchikey:' + canonical.inchikey);
  return {
    ok: true,
    stage: 'identity',
    query: classified,
    canonical,
    resolutionPath,
    canonicalKey: resolutionPath[resolutionPath.length - 1],
  };
}

/**
 * Server-side policy verification (stage 2). Safe default: allow, then apply
 * the declared rules. Every rule that is violated makes the whole decision
 * fail closed and records a machine-readable refusal reason.
 */
export function evaluatePolicy(tool, policy = {}) {
  assertNonEmptyString(tool, 'tool');
  const declared = policy && typeof policy === 'object' ? policy : {};
  const decisions = [];

  if (declared.permitted === false) {
    decisions.push({ rule: 'role-based-access-control', allowed: false, reason: 'not-permitted-for-this-role' });
  } else {
    decisions.push({ rule: 'role-based-access-control', allowed: true });
  }

  const domain = declared.applicabilityDomain;
  if (domain && typeof domain === 'object' && domain.allowed === false) {
    decisions.push({
      rule: 'applicability-domain',
      allowed: false,
      reason: typeof domain.reason === 'string' && domain.reason !== '' ? domain.reason : 'outside-applicability-domain',
    });
  }

  if (declared.criticalAction === true) {
    const confirmed = declared.confirmed === true;
    decisions.push({
      rule: 'critical-action-confirmation',
      allowed: confirmed,
      reason: confirmed ? null : 'critical-action-requires-explicit-confirmation',
    });
  }

  const failed = decisions.find((decision) => decision.allowed === false);
  return {
    allowed: !failed,
    tool,
    decisions,
    refusal: failed ? failed.rule : null,
    reason: failed ? failed.reason : null,
  };
}

/**
 * Deterministic downsampling for interactive inspection. Keeps the endpoints
 * and uses an even integer stride so the same input always yields the same
 * output. Never returns more than `maxPoints` points.
 */
export function downsampleSeries(series, maxPoints) {
  if (!Array.isArray(series)) throw new TypeError('series must be an array');
  if (!Number.isInteger(maxPoints) || maxPoints < 2) {
    throw new TypeError('maxPoints must be an integer >= 2');
  }
  if (series.length <= maxPoints) return series.slice();
  const stride = Math.ceil((series.length - 1) / (maxPoints - 1));
  const out = [];
  for (let index = 0; index < series.length; index += stride) out.push(series[index]);
  const last = series[series.length - 1];
  if (out[out.length - 1] !== last) {
    if (out.length >= maxPoints) out.length = maxPoints - 1;
    out.push(last);
  }
  return out;
}

/**
 * Trapezoidal AUC over an ordered ({t,v}) series. Pure function.
 * A non-monotonic time axis is rejected instead of silently producing a
 * negative-area integral.
 */
export function trapezoidAuc(series) {
  if (!Array.isArray(series)) throw new TypeError('series must be an array');
  if (series.length < 2) throw new TypeError('series must contain at least two points');
  let auc = 0;
  for (let index = 1; index < series.length; index += 1) {
    const previous = series[index - 1];
    const current = series[index];
    const dt = Number(current.t) - Number(previous.t);
    if (!Number.isFinite(dt) || dt < 0) throw new TypeError('series must be ordered by non-decreasing t');
    auc += (dt * (Number(previous.v) + Number(current.v))) / 2;
  }
  return auc;
}

/** Peak metrics (Cmax/Tmax) over an ordered ({t,v}) series. Pure function. */
export function peakMetrics(series) {
  if (!Array.isArray(series) || series.length === 0) throw new TypeError('series must be a non-empty array');
  let peak = series[0];
  for (const point of series) if (Number(point.v) > Number(peak.v)) peak = point;
  return { cmax: Number(peak.v), tmax: Number(peak.t) };
}

/**
 * Scale a per-unit-dose steady-state concentration to a point-of-departure dose
 * (Algorithm 1 conservative proxy for chemicals without a dedicated PBPK model).
 * Rounds to 12 significant digits so binary floating-point artefacts
 * (16.08 * 0.001 = 0.016079999999999997) do not masquerade as result
 * differences; the rounding is far below any toxicological tolerance.
 */
export function scaleCssToPod(cssPerUnitDose, podDose) {
  const css = Number(cssPerUnitDose);
  const pod = Number(podDose);
  if (!Number.isFinite(css) || css < 0) throw new TypeError('cssPerUnitDose must be a non-negative finite number');
  if (!Number.isFinite(pod) || pod < 0) throw new TypeError('podDose must be a non-negative finite number');
  const product = css * pod;
  if (product === 0) return 0;
  return Number(product.toPrecision(12));
}

/**
 * Build the guardrailed orchestrator service.
 *
 * All scientific kernels are supplied by the caller through `registerKernel`;
 * this service never fabricates kernel output.
 */
export function createOrchestrator(config = {}) {
  const settings = {
    rateLimit: Number.isInteger(config.rateLimit) && config.rateLimit > 0 ? config.rateLimit : DEFAULT_RATE_LIMIT,
    rateWindowMs:
      Number.isInteger(config.rateWindowMs) && config.rateWindowMs > 0 ? config.rateWindowMs : DEFAULT_RATE_WINDOW_MS,
    jobTimeoutMs:
      Number.isFinite(Number(config.jobTimeoutMs)) && Number(config.jobTimeoutMs) > 0
        ? Number(config.jobTimeoutMs)
        : DEFAULT_JOB_TIMEOUT_MS,
    maxDownsamplePoints:
      Number.isInteger(config.maxDownsamplePoints) && config.maxDownsamplePoints >= 2
        ? config.maxDownsamplePoints
        : DEFAULT_MAX_DOWNSAMPLE_POINTS,
    identityResolver: typeof config.identityResolver === 'function' ? config.identityResolver : null,
    now: typeof config.now === 'function' ? config.now : Date.now,
  };

  const clock = settings.now;
  const kernels = new Map();
  const jobs = new Map();
  const results = new Map();
  const claims = new Map();
  const audit = [];
  const rate = new Map();

  function appendAudit(stage, payload) {
    const record = {
      bundleId: randomUUID(),
      recordedAt: new Date(clock()).toISOString(),
      stage,
      tool: payload.tool,
      kernelVersion: payload.kernelVersion ?? null,
      inputsHash: sha256(stableStringify(payload.inputs ?? null)),
      outputHash: payload.output === undefined ? null : sha256(stableStringify(payload.output)),
      identity: payload.identity ?? null,
      policy: payload.policy ?? null,
      refusal: payload.refusal ?? null,
      reason: payload.reason ?? null,
      jobId: payload.jobId ?? null,
    };
    record.bundleHash = sha256(stableStringify(record));
    audit.push(record);
    return record;
  }

  function resolveKernel(toolName) {
    const tool = assertNonEmptyString(toolName, 'tool');
    const kernel = kernels.get(tool);
    if (!kernel) return { ok: false, tool, kernel: null };
    return { ok: true, tool, kernel };
  }

  function checkRate(bucket) {
    const key = typeof bucket === 'string' && bucket !== '' ? bucket : 'default';
    const now = clock();
    const window = rate.get(key);
    if (!window || now - window.startedAt >= settings.rateWindowMs) {
      rate.set(key, { startedAt: now, used: 1 });
      return { allowed: true, bucket: key, used: 1, retryAfterMs: 0 };
    }
    if (window.used >= settings.rateLimit) {
      return { allowed: false, bucket: key, used: window.used, retryAfterMs: settings.rateWindowMs - (now - window.startedAt) };
    }
    window.used += 1;
    return { allowed: true, bucket: key, used: window.used, retryAfterMs: 0 };
  }

  /**
   * The four-stage lifecycle for one tool invocation.
   * Stage 1 (identity) and stage 2 (policy: rate, applicability domain,
   * critical-action confirmation) gate stage 3 (execution); stage 4 always
   * appends an audit bundle, including for refusals.
   */
  async function invoke(toolName, args = {}, options = {}) {
    const opts = isPlainObject(options) ? options : {};
    const inputArgs = isPlainObject(args) ? args : {};
    const policy = isPlainObject(opts.policy) ? opts.policy : {};

    const resolvedKernel = resolveKernel(toolName);
    if (!resolvedKernel.ok) {
      const bundle = appendAudit('policy', {
        tool: resolvedKernel.tool,
        inputs: inputArgs,
        refusal: 'unknown-tool',
        reason: 'tool-not-registered-in-orchestrator',
      });
      return {
        ok: false,
        stage: 'policy',
        refusal: 'unknown-tool',
        reason: 'tool-not-registered-in-orchestrator',
        bundle,
      };
    }
    const { tool, kernel } = resolvedKernel;

    // ---- stage 1: identity normalization (no canonical identity -> no execution) ----
    let identity = null;
    if (typeof inputArgs.query === 'string') {
      identity = await resolveChemicalIdentity(inputArgs.query, settings.identityResolver);
      if (!identity.ok) {
        const bundle = appendAudit('identity', {
          tool,
          kernelVersion: kernel.version,
          inputs: inputArgs,
          identity,
          refusal: identity.refusal,
          reason: identity.reason,
        });
        return {
          ok: false,
          stage: 'identity',
          refusal: identity.refusal,
          reason: identity.reason,
          identity,
          bundle,
        };
      }
    }

    // ---- stage 2a: rate budget (per declared bucket) ----
    const bucket = checkRate(opts.rateBucket);
    if (!bucket.allowed) {
      const policyDecision = {
        allowed: false,
        refusal: 'rate-limited',
        reason: 'rate-budget-exhausted',
        bucket: bucket.bucket,
        limit: settings.rateLimit,
        windowMs: settings.rateWindowMs,
      };
      const bundle = appendAudit('policy', {
        tool,
        kernelVersion: kernel.version,
        inputs: inputArgs,
        identity,
        policy: policyDecision,
        refusal: 'rate-limited',
        reason: 'rate-budget-exhausted',
      });
      return {
        ok: false,
        stage: 'policy',
        refusal: 'rate-limited',
        reason: 'rate-budget-exhausted',
        retryAfterMs: bucket.retryAfterMs,
        identity,
        bundle,
      };
    }

    // ---- stage 2b: applicability domain / critical-action confirmation ----
    const domain = policy.applicabilityDomain;
    const evaluated = evaluatePolicy(tool, {
      ...policy,
      criticalAction: kernel.critical === true,
    });
    const decision = {
      ...evaluated,
      rateBucket: bucket.bucket,
      rateUsed: bucket.used,
      rateLimit: settings.rateLimit,
    };
    if (!evaluated.allowed) {
      if (domain && typeof domain === 'object' && domain.allowed === false) {
        decision.applicabilityDomain = {
          allowed: false,
          reason: typeof domain.reason === 'string' ? domain.reason : 'outside-applicability-domain',
        };
      }
      const bundle = appendAudit('policy', {
        tool,
        kernelVersion: kernel.version,
        inputs: inputArgs,
        identity,
        policy: decision,
        refusal: evaluated.refusal,
        reason: evaluated.reason,
      });
      return {
        ok: false,
        stage: 'policy',
        refusal: evaluated.refusal,
        reason: evaluated.reason,
        decisions: evaluated.decisions,
        identity,
        bundle,
      };
    }

    // ---- stage 3: execution with explicitly logged inputs ----
    let output;
    let error = null;
    try {
      output = await kernel.run(inputArgs, { tool, bundleInputs: inputArgs });
    } catch (thrown) {
      error = String(thrown?.message ?? thrown);
    }

    // ---- stage 4: audit bundling ----
    const bundle = appendAudit(error ? 'execution' : 'executed', {
      tool,
      kernelVersion: kernel.version,
      inputs: inputArgs,
      identity,
      policy: decision,
      output: error ? undefined : output,
      refusal: error ? 'kernel-error' : null,
      reason: error,
    });
    if (error) {
      return { ok: false, stage: 'execution', refusal: 'kernel-error', reason: error, identity, bundle };
    }
    return {
      ok: true,
      stage: 'executed',
      tool,
      output,
      decisions: evaluated.decisions,
      identity,
      bundle,
    };
  }

  function submitJob(toolName, args = {}, options = {}) {
    const tool = assertNonEmptyString(toolName, 'tool');
    if (!kernels.has(tool)) throw new Error('unknown tool: ' + tool);
    const jobId = 'job-' + randomUUID();
    const job = {
      jobId,
      tool,
      args: isPlainObject(args) ? args : {},
      options: isPlainObject(options) ? options : {},
      state: 'queued',
      createdAt: clock(),
      startedAt: null,
      settledAt: null,
      resultId: null,
      error: null,
      refusal: null,
      timeoutAt: clock() + settings.jobTimeoutMs,
    };
    jobs.set(jobId, job);
    return { jobId, state: job.state, tool, jobTimeoutMs: settings.jobTimeoutMs };
  }

  async function pollJob(jobId) {
    const job = jobs.get(assertNonEmptyString(jobId, 'jobId'));
    if (!job) throw new Error('unknown job: ' + jobId);
    if (TERMINAL_STATES.has(job.state)) return jobSnapshot(job);
    if (clock() > job.timeoutAt) {
      job.state = 'expired';
      job.settledAt = clock();
      job.error = 'job-timeout';
      job.failure = { stage: 'queue', refusal: 'job-timeout', reason: 'job-exceeded-declared-timeout', timeoutMs: settings.jobTimeoutMs };
      return jobSnapshot(job);
    }
    // A poll advances the declared state machine: queued -> running -> settled.
    const result = await invoke(job.tool, job.args, job.options);
    job.startedAt = job.startedAt ?? clock();
    if (result.ok) {
      const resultId = 'result-' + job.jobId;
      results.set(resultId, {
        resultId,
        tool: job.tool,
        output: result.output,
        bundle: result.bundle,
        identity: result.identity,
      });
      job.state = 'succeeded';
      job.resultId = resultId;
    } else {
      job.state = 'failed';
      job.refusal = result.refusal;
      job.error = result.refusal ?? 'execution-failed';
      job.failure = {
        stage: result.stage ?? null,
        refusal: result.refusal ?? null,
        reason: result.reason ?? null,
        bundleId: result.bundle?.bundleId ?? null,
      };
    }
    job.settledAt = clock();
    return jobSnapshot(job);
  }

  async function cancelJob(jobId) {
    const job = jobs.get(assertNonEmptyString(jobId, 'jobId'));
    if (!job) throw new Error('unknown job: ' + jobId);
    if (TERMINAL_STATES.has(job.state)) return jobSnapshot(job);
    job.state = 'cancelled';
    job.settledAt = clock();
    job.error = 'cancelled-before-execution';
    job.failure = { stage: 'queue', refusal: 'cancelled', reason: 'cancelled-before-execution' };
    return jobSnapshot(job);
  }

  function jobSnapshot(job) {
    return {
      jobId: job.jobId,
      tool: job.tool,
      state: job.state,
      resultId: job.resultId,
      error: job.error,
      failure: job.failure,
      refusal: job.refusal,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      settledAt: job.settledAt,
      timeoutAt: job.timeoutAt,
      jobTimeoutMs: settings.jobTimeoutMs,
    };
  }

  function getResult(resultId) {
    const id = assertNonEmptyString(resultId, 'resultId');
    const stored = results.get(id);
    if (stored) return stored;
    const claim = claims.get(id);
    if (claim) return claim;
    throw new Error('unknown resultId: ' + id);
  }

  /**
   * Claim-check store: keep the payload server-side and hand back a reference
   * (resultId + SHA-256 payload hash) instead of inlining large output.
   */
  function storeClaim(payload, meta = {}) {
    const resultId = 'claim-' + randomUUID();
    const payloadHash = sha256(stableStringify(payload ?? null));
    const record = {
      resultId,
      payloadHash,
      kind: isPlainObject(meta) && typeof meta.kind === 'string' ? meta.kind : 'opaque',
      meta: isPlainObject(meta) ? meta : {},
      payload: payload ?? null,
    };
    claims.set(resultId, record);
    return { resultId, payloadHash, kind: record.kind, meta: record.meta };
  }

  function shapeSeries(series, maxPoints) {
    const limit =
      Number.isInteger(maxPoints) && maxPoints >= 2 ? Math.min(maxPoints, settings.maxDownsamplePoints) : settings.maxDownsamplePoints;
    return downsampleSeries(series, limit);
  }

  /**
   * Algorithm-1 cross-server orchestration. Steps run strictly in the declared
   * order and the first failed guardrail stops the workflow: no later kernel
   * executes and the refusal is returned machine-readably.
   */
  async function runWorkflow(steps, options = {}) {
    if (!Array.isArray(steps) || steps.length === 0) throw new TypeError('steps must be a non-empty array');
    const workflowOptions = isPlainObject(options) ? options : {};
    const outputs = {};
    const trace = [];
    for (let index = 0; index < steps.length; index += 1) {
      const step = assertPlainObject(steps[index], 'step');
      const stepName = assertNonEmptyString(step.tool, 'step.tool');
      const alias = typeof step.as === 'string' && step.as !== '' ? step.as : stepName;
      const stepPolicy = isPlainObject(step.policy) ? step.policy : {};
      // Algorithm 1 feeds earlier results into later servers: a step may
      // declare `args` as a function of the outputs accumulated so far.
      let stepArgs = {};
      if (typeof step.args === 'function') {
        const mapped = await step.args({ ...outputs });
        stepArgs = isPlainObject(mapped) ? mapped : {};
      } else if (isPlainObject(step.args)) {
        stepArgs = step.args;
      }
      const result = await invoke(stepName, stepArgs, {
        rateBucket: workflowOptions.rateBucket,
        policy: stepPolicy,
      });
      trace.push({
        index,
        tool: stepName,
        as: alias,
        ok: result.ok === true,
        stage: result.stage ?? null,
        refusal: result.refusal ?? null,
        reason: result.reason ?? null,
        inputsHash: result.bundle?.inputsHash ?? null,
        outputHash: result.bundle?.outputHash ?? null,
        bundleHash: result.bundle?.bundleHash ?? null,
        bundleId: result.bundle?.bundleId ?? null,
      });
      if (!result.ok) {
        return {
          ok: false,
          stage: result.stage ?? null,
          stoppedAt: alias,
          stoppedAtIndex: index,
          stoppedAtTool: stepName,
          refusal: result.refusal ?? null,
          reason: result.reason ?? null,
          outputs,
          trace,
        };
      }
      outputs[alias] = result.output;
    }
    return {
      ok: true,
      outputs,
      trace,
      audit: { stepBundleIds: trace.map((entry) => entry.bundleId) },
    };
  }

  function listAuditBundles() {
    return audit.slice();
  }

  return {
    name: SERVICE_NAME,
    config: settings,
    registerKernel(toolName, definition = {}) {
      const tool = assertNonEmptyString(toolName, 'tool');
      const spec = assertPlainObject(definition, 'kernel definition');
      if (typeof spec.run !== 'function') throw new TypeError('kernel ' + tool + ' requires a run function');
      const kernel = {
        tool,
        version: typeof spec.version === 'string' && spec.version !== '' ? spec.version : 'unversioned',
        critical: spec.critical === true,
        run: spec.run,
      };
      kernels.set(tool, kernel);
      return { tool, version: kernel.version, critical: kernel.critical };
    },
    listKernels() {
      return [...kernels.values()].map((kernel) => ({ tool: kernel.tool, version: kernel.version, critical: kernel.critical }));
    },
    invoke,
    submitJob,
    pollJob,
    cancelJob,
    getResult,
    storeClaim,
    shapeSeries,
    runWorkflow,
    listAuditBundles,
    downsampleSeries,
    scaleCssToPod,
  };
}

/** JSON Schema for the model-callable single-invocation tool. */
export function orchestrateInvokeToolParameters() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      tool: { type: 'string', description: 'Registered scientific kernel to invoke (for example run_simulation).' },
      args: {
        type: 'object',
        properties: {},
        additionalProperties: true,
        description: 'Kernel arguments. A `query` field is identity-normalized before any kernel runs.',
      },
      policy: {
        type: 'object',
        properties: {},
        additionalProperties: true,
        description:
          'Policy overrides: {applicabilityDomain:{allowed,reason}} for an applicability-domain gate, {confirmed:true} to confirm a critical action.',
      },
      rateBucket: { type: 'string', description: 'Optional rate-limit bucket key.' },
    },
    required: ['tool'],
  };
}

/** JSON Schema for the model-callable Algorithm-1 workflow tool. */
export function orchestrateWorkflowToolParameters() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      steps: {
        type: 'array',
        description:
          'Ordered steps (identity -> hazard -> HTTK -> optional PBPK -> metric extraction -> evidence bundle). Execution stops at the first guardrail refusal.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tool: { type: 'string', description: 'Registered scientific kernel for this step.' },
            args: { type: 'object', properties: {}, additionalProperties: true, description: 'Kernel arguments.' },
            policy: {
              type: 'object',
              properties: {},
              additionalProperties: true,
              description: 'Per-step policy, including applicabilityDomain and confirmed.',
            },
            as: { type: 'string', description: 'Output alias for this step.' },
          },
          required: ['tool'],
        },
      },
      rateBucket: { type: 'string', description: 'Optional rate-limit bucket key for the whole workflow.' },
    },
    required: ['steps'],
  };
}

function summarizeInvocation(result) {
  const summary = {
    ok: result.ok === true,
    stage: result.stage ?? null,
    refusal: result.refusal ?? null,
    reason: result.reason ?? null,
    retryAfterMs: typeof result.retryAfterMs === 'number' ? result.retryAfterMs : null,
    identity: result.identity
      ? {
          ok: result.identity.ok === true,
          query: result.identity.query ?? null,
          canonical: result.identity.canonical ?? null,
          resolutionPath: result.identity.resolutionPath ?? [],
        }
      : null,
    audit: result.bundle
      ? {
          bundleId: result.bundle.bundleId,
          stage: result.bundle.stage,
          kernelVersion: result.bundle.kernelVersion,
          inputsHash: result.bundle.inputsHash,
          outputHash: result.bundle.outputHash,
          bundleHash: result.bundle.bundleHash,
        }
      : null,
  };
  if (result.ok === true) summary.output = result.output ?? null;
  return asJsonValue(summary);
}

function summarizeWorkflow(result) {
  const summary = {
    ok: result.ok === true,
    stage: result.stage ?? null,
    stoppedAt: result.stoppedAt ?? null,
    stoppedAtTool: result.stoppedAtTool ?? null,
    refusal: result.refusal ?? null,
    reason: result.reason ?? null,
    trace: (result.trace ?? []).map((entry) => ({
      index: entry.index,
      tool: entry.tool,
      as: entry.as,
      ok: entry.ok,
      stage: entry.stage,
      refusal: entry.refusal,
      reason: entry.reason,
      inputsHash: entry.inputsHash,
      outputHash: entry.outputHash,
      bundleHash: entry.bundleHash,
    })),
    outputs: result.outputs ?? {},
  };
  return asJsonValue(summary);
}

/**
 * The two model-callable tools. Both route into the same installed service, so
 * the guardrail decisions observed by the model are the ones that actually
 * gated kernel execution.
 */
export function createOrchestratorTools(service) {
  if (!service || typeof service.invoke !== 'function' || typeof service.runWorkflow !== 'function') {
    throw new TypeError('createOrchestratorTools requires the orchestrator service');
  }
  return [
    {
      name: INVOKE_TOOL,
      description:
        'Invoke one registered computational-toxicology kernel through the guardrailed orchestrator. The call is '
        + 'identity-normalized, policy-verified (applicability domain, critical-action confirmation, rate budget) and '
        + 'executed with hashed inputs; the audit bundle (SHA-256 inputsHash/outputHash, kernel version) is returned. '
        + 'A guardrail refusal returns ok:false with a machine-readable refusal reason and no kernel output. '
        + 'Deterministic host-side execution; this tool makes no model call.',
      parameters: orchestrateInvokeToolParameters(),
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args) {
        const input = isPlainObject(args) ? args : {};
        if (typeof input.tool !== 'string' || input.tool.trim() === '') {
          throw new Error(INVOKE_TOOL + ': tool must be a non-empty string');
        }
        const result = await service.invoke(input.tool.trim(), isPlainObject(input.args) ? input.args : {}, {
          policy: isPlainObject(input.policy) ? input.policy : undefined,
          rateBucket: typeof input.rateBucket === 'string' && input.rateBucket !== '' ? input.rateBucket : INVOKE_TOOL,
        });
        return summarizeInvocation(result);
      },
    },
    {
      name: WORKFLOW_TOOL,
      description:
        'Run a cross-server toxicology workflow in the Algorithm-1 order through the guardrailed orchestrator. Steps '
        + 'execute strictly in the given order, each gated by identity normalization and policy verification, and the '
        + 'workflow stops at the first guardrail refusal (no later kernel executes). Returns per-alias outputs, the '
        + 'executed/refused trace with SHA-256 audit hashes, and stoppedAt with the machine-readable refusal reason. '
        + 'Deterministic host-side execution; this tool makes no model call.',
      parameters: orchestrateWorkflowToolParameters(),
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args) {
        const input = isPlainObject(args) ? args : {};
        if (!Array.isArray(input.steps) || input.steps.length === 0) {
          throw new Error(WORKFLOW_TOOL + ': steps must be a non-empty array');
        }
        const result = await service.runWorkflow(input.steps, {
          rateBucket: typeof input.rateBucket === 'string' && input.rateBucket !== '' ? input.rateBucket : WORKFLOW_TOOL,
        });
        return summarizeWorkflow(result);
      },
    },
  ];
}

/**
 * Install the orchestration extension: the lifecycle service, the guardrail
 * prompt surfaces and the model-callable tools. The native agent-loop and
 * AgentFactory stay in place; this plugin never calls ctx.agents.setFactory.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const service = createOrchestrator(config);
  const disposers = [];

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    // Registry section: the fail-closed policy contract of the lifecycle.
    ctx.systemPrompt.section({
      name: PREFIX + '-guardrails',
      order: 40,
      text: GUARDRAIL_SECTION_TEXT,
    });
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    // Durable model-visible rule sheet so the operating contract reaches the
    // actual request context of every turn, not only the system prompt.
    ctx.systemPrompt.context({
      name: PREFIX + '-policy',
      order: 40,
      required: true,
      text: GUARDRAIL_CONTEXT_TEXT,
    });
  }

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    for (const definition of createOrchestratorTools(service)) {
      disposers.push(ctx.tools.register(definition));
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          if (typeof dispose === 'function') dispose();
        } catch {
          // best-effort unregistration
        }
      }
    });
  }

  return service;
}

export default { name, inject, apply, createOrchestrator };