// LOCKED: false
export const name = 'saved-history-resume-control';
export const inject = ['systemPrompt', 'tools', 'loader', 'sessionQuery'];

const DEFAULT_SCOPE = 'default';
const SAVED_KIND = 'medSavedHistory';
const PLUGIN_RECORD = 'plugin:saved-history-resume-control/history';
const TOOL_NAME = 'medSavedHistoryResume';
const SECTION_NAME = 'medSavedHistoryResume.context';

function normalizeScope(scope) {
  if (typeof scope === 'string' && scope.trim().length > 0) return scope.trim();
  if (typeof scope === 'number') return String(scope);
  return DEFAULT_SCOPE;
}

function historySlot(scope, questionKey) {
  return JSON.stringify([normalizeScope(scope), questionKey]);
}

function cloneMessages(messages) {
  return messages.map((item) => ({ role: item.role, content: item.content }));
}

export function normalizeQuestionKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeMessages(input) {
  if (!Array.isArray(input)) return null;
  const out = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') return null;
    const role = typeof item.role === 'string' ? item.role.trim() : '';
    let content = null;
    if (typeof item.content === 'string') {
      content = item.content;
    } else if (typeof item.text === 'string') {
      content = item.text;
    }
    if (role.length === 0 || content === null || content.length === 0) return null;
    out.push({ role, content });
  }
  return out;
}

export function createResumeState() {
  return { histories: new Map(), active: new Map() };
}

export function getActiveQuestion(state, scope) {
  const sc = normalizeScope(scope);
  const value = state.active.get(sc);
  return typeof value === 'string' ? value : null;
}

export function setActiveQuestion(state, scope, questionKey) {
  const sc = normalizeScope(scope);
  const q = normalizeQuestionKey(questionKey);
  if (!q) {
    state.active.delete(sc);
    return null;
  }
  state.active.set(sc, q);
  return q;
}

export function saveHistory(state, scope, questionKey, messages) {
  const q = normalizeQuestionKey(questionKey);
  const norm = normalizeMessages(messages);
  if (!q || !norm || norm.length === 0) return null;
  const sc = normalizeScope(scope);
  const copy = cloneMessages(norm);
  state.histories.set(historySlot(sc, q), copy);
  return cloneMessages(copy);
}

export function getSavedHistory(state, scope, questionKey) {
  const q = normalizeQuestionKey(questionKey);
  if (!q) return null;
  const value = state.histories.get(historySlot(scope, q));
  return Array.isArray(value) ? cloneMessages(value) : null;
}

export function clearHistory(state, scope, questionKey) {
  const q = normalizeQuestionKey(questionKey);
  if (!q) return false;
  return state.histories.delete(historySlot(scope, q));
}

export function resumable(state, scope, questionKey, resumEnabled) {
  const q = normalizeQuestionKey(questionKey);
  if (!q) return { restored: false, reason: 'missing-key', questionKey: null, messages: null };
  if (resumEnabled !== true) return { restored: false, reason: 'control-disabled', questionKey: q, messages: null };
  const messages = getSavedHistory(state, scope, q);
  if (!messages) return { restored: false, reason: 'no-saved-history', questionKey: q, messages: null };
  return { restored: true, reason: 'saved-history-found', questionKey: q, messages };
}

export function formatResumeContext(questionKey, messages) {
  const q = normalizeQuestionKey(questionKey);
  const norm = normalizeMessages(messages);
  if (!q || !norm || norm.length === 0) return '';
  return [
    '[saved-history-resume-control]',
    'questionKey: ' + q,
    'savedSyntheticChatHistory: ' + JSON.stringify(norm),
    'Revisited question with saved history. Use the saved history as context to generate consistent initial comments from each role again, then resume the collaborative discussion.'
  ].join('\n');
}

export function buildResumeContext(state, scope, resumEnabled) {
  const active = getActiveQuestion(state, scope);
  if (!active) return '';
  const decision = resumable(state, scope, active, resumEnabled);
  if (!decision.restored) return '';
  return formatResumeContext(decision.questionKey, decision.messages);
}

