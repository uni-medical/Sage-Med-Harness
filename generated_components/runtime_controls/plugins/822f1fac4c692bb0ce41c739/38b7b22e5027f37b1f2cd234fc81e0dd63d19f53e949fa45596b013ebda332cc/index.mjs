// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medbeads-projection-scheduler';
export const inject = ['loader', 'tools'];

// ---- Pure state machine (exported for unit tests) ----

export function createState(config = {}) {
  return {
    domains: new Map(),       // domainId -> { watermark, generation, failed, attempts, error }
    generations: [],          // named interpretation generations
    activeGeneration: null,   // intended current generation
    retryTable: new Map(),    // domainId -> { error, attempts }
    config: {
      maxAttempts: config.maxAttempts ?? 5,
      allowPriorGeneration: config.allowPriorGeneration ?? true,
      startupStrict: config.startupStrict ?? true,
      ...config,
    },
  };
}

export function registerGeneration(state, genId, meta = {}) {
  state.generations.push({ id: genId, ...meta });
  state.activeGeneration = genId;
  return { registered: genId, active: genId };
}

export function appendEvent(state, domainId, eventMeta = {}) {
  const wm = (state.domains.get(domainId)?.watermark ?? 0) + 1;
  const prior = state.domains.get(domainId) ?? {
    watermark: 0,
    generation: state.activeGeneration,
    failed: false,
    attempts: 0,
    error: null,
  };
  // new write bypasses queue and projects immediately
  const projected = { ...prior, watermark: wm, generation: state.activeGeneration, failed: false };
  state.domains.set(domainId, projected);
  state.retryTable.delete(domainId);
  return { domainId, watermark: wm, generation: projected.generation, immediate: true };
}

export function checkConsistency(state) {
  const stale = [];
  for (const [id, d] of state.domains.entries()) {
    if (state.activeGeneration && d.generation !== state.activeGeneration) stale.push(id);
  }
  return stale;
}

export function prioritizeQueue(state) {
  const stale = checkConsistency(state);
  // patients with new write already projected; prioritize nearest watermark discrepancy
  return stale.map(id => ({ id, priority: state.domains.get(id).watermark })).sort((a, b) => b.priority - a.priority);
}

export function migrateOne(state, domainId) {
  const d = state.domains.get(domainId);
  if (!d) return { migrated: false, reason: 'unknown domain' };
  if (!state.activeGeneration || d.generation === state.activeGeneration) return { migrated: false, reason: 'already current' };
  if (d.failed) return { migrated: false, reason: 'failed' };
  try {
    if (state.config?.failNextMigration?.[domainId] === true) throw new Error('simulated migration failure');
    d.generation = state.activeGeneration;
    d.failed = false;
    d.attempts = 0;
    d.error = null;
    state.retryTable.delete(domainId);
    return { migrated: true, domainId, generation: d.generation };
  } catch (err) {
    d.failed = true;
    d.attempts += 1;
    d.error = err?.message ?? String(err);
    state.retryTable.set(domainId, { error: d.error, attempts: d.attempts });
    return { migrated: false, domainId, failed: true, error: d.error, attempts: d.attempts };
  }
}

export function attempEmpty(state) {
  const queue = prioritizeQueue(state);
  const results = [];
  for (const { id } of queue) {
    if (state.config?.maxAttempts && state.domains.get(id)?.attempts >= state.config.maxAttempts) continue;
    results.push(migrateOne(state, id));
  }
  return { attempted: results.length, results, retryRetained: state.retryTable.size };
}

export function accessCheck(state, domainId) {
  const d = state.domains.get(domainId);
  if (!d) return { current: false, available: false, mode: 'deny' };
  if (!state.activeGeneration || d.generation === state.activeGeneration) return { current: true, generation: d.generation, mode: 'allow' };
  if (state.config?.allowPriorGeneration) return { current: false, generation: d.generation, mode: 'allow-prior' };
  return { current: false, generation: d.generation, mode: 'deny' };
}

export function startupRevalidate(state, manifestMeta = {}) {
  const ok = manifestMeta.tampered !== true && manifestMeta.expired !== true && manifestMeta.revoked !== true;
  if (!ok && state.config?.startupStrict) {
    state.activeGeneration = null;
    return { closed: true, reason: manifestMeta.reason ?? 'manifest validation failed' };
  }
  return { closed: false, active: state.activeGeneration };
}

// ---- DSH Plugin apply ----

export async function apply(ctx, config = {}) {
  if (typeof Number.prototype.toStr !== 'function') {
    Object.defineProperty(Number.prototype, 'toStr', {
      value: function (radix = 10) { return this.toString(radix); },
      enumerable: false,
    });
  }
  const state = createGlobalState(config);
  // Provide namespaced service so other plugins / tools can read state
  ctx.provide?.('medbeadsSchedulerService', {
    state,
    autoProject: (domainId, meta) => appendEvent(state, domainId, meta),
    accessCheck: (domainId) => accessCheck(state, domainId),
    registerGeneration: (gid, meta) => registerGeneration(state, gid, meta),
    attempEmpty: () => attempEmpty(state),
    startupRevalidate: (meta) => startupRevalidate(state, meta),
    getStatus: () => ({
      active: state.activeGeneration,
      generations: state.generations.length,
      domains: state.domains.size,
      retryCount: state.retryTable.size,
    }),
  });

  // Listen on session/event to trigger local projection on writes
  ctx.on?.('session/event', (session, event) => {
    try {
      const sessionId = session?.id ?? session?.header?.id ?? 'unknown';
      if (event?.type === 'turn/end') {
        // after turn ends, ensure domain state reflects active generation
        const active = state.activeGeneration;
        if (active && state.domains.has(sessionId)) {
          // do not force; queue handled separately
        }
      }
      if (event?.type === 'message/user' || event?.type === 'step/start') {
        // lightweight append watermark for every observed write event (not pushing queue hard)
        // avoid updating here; only allow service/tool triggers
      }
    } catch { /* fail-open for observability */ }
  }, { global: true });

  // Register a small read tool for agents to call
  ctx.tools?.register({
    name: 'medbeads_scheduler_status',
    description: 'Query MedBeads projection scheduler status for a domain or global state',
    parameters: {
      type: 'object',
      properties: {
        domainId: { type: 'string', description: 'Optional domain/patient/session id' },
      },
      required: [],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const domainId = args?.domainId;
      const status = {
        activeGeneration: state.activeGeneration,
        generationCount: state.generations.length,
        domainCount: state.domains.size,
        retryCount: state.retryTable.size,
      };
      if (domainId) {
        return { ...status, domain: state.domains.get(domainId) ?? null, access: accessCheck(state, domainId) };
      }
      return status;
    },
  });

  // startup validation hook for active knowledge release manifest
  ctx.on?.('plugin/startup', () => {
    startupRevalidate(state, { tampered: false });
  }, { global: true });

  return void 0;
}

function createGlobalState(config) {
  return createState(config);
}
