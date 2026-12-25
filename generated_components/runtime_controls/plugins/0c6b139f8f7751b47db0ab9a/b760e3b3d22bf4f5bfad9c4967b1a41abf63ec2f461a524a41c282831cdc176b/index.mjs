// LOCKED: false
export const name = 'retrieval-evidence-integration-control';
export const inject = ['systemPrompt', 'tools'];

const SERVICE_NAME = 'retrievalEvidenceIntegrationControl';
const DEFAULT_SCOPE = '__retrieval_default__';
const SECTION_NAME = SERVICE_NAME + '-evidence';
const NL = String.fromCharCode(10);

function nonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validSc(sessionId) {
  if (sessionId === undefined || sessionId === null) return DEFAULT_SCOPE;
  const id = nonEmptyString(sessionId);
  if (!id) throw new TypeError('sessionId must be a non-empty string when provided');
  return id;
}

function looseSc(sessionId) {
  const id = nonEmptyString(sessionId);
  return id ?? DEFAULT_SCOPE;
}

function sessionIdFrom(value) {
  if (typeof value === 'string') return nonEmptyString(value);
  if (!value || typeof value !== 'object') return null;
  return nonEmptyString(value.sessionId) ?? nonEmptyString(value.id) ?? nonEmptyString(value.session?.id);
}

function looksEvent(value) {
  return Boolean(value && typeof value === 'object' && (typeof value.type === 'string' || value.data != null || value.payload != null));
}

function resolveSessionEvent(first, second) {
  let event = null;
  if (looksEvent(first)) event = first;
  else if (looksEvent(second)) event = second;
  if (!event) return null;
  let session = null;
  if (event === first) {
    session = second && typeof second === 'object' && !looksEvent(second) ? second : (event.session ?? null);
  } else {
    session = first && typeof first === 'object' && !looksEvent(first) ? first : (event.session ?? null);
  }
  const sid = sessionIdFrom(session);
  const fallback = nonEmptyString(event.sessionId) ?? nonEmptyString(event.data ? event.data.sessionId : null) ?? sessionIdFrom(event.session);
  return { sessionId: looseSc(sid ?? fallback), event };
}

function scopeFromAssemble(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return DEFAULT_SCOPE;
  const session = assembleCtx.session;
  const sessionText = typeof session === 'string' ? session : null;
  const id = nonEmptyString(assembleCtx.sessionId)
    ?? nonEmptyString(sessionText)
    ?? nonEmptyString(session?.sessionId)
    ?? nonEmptyString(session?.id);
  return id ?? DEFAULT_SCOPE;
}

function errorMessage(error) {
  if (typeof error === 'string') return error;
  if (error && typeof error.message === 'string') return error.message;
  return 'unknown error';
}

export function chooseRetrievalAction(input) {
  if (!input || typeof input !== 'object') throw new TypeError('decision input must be an object');
  if (typeof input.enabled !== 'boolean' || typeof input.needEvidence !== 'boolean' || typeof input.retrievalReady !== 'boolean') {
    throw new TypeError('enabled, needEvidence and retrievalReady must be boolean');
  }
  if (typeof input.recordCount !== 'number' || !Number.isInteger(input.recordCount) || input.recordCount < 0) {
    throw new TypeError('recordCount must be a non-negative integer');
  }
  if (!input.enabled) return 'skip-disabled';
  if (!input.needEvidence) return 'skip-not-needed';
  if (input.recordCount > 0) return 'already-supported';
  if (!input.retrievalReady) return 'mark-insufficient';
  return 'retrieve';
}

export function normalizeEvidenceRecords(raw) {
  const rawItems = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray(raw.evidence) ? raw.evidence : []);
  const items = [];
  const seen = new Set();
  let rejected = 0;
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') { rejected += 1; continue; }
    const id = nonEmptyString(item.id);
    const sourceRef = nonEmptyString(item.sourceRef);
    const text = nonEmptyString(item.text);
    if (!id || !sourceRef || !text || seen.has(id)) { rejected += 1; continue; }
    seen.add(id);
    items.push({ id, sourceRef, text });
  }
  return { items, rejected };
}

export function buildCitations(items) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  const citations = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item || typeof item !== 'object') throw new TypeError('each item must be an object');
    const id = nonEmptyString(item.id);
    const sourceRef = nonEmptyString(item.sourceRef);
    if (!id || !sourceRef) throw new TypeError('each item requires id and sourceRef');
    citations.push({ label: 'E' + (index + 1), evId: id, sourceRef });
  }
  return citations;
}