export function extractSavedHistory(readResult, questionKey) {
  const target = normalizeQuestionKey(questionKey);
  if (!target || readResult === null || readResult === undefined) return null;
  const stack = [readResult];
  const seen = new Set();
  let remaining = 20000;
  let latest = null;
  while (stack.length > 0 && remaining-- > 0) {
    const node = stack.pop();
    if (node === null || node === undefined) continue;
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (trimmed.length > 1 && (trimmed[0] === '{' || trimmed[0] === '[') && trimmed.includes(SAVED_KIND)) {
        try {
          stack.push(JSON.parse(trimmed));
        } catch (_error) {
          // ignore non-JSON strings
        }
      }
      continue;
    }
    if (typeof node !== 'object') continue;
    if (seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
      continue;
    }
    const isRecord = node.kind === SAVED_KIND || node.type === SAVED_KIND;
    if (isRecord && normalizeQuestionKey(node.questionKey) === target) {
      const norm = normalizeMessages(node.messages);
      if (norm && norm.length > 0) latest = norm;
    }
    const keys = Object.keys(node);
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i];
      if (isRecord && key === 'messages') continue;
      stack.push(node[key]);
    }
  }
  return latest ? cloneMessages(latest) : null;
}

function sessionIdOf(session) {
  if (!session || typeof session !== 'object') return DEFAULT_SCOPE;
  const raw = session.id ?? session.sessionId;
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  if (typeof raw === 'number') return String(raw);
  return DEFAULT_SCOPE;
}

function eventParts(first, second) {
  let session = null;
  let ev = null;
  const candidates = [first, second];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    if (candidate.session && typeof candidate.session === 'object') session = candidate.session;
    if (candidate.event && typeof candidate.event === 'object') ev = candidate.event;
    if (!session && typeof candidate.append === 'function') session = candidate;
    if (!ev && candidate !== session && (typeof candidate.type === 'string' || typeof candidate.kind === 'string')) ev = candidate;
  }
  return { session, ev };
}

function scopeFromAssemble(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return { scope: DEFAULT_SCOPE, explicit: false };
  const candidates = [
    assembleCtx.sessionId,
    typeof assembleCtx.session === 'string' ? assembleCtx.session : null,
    assembleCtx.session?.id,
    assembleCtx.session?.sessionId,
    assembleCtx.agent?.sessionId,
    assembleCtx.agent?.session?.id,
    assembleCtx.agent?.session?.sessionId
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim().length > 0) return { scope: value.trim(), explicit: true };
    if (typeof value === 'number') return { scope: String(value), explicit: true };
  }
  return { scope: DEFAULT_SCOPE, explicit: false };
}

