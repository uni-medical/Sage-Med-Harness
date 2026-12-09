// LOCKED: false
// LOCKED: false
/**
 * epilepsy-ctx-memory — session-scoped persistent context for the conversational
 * epilepsy co-management mechanism (Nature Medicine 2026, Methods:
 * "Conversational AI").
 *
 * Mechanism preserved:
 * - per-session structured state: conversation history, patient context,
 *   routing flags, moderation results, SQL query metadata;
 * - history truncated to a fixed sliding window of the most recent 200 messages;
 * - image parts stripped to a descriptive text placeholder before the text is
 *   rendered into the prompt;
 * - state scoped per session (an assembly for one Agent cannot read another's);
 * - a `epilepsyCtxMemory*` system-prompt section whose `text` is a callback that
 *   recomputes from the current state on every real `systemPrompt.assemble()`.
 *
 * This is a context-memory extension, not a control-flow replacement: the ReAct
 * turns remain the native Agent loop.
 */
export const name = 'epilepsy-ctx-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'epilepsyCtxMemory';

/** Service name asserted by the independent acceptance contract. */
export const SERVICE_NAME = `${PREFIX}Store`;
/** Section name asserted by the independent acceptance contract (prefix match). */
export const SECTION_NAME = `${PREFIX}Context`;

const DEFAULT_WINDOW = 200;
const DEFAULT_IMAGE_PLACEHOLDER = '[image omitted: <alt>]';
const MAX_SESSIONS = 512;

/**
 * Marks a store created by this module so that re-applying the plugin on the
 * same context reuses it instead of registering a second `epilepsyCtxMemoryStore`
 * (Cordis `ctx.provide` throws on a duplicate name).
 */
const STORE_MARK = Symbol.for('dsh-med.epilepsy-ctx-memory.store');

/** Handles already installed on one context object (repeated `apply` safety). */
const installed = new WeakMap();

const STATE_KEYS = [
  'patientContext',
  'routingFlags',
  'moderationResults',
  'queryMetadata',
];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function normalizeWindow(n) {
  if (n === undefined || n === null) return DEFAULT_WINDOW;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
    throw new RangeError('windowSize must be a positive integer');
  }
  return n;
}

function normalizePlaceholder(p) {
  if (p === undefined || p === null) return DEFAULT_IMAGE_PLACEHOLDER;
  if (typeof p !== 'string' || p.length === 0) {
    throw new TypeError('imagePlaceholder must be a non-empty string');
  }
  return p;
}

function emptyState() {
  return {
    patientContext: {},
    routingFlags: {},
    moderationResults: {},
    queryMetadata: {},
  };
}

// ---- pure logic -----------------------------------------------------------

/**
 * Render one image part as a descriptive placeholder.
 * A template containing `<alt>` (the default) is substituted; any other custom
 * placeholder is used as a prefix so the alt text always survives.
 */
export function renderImagePlaceholder(alt, imagePlaceholder = DEFAULT_IMAGE_PLACEHOLDER) {
  const ph = normalizePlaceholder(imagePlaceholder);
  const description = typeof alt === 'string' && alt.length > 0 ? alt : 'image';
  return ph.includes('<alt>') ? ph.split('<alt>').join(description) : `${ph}: ${description}`;
}

/**
 * Normalize a raw message into a canonical record.
 * Accepts {role, text} or {role, content:[{type:'text'|'image',...}]}.
 * Image parts never keep their binary/url fields: only the text placeholder is
 * retained, so nothing image-shaped can reach the model prompt.
 * Returns {role, text, hasImage, imageCount}.
 */
export function normalizeMessage(raw, imagePlaceholder = DEFAULT_IMAGE_PLACEHOLDER) {
  if (!isPlainObject(raw)) throw new TypeError('message must be an object');
  const role = raw.role;
  if (typeof role !== 'string' || role.length === 0) {
    throw new TypeError('message.role must be a non-empty string');
  }
  const ph = normalizePlaceholder(imagePlaceholder);
  let text = '';
  let imageCount = 0;
  if (typeof raw.text === 'string') {
    text = raw.text;
  } else if (Array.isArray(raw.content)) {
    const parts = [];
    for (const part of raw.content) {
      if (!isPlainObject(part)) throw new TypeError('content part must be an object');
      if (part.type === 'text') {
        if (typeof part.text !== 'string') throw new TypeError('text part requires string text');
        parts.push(part.text);
      } else if (part.type === 'image') {
        imageCount += 1;
        parts.push(renderImagePlaceholder(part.alt, ph));
      } else {
        throw new TypeError(`unsupported content part type: ${String(part.type)}`);
      }
    }
    text = parts.join('\n');
  } else {
    throw new TypeError('message requires text or content array');
  }
  return { role, text, hasImage: imageCount > 0, imageCount };
}