export function renderEvidenceSection(view) {
  if (!view || typeof view !== 'object') throw new TypeError('view must be an object');
  if (typeof view.enabled !== 'boolean' || typeof view.needEvidence !== 'boolean') {
    throw new TypeError('enabled and needEvidence must be boolean');
  }
  if (view.items !== undefined && !Array.isArray(view.items)) throw new TypeError('items must be an array');
  const items = view.items ?? [];
  if (!view.enabled || !view.needEvidence) return '';
  if (items.length === 0) {
    const reasonText = nonEmptyString(view.reason);
    return '[' + SERVICE_NAME + '] Evidence insufficient: no external evidence retrieved'
      + (reasonText ? ' [' + reasonText + ']' : '') + '. Do not fabricate citations or sources.';
  }
  const citations = buildCitations(items);
  const lines = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const id = nonEmptyString(item.id);
    const sourceRef = nonEmptyString(item.sourceRef);
    const text = nonEmptyString(item.text);
    if (!id || !sourceRef || !text) throw new TypeError('each item requires id, sourceRef and text');
    lines.push('[' + citations[index].label + '] ' + text + ' (record=' + id + '; sourceRef=' + sourceRef + ')');
  }
  const associations = citations.map((citation) => '[' + citation.label + '] -> ' + citation.sourceRef + ' (' + citation.evId + ')').join('; ');
  return [
    '[' + SERVICE_NAME + '] Supporting evidence (cite only these records):',
    ...lines,
    'Citation associations: ' + associations,
    'Do not fabricate external citations.'
  ].join(NL);
}

