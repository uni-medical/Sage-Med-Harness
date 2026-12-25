// LOCKED: false
export const name = 'retry-backoff';
export const inject = ['tools'];
export const MAX_RETRIES = 5;
const WRAPPER_NAME = 'retryBackoff';

export function classlyTransient(error) {
  if (!error) return null;
  let raw;
  if (typeof error === 'object') {
    const keys = ['status', 'statusCode', 'httpStatus', 'httpStatusCode', 'code'];
    for (const key of keys) {
      if (error[key] !== undefined && error[key] !== null) {
        raw = error[key];
        break;
      }
    }
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw === 429) return 'http_429';
    if (raw >= 500 && raw <= 599) return 'http_5xx';
  } else if (typeof raw === 'string') {
    const code = raw.trim();
    const codeMatch = code.match(/^(?:HTTP[\s_-]?)?(429|5\d\d|5xx)$/i);
    if (codeMatch) return codeMatch[1] === '429' ? 'http_429' : 'http_5xx';
    if (/^(?:ETIMEDOUT|ETIMEDOUT|TIMEDOUT|TIMEOUT|REQUEST_TIMEDOUT|REQUEST_TIMEOUT)$/i.test(code)) return 'timeout';
  }
  const errorName = typeof error === 'object' && typeof error.name === 'string' ? error.name : '';
  if (/^time(?:d)?out(?:error)?$/i.test(errorName)) return 'timeout';
  const message = typeof error === 'string' ? error : (typeof error === 'object' && typeof error.message === 'string' ? error.message : '');
  const httpMatch = message.match(/\bHTTP\s*(429|5\d\d|5xx)\b/i) || message.match(/\b(?:status(?:Code)?|code)\s*[:=]?\s*(429|5\d\d)\b/i);
  if (httpMatch) return httpMatch[1] === '429' ? 'http_429' : 'http_5xx';
  if (/\b(?:ETIMEDOUT|ETIMEDOUT|TIMEDOUT|TIMEOUT|REQUEST_TIMEDOUT|REQUEST_TIMEOUT)\b|\btime(?:d)?\s*-?\s*outs?\b/i.test(message)) return 'timeout';
  if (typeof error === 'object' && error.cause) return classlyTransient(error.cause);
  return null;
}

export function normalizeError(error) {
  if (error === null || error === undefined) return { message: 'unknown error' };
  if (typeof error === 'string') return { message: error };
  const out = {};
  if (typeof error === 'object') {
    const keys = ['name', 'message', 'code', 'status', 'statusCode', 'httpStatus'];
    for (const key of keys) {
      const value = error[key];
      if (typeof value === 'string' || typeof value === 'number') out[key] = value;
    }
  }
  if (typeof out.message !== 'string' || out.message.length === 0) out.message = 'unknown error';
  return out;
}

export function validatePolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    return { ok: false, reason: 'missing_config', missingConfig: ['baseDelayMs', 'factor'] };
  }
  const missing = [];
  const invalid = [];
  for (const key of ['baseDelayMs', 'factor']) {
    const value = policy[key];
    if (value === undefined) missing.push(key);
    else if (typeof value !== 'number') invalid.push(key);
  }
  if (missing.length > 0) return { ok: false, reason: 'missing_config', missingConfig: missing };
  if (invalid.length > 0) return { ok: false, reason: 'invalid_policy', message: 'must be numbers: ' + invalid.join(', ') };
  const baseDelayMs = policy.baseDelayMs;
  const factor = policy.factor;
  if (!Number.isFinite(baseDelayMs) || !Number.isFinite(factor)) {
    return { ok: false, reason: 'invalid_policy', message: 'baseDelayMs and factor must be finite numbers' };
  }
  if (baseDelayMs <= 0) return { ok: false, reason: 'invalid_policy', message: 'baseDelayMs must be > 0' };
  if (factor <= 1) return { ok: false, reason: 'invalid_policy', message: 'factor must be > 1' };
  const maxDelay = baseDelayMs * (factor ** (MAX_RETRIES - 1));
  if (!Number.isFinite(maxDelay) || maxDelay > 2147483647) {
    return { ok: false, reason: 'invalid_policy', message: 'backoff delay exceeds timer limit' };
  }
  return { ok: true, baseDelayMs, factor };
}

export function backoffDelay(baseDelayMs, factor, retryIndex) {
  return baseDelayMs * (factor ** retryIndex);
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new Error('call aborted'));
      return;
    }
    let timerId;
    const remove = () => {
      if (signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort); } catch (_error) {}
      }
    };
    const onAbort = () => {
      if (timerId !== undefined) clearTimeout(timerId);
      remove();
      reject(new Error('call aborted'));
    };
    timerId = setTimeout(() => {
      remove();
      resolve();
    }, ms);
    if (signal && typeof signal.addEventListener === 'function') {
      try {
        signal.addEventListener('abort', onAbort, { once: true });
      } catch (_error) {
        try { signal.addEventListener('abort', onAbort); } catch (_error2) {}
      }
    }
    if (signal && signal.aborted) onAbort();
  });
}

