// LOCKED: false
export const name = 'carenli-evaluation-feedback';
export const inject = ['tools'];
export const submitToolName = 'carenliEvalFeedbackSubmit';
export const gateToolName = 'carenliEvalFeedbackGate';
const DEFAULT_SESSION_KEY = '__carenli_eval_feedback_isolated__';
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function cloneCandidate(candidate) {
  if (!isPlainObject(candidate)) throw new Error('candidate must be an object');
  if (typeof candidate.label !== 'string') throw new Error('candidate.label must be a string');
  if (!Array.isArray(candidate.trace)) throw new Error('candidate.trace must be an array');
  for (let i = 0; i < candidate.trace.length; i += 1) {
    if (typeof candidate.trace[i] !== 'string') throw new Error('candidate.trace[' + i + '] must be a string');
  }
  return { ...candidate, label: candidate.label, trace: candidate.trace.slice() };
}
function cloneCritiques(list, fieldName) {
  if (!Array.isArray(list)) throw new Error(fieldName + ' must be an array');
  const result = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!isPlainObject(item)) throw new Error(fieldName + '[' + i + '] must be an object');
    if (item.op === 'set-label' || item.op === 'append') {
      if (typeof item.text !== 'string') throw new Error(fieldName + '[' + i + '].text must be a string');
      result.push({ op: item.op, text: item.text });
    } else if (item.op === 'replace' || item.op === 'remove') {
      if (!Number.isInteger(item.index) || item.index < 0) throw new Error(fieldName + '[' + i + '].index must be a non-negative integer');
      if (item.op === 'replace') {
        if (typeof item.text !== 'string') throw new Error(fieldName + '[' + i + '].text must be a string');
        result.push({ op: 'replace', index: item.index, text: item.text });
      } else {
        result.push({ op: 'remove', index: item.index });
      }
    } else {
      throw new Error(fieldName + '[' + i + '].op is not supported');
    }
  }
  return result;
}
export function computeFeedback(candidate, v, cf, cp) {
  if (typeof v !== 'boolean') throw new Error('v must be a boolean');
  const factCritiques = cloneCritiques(cf, 'cf');
  const patternCritiques = cloneCritiques(cp, 'cp');
  const next = cloneCandidate(candidate);
  if (!v) return { action: 'pass', changed: false, candidate: next };
  let changed = false;
  const all = factCritiques.concat(patternCritiques);
  for (let i = 0; i < all.length; i += 1) {
    const patch = all[i];
    if (patch.op === 'set-label') {
      if (next.label !== patch.text) {
        next.label = patch.text;
        changed = true;
      }
    } else if (patch.op === 'append') {
      next.trace.push(patch.text);
      changed = true;
    } else if (patch.op === 'replace') {
      if (patch.index >= next.trace.length) throw new Error('trace index out of range: ' + patch.index);
      if (next.trace[patch.index] !== patch.text) {
        next.trace[patch.index] = patch.text;
        changed = true;
      }
    } else {
      if (patch.index >= next.trace.length) throw new Error('trace index out of range: ' + patch.index);
      next.trace.splice(patch.index, 1);
      changed = true;
    }
  }
  return { action: 'refined', changed, candidate: next };
}
function sessionKeyOfExec(exec) {
  const id = exec?.agent?.session?.id;
  if (typeof id === 'string' && id.length > 0) return id;
  if (typeof id === 'number') return String(id);
  if (typeof exec?.sessionId === 'string' && exec.sessionId.length > 0) return exec.sessionId;
  return DEFAULT_SESSION_KEY;
}
function sessionKeyOf(session) {
  const id = session?.id;
  if (typeof id === 'string' && id.length > 0) return id;
  if (typeof id === 'number') return String(id);
  return DEFAULT_SESSION_KEY;
}
function bucketFor(store, sessionKey) {
  let bucket = store.get(sessionKey);
  if (!bucket) {
    bucket = new Map();
    store.set(sessionKey, bucket);
  }
  return bucket;
}
function recordVerdict(store, sessionKey, args) {
  if (!isPlainObject(args)) throw new Error('verdict must be an object');
  if (typeof args.candidateId !== 'string' || args.candidateId.length === 0) throw new Error('candidateId must be a non-empty string');
  if (typeof args.v !== 'boolean') throw new Error('v must be a boolean');
  const candidate = cloneCandidate(args.candidate);
  const cf = cloneCritiques(args.cf, 'cf');
  const cp = cloneCritiques(args.cp, 'cp');
  bucketFor(store, sessionKey).set(args.candidateId, { candidate, v: args.v, cf, cp });
}
function contentText(content) {
  if (typeof content === 'string') return content;
  if (content && typeof content.text === 'string') return content.text;
  if (Array.isArray(content)) {
    let text = '';
    for (let i = 0; i < content.length; i += 1) {
      const part = content[i];
      if (typeof part === 'string') text += part;
      else if (part && typeof part.text === 'string') text += part.text;
    }
    return text.length > 0 ? text : null;
  }
  return null;
}
export async function apply(ctx, config = {}) {
  const store = new Map();
  const callNames = new Map();
  const verifierToolName = config?.verifierToolName ?? null;
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];
  ctx.tools.register({
    name: submitToolName,
    description: '接收并记录上游核查器对候选 (label, trace) 的信号 v 与批评 cf、cp；v=true 时由放行门按批评做最小修正，v=false 时原样交付。',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string' },
        candidate: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            trace: { type: 'array', items: { type: 'string' } }
          },
          required: ['label', 'trace']
        },
        v: { type: 'boolean' },
        cf: { type: 'array', items: { type: 'object' } },
        cp: { type: 'array', items: { type: 'object' } }
      },
      required: ['candidateId', 'candidate', 'v', 'cf', 'cp']
    },
    output: { schema: {}, render },
    execute: async (args, exec) => {
      recordVerdict(store, sessionKeyOfExec(exec), args);
      return { accepted: true, candidateId: args.candidateId, status: args.v ? 'flagged' : 'clear' };
    }
  });
  ctx.tools.register({
    name: gateToolName,
    description: '放行前读取同一会话与候选的核查记录；v=true 时应用 cf、cp 的最小结构编辑并交付修正后候选，v=false 时原样交付；无记录则拒绝放行。',
    parameters: {
      type: 'object',
      properties: { candidateId: { type: 'string' } },
      required: ['candidateId']
    },
    output: { schema: {}, render },
    execute: async (args, exec) => {
      if (!isPlainObject(args) || typeof args.candidateId !== 'string' || args.candidateId.length === 0) throw new Error('candidateId must be a non-empty string');
      const key = sessionKeyOfExec(exec);
      const bucket = store.get(key);
      const record = bucket ? bucket.get(args.candidateId) : undefined;
      if (!record) return { allowed: false, reason: 'no-evaluation', candidateId: args.candidateId };
      const outcome = computeFeedback(record.candidate, record.v, record.cf, record.cp);
      bucket.delete(args.candidateId);
      if (bucket.size === 0) store.delete(key);
      return { allowed: true, candidateId: args.candidateId, action: outcome.action, changed: outcome.changed, candidate: outcome.candidate };
    }
  });
  ctx.on('session/event', (session, event) => {
    const kind = event?.type;
    const data = event?.data ?? {};
    if (kind === 'tool/call') {
      const callId = data.callId;
      const toolName = data.name ?? data.toolName ?? data.tool?.name;
      if (typeof callId === 'string' && typeof toolName === 'string') callNames.set(callId, toolName);
      return;
    }
    if (kind !== 'tool/result') return;
    const message = data.message ?? {};
    const callId = message.toolCallId ?? data.callId;
    const toolName = typeof callId === 'string' ? callNames.get(callId) : undefined;
    if (typeof callId === 'string') callNames.delete(callId);
    if (typeof verifierToolName !== 'string' || verifierToolName.length === 0) return;
    if (toolName !== verifierToolName || message.isError === true) return;
    const text = contentText(message.content);
    if (!text) return;
    try {
      const payload = JSON.parse(text);
      if (isPlainObject(payload) && typeof payload.candidateId === 'string') {
        recordVerdict(store, sessionKeyOf(session), payload);
      }
    } catch {
    }
  });
  ctx.effect(() => () => {
    store.clear();
    callNames.clear();
  });
}
