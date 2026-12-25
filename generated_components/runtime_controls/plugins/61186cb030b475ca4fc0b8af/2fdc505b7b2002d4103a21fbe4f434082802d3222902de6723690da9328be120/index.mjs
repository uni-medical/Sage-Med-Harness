// LOCKED: false
import crypto from 'node:crypto';

export const name = 'orc-rettry-executor';
export const inject = ['tools'];

export const DEFAULT_MAX_RETRIES = 2;

export const DEFAULT_RETRYABLE_ERRORS = [
  'invalid_argument',
  'invalid_argument_format',
  'invalid_arguments',
  'invalid_input',
  'missing_argument',
  'missing_required',
  'missing_required_argument',
  'argument_parse_error',
  'argument_format_error',
  'temporary_failure',
  'temporary',
  'timeout',
  'transient_timeout',
  'network_error',
  'rate_limit',
  'incorrect_input',
  'incorrect_tool_target',
  'error',
];

export const NON_RETRYABLE_ERRORS = [
  'permission_denied',
  'permission_denied_globally',
  'permission_denied_globally_',
  'non_existent_tool',
  'non_existent_tool_globally',
  'non_existent_tool_globally_:::env::Exchange::5',
  'safety_violation_irrecovery_globally',
  'safety_violation',
  'unrecoverable',
  'unrecoverable_error',
  'fatal',
  'fatal_error',
  'argument_parse_error_globally_',
  'not_found',
  'missing_file',
  'file_not_found',
  'file_not_exist',
  'no_such_file',
  'no_such_directory',
  'invalid_parameters',
  'incorrect_tool',
  'timeouttemporary',
];

const stateBySession = new Map();
const stateByCall = new Map();
const configRef = { current: null };
let currentSessionKey = '__default__';

export function resolveSessionKey(exec) {
  const sid = exec?.agent?.session?.id ?? exec?.agent?.id;
  if (sid) return 'session:' + sid;
  return 'session:' + currentSessionKey;
}

export function setCurrentSessionKey(key) {
  currentSessionKey = key || '__default__';
}

export function getSessionState(sessionKey) {
  const k = sessionKey || '__default__';
  let s = stateBySession.get(k);
  if (!s) {
    s = { calls: new Map(), updatedAt: Date.now() };
    stateBySession.set(k, s);
  }
  return s;
}

export function getCallState(sessionKey, callId) {
  const s = getSessionState(sessionKey);
  let c = s.calls.get(callId);
  if (!c) {
    c = { count: 0, lastError: null, history: [], terminal: false, toolName: null };
    s.calls.set(callId, c);
  }
  return c;
}

export function clearCallState(sessionKey, callId) {
  const s = stateBySession.get(sessionKey || '__default__');
  if (s) s.calls.delete(callId);
}

export function clearSessionState(sessionKey) {
  stateBySession.delete(sessionKey || '__default__');
}

export function listSessionState(sessionKey) {
  const s = stateBySession.get(sessionKey || '__default__');
  if (!s) return [];
  const out = [];
  for (const [id, c] of s.calls.entries()) {
    out.push({ callId: id, toolName: c.toolName, count: c.count, terminal: c.terminal, lastError: c.lastError });
  }
  return out;
}

export function normalizeErrorKind(errorText, errorCode) {
  const raw = String(errorCode || errorText || '').toLowerCase();
  for (const n of NON_RETRYABLE_ERRORS) {
    if (raw.includes(n)) return 'non_retryable:' + n;
  }
  for (const r of DEFAULT_RETRYABLE_ERRORS) {
    if (raw.includes(r)) return r;
  }
  if (raw.includes('error')) return 'error';
  return 'unknown';
}

export function isRetryable({ errorText, errorCode, retryableErrors }) {
  const kind = normalizeErrorKind(errorText, errorCode);
  if (kind.startsWith('non_retryable:')) return { retryable: false, kind };
  const allow = retryableErrors ?? DEFAULT_RETRYABLE_ERRORS;
  for (const a of allow) {
    if (kind.includes(a)) return { retryable: true, kind };
  }
  return { retryable: false, kind };
}

