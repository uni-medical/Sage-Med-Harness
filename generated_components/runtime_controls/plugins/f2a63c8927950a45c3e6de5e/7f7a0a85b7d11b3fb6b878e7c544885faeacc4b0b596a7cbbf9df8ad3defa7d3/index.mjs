// LOCKED: false
export const name = 'plan-confirmation-gate';
export const inject = ['tools'];

const PLAN_TOOL = 'plan-confirmation-gate.submit-plan';
const CONFIRM_TOOL = 'plan-confirmation-gate.confirm-plan';
const ASSIGN_TOOL = 'plan-confirmation-gate.assign-task';
const DEFAULT_SESSION = '__default_plan_confirmation_gate_session__';
const DEFAULT_PLAN_TYPES = ['plan-confirmation-gate/plan-submitted'];
const DEFAULT_CONFIRM_TYPES = ['plan-confirmation-gate/confirmed'];
const SESSION_END_TYPES = new Set(['session/ended', 'session/closed']);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function makePlanId() {
  const cryptoApi = globalThis?.crypto;
  if (!cryptoApi || typeof cryptoApi.randomUUID !== 'function') {
    throw new Error('plan-confirmation-gate requires globalThis.crypto.randomUUID()');
  }
  const id = cryptoApi.randomUUID();
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error('plan-confirmation-gate: randomUUID returned an invalid id');
  }
  return id;
}

export function planIdOf(value) {
  if (!value || typeof value !== 'object') return null;
  return nonEmptyString(value.planId);
}

export function parseToolArgument(value, field = 'argument') {
  if (typeof value === 'string') {
    let parsed;
    try {
      parsed = JSON.stringify ? JSON.parse(value) : JSON.parse(value);
    } catch (error) {
      throw new Error(`${field} must be valid JSON: ${error?.message ?? 'parse error'}`);
    }
    if (parsed && typeof parsed === 'object') return parsed;
    throw new Error(`${field} JSON must decode to an object`);
  }
  if (value && typeof value === 'object') return value;
  throw new Error(`${field} must be an object or a serialized JSON object`);
}

export function resolveSessionId(exec) {
  return nonEmptyString(exec?.agent?.session?.id) ?? DEFAULT_SESSION;
}

export function submitPlanState(current, planId, plan) {
  if (!nonEmptyString(planId)) throw new Error('planId must be a non-empty string');
  if (!plan || typeof plan !== 'object') throw new Error('plan must be an object');
  return { planId, status: 'pending', plan };
}

export function confirmPlanState(current, planId) {
  if (!current || typeof current !== 'object') return current ?? null;
  if (planId !== undefined && planId !== null) {
    if (typeof planId !== 'string' || planId.length === 0) return current;
    if (current.planId !== planId) return current;
  }
  if (current.status === 'pending') return { ...current, status: 'confirmed' };
  return current;
}

export function evaluateDispatchDecision(state, args = {}) {
  if (state == null) return { allowed: true };
  if (typeof state !== 'object') {
    return { allowed: false, reason: 'plan-confirmation-gate: invalid gate state' };
  }
  if (state.status === 'pending') {
    return { allowed: false, reason: `plan-confirmation-gate: plan ${state.planId} is pending confirmation` };
  }
  if (state.status !== 'confirmed') {
    return { allowed: false, reason: 'plan-confirmation-gate: gate state is not confirmed or pending' };
  }
  if (!nonEmptyString(state.planId)) {
    return { allowed: false, reason: 'plan-confirmation-gate: confirmed state has no plan id' };
  }
  const requested = nonEmptyString(args?.planId);
  if (args?.planId != null && requested === null) {
    return { allowed: false, reason: 'plan-confirmation-gate: dispatch planId must be a non-empty string' };
  }
  if (requested !== null && requested !== state.planId) {
    return { allowed: false, reason: `plan-confirmation-gate: plan ${requested} is not the confirmed plan ${state.planId}` };
  }
  return { allowed: true };
}

function parseGuardArguments(raw) {
  if (raw == null) return { ok: true, value: {} };
  if (typeof raw === 'object') return { ok: true, value: raw };
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return { ok: true, value: parsed };
      return { ok: false, value: {} };
    } catch {
      return { ok: false, value: {} };
    }
  }
  return { ok: false, value: {} };
}

function eventTypeSet(value, fallback) {
  const list = Array.isArray(value) ? value.filter(item => nonEmptyString(item) !== null) : [];
  return new Set(list.length > 0 ? list : fallback);
}

function dispatchToolSet(extra) {
  const names = new Set();
  if (Array.isArray(extra)) {
    for (const item of extra) {
      const clean = nonEmptyString(item);
      if (clean !== null) names.add(clean);
    }
  }
  return names;
}

