// LOCKED: false
export const name = 'fracmas-langgraph-routing';
export const inject = [];

export const REQ_TYPES = {
  ADMIN: 'administrative',
  RADIOGRAPH: 'radiograph-assessment'
};

export const ROUTES = {
  ADMIN: 'administrative-direct',
  RADIOGRAPH: 'verified-pipeline',
  HALTED: 'none',
  HOST_DEFAULT: 'host-default'
};

function buildDecision(state, route, blockDirectLlm, allowDirectLlm, reason) {
  return { state, route, blockDirectLlm, allowDirectLlm, reason };
}

export function selectRoute(request, enabled) {
  if (typeof enabled !== 'boolean') {
    return buildDecision('halted', ROUTES.HALTED, true, false, 'enabled-flag-required');
  }
  if (!enabled) {
    return buildDecision('host-default-uncontrolled', ROUTES.HOST_DEFAULT, false, true, 'routing-disabled');
  }
  if (request === null || typeof request !== 'object') {
    return buildDecision('halted', ROUTES.HALTED, true, false, 'request-required');
  }
  const requestType = request.requestType;
  if (requestType === REQ_TYPES.ADMIN) {
    return buildDecision('administrative-direct', ROUTES.ADMIN, false, false, null);
  }
  if (requestType === REQ_TYPES.RADIOGRAPH) {
    return buildDecision('radiograph-verified', ROUTES.RADIOGRAPH, true, false, null);
  }
  if (typeof requestType === 'string' && requestType.trim().length > 0) {
    return buildDecision('halted', ROUTES.HALTED, true, false, 'unknown-request-type');
  }
  return buildDecision('halted', ROUTES.HALTED, true, false, 'request-type-required');
}

export function createRoutingEngine(options = {}) {
  const initialEnabled = options?.enabled ?? true;
  if (typeof initialEnabled !== 'boolean') {
    throw new Error('fracmasRouting: enabled must be a boolean');
  }
  let enabled = initialEnabled;
  let directHandler = typeof options?.directHandler === 'function' ? options.directHandler : undefined;
  let verifiedPipeline = typeof options?.verifiedPipeline === 'function' ? options.verifiedPipeline : undefined;
  const runStates = new Map();

  function registerDirectHandler(handler) {
    if (handler !== null && typeof handler !== 'function') {
      throw new Error('fracmasRouting: directHandler must be a function or null');
    }
    const previous = directHandler ?? null;
    directHandler = handler === null ? undefined : handler;
    return previous;
  }

  function registerVerifiedPipeline(pipeline) {
    if (pipeline !== null && typeof pipeline !== 'function') {
      throw new Error('fracmasRouting: verifiedPipeline must be a function or null');
    }
    const previous = verifiedPipeline ?? null;
    verifiedPipeline = pipeline === null ? undefined : pipeline;
    return previous;
  }

  function setEnabled(value) {
    if (typeof value !== 'boolean') {
      throw new Error('fracmasRouting: enabled must be a boolean');
    }
    enabled = value;
    return enabled;
  }

  function getEnabled() {
    return enabled;
  }

  function getRunState(requestId) {
    return runStates.get(requestId) ?? null;
  }

  function clearRunState(requestId) {
    return runStates.delete(requestId);
  }

  async function handle(request) {
    const isRequestObject = request !== null && typeof request === 'object';
    const requestId = isRequestObject && typeof request.requestId === 'string' && request.requestId.trim().length > 0
      ? request.requestId
      : null;
    const requestType = isRequestObject && typeof request.requestType === 'string' ? request.requestType : null;
    const decision = selectRoute(request, enabled);

    if (requestId === null) {
      return {
        requestId: null,
        requestType,
        state: decision.state,
        route: decision.route,
        blockDirectLlm: decision.blockDirectLlm,
        allowDirectLlm: decision.allowDirectLlm,
        action: 'none',
        ok: false,
        result: null,
        reason: decision.reason
      };
    }

    let action = 'none';
    let ok = false;
    let result = null;
    let reason = decision.reason;

    if (decision.route === ROUTES.ADMIN) {
      if (directHandler === undefined) {
        action = 'blocked';
        reason = 'direct-handler-unregistered';
      } else {
        action = 'direct';
        try {
          result = await directHandler(request);
          ok = true;
        } catch {
          reason = 'direct-handler-error';
        }
      }
    } else if (decision.route === ROUTES.RADIOGRAPH) {
      if (verifiedPipeline === undefined) {
        action = 'blocked';
        reason = 'verified-pipeline-unregistered';
      } else {
        action = 'verified-pipeline';
        try {
          result = await verifiedPipeline(request);
          ok = true;
        } catch {
          reason = 'verified-pipeline-error';
        }
      }
    }

    const record = {
      requestId,
      requestType,
      state: decision.state,
      route: decision.route,
      blockDirectLlm: decision.blockDirectLlm,
      allowDirectLlm: decision.allowDirectLlm,
      action,
      ok,
      result,
      reason: reason ?? null
    };
    runStates.set(requestId, record);
    return record;
  }

  function dispose() {
    runStates.clear();
    directHandler = undefined;
    verifiedPipeline = undefined;
  }

  return {
    handle,
    getRunState,
    clearRunState,
    registerDirectHandler,
    registerVerifiedPipeline,
    setEnabled,
    getEnabled,
    dispose
  };
}

export function apply(ctx, config = {}) {
  const engine = createRoutingEngine({
    enabled: config?.enabled ?? true,
    directHandler: typeof config?.directHandler === 'function' ? config.directHandler : undefined,
    verifiedPipeline: typeof config?.verifiedPipeline === 'function' ? config.verifiedPipeline : undefined
  });
  ctx.provide('fracmasRouting', engine);
  ctx.effect(() => () => {
    engine.dispose();
  });
}
