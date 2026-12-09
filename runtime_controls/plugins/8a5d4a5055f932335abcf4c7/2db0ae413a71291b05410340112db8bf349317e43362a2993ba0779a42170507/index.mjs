// LOCKED: false
// LOCKED: false
const NAME = 'opencha-data-pipe';
const PREFIX = 'openchaDataPipe';
const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_SUMMARY_CHARS = 240;
const DEFAULT_MAX_ACTIONS = 50;

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertNonNegativeInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return value;
}

function normalizeConfig(config) {
  const raw = config && typeof config === 'object' ? config : {};
  const maxEntries = raw.maxEntries === undefined ? DEFAULT_MAX_ENTRIES : assertNonNegativeInt(raw.maxEntries, 'maxEntries');
  const maxSummaryChars = raw.maxSummaryChars === undefined ? DEFAULT_MAX_SUMMARY_CHARS : assertNonNegativeInt(raw.maxSummaryChars, 'maxSummaryChars');
  const maxActions = raw.maxActions === undefined ? DEFAULT_MAX_ACTIONS : assertNonNegativeInt(raw.maxActions, 'maxActions');
  const store = raw.store === undefined ? null : raw.store;
  if (store !== null) {
    if (typeof store !== 'object') throw new TypeError('store must be an object');
    for (const method of ['get', 'set', 'delete', 'keys']) {
      if (typeof store[method] !== 'function') throw new TypeError(`store.${method} must be a function`);
    }
  }
  return { maxEntries, maxSummaryChars, maxActions, store };
}

function createMemoryStore() {
  const map = new Map();
  return {
    get(key) { return map.has(key) ? map.get(key) : undefined; },
    set(key, value) { map.set(key, value); },
    delete(key) { return map.delete(key); },
    keys() { return Array.from(map.keys()); },
  };
}

// Deterministic key derivation: sessionId + taskName + ordinal, sanitized.
function makeDataPipeKey(sessionId, taskName, ordinal) {
  assertNonEmptyString(sessionId, 'sessionId');
  assertNonEmptyString(taskName, 'taskName');
  assertNonNegativeInt(ordinal, 'ordinal');
  const slug = (s) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';
  return `${PREFIX}:${slug(sessionId)}:${slug(taskName)}:${ordinal}`;
}

function summarizeValue(value, maxChars) {
  assertNonNegativeInt(maxChars, 'maxChars');
  let text;
  if (value === null || value === undefined) text = 'null';
  else if (typeof value === 'string') text = value;
  else if (typeof value === 'number' || typeof value === 'boolean') text = String(value);
  else {
    try { text = JSON.stringify(value); } catch { text = '[unserializable]'; }
    if (typeof text !== 'string') text = '[unserializable]';
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length <= maxChars) return text;
  if (maxChars === 0) return '';
  return text.slice(0, maxChars) + '…';
}

