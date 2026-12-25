// LOCKED: false
export const name = 'tool-output-cache';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_SESSION_KEY = '__tool-output-cache-default__';
const SESSION_PREFIX = 'session:';

function sessionStoreKey(sessionId) {
  if (typeof sessionId === 'string' && sessionId.length > 0) return SESSION_PREFIX + sessionId;
  return DEFAULT_SESSION_KEY;
}

function getSessionIdFromExec(exec) {
  const session = exec?.agent?.session;
  return session?.id ?? session?.sessionId;
}

function getSessionIdFromAssemble(assembleCtx) {
  return assembleCtx?.session?.id
    ?? assembleCtx?.session?.sessionId
    ?? assembleCtx?.sessionId
    ?? assembleCtx?.sessionID
    ?? assembleCtx?.agent?.session?.id
    ?? assembleCtx?.agent?.session?.sessionId
    ?? assembleCtx?.agent?.sessionId;
}

export function normalizeArguments(rawValue) {
  let valueObject = rawValue;
  if (typeof rawValue === 'string') {
    try {
      valueObject = JSON.parse(rawValue);
    } catch (error) {
      throw new Error('tool-output-cache: arguments must be valid JSON');
    }
  }
  if (valueObject === null || typeof valueObject !== 'object' || Array.isArray(valueObject)) {
    throw new Error('tool-output-cache: arguments must be a JSON object');
  }
  const text = JSON.stringify(valueObject);
  if (typeof text !== 'string') throw new Error('tool-output-cache: arguments must be JSON-serializable');
  return { value: valueObject, text };
}

export function normalizeToolCalls(rawCalls) {
  let list = rawCalls;
  if (typeof rawCalls === 'string') {
    try {
      list = JSON.parse(rawCalls);
    } catch (error) {
      throw new Error('tool-output-cache: calls must be valid JSON');
    }
  }
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('tool-output-cache: calls must be a non-empty array');
  }
  return list.map((rawCall) => {
    if (!rawCall || typeof rawCall !== 'object' || Array.isArray(rawCall)) {
      throw new Error('tool-output-cache: each call must be an object');
    }
    if (typeof rawCall.cacheKey !== 'string' || rawCall.cacheKey.length === 0) {
      throw new Error('tool-output-cache: cacheKey must be a non-empty string');
    }
    if (typeof rawCall.toolName !== 'string' || rawCall.toolName.length === 0) {
      throw new Error('tool-output-cache: toolName must be a non-empty string');
    }
    if (!('arguments' in rawCall)) {
      throw new Error('tool-output-cache: arguments is required for each call');
    }
    const normalizedArguments = normalizeArguments(rawCall.arguments);
    return {
      cacheKey: rawCall.cacheKey,
      toolName: rawCall.toolName,
      argumentsValue: normalizedArguments.value,
      argumentsText: normalizedArguments.text
    };
  });
}

export function listCachedOutputs(memory) {
  const entries = [];
  const seen = new Set();
  if (!Array.isArray(memory)) return entries;
  for (const record of memory) {
    if (!record || !Array.isArray(record.results)) continue;
    for (const result of record.results) {
      if (!result || result.isError !== false) continue;
      if (typeof result.output !== 'string') continue;
      if (typeof result.cacheKey !== 'string' || typeof result.toolName !== 'string' || typeof result.argumentsText !== 'string') continue;
      if (seen.has(result.cacheKey)) continue;
      seen.add(result.cacheKey);
      entries.push({
        cacheKey: result.cacheKey,
        toolName: result.toolName,
        argumentsText: result.argumentsText,
        output: result.output
      });
    }
  }
  return entries;
}

export function findCacheByKey(memory, cacheKey) {
  const entries = listCachedOutputs(memory);
  for (const entry of entries) {
    if (entry.cacheKey === cacheKey) return entry;
  }
  return null;
}