/**
 * Apply a sliding window to a message list. Returns the most recent `windowSize`
 * messages, preserving order. Never mutates input.
 */
export function applyWindow(messages, windowSize = DEFAULT_WINDOW) {
  if (!Array.isArray(messages)) throw new TypeError('messages must be an array');
  const w = normalizeWindow(windowSize);
  if (messages.length <= w) return messages.slice();
  return messages.slice(messages.length - w);
}

/**
 * Render a message list into a deterministic text block for prompt injection.
 */
export function renderTranscript(messages, imagePlaceholder = DEFAULT_IMAGE_PLACEHOLDER) {
  if (!Array.isArray(messages)) throw new TypeError('messages must be an array');
  const ph = normalizePlaceholder(imagePlaceholder);
  return messages
    .map((m) => {
      const n = normalizeMessage(m, ph);
      return `${n.role}: ${n.text}`;
    })
    .join('\n');
}

/**
 * Merge a patch into a state object without mutating the original.
 * Only known top-level keys are accepted; unknown keys are rejected so that
 * callers cannot smuggle arbitrary fields into the prompt.
 */
export function mergeState(state, patch) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (!isPlainObject(patch)) throw new TypeError('patch must be an object');
  const next = {};
  for (const key of STATE_KEYS) next[key] = { ...(isPlainObject(state[key]) ? state[key] : {}) };
  for (const key of Object.keys(patch)) {
    if (!STATE_KEYS.includes(key)) throw new TypeError(`unsupported state key: ${key}`);
    const value = patch[key];
    if (!isPlainObject(value)) throw new TypeError(`state.${key} must be an object`);
    next[key] = { ...next[key], ...value };
  }
  return next;
}

/**
 * Build the prompt text for a session snapshot. Deterministic given inputs.
 * The window line, all four structured state domains and the windowed
 * transcript are rendered; image messages only contribute their placeholder.
 */
export function buildContextText(snapshot, imagePlaceholder = DEFAULT_IMAGE_PLACEHOLDER) {
  if (!isPlainObject(snapshot)) throw new TypeError('snapshot must be an object');
  const ph = normalizePlaceholder(imagePlaceholder);
  const windowSize = normalizeWindow(snapshot.windowSize);
  const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  const windowed = applyWindow(messages, windowSize);
  const state = isPlainObject(snapshot.state) ? snapshot.state : {};
  const lines = [];
  lines.push(`session: ${String(snapshot.sessionId ?? 'unknown')}`);
  lines.push(`window: ${windowed.length}/${messages.length} messages (limit ${windowSize})`);
  for (const [label, key] of [
    ['patientContext', 'patientContext'],
    ['routingFlags', 'routingFlags'],
    ['moderationResults', 'moderationResults'],
    ['queryMetadata', 'queryMetadata'],
  ]) {
    const domain = isPlainObject(state[key]) ? state[key] : {};
    const keys = Object.keys(domain).sort();
    if (keys.length === 0) continue;
    lines.push(`${label}:`);
    for (const k of keys) lines.push(`  ${k}=${String(domain[k])}`);
  }
  if (windowed.length > 0) {
    lines.push('transcript:');
    lines.push(renderTranscript(windowed, ph));
  }
  return lines.join('\n');
}

/**
 * Resolve the session/Agent identity from a real host `AssembleContext`.
 *
 * `@deepseek-ai/dsh-system-prompt` defines `AssembleContext` as
 * `{scope?, signal?}`; `@deepseek-ai/dsh-agent`'s `assembleContextFor(agent)`
 * returns `{agent, scope: agent, signal?}` and `Agent.id` is the session id.
 * The old `assembleContext.session` field does not exist in the host, so the
 * scope/agent identity is the authoritative key.
 */
export function resolveSessionId(source) {
  const id = findSessionId(source, 0);
  if (id === undefined) {
    throw new TypeError('unable to resolve session id from prompt assembly context');
  }
  return id;
}