export function apply(ctx, config = {}) {
  const cfg = config ?? {};
  if (cfg.enabled !== undefined && typeof cfg.enabled !== 'boolean') throw new TypeError('config.enabled must be boolean');
  if (cfg.retrievalTool !== undefined && !nonEmptyString(cfg.retrievalTool)) throw new TypeError('config.retrievalTool must be a non-empty string');
  if (cfg.retrievalParam !== undefined && !nonEmptyString(cfg.retrievalParam)) throw new TypeError('config.retrievalParam must be a non-empty string');
  let enabled = cfg.enabled ?? true;
  const toolName = nonEmptyString(cfg.retrievalTool);
  const paramName = nonEmptyString(cfg.retrievalParam);
  const states = new Map();

  const stateFor = (scope) => {
    let state = states.get(scope);
    if (!state) {
      state = { needEvidence: false, requestId: null, query: '', records: [], callTrace: null, reason: null };
      states.set(scope, state);
    }
    return state;
  };

  const snapshotFor = (scope) => {
    const state = stateFor(scope);
    const status = !enabled ? 'disabled' : !state.needEvidence ? 'not-needed' : state.records.length > 0 ? 'ready' : 'insufficient';
    const activeRecords = enabled && state.needEvidence ? state.records : [];
    const visibleEvidence = activeRecords.map((record) => ({ id: record.id, sourceRef: record.sourceRef, text: record.text }));
    const citations = visibleEvidence.length > 0 ? buildCitations(visibleEvidence) : [];
    return {
      enabled,
      status,
      needEvidence: state.needEvidence,
      requestId: state.requestId,
      query: state.query,
      evidence: visibleEvidence,
      citations,
      callTrace: enabled && state.callTrace ? { ...state.callTrace } : null,
      reason: status === 'insufficient' ? state.reason : null
    };
  };

  const changeEnabled = (value) => {
    if (typeof value !== 'boolean') throw new TypeError('enabled must be boolean');
    enabled = value;
    if (!value) {
      for (const state of states.values()) {
        state.records = [];
        state.callTrace = null;
        state.reason = null;
      }
    }
    return snapshotFor(DEFAULT_SCOPE);
  };

  const storeEvidence = (recordsInput, options = {}) => {
    const opts = options ?? {};
    if (typeof opts !== 'object' || Array.isArray(opts)) throw new TypeError('options must be an object');
    const scope = validSc(opts.sessionId);
    const state = stateFor(scope);
    const normalized = normalizeEvidenceRecords(recordsInput);
    if (!enabled || !state.needEvidence) return snapshotFor(scope);
    state.records = normalized.items;
    state.reason = normalized.items.length > 0 ? null : 'no-evidence-retrieved';
    return snapshotFor(scope);
  };

  const evaluateRequest = async (input = {}) => {
    const request = input ?? {};
    if (typeof request !== 'object' || Array.isArray(request)) throw new TypeError('request input must be an object');
    if (typeof request.needEvidence !== 'boolean') throw new TypeError('needEvidence must be boolean');
    let requestId = null;
    if (request.requestId !== undefined) {
      requestId = nonEmptyString(request.requestId);
      if (!requestId) throw new TypeError('requestId must be a non-empty string when provided');
    }
    let query = '';
    if (request.query !== undefined) {
      if (typeof request.query !== 'string') throw new TypeError('query must be a string when provided');
      query = request.query.trim();
    }
    const scope = validSc(request.sessionId);
    const state = stateFor(scope);
    state.needEvidence = request.needEvidence;
    state.requestId = requestId;
    state.query = query;
    state.records = [];
    state.callTrace = null;
    state.reason = null;
    const retrievalReady = Boolean(query && toolName && paramName);
    const action = chooseRetrievalAction({
      enabled,
      needEvidence: state.needEvidence,
      recordCount: state.records.length,
      retrievalReady
    });
    if (action === 'skip-disabled' || action === 'skip-not-needed' || action === 'already-supported') return snapshotFor(scope);
    if (action === 'mark-insufficient') {
      if (!query) state.reason = 'missing-query';
      else if (!toolName) state.reason = 'missing-config:retrievalTool';
      else if (!paramName) state.reason = 'missing-config:retrievalParam';
      else state.reason = 'retrieval-not-ready';
      return snapshotFor(scope);
    }
    let definitions = null;
    try {
      definitions = ctx.tools.definitions(request.agent);
    } catch (error) {
      definitions = null;
    }
    const registered = Array.isArray(definitions) && definitions.some((definition) => definition && definition.name === toolName);
    if (!registered) {
      state.reason = 'retrieval-tool-unavailable';
      return snapshotFor(scope);
    }
    let callId = null;
    let batch = null;
    try {
      callId = globalThis.crypto.randomUUID();
      const toolArgs = {};
      toolArgs[paramName] = query;
      const batchInput = {
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(toolArgs) }],
        signal: new AbortController().signal
      };
      if (request.agent) batchInput.agent = request.agent;
      batch = await ctx.tools.execute(batchInput);
    } catch (error) {
      state.callTrace = { id: callId, toolName, query, status: 'tool-error', recordCount: 0, error: errorMessage(error) };
      state.reason = 'retrieval-tool-error';
      return snapshotFor(scope);
    }
    const results = batch && Array.isArray(batch.results) ? batch.results : [];
    const hit = results.find((item) => item && item.callId === callId);
    if (!hit || !hit.result) {
      state.callTrace = { id: callId, toolName, query, status: 'no-result', recordCount: 0 };
      state.reason = 'no-evidence-retrieved';
      return snapshotFor(scope);
    }
    const result = hit.result;
    if (result.isError === true) {
      state.callTrace = { id: callId, toolName, query, status: 'tool-error', recordCount: 0, error: errorMessage(result.error) };
      state.reason = 'retrieval-tool-error';
      return snapshotFor(scope);
    }
    const normalized = normalizeEvidenceRecords(result.value);
    state.records = normalized.items;
    state.callTrace = { id: callId, toolName, query, status: normalized.items.length > 0 ? 'success' : 'empty', recordCount: normalized.items.length };
    state.reason = normalized.items.length > 0 ? null : 'no-evidence-retrieved';
    return snapshotFor(scope);
  };

  ctx.provide(SERVICE_NAME, {
    getState(sessionId) { return snapshotFor(validSc(sessionId)); },
    setEnabled(value) { return changeEnabled(value); },
    handleRequest(input) { return evaluateRequest(input); },
    acceptEvidence(records, options) { return storeEvidence(records, options); },
    reset(sessionId) { states.delete(validSc(sessionId)); }
  });

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 520,
    text: (assembleCtx) => {
      const scope = scopeFromAssemble(assembleCtx);
      const state = stateFor(scope);
      const items = enabled && state.needEvidence ? state.records : [];
      return renderEvidenceSection({
        enabled,
        needEvidence: state.needEvidence,
        items,
        reason: state.reason
      });
    }
  });

  ctx.on('session/event', async (first, second) => {
    const resolved = resolveSessionEvent(first, second);
    if (!resolved) return;
    const event = resolved.event;
    const data = event && typeof event === 'object' && event.data && typeof event.data === 'object' ? event.data : null;
    const payload = data && data.retrievalEvidenceIntegrationControl
      ? data.retrievalEvidenceIntegrationControl
      : (event ? event.retrievalEvidenceIntegrationControl : null);
    if (!payload || typeof payload !== 'object') return;
    if (payload.type === 'control-switch') {
      if (typeof payload.enabled !== 'boolean') return;
      changeEnabled(payload.enabled);
      return;
    }
    if (payload.type !== 'request-state') return;
    if (typeof payload.needEvidence !== 'boolean') return;
    if (payload.requestId !== undefined && !nonEmptyString(payload.requestId)) return;
    if (payload.query !== undefined && typeof payload.query !== 'string') return;
    await evaluateRequest({
      sessionId: resolved.sessionId,
      needEvidence: payload.needEvidence,
      requestId: payload.requestId,
      query: payload.query,
      agent: payload.agent ?? (event ? event.agent : undefined)
    });
  });

  ctx.effect(() => () => { states.clear(); });
}