export async function runWithRetry(callOnce, policy, options = {}) {
  if (typeof callOnce !== 'function') {
    return { ok: false, reason: 'invalid_call', message: 'callOnce must be a function' };
  }
  const checked = validatePolicy(policy);
  if (!checked.ok) return checked;
  const baseDelayMs = checked.baseDelayMs;
  const factor = checked.factor;
  const sleep = options && typeof options.sleep === 'function' ? options.sleep : defaultSleep;
  const signal = options ? options.signal : undefined;
  let retries = 0;
  let lastClass = null;
  let lastError = null;
  while (true) {
    if (signal && signal.aborted) {
      return { ok: false, reason: 'abort', retries, class: lastClass, error: lastError ?? { message: 'call aborted' } };
    }
    let outcome;
    try {
      outcome = await callOnce({ retry: retries });
    } catch (error) {
      outcome = { isError: true, error };
    }
    if (!outcome || typeof outcome !== 'object' || outcome.isError === undefined) {
      outcome = { isError: true, error: { message: 'invalid call outcome' } };
    }
    if (outcome.isError === false) {
      return { ok: true, value: outcome.value, retries };
    }
    lastError = normalizeError(outcome.error);
    lastClass = classlyTransient(outcome.error);
    if (!lastClass) {
      return { ok: false, reason: 'non_transient_error', class: null, retries, error: lastError };
    }
    if (retries >= MAX_RETRIES) {
      return { ok: false, reason: 'retry_limit_reached', class: lastClass, retries, error: lastError };
    }
    const delayMs = backoffDelay(baseDelayMs, factor, retries);
    try {
      await sleep(delayMs, signal);
    } catch (error) {
      return { ok: false, reason: 'abort', class: lastClass, retries, error: normalizeError(error) };
    }
    if (signal && signal.aborted) {
      return { ok: false, reason: 'abort', class: lastClass, retries, error: lastError };
    }
    retries += 1;
  }
}

async function callHostOnce(ctx, toolName, toolArgs, signal) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(toolArgs) }],
    signal
  });
  if (!batch || !Array.isArray(batch.results)) {
    return { isError: true, error: { message: 'host tools.execute returned no results' } };
  }
  const hit = batch.results.find((entry) => entry && entry.callId === callId);
  if (!hit || !hit.result) {
    return { isError: true, error: { message: 'host tools.execute returned no matching result' } };
  }
  return hit.result;
}

export function apply(ctx, config = {}) {
  ctx.tools.register({
    name: WRAPPER_NAME,
    description: 'Execute one already-registered host tool through an orchestration wrapper that retries HTTP 429, timeouts, and HTTP 5xx with exponential backoff for at most 5 retries. baseDelayMs (>0) and factor (>1) must be supplied in policy or plugin config because the source material does not define them.',
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Name of the registered host tool to call.' },
        arguments: {
          anyOf: [{ type: 'object' }, { type: 'string' }],
          description: 'Arguments for the target tool; an object or a JSON object string.'
        },
        policy: {
          type: 'object',
          properties: {
            baseDelayMs: { type: 'number', description: 'Delay before the first retry, in milliseconds; must be > 0.' },
            factor: { type: 'number', description: 'Exponential backoff multiplier; must be > 1.' }
          },
          additionalProperties: false
        }
      },
      required: ['tool'],
      additionalProperties: false
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, reason: 'invalid_arguments', message: 'args must be an object' };
      }
      const toolName = typeof args.tool === 'string' ? args.tool.trim() : '';
      if (toolName.length === 0) {
        return { ok: false, reason: 'invalid_arguments', missingConfig: ['tool'] };
      }
      if (toolName === WRAPPER_NAME) {
        return { ok: false, reason: 'invalid_arguments', message: 'retryBackoff cannot wrap itself' };
      }
      let toolArgs = args.arguments;
      if (typeof toolArgs === 'string') {
        try {
          toolArgs = JSON.parse(toolArgs);
        } catch (_error) {
          return { ok: false, reason: 'invalid_arguments', message: 'arguments string must be valid JSON' };
        }
      }
      if (toolArgs === undefined || toolArgs === null) toolArgs = {};
      if (typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
        return { ok: false, reason: 'invalid_arguments', message: 'arguments must be an object' };
      }
      if (!exec || !exec.signal) {
        return { ok: false, reason: 'missing_signal', message: 'exec.signal is required' };
      }
      const policyInput = (args.policy !== undefined && args.policy !== null)
        ? args.policy
        : (config && config.backoff !== undefined ? config.backoff : config);
      return await runWithRetry(
        () => callHostOnce(ctx, toolName, toolArgs, exec.signal),
        policyInput,
        { signal: exec.signal }
      );
    }
  });
}
