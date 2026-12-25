// LOCKED: false
export const name = 'context-memory';

export const inject = ['systemPrompt'];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeIdentity(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  return null;
}

export function buildScopeKey(userId, sessionId) {
  const user = normalizeIdentity(userId);
  const session = normalizeIdentity(sessionId);
  if (user === null || session === null) return null;
  return 'u' + user.length + ':' + user + 's' + session.length + ':' + session;
}

function cloneJson(value) {
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch (err) {
    return { ok: false, reason: 'not-json-serializable' };
  }
  if (typeof encoded !== 'string') return { ok: false, reason: 'not-json-serializable' };
  try {
    return { ok: true, value: JSON.parse(encoded) };
  } catch (err) {
    return { ok: false, reason: 'not-json-serializable' };
  }
}

export function formatMemoryText(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const lines = [];
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    const step = item && typeof item.stepId === 'string' && item.stepId.length > 0 ? ' (stepId=' + item.stepId + ')' : '';
    lines.push((i + 1) + '.' + step + ' StructuredResult=' + JSON.stringify(item && item.result !== undefined ? item.result : null));
  }
  return '## Structured semantic context\n' +
    'Use these structured results from earlier steps for this user/session directly in downstream steps; do not reinterpret the original terms or time expressions.\n' +
    lines.join('\n');
}

function pickIdentity() {
  for (let i = 0; i < arguments.length; i += 1) {
    const value = arguments[i];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

export function scopeFromAssembleContext(assembleCtx) {
  const context = isRecord(assembleCtx) ? assembleCtx : {};
  const sessionObj = isRecord(context.session) ? context.session : null;
  const agent = isRecord(context.agent) ? context.agent : null;
  const agentSession = agent && isRecord(agent.session) ? agent.session : null;
  const userObj = isRecord(context.user) ? context.user : null;
  const agentUser = agent && isRecord(agent.user) ? agent.user : null;
  const sessionId = pickIdentity(
    context.sessionId,
    typeof context.session === 'string' ? context.session : null,
    context.agentSessionId,
    agent && agent.sessionId,
    agent && typeof agent.session === 'string' ? agent.session : null,
    sessionObj && sessionObj.id,
    sessionObj && sessionObj.sessionId,
    agentSession && agentSession.id,
    agentSession && agentSession.sessionId
  );
  const userId = pickIdentity(
    context.userId,
    typeof context.user === 'string' ? context.user : null,
    userObj && userObj.id,
    agent && agent.userId,
    agent && typeof agent.user === 'string' ? agent.user : null,
    agentUser && agentUser.id,
    sessionObj && sessionObj.userId,
    agentSession && agentSession.userId
  );
  return { userId, sessionId };
}

export function createContextMemoryStore() {
  const byScope = new Map();

  function remember(input) {
    if (!isRecord(input)) return { ok: false, reason: 'invalid-input' };
    const key = buildScopeKey(input.userId, input.sessionId);
    if (key === null) return { ok: false, reason: 'invalid-identity' };
    if (!isRecord(input.result)) return { ok: false, reason: 'invalid-result' };
    if (input.stepId != null && typeof input.stepId !== 'string') return { ok: false, reason: 'invalid-step-id' };
    const clone = cloneJson(input.result);
    if (!clone.ok) return { ok: false, reason: clone.reason };
    let entries = byScope.get(key);
    if (!entries) {
      entries = [];
      byScope.set(key, entries);
    }
    let replaced = false;
    if (typeof input.stepId === 'string') {
      let found = -1;
      for (let i = 0; i < entries.length; i += 1) {
        if (entries[i].stepId === input.stepId) {
          found = i;
          break;
        }
      }
      if (found >= 0) {
        entries[found] = { stepId: input.stepId, result: clone.value };
        replaced = true;
      } else {
        entries.push({ stepId: input.stepId, result: clone.value });
      }
    } else {
      const encoded = JSON.stringify(clone.value);
      let duplicate = false;
      for (let i = 0; i < entries.length; i += 1) {
        if (entries[i].stepId == null && JSON.stringify(entries[i].result) === encoded) {
          duplicate = true;
          break;
        }
      }
      if (!duplicate) entries.push({ stepId: null, result: clone.value });
    }
    return { ok: true, entryCount: entries.length, replaced };
  }

  function snapshot(input) {
    if (input == null) input = {};
    if (!isRecord(input)) return { ok: false, reason: 'invalid-input' };
    const key = buildScopeKey(input.userId, input.sessionId);
    if (key === null) return { ok: false, reason: 'invalid-identity' };
    const raw = byScope.get(key);
    const cloned = cloneJson(raw === undefined ? [] : raw);
    if (!cloned.ok) return { ok: false, reason: cloned.reason };
    return { ok: true, entries: cloned.value };
  }

  function clear(input) {
    if (input == null) input = {};
    if (!isRecord(input)) return { ok: false, reason: 'invalid-input' };
    const key = buildScopeKey(input.userId, input.sessionId);
    if (key === null) return { ok: false, reason: 'invalid-identity' };
    const existing = byScope.get(key);
    if (existing === undefined) return { ok: true, removed: 0 };
    byScope.delete(key);
    return { ok: true, removed: existing.length };
  }

  function render(input) {
    const current = snapshot(input);
    if (!current.ok) return { ok: false, reason: current.reason, text: '', entryCount: 0 };
    return { ok: true, text: formatMemoryText(current.entries), entryCount: current.entries.length };
  }

  return { remember, snapshot, clear, render };
}

export function apply(ctx, config = {}) {
  const store = createContextMemoryStore();
  const service = {
    remember(input) { return store.remember(input); },
    snapshot(input) { return store.snapshot(input); },
    clear(input) { return store.clear(input); },
    render(input) { return store.render(input); }
  };
  ctx.provide('fastomopContextMemory', service);
  ctx.systemPrompt.section({
    name: 'fastomop-ctx-memory',
    order: 50,
    text(assembleCtx) {
      const scope = scopeFromAssembleContext(assembleCtx);
      const rendered = store.render(scope);
      return rendered.ok ? rendered.text : '';
    }
  });
}