export function planDispatch(memory, calls) {
  if (!Array.isArray(calls)) throw new Error('tool-output-cache: planDispatch requires normalized calls');
  const seen = new Set();
  const decisions = [];
  for (const call of calls) {
    if (seen.has(call.cacheKey)) {
      return { rejected: { reason: 'repeated-cache-key', cacheKey: call.cacheKey }, decisions: [] };
    }
    seen.add(call.cacheKey);
    const cached = findCacheByKey(memory, call.cacheKey);
    if (cached) {
      if (cached.toolName !== call.toolName || cached.argumentsText !== call.argumentsText) {
        return {
          rejected: {
            reason: 'cache-key-conflict',
            cacheKey: call.cacheKey,
            cachedToolName: cached.toolName,
            cachedArgumentsText: cached.argumentsText
          },
          decisions: []
        };
      }
      decisions.push({ call, hit: true, cachedOutput: cached.output });
    } else {
      decisions.push({ call, hit: false, cachedOutput: null });
    }
  }
  return { rejected: null, decisions };
}

export function appendMemoryRecord(memory, thoughts, tools, results) {
  const base = Array.isArray(memory) ? memory : [];
  return base.concat([{ thoughts, tools, results }]);
}

export async function executeCacheStep(memory, thoughts, rawCalls, invokeMisses) {
  if (thoughts === undefined) throw new Error('tool-output-cache: thoughts is required');
  const calls = normalizeToolCalls(rawCalls);
  const plan = planDispatch(memory, calls);
  if (plan.rejected) {
    return { rejected: plan.rejected, decisions: [], results: [], memory: Array.isArray(memory) ? memory : [] };
  }
  const missCalls = [];
  for (const decision of plan.decisions) {
    if (!decision.hit) missCalls.push(decision.call);
  }
  let missOutcomes = [];
  if (missCalls.length > 0) {
    if (typeof invokeMisses !== 'function') throw new Error('tool-output-cache: executor function is required for cache misses');
    missOutcomes = await invokeMisses(missCalls);
    if (!Array.isArray(missOutcomes) || missOutcomes.length !== missCalls.length) {
      throw new Error('tool-output-cache: executor must return one outcome per missed call');
    }
  }
  let missIndex = 0;
  const results = [];
  for (const decision of plan.decisions) {
    const call = decision.call;
    if (decision.hit) {
      results.push({
        cacheKey: call.cacheKey,
        toolName: call.toolName,
        argumentsText: call.argumentsText,
        hit: true,
        isError: false,
        output: decision.cachedOutput
      });
    } else {
      const executed = missOutcomes[missIndex];
      missIndex += 1;
      if (!executed || typeof executed !== 'object') throw new Error('tool-output-cache: invalid executor outcome');
      if (executed.isError === true) {
        results.push({
          cacheKey: call.cacheKey,
          toolName: call.toolName,
          argumentsText: call.argumentsText,
          hit: false,
          isError: true,
          error: typeof executed.errorText === 'string' ? executed.errorText : 'tool execution failed'
        });
      } else {
        if (typeof executed.outputText !== 'string') throw new Error('tool-output-cache: executor must return outputText for a successful call');
        results.push({
          cacheKey: call.cacheKey,
          toolName: call.toolName,
          argumentsText: call.argumentsText,
          hit: false,
          isError: false,
          output: executed.outputText
        });
      }
    }
  }
  const tools = calls.map((call) => ({
    cacheKey: call.cacheKey,
    toolName: call.toolName,
    argumentsText: call.argumentsText
  }));
  const nextMemory = appendMemoryRecord(memory, thoughts, tools, results);
  return { rejected: null, decisions: plan.decisions, results, memory: nextMemory };
}

export function renderCacheSection(memory) {
  const entries = listCachedOutputs(memory);
  if (entries.length === 0) return '';
  const newline = String.fromCharCode(10);
  const lines = entries.map((entry) => (
    '- key=' + entry.cacheKey
    + ' | tool=' + entry.toolName
    + ' | arguments=' + entry.argumentsText
    + ' | output=' + entry.output
  ));
  return 'tool-output-cache cached tool outputs:' + newline + lines.join(newline);
}

export function inspectMemory(memory) {
  return {
    recordCount: Array.isArray(memory) ? memory.length : 0,
    cached: listCachedOutputs(memory)
  };
}

