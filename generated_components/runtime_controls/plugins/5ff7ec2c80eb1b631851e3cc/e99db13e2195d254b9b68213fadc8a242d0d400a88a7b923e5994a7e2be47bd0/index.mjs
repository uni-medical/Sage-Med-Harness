// LOCKED: false
export const name = 'slow-fast-route-plugin';
export const inject = ['tools'];
export const toolName = 'skinmind_slow_fast_route';
export const serviceName = 'skinmindSlowFastRouteControl';

const NEED_KEYS = ['needExternalEvidence', 'needMultimodalRetrieval', 'needMultiStepReasoning'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeConfig(config = {}) {
  if (!isObject(config)) throw new Error('slow-fast route config must be an object');
  const enabled = config.enabled ?? true;
  if (typeof enabled !== 'boolean') {
    throw new Error('slow-fast route config enabled must be boolean');
  }
  return { enabled };
}

export function validateQueryEvent(input) {
  if (!isObject(input)) throw new Error('route query event must be an object');
  if (typeof input.query !== 'string' || input.query.trim().length === 0) {
    throw new Error('missing route query: query must be a non-empty string');
  }
  if (input.image !== undefined && input.image !== null && typeof input.image !== 'string') {
    throw new Error('invalid route query image: image must be a string, null, or omitted');
  }
  const state = { query: input.query, image: input.image ?? null };
  for (const key of NEED_KEYS) {
    if (typeof input[key] === 'undefined') {
      throw new Error('missing route signal: ' + key);
    }
    if (typeof input[key] !== 'boolean') {
      throw new Error('invalid route signal: ' + key + ' must be boolean');
    }
    state[key] = input[key];
  }
  return state;
}

export function routeQuery(input, config = {}) {
  const options = normalizeConfig(config);
  const state = validateQueryEvent(input);
  if (!options.enabled) {
    return {
      active: false,
      route: null,
      branch: 'default-generation',
      action: 'default-generate',
      startsProbeLoop: false
    };
  }
  if (state.needExternalEvidence || state.needMultimodalRetrieval || state.needMultiStepReasoning) {
    return {
      active: true,
      route: 'SLOW',
      branch: 'graph-probing-loop',
      action: 'enter-graph-probing-loop',
      startsProbeLoop: true
    };
  }
  return {
    active: true,
    route: 'FAST',
    branch: 'direct-generation',
    action: 'direct-generate',
    startsProbeLoop: false
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new Error('slow-fast route plugin requires the tools service');
  }
  const options = normalizeConfig(config);
  const control = {
    route: (input) => routeQuery(input, options),
    enabled: () => options.enabled
  };
  ctx.provide(serviceName, control);
  ctx.tools.register({
    name: toolName,
    description: 'Select the SkinMind fast path (FAST, direct generation) or slow path (SLOW, graph-probing loop) for a query event from host-provided evidence need signals. Call before generation; returns the branch transition.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text query Q (synthetic state in verification).' },
        image: { type: 'string', description: 'Optional opaque image reference I; omit when absent.' },
        needExternalEvidence: { type: 'boolean', description: 'Host signal: external evidence is needed.' },
        needMultimodalRetrieval: { type: 'boolean', description: 'Host signal: multimodal retrieval is needed.' },
        needMultiStepReasoning: { type: 'boolean', description: 'Host signal: multi-step reasoning is needed.' }
      },
      required: ['query', 'needExternalEvidence', 'needMultimodalRetrieval', 'needMultiStepReasoning']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => control.route(args)
  });
}
