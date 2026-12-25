// LOCKED: false
export const name = 'dynamic-concept-cache-control';
export const inject = ['tools'];

const ROUTE_TOOL = 'medpaoDynamicConceptCacheControlRoute';

function stringField(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('medpao concept cache: ' + field + ' must be a non-empty string');
  }
  return value;
}

export function makeCacheKey(conceptKey, ontologyTarget, mappingTool, categorizerTool) {
  return JSON.stringify([
    stringField(conceptKey, 'conceptKey'),
    stringField(ontologyTarget, 'ontologyTarget'),
    stringField(mappingTool, 'mappingTool'),
    stringField(categorizerTool, 'categorizerTool')
  ]);
}

export function resolveCacheEnabled(configValue, argValue) {
  if (configValue !== undefined && typeof configValue !== 'boolean') {
    throw new Error('medpao concept cache: config.cacheEnabled must be boolean');
  }
  if (argValue !== undefined && typeof argValue !== 'boolean') {
    throw new Error('medpao concept cache: cacheEnabled must be boolean');
  }
  if (configValue === false) return false;
  return argValue !== false;
}

export function validateRouteInput(args, config) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('medpao concept cache: arguments must be an object');
  }
  return {
    conceptKey: stringField(args.conceptKey, 'conceptKey'),
    ontologyTarget: stringField(args.ontologyTarget, 'ontologyTarget'),
    mappingTool: stringField(args.mappingTool, 'mappingTool'),
    categorizerTool: stringField(args.categorizerTool, 'categorizerTool'),
    cacheEnabled: resolveCacheEnabled(config?.cacheEnabled, args.cacheEnabled)
  };
}

export function decideCacheRoute({ cache, cacheKey, cacheEnabled }) {
  if (!cacheEnabled) {
    return { action: 'invoke', hit: false, bypassed: false, entry: null };
  }
  if (cache.has(cacheKey)) {
    return { action: 'reuse', hit: true, bypassed: true, entry: cache.get(cacheKey) };
  }
  return { action: 'invoke', hit: false, bypassed: false, entry: null };
}

export async function routeWithCache(options) {
  const values = options ?? {};
  const { cache, conceptKey, ontologyTarget, mappingTool, categorizerTool, executeTool } = values;
  const cacheEnabled = values.cacheEnabled === undefined ? true : values.cacheEnabled;
  if (cache === null || typeof cache !== 'object' || typeof cache.has !== 'function' || typeof cache.get !== 'function' || typeof cache.set !== 'function') {
    throw new Error('medpao concept cache: cache must provide has, get and set');
  }
  if (typeof cacheEnabled !== 'boolean') {
    throw new Error('medpao concept cache: cacheEnabled must be boolean');
  }
  if (typeof executeTool !== 'function') {
    throw new Error('medpao concept cache: executeTool must be a function');
  }
  const cacheKey = makeCacheKey(conceptKey, ontologyTarget, mappingTool, categorizerTool);
  const decision = decideCacheRoute({ cache, cacheKey, cacheEnabled });
  if (decision.action === 'reuse') {
    return {
      status: 'ok',
      cacheKey,
      cacheEnabled,
      cacheHit: true,
      bypassed: true,
      cacheWritten: false,
      mapping: decision.entry.mapping,
      categorization: decision.entry.categorization
    };
  }

  async function runDependency(toolName, toolArgs) {
    try {
      const result = await executeTool(toolName, toolArgs);
      if (result && result.ok === true) return result;
      return { ok: false, error: result?.error ?? 'dependency did not return ok' };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  const mappingResult = await runDependency(mappingTool, { conceptKey, ontologyTarget });
  if (mappingResult.ok !== true) {
    return {
      status: 'dependency-error',
      stage: 'mapping',
      cacheKey,
      cacheEnabled,
      cacheHit: false,
      bypassed: false,
      cacheWritten: false,
      reason: mappingResult.error
    };
  }
  const mapping = mappingResult.value;
  const categorizerResult = await runDependency(categorizerTool, { conceptKey, ontologyTarget, mapping });
  if (categorizerResult.ok !== true) {
    return {
      status: 'dependency-error',
      stage: 'categorizer',
      cacheKey,
      cacheEnabled,
      cacheHit: false,
      bypassed: false,
      cacheWritten: false,
      mapping,
      reason: categorizerResult.error
    };
  }
  const categorization = categorizerResult.value;
  if (cacheEnabled) {
    cache.set(cacheKey, { mapping, categorization });
  }
  return {
    status: 'ok',
    cacheKey,
    cacheEnabled,
    cacheHit: false,
    bypassed: false,
    cacheWritten: cacheEnabled,
    mapping,
    categorization
  };
}

export function apply(ctx, config = {}) {
  const safeConfig = config ?? {};
  let sessionCaches = new WeakMap();
  const bareCache = new Map();

  ctx.effect(() => () => {
    bareCache.clear();
    sessionCaches = new WeakMap();
  });

  function cacheFor(exec) {
    const session = exec?.agent?.session;
    if (session !== null && (typeof session === 'object' || typeof session === 'function')) {
      let cache = sessionCaches.get(session);
      if (!cache) {
        cache = new Map();
        sessionCaches.set(session, cache);
      }
      return cache;
    }
    return bareCache;
  }

  async function callTool(toolName, toolArgs, exec) {
    const id = globalThis.crypto.randomUUID();
    const signal = exec?.signal ?? new AbortController().signal;
    let batch;
    try {
      const request = {
        calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(toolArgs) }],
        signal
      };
      if (exec?.agent !== undefined) request.agent = exec.agent;
      batch = await ctx.tools.execute(request);
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
    const results = batch?.results;
    if (!Array.isArray(results)) {
      return { ok: false, error: 'tool batch returned no results array' };
    }
    const hit = results.find((entry) => entry?.callId === id);
    if (!hit) {
      return { ok: false, error: 'tool batch returned no entry for call ' + String(id) };
    }
    const item = hit.result;
    if (!item || item.isError === true) {
      return { ok: false, error: item?.error?.message ?? ('tool call failed: ' + toolName) };
    }
    return { ok: true, value: item.value };
  }

  ctx.tools.register({
    name: ROUTE_TOOL,
    description: 'Orchestrate one abstract concept-cache route. Unless caching is off, look up the cache key before ontology mapping and categorization. On a hit return the stored mapping and categorization without tool calls. On a miss call the named mapping tool, then the named categorizer tool with the mapping result, and cache both results. When caching is off, always call both tools and never read or write the cache. Only opaque data is handled.',
    parameters: {
      type: 'object',
      properties: {
        conceptKey: { type: 'string', description: 'Abstract cache item key; no clinical semantics are parsed.' },
        ontologyTarget: { type: 'string', description: 'Abstract ontology target reference.' },
        mappingTool: { type: 'string', description: 'Name of the registered host ontology mapping tool.' },
        categorizerTool: { type: 'string', description: 'Name of the registered host categorization tool.' },
        cacheEnabled: { type: 'boolean', description: 'Optional per-call switch; false turns caching off for this call. A false plugin config always turns caching off.' }
      },
      required: ['conceptKey', 'ontologyTarget', 'mappingTool', 'categorizerTool']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = validateRouteInput(args, safeConfig);
      return routeWithCache({
        cache: cacheFor(exec),
        conceptKey: input.conceptKey,
        ontologyTarget: input.ontologyTarget,
        mappingTool: input.mappingTool,
        categorizerTool: input.categorizerTool,
        cacheEnabled: input.cacheEnabled,
        executeTool: (toolName, toolArgs) => callTool(toolName, toolArgs, exec)
      });
    }
  });
}