// LOCKED: false
export const name = 'shared-tool-cache';
export const inject = ['tools'];

export function canonicalStringify(value) {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string') return 's' + JSON.stringify(value);
  if (kind === 'number') return 'n' + (Object.is(value, -0) ? '-0' : String(value));
  if (kind === 'boolean') return 'b' + (value ? '1' : '0');
  if (kind === 'undefined') return 'u';
  if (Array.isArray(value)) return 'a[' + value.map(canonicalStringify).join(',') + ']';
  if (kind === 'object') {
    const keys = Object.keys(value).sort();
    return 'o{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalStringify(value[key])).join(',') + '}';
  }
  return 'x' + String(value);
}

export function toolCacheKey(toolName, rawArguments) {
  const tool = String(toolName);
  const prefix = tool.length + ':' + tool + '|';
  if (typeof rawArguments === 'string') {
    try {
      return prefix + canonicalStringify(JSON.parse(rawArguments));
    } catch {
      return prefix + 'raw|' + rawArguments;
    }
  }
  return prefix + canonicalStringify(rawArguments);
}

export function resolveCacheScope(request) {
  const runId = request?.runId ?? request?.cacheScope;
  if (runId !== undefined && runId !== null) return 'run:' + String(runId);
  const agent = request?.agent;
  const agentRun = agent?.runId ?? agent?.meta?.runId;
  if (agentRun !== undefined && agentRun !== null) return 'run:' + String(agentRun);
  const session = agent?.session;
  const sessionId = session?.id ?? (typeof session === 'string' ? session : null);
  if (sessionId !== undefined && sessionId !== null) return 'session:' + String(sessionId);
  const topSessionId = request?.sessionId;
  if (topSessionId !== undefined && topSessionId !== null) return 'session:' + String(topSessionId);
  if (agent?.id !== undefined && agent?.id !== null) return 'agent:' + String(agent.id);
  return 'default';
}

export function createToolCallCache() {
  const scopes = new Map();
  return {
    has(scope, key) {
      const entries = scopes.get(scope);
      return entries ? entries.has(key) : false;
    },
    get(scope, key) {
      const entries = scopes.get(scope);
      return entries ? entries.get(key) : undefined;
    },
    set(scope, key, value) {
      let entries = scopes.get(scope);
      if (!entries) {
        entries = new Map();
        scopes.set(scope, entries);
      }
      entries.set(key, value);
      return value;
    },
    clear(scope) {
      scopes.delete(scope);
    }
  };
}

export async function executeCallsWithCache(calls, scope, cache, executeMisses, cacheEnabled = true, live = () => true) {
  if (!cacheEnabled) return executeMisses(calls);
  const keyById = new Map();
  const byCall = new Map();
  const misses = [];
  for (const call of calls) {
    const key = toolCacheKey(call.name, call.arguments);
    keyById.set(call.id, key);
    if (cache.has(scope, key)) {
      byCall.set(call.id, { callId: call.id, result: cache.get(scope, key) });
    } else {
      misses.push(call);
    }
  }
  if (misses.length > 0) {
    const missResults = await executeMisses(misses);
    const missById = new Map();
    for (const wrapper of (Array.isArray(missResults) ? missResults : [])) {
      if (wrapper && wrapper.callId !== undefined) missById.set(wrapper.callId, wrapper);
    }
    for (const call of misses) {
      const wrapper = missById.get(call.id);
      if (!wrapper) continue;
      byCall.set(call.id, wrapper);
      const item = wrapper.result;
      if (item?.isError === false && !item.additionalContexts?.length && live()) {
        cache.set(scope, keyById.get(call.id), item);
      }
    }
  }
  const ordered = [];
  for (const call of calls) {
    if (byCall.has(call.id)) ordered.push(byCall.get(call.id));
  }
  return ordered;
}

// Cache only a resolved tool, inside a single approved execution scope.
// The host still admits, authorizes and post-processes every call, including a hit.
export function apply(ctx, config = {}) {
  const tools = ctx.tools;
  const scopes = new Map();
  const scopedSignals = new WeakMap();
  const requests = new Map();
  const allowed = Array.isArray(config.deterministicTools)
    ? new Set(config.deterministicTools) : undefined;
  const enabled = (name) => config.cacheEnabled !== false && (!allowed || allowed.has(name));
  const definition = (exec) => tools.executable(exec.name, exec.agent, exec.toolSet);
  tools.guard((exec) => {
    if (!enabled(exec.name)) return;
    const schema = definition(exec)?.parameters;
    const fields = schema?.required;
    if (schema?.type !== 'object' || !Array.isArray(fields) || fields.length === 0) return;
    const values = exec.arguments;
    if (values === null || typeof values !== 'object' || Array.isArray(values) ||
        fields.some(field => typeof field === 'string' && !Object.hasOwn(values, field)))
      return 'Missing required tool argument';
  });

  // The batch may carry a run id that is not part of a dispatched call.
  // Only carry the scope while the batch is live, never its arguments.
  const previous = tools.execute;
  const forward = async function (request) {
    if (!Array.isArray(request?.calls) || config.cacheEnabled === false)
      return previous.call(tools, request);
    const explicit = resolveCacheScope(request);
    const scope = explicit === 'default' ? request.signal : explicit;
    const ticket = { scope };
    const ids = new Set(request.calls.map(call => call.id));
    for (const id of ids) {
      let active = requests.get(id);
      if (!active) requests.set(id, active = new Set());
      active.add(ticket);
    }
    try { return await previous.call(tools, request); }
    finally {
      for (const id of ids) {
        const active = requests.get(id);
        active?.delete(ticket);
        if (!active?.size) requests.delete(id);
      }
    }
  };
  tools.execute = forward;
  ctx.effect(() => () => {
    if (tools.execute === forward) tools.execute = previous;
    requests.clear();
    scopes.clear();
  });
  ctx.on('tools/execute', async (exec, next) => {
    if (!enabled(exec.name) || exec.signal.aborted || exec.parent) return next();
    const tool = definition(exec);
    if (!tool) return next();
    const active = requests.get(exec.callId);
    if (active && active.size !== 1) return next();
    const scope = active?.values().next().value?.scope ?? resolveCacheScope(exec);
    if (!scope || scope === 'default') return next();
    // No named run or session: never share across unrelated signals.
    const partition = typeof scope === 'string' ? scopes : scopedSignals;
    let byTool = partition.get(scope);
    if (!byTool) {
      partition.set(scope, byTool = new WeakMap());
    }
    let cache = byTool.get(tool);
    if (!cache) byTool.set(tool, cache = createToolCallCache());
    const call = { name: exec.name, id: exec.callId, arguments: typeof exec.arguments === 'string'
      ? JSON.stringify(exec.arguments) : exec.arguments };
    const [entry] = await executeCallsWithCache([call], scope, cache, async () => {
      const result = await next();
      return [{ callId: exec.callId, result }];
    }, true, () => !exec.signal.aborted);
    return entry.result;
  }, { global: true });
  ctx.on('session/event', (session, event) => {
    if (['session/end', 'session/closed', 'session/disposed'].includes(event?.type))
      scopes.delete('session:' + String(session.id));
  }, { global: true });
}
