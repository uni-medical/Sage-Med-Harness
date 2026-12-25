// LOCKED: false
export const name = 'eval-feedback-grounding-gate';

export const inject = ['tools'];

export const VERIFY_TOOL = 'evalFeedbackGroundingVerify';
export const STATE_TOOL = 'evalFeedbackGroundingState';
export const CONFIRM_TOOL = 'evalFeedbackGroundingConfirm';

const TOOL_PREFIX = 'evalFeedbackGrounding';
const DEFAULT_THRESHOLD = 0.9;

export function readConfirmThreshold(config) {
  const value = config && typeof config === 'object' ? config.confirmThreshold : undefined;
  return Number.isFinite(value) ? value : DEFAULT_THRESHOLD;
}

export function isExactQuote(note, quote) {
  return typeof note === 'string' && typeof quote === 'string' && quote.length > 0 && note.indexOf(quote) >= 0;
}

export function evaluateClaims(note, candidates, options = {}) {
  const threshold = readConfirmThreshold(options);
  const noteText = typeof note === 'string' ? note : '';
  const list = Array.isArray(candidates) ? candidates : [];
  const fields = [];
  const rejected = [];
  const unknown = [];
  const confirmationRequests = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const c = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const field = typeof c.field === 'string' && c.field.length > 0 ? c.field : '#' + i;
    const confidence = Number.isFinite(c.confidence) ? c.confidence : null;
    const critical = c.decisionCritical === true;
    const status = c.status === 'present' || c.status === 'absent' ? c.status : 'unknown';
    const q = c.quote;
    const quoteForOutput = typeof q === 'string' ? q : null;
    if (status === 'unknown') {
      fields.push({
        field: field,
        status: 'unknown',
        value: null,
        unit: null,
        quote: quoteForOutput,
        confidence: confidence,
        decisionCritical: critical,
        accepted: false,
        rejected: false,
        unknown: true,
        requiresConfirmation: false,
        reason: 'extractor_unknown'
      });
      unknown.push(field);
      continue;
    }
    if (!isExactQuote(noteText, q)) {
      const reason = typeof q !== 'string' || q.length === 0 ? 'missing_or_empty_quote' : 'quote_mismatch';
      fields.push({
        field: field,
        status: 'unknown',
        value: null,
        unit: null,
        quote: quoteForOutput,
        confidence: confidence,
        decisionCritical: critical,
        accepted: false,
        rejected: true,
        unknown: true,
        requiresConfirmation: false,
        reason: reason
      });
      rejected.push({ field: field, quote: quoteForOutput, reason: reason });
      unknown.push(field);
      continue;
    }
    const requiresConfirmation = critical && confidence !== null && confidence < threshold;
    const entry = {
      field: field,
      status: status,
      value: c.value === undefined ? null : c.value,
      unit: c.unit === undefined ? null : c.unit,
      quote: q,
      confidence: confidence,
      decisionCritical: critical,
      accepted: true,
      rejected: false,
      unknown: false,
      requiresConfirmation: requiresConfirmation
    };
    if (requiresConfirmation) {
      confirmationRequests.push({
        field: field,
        value: entry.value,
        unit: entry.unit,
        confidence: confidence,
        threshold: threshold,
        reason: 'decision_critical_low_confidence'
      });
    }
    fields.push(entry);
  }
  let acceptedCount = 0;
  for (const f of fields) {
    if (f.accepted) acceptedCount += 1;
  }
  return {
    fields: fields,
    rejected: rejected,
    unknown: unknown,
    confirmationRequests: confirmationRequests,
    hasRejected: rejected.length > 0,
    acceptedCount: acceptedCount,
    unknownCount: unknown.length
  };
}

export function applyConfirmations(evaluation, answers) {
  if (!evaluation || !Array.isArray(evaluation.fields) || !Array.isArray(answers)) return evaluation;
  const byField = new Map();
  for (const answer of answers) {
    if (!answer || typeof answer !== 'object') continue;
    if (typeof answer.field !== 'string' || answer.field.length === 0) continue;
    if (answer.status !== 'present' && answer.status !== 'absent' && answer.status !== 'unknown') continue;
    byField.set(answer.field, answer);
  }
  if (byField.size === 0) return evaluation;
  let applied = false;
  const fields = evaluation.fields.map((f) => {
    const answer = byField.get(f.field);
    if (!answer || f.requiresConfirmation !== true) return f;
    applied = true;
    if (answer.status === 'unknown') {
      return {
        field: f.field,
        status: 'unknown',
        value: null,
        unit: null,
        quote: f.quote,
        confidence: f.confidence,
        decisionCritical: f.decisionCritical,
        accepted: false,
        rejected: false,
        unknown: true,
        requiresConfirmation: false,
        confirmed: true,
        reason: 'confirmation_unknown'
      };
    }
    return {
      field: f.field,
      status: answer.status,
      value: answer.value === undefined ? f.value : answer.value,
      unit: answer.unit === undefined ? f.unit : answer.unit,
      quote: f.quote,
      confidence: f.confidence,
      decisionCritical: f.decisionCritical,
      accepted: true,
      rejected: false,
      unknown: false,
      requiresConfirmation: false,
      confirmed: true
    };
  });
  if (!applied) return evaluation;
  const confirmationRequests = evaluation.confirmationRequests.filter((r) => !byField.has(r.field));
  const unknown = [];
  let acceptedCount = 0;
  for (const f of fields) {
    if (f.status === 'unknown') unknown.push(f.field);
    if (f.accepted) acceptedCount += 1;
  }
  return {
    fields: fields,
    rejected: evaluation.rejected,
    unknown: unknown,
    confirmationRequests: confirmationRequests,
    hasRejected: evaluation.hasRejected,
    acceptedCount: acceptedCount,
    unknownCount: unknown.length
  };
}