function eventPayload(event) {
  if (event?.data && typeof event.data === 'object') return event.data;
  if (event?.payload && typeof event.payload === 'object') return event.payload;
  return event && typeof event === 'object' ? event : {};
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const planEventTypes = eventTypeSet(config?.planEventTypes, DEFAULT_PLAN_TYPES);
  const confirmEventTypes = eventTypeSet(config?.confirmEventTypes, DEFAULT_CONFIRM_TYPES);
  const dispatchTools = dispatchToolSet(config?.dispatchToolNames);

  const handleSessionEvent = (session, event) => {
    try {
      const sessionId = nonEmptyString(session?.id) ?? nonEmptyString(event?.sessionId);
      if (sessionId === null) return;
      const eventType = nonEmptyString(event?.type) ?? nonEmptyString(event?.name) ?? '';
      if (SESSION_END_TYPES.has(eventType)) {
        states.delete(sessionId);
        return;
      }
      const payload = eventPayload(event);
      if (planEventTypes.has(eventType)) {
        const plan = payload?.plan && typeof payload.plan === 'object' ? payload.plan : payload;
        const planId = planIdOf(payload) ?? planIdOf(plan) ?? makePlanId();
        const next = submitPlanState(states.get(sessionId) ?? null, planId, plan);
        states.set(sessionId, next);
        return;
      }
      if (confirmEventTypes.has(eventType)) {
        const planId = planIdOf(payload) ?? planIdOf(payload?.confirmation) ?? planIdOf(payload?.planConfirmation) ?? nonEmptyString(event?.planId);
        const current = states.get(sessionId) ?? null;
        const next = confirmPlanState(current, planId);
        if (next && next !== current) states.set(sessionId, next);
      }
    } catch {
      return;
    }
  };

  const offSession = ctx.on('session/event', handleSessionEvent);

  const guardRule = (exec) => {
    try {
      if (!dispatchTools.has(exec?.name)) return undefined;
      const argsCheck = parseGuardArguments(exec?.arguments);
      if (!argsCheck.ok) {
        return { reason: 'plan-confirmation-gate: dispatch denied because arguments are not a JSON object' };
      }
      const sessionId = resolveSessionId(exec);
      const state = states.get(sessionId) ?? null;
      const decision = evaluateDispatchDecision(state, argsCheck.value);
      return decision.allowed ? undefined : { reason: decision.reason };
    } catch (error) {
      return { reason: `plan-confirmation-gate: dispatch denied because gate evaluation failed: ${error?.message ?? 'unknown error'}` };
    }
  };

  const guardMethod = typeof ctx.tools['guuard'] === 'function'
    ? ctx.tools['guuard']
    : ctx.tools['guard'];
  if (typeof guardMethod !== 'function') {
    throw new Error('plan-confirmation-gate: ctx.tools.guard is required');
  }
  const disposeGuard = guardMethod.call(ctx.tools, guardRule);
  const disposers = [];
  if (typeof disposeGuard === 'function') disposers.push(disposeGuard);
  if (typeof offSession === 'function') disposers.push(offSession);

  const registerTool = (definition) => {
    const dispose = ctx.tools.register(definition);
    if (typeof dispose === 'function') disposers.push(dispose);
  };

  registerTool({
    name: PLAN_TOOL,
    description: 'Record an enrichment plan from the decision agent as pending confirmation for the current session.',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: ['object', 'string'] },
        planId: { type: 'string' }
      },
      required: ['plan']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const plan = parseToolArgument(args?.plan, 'plan');
      if (args?.planId != null && !nonEmptyString(args.planId)) {
        throw new Error('planId must be a non-empty string');
      }
      const planId = nonEmptyString(args?.planId) ?? planIdOf(plan) ?? makePlanId();
      const sessionId = resolveSessionId(exec);
      const next = submitPlanState(states.get(sessionId) ?? null, planId, plan);
      states.set(sessionId, next);
      return { planId: next.planId, status: next.status, dispatchAllowed: false };
    }
  });

  registerTool({
    name: CONFIRM_TOOL,
    description: 'Record arrival of a confirmation event for the pending plan in the current session.',
    parameters: {
      type: 'object',
      properties: {
        planId: { type: 'string' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (args?.planId != null && !nonEmptyString(args.planId)) {
        throw new Error('planId must be a non-empty string');
      }
      const sessionId = resolveSessionId(exec);
      const current = states.get(sessionId) ?? null;
      const planId = nonEmptyString(args?.planId);
      const next = confirmPlanState(current, planId);
      if (next && next !== current) states.set(sessionId, next);
      const confirmed = Boolean(next && next.status === 'confirmed' && (planId === null || next.planId === planId));
      return {
        planId: next?.planId ?? null,
        status: next?.status ?? 'none',
        confirmed,
        dispatchAllowed: confirmed
      };
    }
  });

  registerTool({
    name: ASSIGN_TOOL,
    description: 'Task-dispatch endpoint guarded by the plan confirmation gate. Assignment is blocked while a plan is pending confirmation and allowed when no plan is pending or the matching plan is confirmed.',
    parameters: {
      type: 'object',
      properties: {
        targetAgent: { type: 'string' },
        task: { type: ['object', 'string'] },
        planId: { type: 'string' }
      },
      required: ['targetAgent', 'task']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!nonEmptyString(args?.targetAgent)) {
        throw new Error('targetAgent must be a non-empty string');
      }
      const task = parseToolArgument(args?.task, 'task');
      if (args?.planId != null && !nonEmptyString(args.planId)) {
        throw new Error('planId must be a non-empty string');
      }
      const sessionId = resolveSessionId(exec);
      const state = states.get(sessionId) ?? null;
      const decision = evaluateDispatchDecision(state, args);
      if (!decision.allowed) {
        return { allowed: false, accepted: false, reason: decision.reason };
      }
      return {
        allowed: true,
        accepted: true,
        targetAgent: args.targetAgent,
        task,
        planId: state && state.status === 'confirmed' ? state.planId : (nonEmptyString(args?.planId) ?? null)
      };
    }
  });

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try { dispose(); } catch {}
    }
    states.clear();
  });
}
