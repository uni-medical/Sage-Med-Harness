// LOCKED: false
export const name = 'tool-failure-request-refine';
export const inject = ['tools'];
export const controlToolName = 'tool_failure_request_refine_submit_failure';

const DEFAULT_REQUEST_FIELD = 'user_request';
const DEFAULT_SESSION_ID = 'tool-failure-request-refine:default';
const MAX_REMEMBERED_FAILURES = 64;
const DIAG_FIELDS = ['message', 'error', 'errors', 'diagnostics', 'reason', 'details', 'stderr', 'text', 'content', 'result', 'value'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asObject(value) {
  if (isObject(value)) return value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  try {
    const pars = JSON.parse(text);
    return isObject(pars) ? pars : null;
  } catch (_) {
    return null;
  }
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function errorMessage(error) {
  if (error && typeof error.message === 'string') return error.message;
  return String(error);
}

function hostUniqueId() {
  if (typeof globalThis === 'undefined' || !globalThis.crypto || typeof globalThis.crypto.randomUUID !== 'function') {
    throw new Error('globalThis.crypto.randomUUID is unavailable');
  }
  return globalThis.crypto.randomUUID();
}

function makeAbortSignal() {
  const ctor = (typeof AbortController === 'function' && AbortController)
    || (typeof globalThis !== 'undefined' && typeof globalThis.AbortController === 'function' && globalThis.AbortController);
  if (typeof ctor !== 'function') throw new Error('AbortController is unavailable');
  return new ctor().signal;
}

function collectDiagnosticText(value, parts, seen, depth) {
  if (depth > 5 || value == null) return;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text) parts.push(text);
    return;
  }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectDiagnosticText(item, parts, seen, depth + 1);
    return;
  }
  for (const key of DIAG_FIELDS) {
    if (value[key] !== undefined) collectDiagnosticText(value[key], parts, seen, depth + 1);
  }
}

export function diagnosticsText(value) {
  if (typeof value === 'string') return value.trim();
  const parts = [];
  collectDiagnosticText(value, parts, new Set(), 0);
  return parts.join('\n').trim();
}

function isFailurePayload(value, depth = 0) {
  if (!isObject(value) || depth > 3) return false;
  if (value.isError === true || value.ok === false || value.status === 'error' || value.status === 'failed' || value.failed === true) return true;
  if (value.error != null && value.error !== false && value.error !== '') return true;
  if (value.errors != null && value.errors !== false && value.errors !== '') return true;
  const nested = asObject(value.result);
  return nested ? isFailurePayload(nested, depth + 1) : false;
}

export function normalizeToolFailureEvent(session, event, options = {}) {
  const requestField = typeof options?.requestField === 'string' && options.requestField.trim()
    ? options.requestField
    : DEFAULT_REQUEST_FIELD;
  if (!isObject(event)) return null;
  const payload = asObject(event.data) ?? asObject(event.payload) ?? asObject(event.result) ?? event;
  if (!isFailurePayload(payload) && !isFailurePayload(event)) return null;
  const resultObj = asObject(payload.result);
  const toolName = firstString(
    payload.toolName, payload.tool?.name, payload.tool, payload.call?.name, payload.toolCall?.name,
    resultObj?.toolName, event.toolName, event.tool?.name, event.call?.name, event.toolCall?.name
  );
  if (!toolName) return null;
  const rawArgs = payload.arguments ?? payload.args ?? payload.input ?? payload.call?.arguments ?? payload.toolCall?.arguments
    ?? resultObj?.arguments ?? event.arguments ?? event.args ?? event.call?.arguments ?? event.toolCall?.arguments;
  let args = asObject(rawArgs);
  const topRequest = typeof payload.user_request === 'string'
    ? payload.user_request
    : (typeof payload.userRequest === 'string'
      ? payload.userRequest
      : (typeof event.user_request === 'string'
        ? event.user_request
        : (typeof event.userRequest === 'string' ? event.userRequest : null)));
  if (!args && topRequest !== null) args = {};
  if (!args) return null;
  const argRequest = typeof args[requestField] === 'string' ? args[requestField] : null;
  if (argRequest && topRequest !== null && argRequest !== topRequest) return null;
  const userRequest = argRequest ?? topRequest;
  if (typeof userRequest !== 'string' || !userRequest.trim()) return null;
  const diagCandidates = [
    payload.error, payload.errors, payload.diagnostics, payload.message, payload.stderr, payload.reason,
    resultObj?.error, resultObj?.errors, resultObj?.diagnostics, resultObj?.message, resultObj?.stderr,
    event.error, event.errors, event.diagnostics, event.message, event.stderr
  ];
  const texts = [];
  const seenTexts = new Set();
  for (const candidate of diagCandidates) {
    const text = diagnosticsText(candidate);
    if (text && !seenTexts.has(text)) {
      seenTexts.add(text);
      texts.push(text);
    }
  }
  const diagnostics = texts.join('\n').trim();
  const callId = firstString(
    payload.callId, payload.toolCallId, payload.requestId, payload.call?.id, payload.toolCall?.id,
    resultObj?.callId, event.callId, event.toolCallId, event.id
  );
  const sessionId = firstString(session?.id, event.sessionId, payload.sessionId) || DEFAULT_SESSION_ID;
  return { sessionId, toolName, callId, arguments: { ...args }, userRequest, diagnostics };
}