export function extractCandidatePayload(message, call) {
  if (!message || message.isError === true) return null;
  const value = parseContent(message.content);
  let note = value && typeof value.note === 'string' ? value.note : null;
  if (note === null && call && call.args && typeof call.args.note === 'string') note = call.args.note;
  let candidates = value && Array.isArray(value.candidates) ? value.candidates : null;
  if (candidates === null && value && Array.isArray(value.claims)) candidates = value.claims;
  if (note === null || candidates === null) return null;
  return { note: note, candidates: candidates };
}

export function sessionStateKey(session) {
  if (typeof session === 'string' && session.length > 0) return session;
  if (session && typeof session === 'object') {
    const id = session.id ?? session.sessionId ?? session.key;
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return 'default';
}

function parseMaybeJson(value) {
  if (typeof value === 'string') {
    if (value.length === 0) return null;
    try {
      return JSON.parse(value);
    } catch (error) {
      return null;
    }
  }
  if (value && typeof value === 'object') return value;
  return null;
}

function parseContent(content) {
  if (typeof content === 'string') return parseMaybeJson(content);
  if (Array.isArray(content)) {
    let text = '';
    for (const part of content) {
      if (part && part.type === 'text' && typeof part.text === 'string') text += part.text;
    }
    return parseMaybeJson(text);
  }
  if (content && typeof content === 'object') return content;
  return null;
}

function eventToolName(data) {
  if (!data || typeof data !== 'object') return null;
  if (typeof data.name === 'string') return data.name;
  if (typeof data.toolName === 'string') return data.toolName;
  if (data.tool && typeof data.tool.name === 'string') return data.tool.name;
  if (data.message && typeof data.message.toolName === 'string') return data.message.toolName;
  return null;
}

function renderValue(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

function emptyEvaluation() {
  return {
    fields: [],
    rejected: [],
    unknown: [],
    confirmationRequests: [],
    hasRejected: false,
    acceptedCount: 0,
    unknownCount: 0
  };
}

export function apply(ctx, config = {}) {
  const confirmThreshold = readConfirmThreshold(config);
  const state = new Map();
  const calls = new Map();
  const separator = String.fromCharCode(0);
  const callKey = (key, callId) => key + separator + callId;
  const sessionOf = (exec) => exec && exec.agent ? exec.agent.session : null;

  ctx.on('session/event', (session, event) => {
    const key = sessionStateKey(session);
    const type = event && event.type;
    const data = event && event.data ? event.data : {};
    if (type === 'tool/call') {
      const callId = data.callId ?? data.id;
      if (typeof callId !== 'string' || callId.length === 0) return;
      const name = eventToolName(data);
      const args = parseMaybeJson(data.arguments ?? data.args);
      calls.set(callKey(key, callId), { name: name, args: args });
      return;
    }
    if (type === 'tool/result') {
      const message = data.message ?? data;
      const callId = message.toolCallId ?? data.callId ?? message.callId;
      let call = null;
      if (typeof callId === 'string' && callId.length > 0) {
        const ck = callKey(key, callId);
        call = calls.get(ck) ?? null;
        calls.delete(ck);
      }
      const name = call && call.name ? call.name : eventToolName(data);
      if (typeof name === 'string' && name.indexOf(TOOL_PREFIX) === 0) return;
      const payload = extractCandidatePayload(message, call);
      if (!payload) return;
      state.set(key, evaluateClaims(payload.note, payload.candidates, { confirmThreshold: confirmThreshold }));
      return;
    }
    if (type === 'session/end' || type === 'session/close' || type === 'session/closed') {
      state.delete(key);
      const prefix = key + separator;
      for (const ck of Array.from(calls.keys())) {
        if (ck.indexOf(prefix) === 0) calls.delete(ck);
      }
    }
  });

  ctx.tools.register({
    name: VERIFY_TOOL,
    description: 'Verify candidate facts against exact source-note quotes; reject mismatches to unknown and emit confirmation requests for decision-critical low-confidence known values.',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string' },
        candidates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              field: { type: 'string' },
              status: { type: 'string' },
              value: {},
              unit: { type: 'string' },
              quote: { type: 'string' },
              confidence: { type: 'number' },
              decisionCritical: { type: 'boolean' }
            }
          }
        }
      },
      required: ['note', 'candidates']
    },
    output: { schema: {}, render: renderValue },
    execute: async (args, exec) => {
      const key = sessionStateKey(sessionOf(exec));
      const result = evaluateClaims(args.note, args.candidates, { confirmThreshold: confirmThreshold });
      state.set(key, result);
      return result;
    }
  });

  ctx.tools.register({
    name: STATE_TOOL,
    description: 'Read the latest grounding gate state for the current session.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: {}, render: renderValue },
    execute: async (_args, exec) => {
      const key = sessionStateKey(sessionOf(exec));
      return state.get(key) ?? emptyEvaluation();
    }
  });

  ctx.tools.register({
    name: CONFIRM_TOOL,
    description: 'Write normalized confirmation answers back into pending low-confidence candidate requests.',
    parameters: {
      type: 'object',
      properties: {
        answers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              field: { type: 'string' },
              status: { type: 'string' },
              value: {},
              unit: { type: 'string' }
            },
            required: ['field', 'status']
          }
        }
      },
      required: ['answers']
    },
    output: { schema: {}, render: renderValue },
    execute: async (args, exec) => {
      const key = sessionStateKey(sessionOf(exec));
      const current = state.get(key) ?? emptyEvaluation();
      const next = applyConfirmations(current, args.answers);
      state.set(key, next);
      return next;
    }
  });

  ctx.effect(() => () => {
    state.clear();
    calls.clear();
  });
}