function findSessionId(value, depth) {
  if (depth > 4 || value === null || typeof value !== 'object') {
    if (typeof value === 'string' && value.length > 0) return value;
    return undefined;
  }
  for (const key of ['id', 'sessionId']) {
    const v = value[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  for (const key of ['scope', 'agent', 'session', 'header']) {
    const next = value[key];
    if (next !== null && typeof next === 'object') {
      const id = findSessionId(next, depth + 1);
      if (id !== undefined) return id;
    }
  }
  return undefined;
}

// ---- service --------------------------------------------------------------

function createStore(config = {}) {
  const windowSize = normalizeWindow(config.windowSize);
  const imagePlaceholder = normalizePlaceholder(config.imagePlaceholder);
  const sessions = new Map();

  function ensure(sessionId) {
    assertNonEmptyString(sessionId, 'sessionId');
    let s = sessions.get(sessionId);
    if (!s) {
      if (sessions.size >= MAX_SESSIONS) {
        const oldest = sessions.keys().next().value;
        sessions.delete(oldest);
      }
      s = { sessionId, messages: [], state: emptyState() };
      sessions.set(sessionId, s);
    }
    return s;
  }

  const store = {
    windowSize,
    imagePlaceholder,
    appendMessage(sessionId, raw) {
      // Normalize first: invalid input must not create an empty session.
      const normalized = normalizeMessage(raw, imagePlaceholder);
      ensure(sessionId).messages.push(normalized);
      return { ...normalized };
    },
    updateState(sessionId, patch) {
      // Validate first: unknown keys must not create a session either.
      if (!isPlainObject(patch)) throw new TypeError('patch must be an object');
      for (const key of Object.keys(patch)) {
        if (!STATE_KEYS.includes(key)) throw new TypeError(`unsupported state key: ${key}`);
      }
      const s = ensure(sessionId);
      s.state = mergeState(s.state, patch);
      return { ...s.state };
    },
    snapshot(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) {
        // Read-only: an unknown session never creates or evicts an entry.
        return { sessionId, windowSize, messages: [], state: emptyState(), exists: false };
      }
      const state = {};
      for (const key of STATE_KEYS) state[key] = { ...s.state[key] };
      return {
        sessionId: s.sessionId,
        windowSize,
        messages: s.messages.map((m) => ({ ...m })),
        state,
        exists: true,
      };
    },
    contextText(sessionId) {
      const snap = store.snapshot(sessionId);
      if (!snap.exists) return '';
      return buildContextText(snap, imagePlaceholder);
    },
    has(sessionId) {
      return typeof sessionId === 'string' && sessions.has(sessionId);
    },
    clear(sessionId) {
      assertNonEmptyString(sessionId, 'sessionId');
      return sessions.delete(sessionId);
    },
    size() {
      return sessions.size;
    },
  };
  Object.defineProperty(store, STORE_MARK, { value: true, enumerable: false });
  return store;
}

function readService(ctx, serviceName) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
  try {
    return ctx.reflect.get(serviceName);
  } catch {
    return undefined;
  }
}

/**
 * Install the plugin on one host context.
 *
 * Registration is idempotent per context: a second `apply` reuses the store that
 * is already published under `epilepsyCtxMemoryStore` (and the section that is
 * already registered) instead of double-providing the service, which the host
 * rejects.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }

  const cached = installed.get(ctx);
  if (cached) return cached;

  let store;
  let reused = false;
  const existing = readService(ctx, SERVICE_NAME);
  if (existing) {
    if (existing[STORE_MARK] !== true) {
      throw new TypeError(`service "${SERVICE_NAME}" is already registered by another plugin`);
    }
    store = existing;
    reused = true;
  } else {
    store = createStore(config);
    if (typeof ctx.provide === 'function') ctx.provide(SERVICE_NAME, store);
  }

  let disposeSection;
  if (!reused) {
    const register = () =>
      ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: 900,
        text: (assembleContext) => {
          let sessionId;
          try {
            sessionId = resolveSessionId(assembleContext);
          } catch {
            return '';
          }
          return store.contextText(sessionId);
        },
      });
    disposeSection = typeof ctx.effect === 'function' ? ctx.effect(register) : register();
  }

  const handle = {
    store,
    serviceName: SERVICE_NAME,
    sectionName: SECTION_NAME,
    reused,
    dispose() {
      installed.delete(ctx);
      if (typeof disposeSection === 'function') disposeSection();
    },
  };
  installed.set(ctx, handle);
  return handle;
}

export { DEFAULT_WINDOW, DEFAULT_IMAGE_PLACEHOLDER };

export default { name, inject, apply };