function createDataPipe(config) {
  const cfg = normalizeConfig(config);
  const store = cfg.store || createMemoryStore();
  const order = [];
  const actions = [];
  // Per-session ordinals keep keys derivable from (session, task, ordinal) alone.
  const sessionOrdinals = new Map();
  const omittedBySession = new Map();

  function evictIfNeeded() {
    while (order.length > cfg.maxEntries) {
      const oldest = order.shift();
      const entry = store.get(oldest);
      if (entry && typeof entry.sessionId === 'string') {
        omittedBySession.set(entry.sessionId, (omittedBySession.get(entry.sessionId) || 0) + 1);
      }
      store.delete(oldest);
    }
  }

  function put(sessionId, taskName, value, meta) {
    assertNonEmptyString(sessionId, 'sessionId');
    assertNonEmptyString(taskName, 'taskName');
    const ordinal = sessionOrdinals.get(sessionId) || 0;
    const key = makeDataPipeKey(sessionId, taskName, ordinal);
    sessionOrdinals.set(sessionId, ordinal + 1);
    const entry = {
      key,
      sessionId,
      taskName,
      value,
      summary: summarizeValue(value, cfg.maxSummaryChars),
      createdAt: typeof (meta && meta.now) === 'number' ? meta.now : null,
    };
    store.set(key, entry);
    order.push(key);
    evictIfNeeded();
    return key;
  }

  function get(key) {
    assertNonEmptyString(key, 'key');
    return store.get(key);
  }

  function listKeys(sessionId) {
    assertNonEmptyString(sessionId, 'sessionId');
    return store.keys().filter((k) => {
      const entry = store.get(k);
      return entry && entry.sessionId === sessionId;
    });
  }

  function recordAction(sessionId, action) {
    assertNonEmptyString(sessionId, 'sessionId');
    if (!action || typeof action !== 'object') throw new TypeError('action must be an object');
    assertNonEmptyString(action.task, 'action.task');
    const record = {
      sessionId,
      task: action.task,
      key: typeof action.key === 'string' ? action.key : null,
      note: typeof action.note === 'string' ? action.note : '',
    };
    actions.push(record);
    while (actions.length > cfg.maxActions) actions.shift();
    return record;
  }

  function listActions(sessionId) {
    assertNonEmptyString(sessionId, 'sessionId');
    return actions.filter((a) => a.sessionId === sessionId).map((a) => ({ ...a }));
  }

  function renderContext(sessionId) {
    assertNonEmptyString(sessionId, 'sessionId');
    const keys = listKeys(sessionId);
    const acts = listActions(sessionId);
    const lines = [];
    lines.push('Data Pipe (intermediate results available for reuse):');
    if (keys.length === 0) {
      lines.push('- (empty)');
    } else {
      for (const k of keys) {
        const entry = store.get(k);
        lines.push(`- ${entry.key} [${entry.taskName}] ${entry.summary}`);
      }
    }
    const omitted = omittedBySession.get(sessionId) || 0;
    if (omitted > 0) {
      lines.push(`- (omitted ${omitted} older intermediate result${omitted === 1 ? '' : 's'} after capacity eviction)`);
    }
    lines.push('Previous actions:');
    if (acts.length === 0) {
      lines.push('- (none)');
    } else {
      for (const a of acts) {
        // The key already appears once in the Data Pipe listing above; repeating it
        // here would inject the same key twice into the Planner prompt.
        const suffix = a.key ? ' [result stored in Data Pipe]' : '';
        const note = a.note ? ` (${a.note})` : '';
        lines.push(`- ${a.task}${suffix}${note}`);
      }
    }
    return lines.join('\n');
  }

  return { put, get, listKeys, recordAction, listActions, renderContext, config: cfg };
}

function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const pipe = createDataPipe(config);
  const service = {
    put: pipe.put,
    get: pipe.get,
    listKeys: pipe.listKeys,
    recordAction: pipe.recordAction,
    listActions: pipe.listActions,
    renderContext: pipe.renderContext,
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}:data-pipe`,
      order: 40,
      text: (assembleContext) => {
        const sessionId = resolveSessionId(assembleContext);
        if (!sessionId) return '';
        try {
          return pipe.renderContext(sessionId);
        } catch {
          return '';
        }
      },
    });
  }
  return service;
}

// The real agent loop assembles with `{ agent, scope, signal }` where `agent.id`
// is the session id; diagnostics and tests may pass a plain session id instead.
function resolveSessionId(assembleContext) {
  if (!assembleContext || typeof assembleContext !== 'object') return null;
  const agent = assembleContext.agent;
  const session = assembleContext.session;
  const scope = assembleContext.scope;
  const candidates = [
    assembleContext.sessionId,
    session && session.id,
    session && session.header && session.header.id,
    agent && agent.id,
    agent && agent.session && agent.session.id,
    agent && agent.session && agent.session.header && agent.session.header.id,
    scope && typeof scope === 'object' ? scope.id : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() !== '') return c;
  }
  return null;
}

export const name = NAME;
export const inject = ['systemPrompt'];
export { apply };
export const __test = {
  makeDataPipeKey,
  summarizeValue,
  createDataPipe,
  createMemoryStore,
  normalizeConfig,
  resolveSessionId,
  PREFIX,
};