export function unify(args, toolArgs) {
  let a = args;
  if (typeof a === 'string') {
    try { a = JSON.parse(a); } catch { a = { input: a }; }
  }
  if (!a || typeof a !== 'object') a = {};
  const out = {};
  for (const k of Object.keys(a)) out[k] = a[k];
  return out;
}

export function unifyToolName(toolArgs) {
  const s = String(toolArgs || '').trim();
  return s.replace(/[^a-zA-Z0-9\_;\s]/g, '');
}

export function adaptInputForTool(toolName, input, hint) {
  const out = JSON.parse(JSON.stringify(input ?? {}));
  const h = String(hint || '').toLowerCase();
  if (h.includes('cas') && !out.cas && !out.CAS) {
    const vals = Object.values(out);
    for (const v of vals) {
      const sv = String(v ?? '');
      const m = sv.match(/\b(\d{2,7})-(\d{2})-(\d)/);
      if (m) { out.cas = m[0]; break; }
    }
  }
  if (h.includes('file') && out.filePath && !out.path) {
    out.path = out.filePath;
    delete out.filePath;
  }
  if (h.includes('smi') && out.smiles && !out.smilesString) {
    out.smilesString = out.smiles;
    delete out.smiles;
  }
  return normalizeKeys(out);
}

export function normalizeKeys(obj) {
  const out = {};
  for (const k of Object.keys(obj)) {
    const camel = k.replace(/_(\w)/g, (_, c) => c ? c.toUpperCase() : '_');
    out[camel] = obj[k];
  }
  return out;
}

export function buildCallArguments(toolName, baseArgs, attempt) {
  const adapted = attempt === 0 ? baseArgs : adaptInputForTool(toolName, baseArgs, configRef.current?.hints?.[toolName]);
  return JSON.stringify(adapted ?? {});
}

export function makeRetryDecision({ callState, errorText, errorCode, maxRetries, retryableErrors }) {
  const verdict = isRetryable({ errorText, errorCode, retryableErrors });
  if (callState.count >= (maxRetries ?? DEFAULT_MAX_RETRIES)) {
    return { attempt: false, exhausted: true, kind: verdict.kind || verdict.kind || verdict.kind || verdict.kind };
  }
  if (!verdict.retryable) {
    return { attempt: false, exhausted: false, hard: true, kind: verdict.kind };
  }
  return { attempt: true, exhausted: false, hard: false, kind: verdict.kind, nextCount: callState.count + 1 };
}

export async function dispatchWithRetry({ ctx, toolName, baseArgs, callId, sessionKey, maxRetries, retryableErrors, exec }) {
  const sk = sessionKey || resolveSessionKey(exec);
  const cid = callId || ('dsp-' + crypto.randomUUID());
  const cs = getCallState(sk, cid);
  cs.toolName = toolName;
  let lastResult = null;
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const argsJson = attempt === 0 ? JSON.stringify(baseArgs ?? {}) : JSON.stringify(adaptInputForTool(toolName, baseArgs, configRef.current?.hints?.find?.(toolName)?.hint || ''));
    const res = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: cid + '-a' + attempt, name: toolName, arguments: argsJson }],
      signal: new AbortController().signal,
    });
    const entry = res?.results?.[0]?.result ?? null;
    const text = JSON.stringify(entry ?? '');
    const isErr = entry?.isError === true || (typeof entry === 'object' && entry?.error) || /error/i.test(text) && !/success/i.test(text);
    if (!isErr) {
      cs.count = 0;
      cs.terminal = true;
      cs.lastError = null;
      return { ok: true, result: entry, attempts: attempt + 1, recovered: attempt > 0, callId: cid };
    }
    lastError = { text, entry };
    cs.lastError = lastError;
    cs.count = attempt + 1;
    cs.history.push({ attempt, text });
    const decision = makeRetryDecision({
      callState: { count: attempt },
      errorText: text,
      errorCode: entry?.errorCode,
      maxRetries,
      retryableErrors,
    });
    if (!decision.attempt) {
      cs.terminal = true;
      return { ok: false, error: lastError, attempts: attempt + 1, recovered: false, reason: decision.hard ? 'non_retryable' : 'exhausted', callId: cid };
    }
  }
  cs.terminal = true;
  return { ok: false, error: lastError, attempts: (maxRetries + 1), recovered: false, reason: 'exhausted', callId: cid };
}

