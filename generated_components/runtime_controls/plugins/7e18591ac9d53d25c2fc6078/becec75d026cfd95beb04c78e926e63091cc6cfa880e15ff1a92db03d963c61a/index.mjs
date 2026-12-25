// LOCKED: false
export const name = 'complexity-route';
export const inject = ['tools'];

function asNonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function makeRouteConfig(config = {}) {
  const eventType = asNonEmptyString(config?.complexityEventType) ?? asNonEmptyString(config?.eventType) ?? 'synthetic/complexity-check';
  const labelField = asNonEmptyString(config?.complexityLabelField) ?? asNonEmptyString(config?.labelField) ?? asNonEmptyString(config?.labelPath) ?? 'payload.complexity';
  return { eventType, labelField };
}

export function readLabelFromEvent(event, labelField) {
  const path = asNonEmptyString(labelField);
  if (!path || !event || typeof event !== 'object') return undefined;
  let current = event;
  const parts = path.split('.');
  for (const part of parts) {
    if (!part) return undefined;
    if (current === null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

export function resolveComplexityRoute(label) {
  const key = asNonEmptyString(label)?.toLowerCase();
  if (!key) return null;
  if (key === 'low') {
    return { label: 'low', structure: 'PCP', agents: 'single', rounds: 'direct', reportMerge: false };
  }
  if (key === 'moderate' || key === 'modorate') {
    return { label: 'moderate', structure: 'MDT', agents: 'multi', rounds: 'iterative-discussion', reportMerge: false };
  }
  if (key === 'high' || key === 'hight') {
    return { label: 'high', structure: 'ICT', agents: 'multi', rounds: 'phased-team', reportMerge: true };
  }
  return null;
}

export function syntheticEventFromSession(session, event, config = {}) {
  const eventTypeFilter = asNonEmptyString(config?.eventType);
  const labelField = asNonEmptyString(config?.labelField);
  if (!eventTypeFilter || !labelField) return null;
  if (!event || typeof event !== 'object' || event.type !== eventTypeFilter) return null;
  const sessionId = asNonEmptyString(session?.id);
  if (!sessionId) return null;
  const label = readLabelFromEvent(event, labelField);
  if (label === undefined || label === null) return null;
  return { sessionId, eventType: event.type, label };
}

export function routeSyntheticEvent(store, input, config = {}) {
  if (!store || typeof store.set !== 'function' || typeof store.get !== 'function') {
    return { routed: false, reason: 'invalid_store' };
  }
  if (!input || typeof input !== 'object') {
    return { routed: false, reason: 'invalid_input' };
  }
  const sessionId = asNonEmptyString(input.sessionId);
  if (!sessionId) return { routed: false, reason: 'missing_session_id' };
  const eventType = asNonEmptyString(input.eventType);
  if (!eventType) return { routed: false, reason: 'missing_event_type' };
  const expectedEventType = asNonEmptyString(config?.eventType);
  if (expectedEventType && eventType !== expectedEventType) {
    return { routed: false, reason: 'event_type_not_matched' };
  }
  if (typeof input.label !== 'string' || input.label.trim().length === 0) {
    return { routed: false, reason: 'missing_complexity_label' };
  }
  const route = resolveComplexityRoute(input.label);
  if (!route) return { routed: false, reason: 'unknown_complexity_label' };
  const record = {
    routed: true,
    sessionId,
    eventType,
    label: route.label,
    structure: route.structure,
    agents: route.agents,
    rounds: route.rounds,
    reportMerge: route.reportMerge
  };
  store.set(sessionId, record);
  return record;
}

export function apply(ctx, config = {}) {
  const routeConfig = makeRouteConfig(config);
  const routes = new Map();

  const service = {
    submitSyntheticEvent(input) {
      return routeSyntheticEvent(routes, input, routeConfig);
    },
    getDispatch(sessionId) {
      const id = asNonEmptyString(sessionId);
      return id ? (routes.get(id) ?? null) : null;
    },
    clearSession(sessionId) {
      const id = asNonEmptyString(sessionId);
      if (!id) return false;
      return routes.delete(id);
    },
    getInputConfig() {
      return {
        eventType: routeConfig.eventType,
        labelField: routeConfig.labelField,
        hookAvailable: Boolean(routeConfig.eventType && routeConfig.labelField)
      };
    }
  };

  ctx.provide('complexityRoute', service);

  ctx.on('session/event', (session, event) => {
    const input = syntheticEventFromSession(session, event, routeConfig);
    if (!input) return;
    routeSyntheticEvent(routes, input, routeConfig);
  }, { global: true });

  ctx.tools.register({
    name: 'complexity_route_event',
    description: 'Record a synthetic complexity-check event and return the required analysis structure (PCP, MDT, or ICT). Abstract routing only; no clinical judgment.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session identifier when exec.agent.session is absent.' },
        eventType: { type: 'string', description: 'Synthetic event type for the complexity-check output.' },
        label: { type: 'string', description: 'Synthetic complexity label: low, moderate/modorate, or high.' }
      },
      required: ['eventType', 'label']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const agentSessionId = asNonEmptyString(exec?.agent?.id);
      const requestedSessionId = asNonEmptyString(args?.sessionId);
      if (agentSessionId && requestedSessionId && agentSessionId !== requestedSessionId) {
        return { routed: false, reason: 'session_id_difference' };
      }
      const sessionId = agentSessionId ?? requestedSessionId;
      if (!sessionId) return { routed: false, reason: 'missing_session_id' };
      return routeSyntheticEvent(routes, {
        sessionId,
        eventType: args.eventType,
        label: args.label
      }, routeConfig);
    }
  });

  ctx.effect(() => () => {
    routes.clear();
  });
}