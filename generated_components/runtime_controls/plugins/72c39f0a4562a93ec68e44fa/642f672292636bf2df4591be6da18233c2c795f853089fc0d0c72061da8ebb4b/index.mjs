// LOCKED: false
export const name = 'low-confidence-service-routing';
export const inject = [];

const SERVICE_NAME = 'lowConfidenceServiceRouting';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function jsonSnapshot(value) {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      return { ok: false };
    }
    return { ok: true, value: JSON.parse(serialized) };
  } catch (error) {
    return { ok: false };
  }
}

function findRouteIndex(routes, sessionId, routingId) {
  for (let index = 0; index < routes.length; index += 1) {
    const route = routes[index];
    if (route && route.sessionId === sessionId && route.routingId === routingId) {
      return index;
    }
  }
  return -1;
}

function normalizeConfig(raw) {
  return {
    enabled: raw?.enabled,
    lowConfidenceRule: raw?.lowConfidenceRule,
    checklistEventType: raw?.checklistEventType,
    feedbackEventType: raw?.feedbackEventType
  };
}

export function validateConfidenceRule(rule) {
  if (rule === undefined || rule === null) {
    return { ok: false, reason: 'missing-rule' };
  }
  if (typeof rule !== 'object' || Array.isArray(rule)) {
    return { ok: false, reason: 'invalid-rule' };
  }
  if (rule.operator !== '<' && rule.operator !== '<=') {
    return { ok: false, reason: 'invalid-rule-operator' };
  }
  if (!isFiniteNumber(rule.threshold)) {
    return { ok: false, reason: 'invalid-rule-threshold' };
  }
  return { ok: true };
}

export function validateConfiguration(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, missing: ['enabled', 'lowConfidenceRule'], invalid: [] };
  }
  const missing = [];
  const invalid = [];
  if (config.enabled === undefined) {
    missing.push('enabled');
  } else if (typeof config.enabled !== 'boolean') {
    invalid.push('enabled');
  }
  if (config.enabled !== false) {
    const ruleResult = validateConfidenceRule(config.lowConfidenceRule);
    if (ruleResult.reason === 'missing-rule') {
      missing.push('lowConfidenceRule');
    } else if (!ruleResult.ok) {
      invalid.push('lowConfidenceRule');
    }
  }
  return { ok: missing.length === 0 && invalid.length === 0, missing, invalid };
}

export function evaluateLowConfidence(score, rule) {
  if (!isFiniteNumber(score)) {
    return { ok: false, reason: 'invalid-root-confidence-score' };
  }
  const ruleResult = validateConfidenceRule(rule);
  if (!ruleResult.ok) {
    return { ok: false, reason: ruleResult.reason };
  }
  const low = rule.operator === '<' ? score < rule.threshold : score <= rule.threshold;
  return { ok: true, low };
}

export function snapshotChecklist(checklist) {
  if (!checklist || typeof checklist !== 'object' || Array.isArray(checklist)) {
    return { ok: false, reason: 'invalid-checklist' };
  }
  if (!isFiniteNumber(checklist.rootConfidenceScore)) {
    return { ok: false, reason: 'invalid-root-confidence-score' };
  }
  const snapshot = jsonSnapshot(checklist);
  if (!snapshot.ok) {
    return { ok: false, reason: 'checklist-not-json' };
  }
  return { ok: true, score: checklist.rootConfidenceScore, checklist: snapshot.value };
}

export function processChecklist(state, input) {
  const baseState = state && Array.isArray(state.routes) ? state : { routes: [] };
  const sessionId = input?.sessionId;
  const routingId = input?.routingId;
  if (!isNonEmptyString(sessionId)) {
    return { state: baseState, result: { routed: false, reason: 'invalid-session-id' } };
  }
  if (!isNonEmptyString(routingId)) {
    return { state: baseState, result: { routed: false, reason: 'invalid-routing-id' } };
  }
  const snapshot = snapshotChecklist(input?.checklist);
  if (!snapshot.ok) {
    return { state: baseState, result: { routed: false, reason: snapshot.reason } };
  }
  const config = input?.config;
  if (config && typeof config === 'object' && config.enabled === false) {
    return { state: baseState, result: { routed: false, reason: 'control-disabled', rootConfidenceScore: snapshot.score } };
  }
  if (!config || typeof config !== 'object' || config.enabled !== true) {
    const configResult = validateConfiguration(config);
    return { state: baseState, result: { routed: false, reason: configResult.missing.length > 0 ? 'missing-config' : 'invalid-config', missing: configResult.missing, invalid: configResult.invalid } };
  }
  const configResult = validateConfiguration(config);
  if (!configResult.ok) {
    return { state: baseState, result: { routed: false, reason: configResult.missing.length > 0 ? 'missing-config' : 'invalid-config', missing: configResult.missing, invalid: configResult.invalid } };
  }
  const lowResult = evaluateLowConfidence(snapshot.score, config.lowConfidenceRule);
  if (!lowResult.ok) {
    return { state: baseState, result: { routed: false, reason: lowResult.reason } };
  }
  if (!lowResult.low) {
    return { state: baseState, result: { routed: false, reason: 'not-low-confidence', rootConfidenceScore: snapshot.score } };
  }
  if (findRouteIndex(baseState.routes, sessionId, routingId) >= 0) {
    return { state: baseState, result: { routed: false, reason: 'routing-id-conflict' } };
  }
  const route = {
    sessionId,
    routingId,
    checklist: snapshot.checklist,
    rootConfidenceScore: snapshot.score,
    status: 'pending-review',
    feedback: null
  };
  return {
    state: { routes: baseState.routes.concat([route]) },
    result: { routed: true, reason: 'routed-to-service-layer', routingId, status: route.status, rootConfidenceScore: route.rootConfidenceScore }
  };
}

