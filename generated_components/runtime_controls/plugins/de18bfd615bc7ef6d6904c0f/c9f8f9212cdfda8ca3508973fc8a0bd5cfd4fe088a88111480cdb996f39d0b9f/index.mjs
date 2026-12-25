// LOCKED: false
export const name = 'progressive-guidance-load';
export const inject = ['systemPrompt', 'tools'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeGuidanceConfig(config) {
  const raw = config ?? {};
  if (!isPlainObject(raw)) throw new Error('config must be an object');
  const staticFull = raw.staticFull ?? false;
  if (typeof staticFull !== 'boolean') throw new Error('staticFull must be a boolean');
  const metadata = raw.metadata ?? '';
  const taskContract = raw.taskContract ?? '';
  if (typeof metadata !== 'string') throw new Error('metadata must be a string');
  if (typeof taskContract !== 'string') throw new Error('taskContract must be a string');
  const seen = new Set();
  const normalizeGroup = (label, list) => {
    if (!Array.isArray(list)) throw new Error(label + ' must be an array');
    const output = [];
    for (const entry of list) {
      if (!isPlainObject(entry)) throw new Error(label + ' entries must be objects');
      if (typeof entry.id !== 'string' || entry.id.length === 0) throw new Error(label + ' entries require a non-empty string id');
      if (typeof entry.text !== 'string') throw new Error(label + ' entries require a string text');
      if (seen.has(entry.id)) throw new Error('component id must be unique: ' + entry.id);
      seen.add(entry.id);
      output.push({ id: entry.id, text: entry.text });
    }
    return output;
  };
  const workflowScaffolds = normalizeGroup('workflowScaffolds', raw.workflowScaffolds ?? []);
  const domainPlaybooks = normalizeGroup('domainPlaybooks', raw.domainPlaybooks ?? []);
  return { staticFull, metadata, taskContract, workflowScaffolds, domainPlaybooks };
}

function allComponentIds(store) {
  const ids = [];
  for (const entry of store.workflowScaffolds) ids.push(entry.id);
  for (const entry of store.domainPlaybooks) ids.push(entry.id);
  return ids;
}

function toLoadedSet(loadedIds) {
  if (loadedIds === undefined || loadedIds === null) return new Set();
  if (loadedIds instanceof Set) return new Set(loadedIds);
  if (Array.isArray(loadedIds)) return new Set(loadedIds);
  throw new Error('loadedIds must be an array or Set');
}

export function processLoadRequest(store, loadedIds, requestedIds) {
  if (!Array.isArray(requestedIds) || requestedIds.length === 0) throw new Error('componentIds must be a non-empty array');
  const known = new Set(allComponentIds(store));
  const loaded = toLoadedSet(loadedIds);
  const seen = new Set();
  const requested = [];
  const newlyLoaded = [];
  const alreadyLoaded = [];
  const unknown = [];
  for (const id of requestedIds) {
    if (typeof id !== 'string' || id.length === 0) throw new Error('componentIds entries must be non-empty strings');
    if (seen.has(id)) continue;
    seen.add(id);
    requested.push(id);
    if (!known.has(id)) {
      unknown.push(id);
    } else if (loaded.has(id)) {
      alreadyLoaded.push(id);
    } else {
      loaded.add(id);
      newlyLoaded.push(id);
    }
  }
  return { requested, newlyLoaded, alreadyLoaded, unknown, loadedIds: Array.from(loaded) };
}

export function renderGuidanceText(store, loadedIds) {
  const loaded = toLoadedSet(loadedIds);
  const parts = [];
  if (store.metadata.length > 0) parts.push(store.metadata);
  if (store.taskContract.length > 0) parts.push(store.taskContract);
  const details = [...store.workflowScaffolds, ...store.domainPlaybooks];
  for (const entry of details) {
    if (store.staticFull || loaded.has(entry.id)) parts.push(entry.text);
  }
  return parts.join('\n\n');
}

function pickSessionId(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (isPlainObject(value)) {
    for (const key of ['id', 'sessionId', 'sessionID']) {
      if (typeof value[key] === 'string' && value[key].length > 0) return value[key];
    }
  }
  return null;
}

export function sessionKeyOf(source) {
  const current = source ?? {};
  const sid = pickSessionId(current.sessionId)
    ?? pickSessionId(current.sessionID)
    ?? pickSessionId(current.session)
    ?? pickSessionId(current.agent?.session)
    ?? pickSessionId(current.agent?.sessionId)
    ?? null;
  return sid === null ? 'default' : 'id:' + sid;
}

export function apply(ctx, config = {}) {
  let store = normalizeGuidanceConfig(config);
  const sessionLoads = new Map();

  const copyStore = () => ({
    staticFull: store.staticFull,
    metadata: store.metadata,
    taskContract: store.taskContract,
    workflowScaffolds: store.workflowScaffolds.map((entry) => ({ ...entry })),
    domainPlaybooks: store.domainPlaybooks.map((entry) => ({ ...entry }))
  });

  const pruneSessionLoads = () => {
    const known = new Set(allComponentIds(store));
    for (const [sessionKey, loaded] of sessionLoads) {
      const kept = new Set();
      for (const id of loaded) if (known.has(id)) kept.add(id);
      if (kept.size > 0) sessionLoads.set(sessionKey, kept);
      else sessionLoads.delete(sessionKey);
    }
  };

  ctx.systemPrompt.section({
    name: 'progressive-guidance-load:guidance',
    order: 500,
    text: (assembleCtx) => {
      const loadedIds = store.staticFull ? [] : (sessionLoads.get(sessionKeyOf(assembleCtx)) ?? []);
      return renderGuidanceText(store, loadedIds);
    }
  });

  ctx.tools.register({
    name: 'progressive_guidance_load',
    description: 'Request explicit loading of configured workflow scafolds or domain playbooks by exact componentIds. No complexity or domain matching is guessed.',
    parameters: {
      type: 'object',
      properties: {
        componentIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'IDs of configured components to load. No complexity or domain matching is applied.'
        }
      },
      required: ['componentIds']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const requestedIds = args?.componentIds;
      if (!Array.isArray(requestedIds) || requestedIds.length === 0) throw new Error('componentIds must be a non-empty array of strings');
      if (store.staticFull) {
        const allIds = allComponentIds(store);
        const result = processLoadRequest(store, allIds, requestedIds);
        return {
          mode: 'static-full',
          requested: result.requested,
          newlyLoaded: [],
          alreadyLoaded: result.alreadyLoaded,
          unknown: result.unknown,
          loadedComponentIds: allIds
        };
      }
      const sessionKey = sessionKeyOf(exec);
      const result = processLoadRequest(store, sessionLoads.get(sessionKey) ?? [], requestedIds);
      if (result.newlyLoaded.length > 0) sessionLoads.set(sessionKey, new Set(result.loadedIds));
      return {
        mode: 'progressive',
        requested: result.requested,
        newlyLoaded: result.newlyLoaded,
        alreadyLoaded: result.alreadyLoaded,
        unknown: result.unknown,
        loadedComponentIds: result.loadedIds
      };
    }
  });

  ctx.provide('progressiveGuidanceLoadControl', {
    getConfig: copyStore,
    replaceConfig: (next) => {
      store = normalizeGuidanceConfig(next);
      pruneSessionLoads();
      return copyStore();
    },
    setStaticFull: (value) => {
      if (typeof value !== 'boolean') throw new Error('staticFull must be a boolean');
      store = { ...store, staticFull: value };
      return copyStore();
    },
    clearSession: (sessionKey = 'default') => {
      if (typeof sessionKey !== 'string' || sessionKey.length === 0) throw new Error('sessionKey must be a non-empty string');
      sessionLoads.delete(sessionKey);
    }
  });
}
