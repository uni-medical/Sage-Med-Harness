// LOCKED: false
export const name = 'cached-risk-score-reuse';
export const inject = ['tools'];

const TYPES = Object.freeze(['dashboard', 'report-summary', 'audit', 'detail']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateRequest(request) {
  if (!isPlainObject(request)) throw new TypeError('request must be an object');
  if (typeof request.id !== 'string' || request.id.trim() === '') throw new TypeError('request.id must be a nonempty string');
  if (typeof request.objectId !== 'string' || request.objectId.trim() === '') throw new TypeError('request.objectId must be a nonempty string');
  if (!TYPES.includes(request.consumer)) throw new TypeError('request.consumer must be dashboard, report-summary, audait, or detail');
  if (typeof request.fullReportRequired !== 'boolean') throw new TypeError('request.fullReportRequired must be a boolean');
}

export function readCachedRiskProbability(cache, objectId) {
  if (!isPlainObject(cache)) throw new TypeError('cache must be an object map');
  if (typeof objectId !== 'string' || objectId.trim() === '') throw new TypeError('objectId must be a nonempty string');
  if (!Object.prototype.hasOwnProperty.call(cache, objectId)) {
    return { found: false, valid: false, prob: null, reason: 'cache-missing' };
  }
  const prob = cache[objectId];
  if (typeof prob !== 'number' || !Number.isFinite(prob) || prob < 0 || prob > 1) {
    return { found: true, valid: false, prob: null, reason: 'cache-invalid' };
  }
  return { found: true, valid: true, prob, reason: null };
}

export function planCachedRiskReuse(input) {
  if (!isPlainObject(input)) throw new TypeError('input must be an object');
  if (typeof input.active !== 'boolean') throw new TypeError('input.active must be a boolean');
  if (!isPlainObject(input.cache)) throw new TypeError('cache must be an object map');
  validateRequest(input.request);
  const request = input.request;
  if (!input.active) {
    return {
      requestId: request.id,
      objectId: request.objectId,
      consumer: request.consumer,
      blocked: false,
      scoreSource: 'rule-inactive',
      fromCache: false,
      riskScore: null,
      riskPredictionAction: 'rerun-required',
      downstreamSteps: []
    };
  }
  const cached = readCachedRiskProbability(input.cache, request.objectId);
  if (!cached.valid) {
    return {
      requestId: request.id,
      objectId: request.objectId,
      consumer: request.consumer,
      blocked: true,
      scoreSource: null,
      fromCache: false,
      riskScore: null,
      riskPredictionAction: 'not-run-cache-unavailable',
      reason: cached.reason,
      downstreamSteps: []
    };
  }
  const downstreamSteps = request.fullReportRequired ? [{
    step: 'full-report-generation',
    via: 'existing-downstream-report-flow',
    requestId: request.id,
    objectId: request.objectId,
    consumer: request.consumer,
    riskScore: cached.prob
  }] : [];
  return {
    requestId: request.id,
    objectId: request.objectId,
    consumer: request.consumer,
    blocked: false,
    scoreSource: 'batch-screening-cache',
    fromCache: true,
    riskScore: cached.prob,
    riskPredictionAction: 'not-run-cache-hit',
    downstreamSteps
  };
}

function extractHookInput(event) {
  if (!isPlainObject(event)) return null;
  const data = isPlainObject(event.data) ? event.data : (isPlainObject(event.payload) ? event.payload : null);
  if (!isPlainObject(data)) return null;
  const tagged = data.cachedRiskScoreReuse;
  if (isPlainObject(tagged) && isPlainObject(tagged.cache) && isPlainObject(tagged.request)) {
    return { cache: tagged.cache, request: tagged.request };
  }
  if (event.type === 'cached-risk-score-reuse/consumer-request' && isPlainObject(data.cache) && isPlainObject(data.request)) {
    return { cache: data.cache, request: data.request };
  }
  return null;
}

async function orquestrateRequest(ctx, config, input, exec) {
  const plan = planCachedRiskReuse({ active: true, cache: input.cache, request: input.request });
  if (plan.blocked || plan.downstreamSteps.length === 0) return plan;
  const configured = config?.reportGenerationTool;
  const route = typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : null;
  if (!route) {
    return { ...plan, downstreamDispatch: { status: 'pending-existing-report-flow', missingConfig: 'reportGenerationTool' } };
  }
  const callId = globalThis.crypto.randomUUID();
  const signal = exec?.signal ?? new AbortController().signal;
  const batchArgs = {
    calls: [{
      type: 'tool-call',
      id: callId,
      name: route,
      arguments: JSON.stringify({
        requestId: plan.requestId,
        objectId: plan.objectId,
        consumer: plan.consumer,
        riskScore: plan.riskScore,
        fullReport: true,
        source: name
      })
    }],
    signal
  };
  if (exec?.agent) batchArgs.agent = exec.agent;
  try {
    const batch = await ctx.tools.execute(batchArgs);
    const hit = batch?.results?.find?.((entry) => entry.callId === callId);
    const item = hit?.result;
    if (item && item.isError === false) {
      return { ...plan, downstreamDispatch: { status: 'context-execute-ok', tool: route } };
    }
    return { ...plan, downstreamDispatch: { status: 'context-execute-error', tool: route, error: item?.error?.message ?? 'downstream-tool-error' } };
  } catch (error) {
    return { ...plan, downstreamDispatch: { status: 'context-execute-error', tool: route, error: error?.message ?? String(error) } };
  }
}

export function apply(ctx, config = {}) {
  ctx.tools.register({
    name,
    description: 'Read a cached batch-screening risk probability for a synthetic object, skip risk-prediction recalculation on a valid cache hit, and return only needed downstream steps. Missing or invalid cache blocks without fallback.',
    parameters: {
      type: 'object',
      properties: {
        cache: { type: 'object', description: 'Synthetic read-only map from objectId to calibrated probability in [0,1].' },
        request: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            objectId: { type: 'string' },
            consumer: { type: 'string', enum: ['dashboard', 'report-summary', 'audit', 'detail'] },
            fullReportRequired: { type: 'boolean' }
          },
          required: ['id', 'objectId', 'consumer', 'fullReportRequired']
        }
      },
      required: ['cache', 'request']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isPlainObject(args)) throw new TypeError('arguments must be an object');
      return await orquestrateRequest(ctx, config, { cache: args.cache, request: args.request }, exec);
    }
  });
  ctx.on('session/event', (session, event) => {
    const input = extractHookInput(event);
    if (!input) return;
    const pending = orquestrateRequest(ctx, config, input, {});
    void pending.catch(() => {});
  }, { global: true });
}
