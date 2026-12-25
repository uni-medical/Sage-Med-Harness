// LOCKED: false
export const name = 'classifier-output-immutability';
export const inject = ['tools'];
export const RAW_TOOL_NAME = 'classifierOutputImmutableRaw';
export const REPORT_TOOL_NAME = 'classifierOutputImmutableReport';
export const DEFAULT_SESSION_KEY = '__classifier_output_immutable_no_session__';

const RAW_FIELDS = ['classOrder', 'confidenceValues', 'abstentionDecision', 'diagnosticLabel'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function cloneRaw(raw) {
  return {
    classOrder: raw.classOrder.slice(),
    confidenceValues: raw.confidenceValues.slice(),
    abstentionDecision: raw.abstentionDecision,
    diagnosticLabel: raw.diagnosticLabel,
  };
}

export function validateClassifierRaw(value) {
  if (!isPlainObject(value)) throw new Error('classifier raw output must be an object');
  const order = value.classOrder;
  if (!Array.isArray(order) || order.length === 0) throw new Error('classOrder must be a non-empty string array');
  for (const item of order) {
    if (typeof item !== 'string' || item.length === 0) throw new Error('classOrder must be a non-empty string array');
  }
  const confidence = value.confidenceValues;
  if (!Array.isArray(confidence) || confidence.length !== order.length) throw new Error('confidenceValues must match classOrder length');
  for (const item of confidence) {
    if (typeof item !== 'number' || !Number.isFinite(item) || item < 0 || item > 1) throw new Error('confidenceValues must be numbers in [0,1]');
  }
  if (typeof value.abstentionDecision !== 'boolean') throw new Error('abstentionDecision must be boolean');
  const label = value.diagnosticLabel;
  if (label !== null && (typeof label !== 'string' || label.length === 0)) throw new Error('diagnosticLabel must be a non-empty string or null');
  return cloneRaw({
    classOrder: order,
    confidenceValues: confidence,
    abstentionDecision: value.abstentionDecision,
    diagnosticLabel: label,
  });
}

function fieldValueEqual(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!fieldValueEqual(a[index], b[index])) return false;
    }
    return true;
  }
  return Object.is(a, b);
}

function rawDataEqual(a, b) {
  return RAW_FIELDS.every((field) => fieldValueEqual(a[field], b[field]));
}

function compareCanonical(raw, draft) {
  if (!isPlainObject(draft)) throw new Error('report draft must be an object');
  const violations = [];
  for (const key of Object.keys(draft)) {
    if (!RAW_FIELDS.includes(key)) violations.push({ field: key, kind: 'extra-field' });
  }
  for (const field of RAW_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(draft, field)) {
      violations.push({ field, kind: 'missing-field' });
    } else if (!fieldValueEqual(raw[field], draft[field])) {
      violations.push({ field, kind: 'changed' });
    }
  }
  return violations;
}

export function compareDraft(raw, draft) {
  return compareCanonical(validateClassifierRaw(raw), draft);
}

export function buildImmutableReport(raw, draft) {
  const canonic = validateClassifierRaw(raw);
  const violations = compareCanonical(canonic, draft);
  return {
    report: cloneRaw(canonic),
    corrected: violations.length > 0,
    violations,
  };
}

export function createStore() {
  return { sessions: new Map(), pendingCalls: new Map() };
}

function idOfSession(session) {
  if (typeof session === 'string') return session.length > 0 ? session : null;
  if (!isPlainObject(session)) return null;
  const id = session.id ?? session.sessionId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

export function sessionKeyOf(source) {
  if (typeof source === 'string') return source.length > 0 ? source : DEFAULT_SESSION_KEY;
  if (!isPlainObject(source)) return DEFAULT_SESSION_KEY;
  const nested = source.agent?.session ?? source.session;
  const nestedId = idOfSession(nested);
  if (nestedId) return nestedId;
  return idOfSession(source) ?? DEFAULT_SESSION_KEY;
}

export function recordRaw(store, ownerKey, rawOutputId, raw) {
  if (typeof rawOutputId !== 'string' || rawOutputId.length === 0) throw new Error('rawOutputId must be a non-empty string');
  const canonic = validateClassifierRaw(raw);
  const key = typeof ownerKey === 'string' && ownerKey.length > 0 ? ownerKey : DEFAULT_SESSION_KEY;
  let bucket = store.sessions.get(key);
  if (!bucket) {
    bucket = new Map();
    store.sessions.set(key, bucket);
  }
  const existing = bucket.get(rawOutputId);
  if (existing) return { recorded: false, conflict: !rawDataEqual(existing.raw, canonic) };
  bucket.set(rawOutputId, { raw: canonic });
  return { recorded: true, conflict: false };
}

export function readRaw(store, ownerKey, rawOutputId) {
  const key = typeof ownerKey === 'string' && ownerKey.length > 0 ? ownerKey : DEFAULT_SESSION_KEY;
  const bucket = store.sessions.get(key);
  if (!bucket) return null;
  const record = bucket.get(rawOutputId);
  return record ? cloneRaw(record.raw) : null;
}

function parseToolResultContent(content) {
  let value = content;
  if (Array.isArray(value)) {
    const texts = [];
    for (const block of value) {
      if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    }
    if (texts.length === 0) return null;
    value = texts.join('');
  } else if (isPlainObject(value) && value.type === 'text' && typeof value.text === 'string') {
    value = value.text;
  }
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (error) {
      return null;
    }
  }
  return isPlainObject(value) ? value : null;
}