export function processFeedback(state, input) {
  const baseState = state && Array.isArray(state.routes) ? state : { routes: [] };
  const sessionId = input?.sessionId;
  const routingId = input?.routingId;
  if (!isNonEmptyString(sessionId)) {
    return { state: baseState, result: { accepted: false, reason: 'invalid-session-id' } };
  }
  if (!isNonEmptyString(routingId)) {
    return { state: baseState, result: { accepted: false, reason: 'invalid-routing-id' } };
  }
  const action = input?.action;
  if (action !== 'review' && action !== 'adjust') {
    return { state: baseState, result: { accepted: false, reason: 'invalid-feedback-action' } };
  }
  const feedbackValue = input?.feedback === undefined ? null : input.feedback;
  const feedbackSnapshot = jsonSnapshot(feedbackValue);
  if (!feedbackSnapshot.ok) {
    return { state: baseState, result: { accepted: false, reason: 'feedback-not-json' } };
  }
  const index = findRouteIndex(baseState.routes, sessionId, routingId);
  if (index < 0) {
    return { state: baseState, result: { accepted: false, reason: 'no-routed-checklist' } };
  }
  const route = baseState.routes[index];
  if (route.feedback !== null && route.feedback !== undefined) {
    return { state: baseState, result: { accepted: false, reason: 'feedback-conflict' } };
  }
  const updatedRoute = {
    ...route,
    status: action === 'review' ? 'reviewed' : 'adjusted',
    feedback: { action, detail: feedbackSnapshot.value }
  };
  const routes = baseState.routes.slice();
  routes[index] = updatedRoute;
  return {
    state: { routes },
    result: {
      accepted: true,
      routingId,
      status: updatedRoute.status,
      rootConfidenceScore: updatedRoute.rootConfidenceScore,
      feedback: updatedRoute.feedback
    }
  };
}

export function apply(ctx, config = {}) {
  let activeConfig = normalizeConfig(config);
  let state = { routes: [] };

  const service = {
    configure(next) {
      activeConfig = normalizeConfig(next);
      return normalizeConfig(activeConfig);
    },
    getConfig() {
      return normalizeConfig(activeConfig);
    },
    submitChecklist(args) {
      const sessionId = args?.sessionId;
      if (!isNonEmptyString(sessionId)) {
        return { routed: false, reason: 'invalid-session-id' };
      }
      const routingId = globalThis.crypto.randomUUID();
      const outcome = processChecklist(state, {
        sessionId,
        routingId,
        checklist: args?.checklist,
        config: activeConfig
      });
      state = outcome.state;
      return outcome.result;
    },
    submitFeedback(args) {
      const outcome = processFeedback(state, {
        sessionId: args?.sessionId,
        routingId: args?.routingId,
        action: args?.action,
        feedback: args?.feedback
      });
      state = outcome.state;
      return outcome.result;
    },
    getRouting(args) {
      if (!isNonEmptyString(args?.sessionId) || !isNonEmptyString(args?.routingId)) {
        return null;
      }
      const index = findRouteIndex(state.routes, args.sessionId, args.routingId);
      if (index < 0) {
        return null;
      }
      const copied = jsonSnapshot(state.routes[index]);
      return copied.ok ? copied.value : null;
    },
    listRoutes(args) {
      if (!isNonEmptyString(args?.sessionId)) {
        return [];
      }
      const selected = state.routes.filter((route) => route.sessionId === args.sessionId);
      const copied = jsonSnapshot(selected);
      return copied.ok ? copied.value : [];
    },
    clearSession(args) {
      if (!isNonEmptyString(args?.sessionId)) {
        return { cleared: 0 };
      }
      const before = state.routes.length;
      state = { routes: state.routes.filter((route) => route.sessionId !== args.sessionId) };
      return { cleared: before - state.routes.length };
    }
  };

  ctx.provide(SERVICE_NAME, service);

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id;
    if (!isNonEmptyString(sessionId) || !event || typeof event !== 'object') {
      return;
    }
    let payload = event?.payload ?? event?.data;
    if (payload && typeof payload === 'object' && typeof payload.arguments === 'string') {
      try {
        const decodedArguments = JSON.parse(payload.arguments);
        if (decodedArguments && typeof decodedArguments === 'object' && !Array.isArray(decodedArguments)) {
          payload = { ...payload, ...decodedArguments };
        }
      } catch {
        payload = event?.payload ?? event?.data;
      }
    }
    if (isNonEmptyString(activeConfig.checklistEventType) && event.type === activeConfig.checklistEventType) {
      if (payload && typeof payload === 'object' && payload.checklist !== undefined) {
        service.submitChecklist({ sessionId, checklist: payload.checklist });
      }
      return;
    }
    if (isNonEmptyString(activeConfig.feedbackEventType) && event.type === activeConfig.feedbackEventType) {
      if (payload && typeof payload === 'object' && isNonEmptyString(payload.routingId)) {
        service.submitFeedback({
          sessionId,
          routingId: payload.routingId,
          action: payload.action,
          feedback: payload.feedback
        });
      }
    }
  }, { global: true });

  ctx.effect(() => () => {
    state = { routes: [] };
  });
}