export function apply(ctx, config = {}) {
  const state = createResumeState();
  const resumEnabled = config?.resumeControl === undefined ? true : config.resumeControl === true;
  const savedByQuestion = new Map();
  let lastRestored = null;
  let sessionSdk = null;

  function rememberSaved(questionKey, scope, messages, bound) {
    savedByQuestion.set(questionKey, {
      scope: normalizeScope(scope),
      messages: cloneMessages(messages),
      bound
    });
  }

  async function appendSaved(session, questionKey, messages) {
    try {
      if (!session) return false;
      if (!sessionSdk) {
        if (!ctx.loader || typeof ctx.loader.import !== 'function') return false;
        sessionSdk = await ctx.loader.import('@deepseek-ai/dsh-session');
      }
      const appendPluginRecord = sessionSdk?.appendPluginRecord;
      if (typeof appendPluginRecord !== 'function') return false;
      await appendPluginRecord(session, PLUGIN_RECORD, { kind: SAVED_KIND, questionKey, messages });
      return true;
    } catch (_error) {
      return false;
    }
  }

  async function readSavedFromSession(sessionId, questionKey) {
    try {
      if (!ctx.sessionQuery || typeof ctx.sessionQuery.readSession !== 'function') return null;
      const read = await ctx.sessionQuery.readSession(sessionId);
      return extractSavedHistory(read, questionKey);
    } catch (_error) {
      return null;
    }
  }

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 72,
    text: (assembleCtx) => {
      const info = scopeFromAssemble(assembleCtx);
      const direct = buildResumeContext(state, info.scope, resumEnabled);
      if (direct) return direct;
      if (!info.explicit && lastRestored) {
        return buildResumeContext(state, lastRestored.scope, resumEnabled);
      }
      return '';
    }
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Record, restore, or clear synthetic saved chat history for a host-provided abstract question key; restoration only happens when resume control is enabled.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['record', 'restore', 'clear'] },
        questionKey: { type: 'string' },
        messages: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string' },
              content: { type: 'string' }
            },
            required: ['role', 'content']
          }
        }
      },
      required: ['action', 'questionKey']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = args?.action;
      if (action !== 'record' && action !== 'restore' && action !== 'clear') {
        throw new Error('action must be record, restore, or clear');
      }
      const q = normalizeQuestionKey(args?.questionKey);
      if (!q) throw new Error('questionKey must be a non-empty string');
      const session = exec?.agent?.session ?? null;
      const scope = sessionIdOf(session);
      if (action === 'record') {
        const msgs = normalizeMessages(args?.messages);
        if (!msgs || msgs.length === 0) {
          throw new Error('messages must be a non-empty array of {role, content}');
        }
        const saved = saveHistory(state, scope, q, msgs);
        if (saved) rememberSaved(q, scope, msgs, Boolean(session));
        if (session) await appendSaved(session, q, msgs);
        return { ok: true, action, questionKey: q, savedCount: msgs.length, persisted: saved !== null };
      }
      if (action === 'clear') {
        const cleared = clearHistory(state, scope, q);
        const remembered = savedByQuestion.get(q);
        if (remembered) {
          if (session) {
            if (remembered.scope === normalizeScope(scope)) savedByQuestion.delete(q);
          } else if (remembered.bound === false) {
            savedByQuestion.delete(q);
          }
        }
        if (getActiveQuestion(state, scope) === q) setActiveQuestion(state, scope, null);
        if (lastRestored && lastRestored.questionKey === q && lastRestored.scope === normalizeScope(scope)) {
          lastRestored = null;
        }
        return { ok: true, action, questionKey: q, cleared };
      }
      let decision = resumable(state, scope, q, resumEnabled);
      if (!decision.restored && resumEnabled === true && decision.reason === 'no-saved-history' && session) {
        const disk = await readSavedFromSession(sessionIdOf(session), q);
        if (disk) {
          saveHistory(state, scope, q, disk);
          decision = resumable(state, scope, q, resumEnabled);
        }
      }
      if (!decision.restored && resumEnabled === true && decision.reason === 'no-saved-history') {
        const remembered = savedByQuestion.get(q);
        if (remembered) {
          const stored = saveHistory(state, scope, q, remembered.messages);
          if (stored) decision = resumable(state, scope, q, resumEnabled);
        }
      }
      if (decision.restored) {
        setActiveQuestion(state, scope, q);
        lastRestored = { scope: normalizeScope(scope), questionKey: q };
      } else {
        if (getActiveQuestion(state, scope) === q) setActiveQuestion(state, scope, null);
        if (lastRestored && lastRestored.questionKey === q && lastRestored.scope === normalizeScope(scope)) {
          lastRestored = null;
        }
      }
      return {
        ok: true,
        action,
        questionKey: q,
        restored: decision.restored,
        reason: decision.reason,
        messages: decision.messages
      };
    }
  });

  ctx.on('session/event', async (...args) => {
    const { session, ev } = eventParts(args[0], args[1]);
    if (!ev) return;
    const type = typeof ev.type === 'string' ? ev.type : (typeof ev.kind === 'string' ? ev.kind : '');
    if (type.length === 0) return;
    const scope = sessionIdOf(session);
    const rawPayload = ev.data ?? ev.payload ?? ev;
    const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    if (type === 'user/message') {
      const q = normalizeQuestionKey(payload.questionKey ?? ev.questionKey);
      if (!q) return;
      setActiveQuestion(state, scope, q);
      if (resumEnabled === true && session && !getSavedHistory(state, scope, q)) {
        const disk = await readSavedFromSession(sessionIdOf(session), q);
        if (disk && getActiveQuestion(state, scope) === q) {
          saveHistory(state, scope, q, disk);
          rememberSaved(q, scope, disk, true);
        }
      }
      return;
    }
    if (!type.endsWith('/message')) return;
    const active = getActiveQuestion(state, scope);
    if (!active) return;
    const role = typeof payload.role === 'string' ? payload.role : type.split('/')[0];
    let content = null;
    if (typeof payload.content === 'string') {
      content = payload.content;
    } else if (typeof payload.text === 'string') {
      content = payload.text;
    }
    if (typeof role !== 'string' || role.trim().length === 0 || content === null || content.length === 0) return;
    const existing = getSavedHistory(state, scope, active) ?? [];
    const next = existing.concat([{ role: role.trim(), content }]);
    if (saveHistory(state, scope, active, next)) rememberSaved(active, scope, next, Boolean(session));
    if (session) await appendSaved(session, active, next);
  });

  ctx.effect(() => () => {
    state.histories.clear();
    state.active.clear();
    savedByQuestion.clear();
    lastRestored = null;
  });
}