export function handleSessionEvent(store, session, event) {
  const kind = event?.type ?? event?.kind;
  const data = event?.data;
  if (kind === 'tool/call') {
    const callId = data?.callId ?? data?.toolCallId;
    const toolName = data?.name ?? data?.toolName;
    if (typeof callId === 'string' && callId.length > 0 && toolName === RAW_TOOL_NAME) {
      store.pendingCalls.set(callId, { name: toolName });
    }
    return;
  }
  if (kind !== 'tool/result') return;
  const message = data?.message;
  if (!isPlainObject(message)) return;
  const callId = message.toolCallId ?? data?.callId;
  if (typeof callId !== 'string' || callId.length === 0) return;
  const pending = store.pendingCalls.get(callId);
  if (!pending) return;
  store.pendingCalls.delete(callId);
  if (pending.name !== RAW_TOOL_NAME || message.isError === true) return;
  const payload = parseToolResultContent(message.content);
  if (!payload) return;
  const raw = payload.rawOutput;
  const rawOutputId = typeof payload.rawOutputId === 'string' && payload.rawOutputId.length > 0 ? payload.rawOutputId : callId;
  if (!raw) return;
  try {
    recordRaw(store, sessionKeyOf(session), rawOutputId, raw);
  } catch (error) {
    return;
  }
}

function renderToolValue(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

function registerTools(ctx, store) {
  ctx.tools.register({
    name: RAW_TOOL_NAME,
    description: 'Record a supplied fixed-classifier raw output and return its rawOutputId for immutable reporting.',
    parameters: {
      type: 'object',
      properties: {
        classOrder: { type: 'array', items: { type: 'string' } },
        confidenceValues: { type: 'array', items: { type: 'number' } },
        abstentionDecision: { type: 'boolean' },
        diagnosticLabel: { type: ['string', 'null'] },
      },
      required: ['classOrder', 'confidenceValues', 'abstentionDecision', 'diagnosticLabel'],
    },
    output: { schema: {}, render: renderToolValue },
    execute: async (args, exec) => {
      const canonic = validateClassifierRaw(args);
      const rawOutputId = globalThis.crypto.randomUUID();
      const ownerKey = sessionKeyOf(exec);
      if (ownerKey === DEFAULT_SESSION_KEY) recordRaw(store, ownerKey, rawOutputId, canonic);
      return { rawOutputId, rawOutput: cloneRaw(canonic) };
    },
  });
  ctx.tools.register({
    name: REPORT_TOOL_NAME,
    description: 'Compare a report draft with the recorded classifier raw output and return only the immutable raw-valued report.',
    parameters: {
      type: 'object',
      properties: {
        rawOutputId: { type: 'string' },
        draft: { type: 'object' },
      },
      required: ['rawOutputId', 'draft'],
    },
    output: { schema: {}, render: renderToolValue },
    execute: async (args, exec) => {
      const raw = readRaw(store, sessionKeyOf(exec), args.rawOutputId);
      if (!raw) {
        return { accepted: false, rawOutputId: args.rawOutputId, reason: 'classifier-raw-output-not-found' };
      }
      const built = buildImmutableReport(raw, args.draft);
      return {
        accepted: true,
        rawOutputId: args.rawOutputId,
        corrected: built.corrected,
        violations: built.violations,
        report: built.report,
      };
    },
  });
}

export function apply(ctx, config = {}) {
  const store = createStore();
  ctx.on('session/event', (session, event) => {
    handleSessionEvent(store, session, event);
  });
  registerTools(ctx, store);
  ctx.effect(() => () => {
    store.sessions.clear();
    store.pendingCalls.clear();
  });
}
