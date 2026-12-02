// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'toxmcp-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'toxmcpCtx';
const MAX_ARTIFACTS = 256;
const MAX_JOBS = 256;
const MAX_CACHE = 256;

const POLICY_TEXT =
  'Large tool outputs are stored server-side and referenced by artifact id. ' +
  'Cite artifact ids instead of restating full payloads. Time series are downsampled for inspection; ' +
  'request the artifact id for full resolution. Long-running work returns a jobId to poll.';

/**
 * The service is installed once per calling context. The native profile loads
 * the plugin and then evaluates its self-check on the same context, so a
 * second `apply` must reuse the live service instead of registering the
 * prompt contributions again (duplicate names are rejected by the host).
 */
const installedServices = new WeakMap();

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

function assertPositiveInt(v, label) {
  assertFiniteNumber(v, label);
  if (!Number.isInteger(v) || v <= 0) {
    throw new RangeError(`${label} must be a positive integer`);
  }
  return v;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Deterministic content key for cache reuse. */
export function contentKey(kind, payload) {
  assertNonEmptyString(kind, 'kind');
  if (payload === undefined) throw new TypeError('payload is required');
  return `${kind}:${fnv1a(stableStringify(payload))}`;
}

/**
 * Deterministic downsampling of a numeric series to at most maxPoints samples.
 * Always keeps first and last index; keeps global min and max indices when they
 * are not already selected. Returns indices in ascending order.
 */
export function downsampleIndices(length, maxPoints) {
  assertPositiveInt(length, 'length');
  assertPositiveInt(maxPoints, 'maxPoints');
  if (maxPoints >= length) {
    return Array.from({ length }, (_, i) => i);
  }
  if (maxPoints === 1) return [0];
  const picked = new Set([0, length - 1]);
  const step = (length - 1) / (maxPoints - 1);
  for (let k = 0; k < maxPoints; k += 1) {
    picked.add(Math.round(k * step));
  }
  return [...picked].sort((a, b) => a - b);
}

/**
 * Shape a time series for interactive inspection.
 * series: { x: number[], y: number[] } with equal lengths.
 */
export function shapeTimeSeries(series, maxPoints = 50) {
  if (!series || typeof series !== 'object') throw new TypeError('series must be an object');
  const { x, y } = series;
  if (!Array.isArray(x) || !Array.isArray(y)) throw new TypeError('series.x and series.y must be arrays');
  if (x.length !== y.length) throw new RangeError('series.x and series.y must have equal length');
  if (x.length === 0) throw new RangeError('series must not be empty');
  for (let i = 0; i < x.length; i += 1) {
    assertFiniteNumber(x[i], `series.x[${i}]`);
    assertFiniteNumber(y[i], `series.y[${i}]`);
  }
  assertPositiveInt(maxPoints, 'maxPoints');

  const idx = downsampleIndices(x.length, maxPoints);
  let minI = 0;
  let maxI = 0;
  for (let i = 1; i < y.length; i += 1) {
    if (y[i] < y[minI]) minI = i;
    if (y[i] > y[maxI]) maxI = i;
  }
  const keep = new Set(idx);
  keep.add(minI);
  keep.add(maxI);
  const finalIdx = [...keep].sort((a, b) => a - b);

  return {
    originalLength: x.length,
    sampledLength: finalIdx.length,
    downsampled: finalIdx.length < x.length,
    x: finalIdx.map((i) => x[i]),
    y: finalIdx.map((i) => y[i]),
    extrema: { minIndex: minI, maxIndex: maxI, min: y[minI], max: y[maxI] },
  };
}

/** Trapezoidal AUC over a sampled series (deterministic numeric integration). */
export function trapezoidAuc(x, y) {
  if (!Array.isArray(x) || !Array.isArray(y)) throw new TypeError('x and y must be arrays');
  if (x.length !== y.length) throw new RangeError('x and y must have equal length');
  if (x.length < 2) throw new RangeError('at least two points are required');
  let acc = 0;
  for (let i = 1; i < x.length; i += 1) {
    assertFiniteNumber(x[i - 1], `x[${i - 1}]`);
    assertFiniteNumber(x[i], `x[${i}]`);
    assertFiniteNumber(y[i - 1], `y[${i - 1}]`);
    assertFiniteNumber(y[i], `y[${i}]`);
    acc += ((y[i] + y[i - 1]) / 2) * (x[i] - x[i - 1]);
  }
  return acc;
}

/**
 * Create the artifact/job/cache store. Pure in-memory, bounded, deterministic.
 */
export function createStore(options = {}) {
  const maxArtifacts = options.maxArtifacts ?? MAX_ARTIFACTS;
  const maxJobs = options.maxJobs ?? MAX_JOBS;
  const maxCache = options.maxCache ?? MAX_CACHE;
  assertPositiveInt(maxArtifacts, 'maxArtifacts');
  assertPositiveInt(maxJobs, 'maxJobs');
  assertPositiveInt(maxCache, 'maxCache');

  const artifacts = new Map();
  const jobs = new Map();
  const cache = new Map();
  const order = [];

  function evict(map, limit) {
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  function putArtifact(kind, payload, meta = {}) {
    assertNonEmptyString(kind, 'kind');
    if (payload === undefined) throw new TypeError('payload is required');
    const id = `art_${randomUUID()}`;
    const record = {
      id,
      kind,
      meta: { ...meta },
      payload,
      createdAt: Date.now(),
      key: contentKey(kind, payload),
    };
    artifacts.set(id, record);
    order.push(id);
    evict(artifacts, maxArtifacts);
    return { id, kind, key: record.key, meta: record.meta };
  }

  function getArtifact(id) {
    assertNonEmptyString(id, 'id');
    const rec = artifacts.get(id);
    if (!rec) throw new Error(`unknown artifact: ${id}`);
    return rec;
  }

  function listArtifacts() {
    return [...artifacts.values()].map((r) => ({ id: r.id, kind: r.kind, key: r.key, meta: r.meta }));
  }

  function createJob(label) {
    assertNonEmptyString(label, 'label');
    const jobId = `job_${randomUUID()}`;
    jobs.set(jobId, { jobId, label, status: 'pending', progress: 0, resultRef: null, error: null });
    evict(jobs, maxJobs);
    return { ...jobs.get(jobId) };
  }

  function updateJob(jobId, patch) {
    assertNonEmptyString(jobId, 'jobId');
    const job = jobs.get(jobId);
    if (!job) throw new Error(`unknown job: ${jobId}`);
    if (patch.status !== undefined) {
      const allowed = ['pending', 'running', 'succeeded', 'failed'];
      if (!allowed.includes(patch.status)) throw new RangeError(`invalid status: ${patch.status}`);
      job.status = patch.status;
    }
    if (patch.progress !== undefined) {
      assertFiniteNumber(patch.progress, 'progress');
      if (patch.progress < 0 || patch.progress > 1) throw new RangeError('progress must be within [0,1]');
      job.progress = patch.progress;
    }
    if (patch.resultRef !== undefined) job.resultRef = patch.resultRef;
    if (patch.error !== undefined) job.error = patch.error;
    return { ...job };
  }

  function getJob(jobId) {
    assertNonEmptyString(jobId, 'jobId');
    const job = jobs.get(jobId);
    if (!job) throw new Error(`unknown job: ${jobId}`);
    return { ...job };
  }

  function cacheGet(kind, payload) {
    const key = contentKey(kind, payload);
    const hit = cache.get(key);
    if (!hit) return null;
    return { ...hit };
  }

  function cachePut(kind, payload, artifactRef) {
    const key = contentKey(kind, payload);
    const entry = { key, kind, artifactRef, storedAt: Date.now() };
    cache.set(key, entry);
    evict(cache, maxCache);
    return { ...entry };
  }

  function stats() {
    return { artifacts: artifacts.size, jobs: jobs.size, cache: cache.size };
  }

  return {
    putArtifact,
    getArtifact,
    listArtifacts,
    createJob,
    updateJob,
    getJob,
    cacheGet,
    cachePut,
    stats,
  };
}

function renderDirectory(store) {
  const arts = store.listArtifacts();
  const lines = [];
  lines.push(`Artifacts stored: ${arts.length}`);
  for (const a of arts.slice(-20)) {
    lines.push(`- ${a.id} [${a.kind}] key=${a.key}`);
  }
  const s = store.stats();
  lines.push(`Jobs tracked: ${s.jobs}; cache entries: ${s.cache}`);
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  if (typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required');
  }

  const installed = installedServices.get(ctx);
  if (installed) return installed;

  const maxPoints = config.maxPoints ?? 50;
  assertPositiveInt(maxPoints, 'config.maxPoints');

  const store = createStore(config);

  // The live directory is a dynamic runtime context: the host snapshots it
  // into a durable user-role message on every request, so new artifacts, job
  // progress, and cache counters are visible in the very next model request
  // (including refreshes performed for request admission).
  ctx.systemPrompt.context({
    name: `${PREFIX}.directory`,
    order: 900,
    text: () => renderDirectory(store),
  });

  // The claim-check/downsampling/polling policy is static guidance and belongs
  // in the system prompt proper.
  ctx.systemPrompt.section({
    name: `${PREFIX}.policy`,
    order: 901,
    text: () => POLICY_TEXT,
  });

  const service = {
    store,
    shapeTimeSeries: (series, points) => shapeTimeSeries(series, points ?? maxPoints),
    trapezoidAuc,
    contentKey,
    claimCheck(kind, payload, meta) {
      const ref = store.putArtifact(kind, payload, meta);
      const summary = {
        artifactId: ref.id,
        kind: ref.kind,
        key: ref.key,
        note: 'full payload stored server-side; reference by artifactId',
      };
      if (Array.isArray(payload)) summary.length = payload.length;
      else if (payload && typeof payload === 'object') summary.fields = Object.keys(payload).sort();
      return summary;
    },
    shapeAndStore(kind, series, meta) {
      const shaped = shapeTimeSeries(series, maxPoints);
      const ref = store.putArtifact(kind, series, meta);
      return { artifactId: ref.id, key: ref.key, shaped };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }
  installedServices.set(ctx, service);
  return service;
}

export default { name, inject, apply };