export function applyConfig(config, service) {
  const cfg = {
    enabled: config?.enabled ?? config?.retryEnabled ?? true,
    maxRetries: Number.isFinite(config?.maxRetries) ? config.maxRetries : DEFAULT_MAX_RETRIES,
    retryableErrors: Array.isArray(config?.retryableErrors) ? config.retryableErrors : DEFAULT_RETRYABLE_ERRORS,
    hints: config?.hints ?? {},
  };
  configRef.current = cfg;
  if (service) {
    service.enabled = cfg.enabled;
    service.maxRetries = cfg.maxRetries;
    service.retryableErrors = cfg.retryableErrors;
  }
  return cfg;
}

export function apply(ctx, config = {}) {
  if (!ctx) return;
  const cfg = applyConfig(config || {});
  const service = {
    name: name,
    enabled: cfg.enabled,
    maxRetries: cfg.maxRetries,
    retryableErrors: cfg.retryableErrors,
    state: { list: listSessionState, get: getSessionState, clear: clearSessionState },
    isRetryable: (p) => isRetryable({ ...p, retryableErrors: cfg.retryableErrors }),
    configuredRetries: cfg.maxRetries,
  };
  ctx.provide('orcRetry', service);
  ctx.tools.register({
    name: 'orcRetryDispatch',
    description: '在本次运行内带动重试地派发一次工具调用：首次调用失败且错误属于可重试类型、未达上限时自动以参数适配后的输入重试同一工具；成功后返回结果，耗尽或不可重试时返回原失败。参数 input 为 JSON 对象或序列化字符串；overrides 可选配置本次上限与错误白名单。',
    parameters: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: '被派发的工具名' },
        input: { type: 'string', description: '工具原始输入（JSON 对象字符串）' },
        callId: { type: 'string', description: '本次调用标识符（用于统计）' },
        maxRetries: { type: 'number', description: '重试上限覆盖' },
        retryableErrors: { type: 'array', items: { type: 'string' }, description: '可重试错误类型名单覆盖' },
        hint: { type: 'string', description: '可选的参数适配提示（如 cas、file、smile）' },
      },
      required: ['toolName', 'input'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const toolName = String(args?.toolName ?? '').trim();
      if (!toolName) throw new Error('toolName is required');
      if (!cfg.enabled) {
        const inputJson = typeof args.input === 'string' ? args.input : JSON.stringify(args.input ?? {});
        const res = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: 'dsp-direct-' + crypto.randomUUID(), name: toolName, arguments: inputJson }],
          signal: exec?.signal,
        });
        const entry = res?.results?.[0]?.result ?? null;
        return { ok: false, disabled: true, attempts: 1, result: entry, callId: args.callId || null };
      }
      let baseArgs = args?.input;
      if (typeof baseArgs === 'string') {
        try { baseArgs = JSON.parse(baseArgs); } catch { baseArgs = { input: baseArgs }; }
      }
      if (exec?.agent?.session?.id) setCurrentSessionKey(exec.agent.session.id);
      const out = await dispatchWithRetry({
        ctx,
        toolName,
        baseArgs: baseArgs ?? {},
        callId: args.callId,
        sessionKey: exec?.agent?.session?.id ? ('session:' + exec.agent.session.id) : undefined,
        maxRetries: Number.isFinite(args?.maxRetries) ? args.maxRetries : cfg.maxRetries,
        retryableErrors: Array.isArray(args?.retryableErrors) ? args.retryableErrors : cfg.retryableErrors,
        exec,
      });
      return out;
    },
  });
  return;
}