function valueToText(value) {
  if (typeof value === 'string') return value;
  const text = JSON.stringify(value);
  return typeof text === 'string' ? text : '';
}

export function apply(ctx, config = {}) {
  const memoryBySession = new Map();

  const readMemory = (sessionId) => memoryBySession.get(sessionStoreKey(sessionId)) ?? [];
  const writeMemory = (sessionId, memory) => memoryBySession.set(sessionStoreKey(sessionId), memory);

  ctx.effect(() => () => {
    memoryBySession.clear();
  });

  ctx.systemPrompt.section({
    name: 'tool-output-cache-cached-tool-outputs',
    order: 520,
    text: (assembleCtx) => renderCacheSection(readMemory(getSessionIdFromAssemble(assembleCtx)))
  });

  ctx.tools.register({
    name: 'tool-output-cache-inspect',
    description: 'Read the per-session synthetic tool-output cache state for the ReAct memory. It does not execute tools.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (_args, exec) => {
      const sessionId = getSessionIdFromExec(exec);
      return inspectMemory(readMemory(sessionId));
    }
  });

  ctx.tools.register({
    name: 'tool-output-cache-dispatch',
    description: 'Cache-aware batch tool dispatch. Reuses a prior cached tool output for an explicit cacheKey when toolName and arguments match, without executing that tool again. On a miss it executes the selected calls through the host and records the thoughts, tools and results in session memory.',
    parameters: {
      type: 'object',
      properties: {
        thoughts: { description: 'Synthetic thoughts value from the Reason step; stored as provided.' },
        calls: {
          type: ['array', 'string'],
          description: 'Selected tool calls as an array or a JSON-serialized array.',
          items: {
            type: 'object',
            properties: {
              cacheKey: { type: 'string', description: 'Explicit caller-provided key for cache lookup.' },
              toolName: { type: 'string', description: 'Registered host tool name to execute on a miss.' },
              arguments: { type: ['object', 'string'], description: 'Tool arguments as an object or a JSON-serialized object.' }
            },
            required: ['cacheKey', 'toolName', 'arguments']
          }
        }
      },
      required: ['thoughts', 'calls']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!exec || !exec.signal) throw new Error('tool-output-cache: missing tool execution signal');
      const sessionId = getSessionIdFromExec(exec);
      const memory = readMemory(sessionId);
      const step = await executeCacheStep(memory, args?.thoughts, args?.calls, async (missCalls) => {
        const ids = missCalls.map(() => globalThis.crypto.randomUUID());
        const hostCalls = missCalls.map((call, index) => ({
          type: 'tool-call',
          id: ids[index],
          name: call.toolName,
          arguments: JSON.stringify(call.argumentsValue)
        }));
        const batchRequest = {
          calls: hostCalls,
          signal: exec.signal
        };
        if (exec.agent) batchRequest.agent = exec.agent;
        const batch = await ctx.tools.execute(batchRequest);
        return missCalls.map((call, index) => {
          const hit = Array.isArray(batch?.results)
            ? batch.results.find((entry) => entry?.callId === ids[index])
            : null;
          if (!hit || !hit.result) {
            throw new Error('tool-output-cache: missing host result for tool ' + call.toolName);
          }
          const item = hit.result;
          if (item.isError === true) {
            const message = item.error?.message;
            return {
              isError: true,
              errorText: typeof message === 'string' ? message : JSON.stringify(item.error ?? 'tool execution error')
            };
          }
          return { isError: false, outputText: valueToText(item.value) };
        });
      });
      if (step.rejected) {
        const rejection = {
          ok: false,
          reason: step.rejected.reason,
          cacheKey: step.rejected.cacheKey,
          recordCount: memory.length
        };
        if (typeof step.rejected.cachedToolName === 'string') rejection.cachedToolName = step.rejected.cachedToolName;
        if (typeof step.rejected.cachedArgumentsText === 'string') rejection.cachedArgumentsText = step.rejected.cachedArgumentsText;
        return rejection;
      }
      writeMemory(sessionId, step.memory);
      return {
        ok: true,
        results: step.results,
        recordCount: step.memory.length
      };
    }
  });
}
