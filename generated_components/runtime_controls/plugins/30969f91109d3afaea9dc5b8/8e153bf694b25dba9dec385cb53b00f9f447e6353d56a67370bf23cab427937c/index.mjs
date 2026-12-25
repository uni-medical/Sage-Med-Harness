// LOCKED: false
export const name = 'question-scoped-temporal-filter';
export const inject = ['tools'];
export const SERVICE_NAME = 'qstfAccess';
export const CODE_TASK = 'code-task';

const DEFAULT_SESSION_KEY = '__qstf_no_session__';

export function isProtectedToolName(toolName) {
  if (typeof toolName !== 'string' || !toolName.trim()) return false;
  const n = toolName.trim().toLowerCase();
  if (n.includes('run_sql_query') || n.includes('xray') || n.includes('radiograph') || n.includes('radiology')) return true;
  const prefixes = ['ehr.', 'sql.', 'image.', 'img.', 'xray.', 'radiology.', 'radiology.', 'chest_xray.', 'chestxray.'];
  for (const prefix of prefixes) {
    if (n.startsWith(prefix)) return true;
  }
  return false;
}

function toEpoch(value) {
  if (typeof value === 'number') return isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return isFinite(ms) ? ms : null;
  }
  return null;
}

export function validatePolicy(rawPolicy) {
  if (!rawPolicy || typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) return { ok: false, reason: 'qstf: policy object required' };
  const cutoffMs = toEpoch(rawPolicy.cutoff);
  if (cutoffMs === null) return { ok: false, reason: 'qstf: cutoff timestamp required' };
  const taskType = typeof rawPolicy.taskType === 'string' ? rawPolicy.taskType.trim() : '';
  if (!taskType) return { ok: false, reason: 'qstf: taskType required' };
  const predictCodes = taskType === CODE_TASK;
  let targetEncounterId = null;
  if (typeof rawPolicy.targetEncounterId === 'string') targetEncounterId = rawPolicy.targetEncounterId.trim();
  if (targetEncounterId === '') targetEncounterId = null;
  if (predictCodes && !targetEncounterId) return { ok: false, reason: 'qstf: targetEncounterId required for code-task' };
  return { ok: true, policy: { cutoffMs, taskType, predictCodes, targetEncounterId } };
}

function filterOne(item, policy) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const kind = typeof item.kind === 'string' && item.kind ? item.kind : 'record';
  if (kind === 'image') {
    const acquired = toEpoch(item.acquiredAt);
    if (acquired === null || acquired >= policy.cutoffMs) return null;
  } else if (kind === 'document' || kind === 'report') {
    const finalized = toEpoch(item.finalizedAt);
    if (finalized === null || finalized > policy.cutoffMs) return null;
  } else if (kind === 'record') {
    const available = toEpoch(item.availableAt);
    if (available === null || available >= policy.cutoffMs) return null;
  } else {
    return null;
  }
  const copy = { ...item };
  const encId = item.encounterId ?? item.encountId;
  if (policy.predictCodes && encId === policy.targetEncounterId) {
    if (Array.isArray(item.codes)) {
      copy.codes = item.codes.filter((code) => !code || typeof code !== 'object' || (code.codeType !== 'dx' && code.codeType !== 'px'));
    } else if (item.codes !== undefined) {
      copy.codes = [];
    }
  }
  if (policy.predictCodes && item.encounterId === policy.targetEncounterId) {
    if (Array.isArray(item.codes)) {
      copy.codes = item.codes.filter((code) => {
        if (!code || typeof code !== 'object') return true;
        return code.codeType !== 'dx' && code.codeType !== 'px';
      });
    } else if (item.codes !== undefined) {
      copy.codes = [];
    }
  }
  return copy;
}

export function filterItems(items, rawPolicy) {
  const checked = validatePolicy(rawPolicy);
  if (!checked.ok) return checked;
  if (!Array.isArray(items)) return { ok: false, reason: 'qstf: items must be an array' };
  const out = [];
  for (const item of items) {
    const filtered = filterOne(item, checked.policy);
    if (filtered !== null) out.push(filtered);
  }
  return { ok: true, items: out };
}