export function extractConstraints(diagnostics) {
  const text = diagnosticsText(diagnostics);
  if (!text) return [];
  const constraints = [];
  const seen = new Set();
  const constrainedParams = new Set();
  const add = (value) => {
    if (typeof value !== 'string') return;
    const clean = value.replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    constraints.push(clean);
  };
  const addParam = (param, format, example) => {
    const key = param.toLowerCase();
    if (constrainedParams.has(key)) return;
    if (example) {
      add(param + ' as ' + "'" + example + "'");
      constrainedParams.add(key);
    } else if (format) {
      add(param + ' as ' + format);
      constrainedParams.add(key);
    }
  };
  const paramNot = /\b([A-Za-z_][\w.-]*)\s+(?:parameter|argument|arg|field)\s+(?:is\s+)?not\s+(?:a|an)\s+([^.;\n()]+?)(?:\s*\(\s*e\.?g\.?[,:]?\s*["'`]?([^"'`\)\n]+)["'`]?\s*\))?(?=\s*[.;\n]|$)/gi;
  let match = null;
  while ((match = paramNot.exec(text)) !== null) {
    addParam(match[1], (match[2] || '').replace(/\s+/g, ' ').trim(), typeof match[3] === 'string' ? match[3].trim() : '');
  }
  const paramMust = /\b([A-Za-z_][\w.-]*)\s+(?:parameter|argument|arg|field)\s+(?:must|should)\s+be\s+([^.;\n()]+?)(?:\s*\(\s*e\.?g\.?[,:]?\s*["'`]?([^"'`\)\n]+)["'`]?\s*\))?(?=\s*[.;\n]|$)/gi;
  while ((match = paramMust.exec(text)) !== null) {
    addParam(match[1], (match[2] || '').replace(/\s+/g, ' ').trim(), typeof match[3] === 'string' ? match[3].trim() : '');
  }
  const mustBe = /\b([A-Za-z_][\w.-]*)\s+(?:must|should)\s+be\s+(?:a\s+|an\s+)?([^.;\n()]+?)(?:\s*\(\s*e\.?g\.?[,:]?\s*["'`]?([^"'`\)\n]+)["'`]?\s*\))?(?=\s*[.;\n]|$)/gi;
  while ((match = mustBe.exec(text)) !== null) {
    const param = match[1];
    const format = (match[2] || '').replace(/\s+/g, ' ').trim();
    const example = typeof match[3] === 'string' ? match[3].trim() : '';
    const key = param.toLowerCase();
    if (constrainedParams.has(key)) continue;
    if (example || /string|list|json|object|array/i.test(format)) {
      addParam(param, format, example);
    }
  }
  if (
    /\binvalid\s+input\s+linking\b/i.test(text)
    || /\bvalid\s+agent\s+inputs\b/i.test(text)
    || /\binvalid\s+inputs?\b/i.test(text)
    || /\bmissing\s+[\w.-]+\s+agent\b/i.test(text)
  ) {
    add('valid agent inputs');
  }
  return constraints;
}

export function buildRefinedRequest(originalRequest, constraints) {
  if (typeof originalRequest !== 'string') return originalRequest;
  const base = originalRequest.trim();
  if (!base || !Array.isArray(constraints) || constraints.length === 0) return originalRequest;
  const baseLower = base.toLowerCase();
  const missing = [];
  for (const value of constraints) {
    if (typeof value !== 'string') continue;
    const constraint = value.trim();
    if (!constraint) continue;
    const key = constraint.toLowerCase();
    if (baseLower.includes(key)) continue;
    if (missing.some((item) => item.toLowerCase() === key)) continue;
    missing.push(constraint);
  }
  if (missing.length === 0) return originalRequest;
  return base + ' with ' + missing.join(' and ');
}

export function planRefinement(input = {}) {
  const opts = isObject(input) ? input : {};
  const enabled = opts.enabled !== false;
  const originalRequest = opts.originalRequest;
  if (!enabled) return { intervened: false, reason: 'disabled', constraints: [], refinedRequest: typeof originalRequest === 'string' ? originalRequest : '' };
  if (typeof originalRequest !== 'string' || !originalRequest.trim()) return { intervened: false, reason: 'missing-user-request', constraints: [] };
  const diagText = diagnosticsText(opts.diagnostics);
  if (!diagText) return { intervened: false, reason: 'no-readable-diagnostics', constraints: [] };
  const constraints = extractConstraints(diagText);
  if (constraints.length === 0) return { intervened: false, reason: 'no-explicit-constraints', constraints: [] };
  const refinedRequest = buildRefinedRequest(originalRequest, constraints);
  if (refinedRequest === originalRequest) return { intervened: false, reason: 'no-request-change', constraints };
  return { intervened: true, constraints, refinedRequest };
}

export function createFailureProcessor(options = {}) {
  const opts = isObject(options) ? options : {};
  const enabled = opts.enabled !== false;
  const targetToolName = typeof opts.targetToolName === 'string' && opts.targetToolName.trim() ? opts.targetToolName : null;
  const requestField = typeof opts.requestField === 'string' && opts.requestField.trim() ? opts.requestField : DEFAULT_REQUEST_FIELD;
  const executeCall = opts.executeCall;
  const generateCallId = typeof opts.generateCallId === 'function' ? opts.generateCallId : hostUniqueId;
  const sessions = new Map();
  const stateFor = (sessionId) => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { processed: [] };
      sessions.set(sessionId, state);
    }
    return state;
  };
  const failureKey = (failure, originalRequest, diagnostics) => {
    const callId = typeof failure.callId === 'string' && failure.callId.trim() ? failure.callId : '';
    if (callId) return 'call:' + failure.toolName + ':' + callId;
    return 'failure:' + failure.toolName + ':' + originalRequest + ':' + diagnostics;
  };
  const handle = async (failure) => {
    if (enabled === false) return { intervened: false, reason: 'disabled' };
    if (!isObject(failure)) return { intervened: false, reason: 'invalid-failure' };
    if (typeof executeCall !== 'function') return { intervened: false, reason: 'tools-service-unavailable' };
    const toolName = typeof failure.toolName === 'string' ? failure.toolName.trim() : '';
    if (!toolName) return { intervened: false, reason: 'missing-tool-name' };
    if (targetToolName && toolName !== targetToolName) return { intervened: false, reason: 'tool-not-target' };
    let originalRequest = typeof failure.userRequest === 'string' ? failure.userRequest : '';
    let baseArgs = asObject(failure.arguments);
    if (!originalRequest.trim() && baseArgs && typeof baseArgs[requestField] === 'string') originalRequest = baseArgs[requestField];
    if (typeof originalRequest !== 'string' || !originalRequest.trim()) return { intervened: false, reason: 'missing-user-request' };
    if (!baseArgs) baseArgs = {};
    const rawDiagnostics = failure.diagnostics ?? '';
    const diagnostics = diagnosticsText(rawDiagnostics);
    const plan = planRefinement({ enabled: true, diagnostics, originalRequest });
    if (!plan.intervened) return { intervened: false, reason: plan.reason, originalRequest };
    const sessionId = typeof failure.sessionId === 'string' && failure.sessionId.trim() ? failure.sessionId : DEFAULT_SESSION_ID;
    const state = stateFor(sessionId);
    const key = failureKey(failure, originalRequest, diagnostics);
    if (state.processed.includes(key)) return { intervened: false, reason: 'seen-failure', originalRequest };
    let callId;
    try {
      callId = generateCallId();
      if (typeof callId !== 'string' || !callId.trim()) throw new Error('empty call id');
    } catch (error) {
      return { intervened: false, reason: 'call-id-unavailable', originalRequest, error: errorMessage(error) };
    }
    state.processed.push(key);
    if (state.processed.length > MAX_REMEMBERED_FAILURES) state.processed.shift();
    const newArgs = { ...baseArgs, [requestField]: plan.refinedRequest };
    let retry;
    try {
      retry = await executeCall({ toolName, arguments: newArgs, callId });
    } catch (error) {
      return {
        intervened: true,
        toolName,
        originalRequest,
        refinedRequest: plan.refinedRequest,
        constraints: plan.constraints,
        callId,
        retryError: errorMessage(error)
      };
    }
    return {
      intervened: true,
      toolName,
      originalRequest,
      refinedRequest: plan.refinedRequest,
      constraints: plan.constraints,
      callId,
      retry
    };
  };
  return {
    handle,
    cleanSession(sessionId) {
      if (typeof sessionId === 'string') sessions.delete(sessionId);
    },
    clear() {
      sessions.clear();
    }
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function' || typeof ctx.tools.execute !== 'function') {
    throw new Error('tools service is unavailable');
  }
  const opts = isObject(config) ? config : {};
  if (opts.enabled != null && typeof opts.enabled !== 'boolean') throw new Error('config.enabled must be a boolean');
  if (opts.toolName != null && (typeof opts.toolName !== 'string' || !opts.toolName.trim())) throw new Error('config.toolName must be a non-empty string');
  if (opts.requestField != null && (typeof opts.requestField !== 'string' || !opts.requestField.trim())) throw new Error('config.requestField must be a non-empty string');
  const enabled = opts.enabled !== false;
  const targetToolName = typeof opts.toolName === 'string' && opts.toolName.trim() ? opts.toolName.trim() : null;
  const requestField = typeof opts.requestField === 'string' && opts.requestField.trim() ? opts.requestField.trim() : DEFAULT_REQUEST_FIELD;
  const processor = createFailureProcessor({
    enabled,
    targetToolName,
    requestField,
    generateCallId: () => hostUniqueId(),
    executeCall: async (request) => {
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: request.callId,
          name: request.toolName,
          arguments: JSON.stringify(request.arguments)
        }],
        signal: makeAbortSignal()
      });
      const rows = Array.isArray(batch?.results) ? batch.results : [];
      const hit = rows.find((row) => row && row.callId === request.callId);
      if (!hit) return { isError: true, error: { message: 'tool-failure-request-refine retry result missing' } };
      return hit.result;
    }
  });
  ctx.on('session/event', (session, event) => {
    try {
      const type = event && typeof event === 'object' ? event.type : null;
      if (type === 'session/end' || type === 'session/close' || type === 'session/closed') {
        processor.cleanSession(session?.id);
        return;
      }
      if (!enabled) return;
      const failure = normalizeToolFailureEvent(session, event, { requestField });
      if (!failure) return;
      void processor.handle(failure).catch(() => {});
    } catch (_) {
      return;
    }
  }, { global: true });
  ctx.tools.register({
    name: controlToolName,
    description: 'Feed one synthetic abstract tool-failure event to the request-refinement controller and invoke the same host tool with the revised user_request when explicit diagnostic constraints are present.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional isolated controller session id.' },
        toolName: { type: 'string', description: 'Name of the failed target tool.' },
        callId: { type: 'string', description: 'Optional failed call id used for de-duplication.' },
        userRequest: { type: 'string', description: 'The user_request used by the failed call.' },
        diagnostics: { type: 'string', description: 'Readable diagnostic text from the failure.' },
        arguments: { type: 'object', description: 'Optional additional target-tool arguments to preserve.' }
      },
      required: ['toolName', 'userRequest', 'diagnostics']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isObject(args)) throw new Error('args must be an object');
      if (typeof args.toolName !== 'string' || !args.toolName.trim()) throw new Error('toolName must be a non-empty string');
      if (typeof args.userRequest !== 'string') throw new Error('userRequest must be a string');
      if (typeof args.diagnostics !== 'string') throw new Error('diagnostics must be a string');
      if (args.callId !== undefined && typeof args.callId !== 'string') throw new Error('callId must be a string');
      if (args.sessionId !== undefined && typeof args.sessionId !== 'string') throw new Error('sessionId must be a string');
      let extra = {};
      if (args.arguments !== undefined) {
        if (!isObject(args.arguments)) throw new Error('arguments must be an object');
        extra = args.arguments;
      }
      const sessionId = typeof args.sessionId === 'string' && args.sessionId.trim()
        ? args.sessionId
        : (typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : DEFAULT_SESSION_ID);
      const failure = {
        sessionId,
        toolName: args.toolName,
        callId: typeof args.callId === 'string' ? args.callId : '',
        arguments: { ...extra, [requestField]: args.userRequest },
        userRequest: args.userRequest,
        diagnostics: args.diagnostics
      };
      return await processor.handle(failure);
    }
  });
}
