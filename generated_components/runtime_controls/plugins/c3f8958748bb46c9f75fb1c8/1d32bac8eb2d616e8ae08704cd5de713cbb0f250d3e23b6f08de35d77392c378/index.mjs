// LOCKED: false
export const name = 'single-modality-tool-route';
export const inject = ['tools'];
export const routeToolName = 'singleModalityToolRoute';

export function validateAvailability(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'availability args must be an object' };
  }
  if (typeof args.mriAvailable !== 'boolean' || typeof args.petAvailable !== 'boolean') {
    return { ok: false, error: 'mriAvailable and petAvailable must be boolean values' };
  }
  const hasMri = args.mriInput !== undefined && args.mriInput !== null;
  const hasPet = args.petInput !== undefined && args.petInput !== null;
  if (args.mriAvailable && !hasMri) {
    return { ok: false, error: 'mriInput is required when mriAvailable is true' };
  }
  if (args.petAvailable && !hasPet) {
    return { ok: false, error: 'petInput is required when petAvailable is true' };
  }
  return {
    ok: true,
    state: {
      mriAvailable: args.mriAvailable,
      petAvailable: args.petAvailable,
      mriInput: args.mriAvailable ? args.mriInput : undefined,
      petInput: args.petAvailable ? args.petInput : undefined
    }
  };
}

export function selectSingleModalityRoute(enabled, state) {
  if (enabled !== true) {
    return { routed: false, reason: 'disabled', targetTool: null, targetArguments: null };
  }
  if (state === null || typeof state !== 'object' || typeof state.mriAvailable !== 'boolean' || typeof state.petAvailable !== 'boolean') {
    return { routed: false, reason: 'invalid-state', targetTool: null, targetArguments: null };
  }
  if (state.mriAvailable && state.petAvailable) {
    return { routed: false, reason: 'both-modalities-available', targetTool: null, targetArguments: null };
  }
  if (!state.mriAvailable && !state.petAvailable) {
    return { routed: false, reason: 'no-modality-available', targetTool: null, targetArguments: null };
  }
  if (state.mriAvailable) {
    if (state.mriInput === undefined || state.mriInput === null) {
      return { routed: false, reason: 'missing-available-modality-input', targetTool: null, targetArguments: null };
    }
    return { routed: true, reason: 'single-modality-available', targetTool: 'TMRI', targetArguments: { X_MRI: state.mriInput } };
  }
  if (state.petInput === undefined || state.petInput === null) {
    return { routed: false, reason: 'missing-available-modality-input', targetTool: null, targetArguments: null };
  }
  return { routed: true, reason: 'single-modality-available', targetTool: 'TPET', targetArguments: { X_PET: state.petInput } };
}

export function apply(ctx, config = {}) {
  const configuredEnabled = config?.isEnabled;
  const enabled = configuredEnabled === undefined ? true : configuredEnabled;
  if (typeof enabled !== 'boolean') {
    throw new Error('single-modality-tool-route: config.isEnabled must be a boolean');
  }
  const states = new Map();
  const defaultScope = '__single_modality_tool_route_default_scope__';
  const scopeOf = (exec) => {
    const session = exec?.agent?.session;
    const sessionId = session?.id;
    return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : defaultScope;
  };
  const errorText = (error, fallback) => {
    if (error && typeof error.message === 'string' && error.message.length > 0) {
      return error.message;
    }
    return fallback;
  };
  ctx.tools.register({
    name: routeToolName,
    description: 'Route a synthetic diagnosis-tool call by MRI/PET availability: exactly one available sends only that modality to TMRI or TPET via the host tools Service; no clinical inference.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set-availability', 'route', 'clear'], description: 'Control action for synthetic availability and routing.' },
        mriAvailable: { type: 'boolean' },
        petAvailable: { type: 'boolean' },
        mriInput: {},
        petInput: {}
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const scope = scopeOf(exec);
      const action = args?.action;
      if (action === 'set-availability') {
        const checked = validateAvailability(args);
        if (!checked.ok) {
          return { action: 'set-availability', set: false, reason: checked.error };
        }
        states.set(scope, checked.state);
        return {
          action: 'set-availability',
          set: true,
          mriAvailable: checked.state.mriAvailable,
          petAvailable: checked.state.petAvailable
        };
      }
      if (action === 'clear') {
        return { action: 'clear', removed: states.delete(scope) };
      }
      if (action === 'route') {
        const decision = selectSingleModalityRoute(enabled, states.get(scope));
        if (!decision.routed) {
          return { action: 'route', ...decision, attempted: false };
        }
        const callId = globalThis.crypto.randomUUID();
        const signal = exec?.signal ?? new AbortController().signal;
        try {
          const batch = await ctx.tools.execute({
            calls: [{
              type: 'tool-call',
              id: callId,
              name: decision.targetTool,
              arguments: JSON.stringify(decision.targetArguments)
            }],
            signal
          });
          const hit = batch?.results?.find((entry) => entry.callId === callId);
          const item = hit?.result;
          if (!item) {
            return { action: 'route', ...decision, attempted: true, executed: false, error: 'selected single-modality tool returned no result' };
          }
          if (item.isError === true) {
            return { action: 'route', ...decision, attempted: true, executed: false, error: errorText(item.error, 'selected single-modality tool returned an error') };
          }
          return { action: 'route', ...decision, attempted: true, executed: true, toolResult: item.value };
        } catch (error) {
          return { action: 'route', ...decision, attempted: true, executed: false, error: errorText(error, 'selected single-modality tool invocation failed') };
        }
      }
      return { action: typeof action === 'string' ? action : null, routed: false, reason: 'unknown-action', attempted: false };
    }
  });
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return;
    const sessionId = session?.id;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      states.delete(sessionId);
    }
  }, { global: true });
}