export function createQuestionTemporalStore(nextId) {
  let generateId = nextId;
  if (typeof generateId !== 'function') generateId = () => globalThis.crypto.randomUUID();
  const sessions = new Map();
  function keyOf(sessionId) {
    return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : DEFAULT_SESSION_KEY;
  }
  function clonePolicy(policy) {
    return { cutoffMs: policy.cutoffMs, taskType: policy.taskType, predictCodes: policy.predictCodes, targetEncounterId: policy.targetEncounterId };
  }
  function policiesEqual(a, b) {
    return a.cutoffMs === b.cutoffMs && a.taskType === b.taskType && a.predictCodes === b.predictCodes && a.targetEncounterId === b.targetEncounterId;
  }
  function ensureSession(key) {
    let session = sessions.get(key);
    if (!session) {
      session = { questions: new Map(), views: new Map(), activeQuestionId: null };
      sessions.set(key, session);
    }
    return session;
  }
  function clearViewsFor(session, questionId) {
    for (const viewId of Array.from(session.views.keys())) {
      const view = session.views.get(viewId);
      if (!questionId || view.questionId === questionId) session.views.delete(viewId);
    }
  }
  function setQuestionPolicy(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, reason: 'qstf: policy input object required' };
    const questionId = typeof input.questionId === 'string' ? input.questionId.trim() : '';
    if (!questionId) return { ok: false, reason: 'qstf: questionId required' };
    const checked = validatePolicy(input);
    if (!checked.ok) return checked;
    let viewId;
    try { viewId = generateId(); } catch (err) { return { ok: false, reason: 'qstf: view id generation failed' }; }
    if (typeof viewId !== 'string' || !viewId) return { ok: false, reason: 'qstf: view id generation failed' };
    const key = keyOf(input.sessionId);
    const session = ensureSession(key);
    clearViewsFor(session, questionId);
    const policy = clonePolicy(checked.policy);
    session.questions.set(questionId, policy);
    session.views.set(viewId, { questionId, policy });
    if (input.activate !== false) session.activeQuestionId = questionId;
    const sid = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : null;
    return { ok: true, sessionId: sid, questionId, viewId, policy: clonePolicy(policy) };
  }
  function clearQuestionPolicy(input = {}) {
    const key = keyOf(input && input.sessionId);
    const session = sessions.get(key);
    if (!session) return { ok: true, cleared: false };
    const questionId = input && typeof input.questionId === 'string' ? input.questionId.trim() : '';
    if (!questionId) {
      sessions.delete(key);
      return { ok: true, cleared: true };
    }
    if (session.activeQuestionId === questionId) session.activeQuestionId = null;
    session.questions.delete(questionId);
    clearViewsFor(session, questionId);
    if (session.questions.size === 0) sessions.delete(key);
    return { ok: true, cleared: true };
  }
  function getQuestionPolicy(input = {}) {
    const key = keyOf(input && input.sessionId);
    const session = sessions.get(key);
    if (!session) return { ok: false, reason: 'qstf: no temporal policy for session' };
    const qid = input && typeof input.questionId === 'string' && input.questionId ? input.questionId : session.activeQuestionId;
    if (!qid || !session.questions.has(qid)) return { ok: false, reason: 'qstf: question has no active temporal policy' };
    return { ok: true, questionId: qid, policy: clonePolicy(session.questions.get(qid)) };
  }
  function checkToolCall(input = {}) {
    const key = keyOf(input && input.sessionId);
    const session = sessions.get(key);
    if (!session) return { ok: false, reason: 'qstf: no question-scoped temporal policy for session' };
    const qid = input && typeof input.questionId === 'string' && input.questionId ? input.questionId : session.activeQuestionId;
    if (!qid) return { ok: false, reason: 'qstf: no active question for tool call' };
    const policy = session.questions.get(qid);
    if (!policy) return { ok: false, reason: 'qstf: question has no active temporal policy' };
    const viewId = input && typeof input.viewId === 'string' ? input.viewId : '';
    if (!viewId) return { ok: false, reason: 'qstf: missing qstfViewId for protected tool call' };
    const view = session.views.get(viewId);
    if (!view) return { ok: false, reason: 'qstf: unknown or revoked qstfViewId' };
    if (view.questionId !== qid) return { ok: false, reason: 'qstf: qstfViewId belongs to another question' };
    if (!policiesEqual(view.policy, policy)) return { ok: false, reason: 'qstf: stale qstfViewId' };
    return { ok: true, questionId: qid, policy: clonePolicy(policy) };
  }
  function filterView(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, reason: 'qstf: filter input object required' };
    const key = keyOf(input.sessionId);
    const session = sessions.get(key);
    if (!session) return { ok: false, reason: 'qstf: no temporal policy for view' };
    const viewId = typeof input.viewId === 'string' ? input.viewId : '';
    const view = session.views.get(viewId);
    if (!view) return { ok: false, reason: 'qstf: unknown or revoked qstfViewId' };
    const policy = session.questions.get(view.questionId);
    if (!policy) return { ok: false, reason: 'qstf: question policy no longer active' };
    if (!policiesEqual(view.policy, policy)) return { ok: false, reason: 'qstf: stale qstfViewId' };
    const filtered = filterItems(input.items, { cutoff: policy.cutoffMs, taskType: policy.taskType, targetEncounterId: policy.targetEncounterId });
    if (!filtered.ok) return filtered;
    return { ok: true, questionId: view.questionId, items: filtered.items };
  }
  return { setQuestionPolicy, clearQuestionPolicy, getQuestionPolicy, checkToolCall, filterView };
}

function readArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch (err) {}
  }
  return null;
}

function isProtectedToolCall(toolName, args) {
  if (isProtectedToolName(toolName)) return true;
  if (!args) return false;
  return typeof args.questionId === 'string' || typeof args.qstfViewId === 'string';
}

export function apply(ctx, config = {}) {
  const store = createQuestionTemporalStore(() => globalThis.crypto.randomUUID());
  const service = {
    setQuestionPolicy(input) { return store.setQuestionPolicy(input); },
    clearQuestionPolicy(input) { return store.clearQuestionPolicy(input); },
    filterView(input) { return store.filterView(input); },
    getQuestionPolicy(input) { return store.getQuestionPolicy(input); }
  };
  ctx.provide(SERVICE_NAME, service);
  const dispose = ctx.tools.guard((exec) => {
    try {
      const args = readArguments(exec ? exec.arguments : undefined);
      if (!isProtectedToolCall(exec ? exec.name : undefined, args)) return undefined;
      if (!args) return { reason: 'qstf: protected tool arguments are not readable' };
      const agent = exec && exec.agent;
      const session = agent && agent.session;
      const sessionId = session && typeof session.id === 'string' ? session.id : undefined;
      const questionId = typeof args.questionId === 'string' && args.questionId ? args.questionId : undefined;
      const viewId = typeof args.qstfViewId === 'string' ? args.qstfViewId : undefined;
      const verdict = store.checkToolCall({ sessionId, questionId, viewId });
      if (verdict.ok) return undefined;
      return { reason: verdict.reason };
    } catch (err) {
      const message = err && typeof err.message === 'string' ? err.message : String(err);
      return { reason: 'qstf: temporal access control error: ' + message };
    }
  });
  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
  });
}