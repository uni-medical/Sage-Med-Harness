// LOCKED: false
export const name = 'plan-approval-gate';
export const inject = ['tools'];
export const toolNames = {
  groundNodes: 'planApprovalGate_groundNodes',
  applyRevision: 'planApprovalGate_applyRevision'
};

const DEFAULT_SESSION_KEY = 'default';
const states = new Map();

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normaliseOperations(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const operations = [];
  for (const operation of value) {
    if (!isText(operation)) return null;
    operations.push(operation);
  }
  return operations;
}

function copyState(state) {
  return {
    planId: state.planId,
    version: state.version,
    operations: state.operations.slice(),
    phase: state.phase,
    revisionRequest: state.revisionRequest,
    groundedOperations: state.groundedOperations.slice()
  };
}

export function presentPlanState(state, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'plan input must be an object' };
  }
  if (!isText(input.planId)) {
    return { ok: false, reason: 'planId must be a non-empty string' };
  }
  const operations = normaliseOperations(input.operations);
  if (!operations) {
    return { ok: false, reason: 'operations must be a non-empty array of non-empty strings' };
  }
  const version = state && state.planId === input.planId ? state.version + 1 : 1;
  return {
    ok: true,
    state: {
      planId: input.planId,
      version,
      operations,
      phase: 'pending-review',
      revisionRequest: null,
      groundedOperations: []
    }
  };
}

export function requestPlanRevision(state, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'revision input must be an object' };
  }
  if (!isText(input.planId)) {
    return { ok: false, reason: 'planId must be a non-empty string' };
  }
  if (!state) {
    return { ok: false, reason: 'no plan is under review for this session' };
  }
  if (state.planId !== input.planId) {
    return { ok: false, reason: 'planId does not match the current plan' };
  }
  if (input.request !== undefined && input.request !== null && !isText(input.request)) {
    return { ok: false, reason: 'revision request must be a non-empty string when provided' };
  }
  return {
    ok: true,
    state: {
      ...state,
      phase: 'revision-requested',
      revisionRequest: input.request === undefined || input.request === null ? null : input.request,
      groundedOperations: []
    }
  };
}

export function applyPlanRevision(state, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'revision input must be an object' };
  }
  if (!isText(input.planId)) {
    return { ok: false, reason: 'planId must be a non-empty string' };
  }
  const operations = normaliseOperations(input.operations);
  if (!operations) {
    return { ok: false, reason: 'operations must be a non-empty array of non-empty strings' };
  }
  if (!state) {
    return { ok: false, reason: 'no plan is under review for this session' };
  }
  if (state.planId !== input.planId) {
    return { ok: false, reason: 'planId does not match the current plan' };
  }
  if (state.phase !== 'revision-requested') {
    return { ok: false, reason: 'no pending user revision request' };
  }
  return {
    ok: true,
    state: {
      planId: state.planId,
      version: state.version + 1,
      operations,
      phase: 'pending-review',
      revisionRequest: null,
      groundedOperations: []
    }
  };
}

export function submitPlanApproval(state, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'approval input must be an object' };
  }
  if (!isText(input.planId)) {
    return { ok: false, reason: 'planId must be a non-empty string' };
  }
  if (!Number.isInteger(input.version) || input.version < 1) {
    return { ok: false, reason: 'version must be a positive integer' };
  }
  if (!state) {
    return { ok: false, reason: 'no plan is under review for this session' };
  }
  if (state.planId !== input.planId) {
    return { ok: false, reason: 'planId does not match the current plan' };
  }
  if (state.version !== input.version) {
    return { ok: false, reason: 'approval version does not match the current plan' };
  }
  if (state.phase === 'revision-requested') {
    return { ok: false, reason: 'the plan is awaiting revision; approval can only be given after revision' };
  }
  if (state.phase === 'approved') {
    return { ok: true, state };
  }
  if (state.phase !== 'pending-review') {
    return { ok: false, reason: 'plan is not in a reviewable state' };
  }
  return { ok: true, state: { ...state, phase: 'approved' } };
}

export function evaluateToolCall(state, toolName, args) {
  const isGround = toolName === toolNames.groundNodes;
  const isRevisionTool = toolName === toolNames.applyRevision;
  if (!isGround && !isRevisionTool) return { allow: true };
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { allow: false, reason: 'tool arguments must be an object' };
  }
  if (!isText(args.planId)) {
    return { allow: false, reason: 'planId must be a non-empty string' };
  }
  if (!state) {
    return { allow: false, reason: 'no plan is under review for this session' };
  }
  if (state.planId !== args.planId) {
    return { allow: false, reason: 'planId does not match the current plan' };
  }
  if (isGround) {
    if (state.phase === 'approved') return { allow: true };
    if (state.phase === 'revision-requested') {
      return { allow: false, reason: 'plan is awaiting revision; user approval is required before node grounding' };
    }
    return { allow: false, reason: 'plan has not been approved by the user' };
  }
  if (!normaliseOperations(args.operations)) {
    return { allow: false, reason: 'operations must be a non-empty array of non-empty strings' };
  }
  if (state.phase !== 'revision-requested') {
    return { allow: false, reason: 'no pending user revision request' };
  }
  return { allow: true };
}

export function markNodesGrounded(state, planId) {
  const verdict = evaluateToolCall(state, toolNames.groundNodes, { planId });
  if (!verdict.allow) return { ok: false, reason: verdict.reason, state };
  return { ok: true, state: { ...state, groundedOperations: state.operations.slice() } };
}

function sessionIdOf(session) {
  if (!session) return null;
  if (isText(session.id)) return session.id;
  if (isText(session.sessionId)) return session.sessionId;
  if (session.header && isText(session.header.id)) return session.header.id;
  if (session.header && isText(session.header.sessionId)) return session.header.sessionId;
  return null;
}

function sessionKeyOfSession(session) {
  if (!session) return DEFAULT_SESSION_KEY;
  const id = sessionIdOf(session);
  return id ? 'session:' + id : null;
}

function sessionKeyOfInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return DEFAULT_SESSION_KEY;
  if (input.sessionId !== undefined) {
    return isText(input.sessionId) ? 'session:' + input.sessionId : null;
  }
  if (input.session !== undefined) return sessionKeyOfSession(input.session);
  return DEFAULT_SESSION_KEY;
}

function parseToolArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (error) {
      return null;
    }
  }
  return null;
}

function runTransition(key, transition, input) {
  if (!key) return { ok: false, reason: 'sessionId must be a non-empty string when provided' };
  const current = states.get(key) ?? null;
  const result = transition(current, input);
  if (!result.ok) return { ok: false, reason: result.reason };
  states.set(key, result.state);
  return { ok: true, state: copyState(result.state) };
}

const service = {
  presentPlan(input = {}) {
    return runTransition(sessionKeyOfInput(input), presentPlanState, input);
  },
  requestRevision(input = {}) {
    return runTransition(sessionKeyOfInput(input), requestPlanRevision, input);
  },
  submitApproval(input = {}) {
    return runTransition(sessionKeyOfInput(input), submitPlanApproval, input);
  },
  getState(input = {}) {
    const key = sessionKeyOfInput(input);
    if (!key) return { ok: false, reason: 'sessionId must be a non-empty string when provided' };
    const state = states.get(key) ?? null;
    return { ok: true, state: state ? copyState(state) : null };
  },
  reset(input = {}) {
    const key = sessionKeyOfInput(input);
    if (!key) return { ok: false, reason: 'sessionId must be a non-empty string when provided' };
    states.delete(key);
    return { ok: true };
  }
};

export function apply(ctx, config = {}) {
  const registerGuard =
    typeof ctx.tools['guard'] === 'function' ? ctx.tools['guard'] :
    typeof ctx.tools['guerd'] === 'function' ? ctx.tools['guerd'] :
    null;
  if (!registerGuard) throw new Error('plan-approval-gate: host tools guard API is unavailable');

  ctx.provide('planApprovalGate', service);

  ctx.tools.register({
    name: toolNames.groundNodes,
    description: 'Node Agent node-grounding request for a reviewed synthetic plan; permitted only after the user has approved the current plan version.',
    parameters: {
      type: 'object',
      properties: {
        planId: { type: 'string', description: 'Identifier of the current plan.' }
      },
      required: ['planId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = sessionKeyOfSession(exec && exec.agent ? exec.agent.session : null);
      if (!key) return { ok: false, allowed: false, reason: 'cannot resolve session id' };
      const current = states.get(key) ?? null;
      const result = markNodesGrounded(current, args && args.planId);
      if (!result.ok) return { ok: false, allowed: false, reason: result.reason };
      states.set(key, result.state);
      return {
        ok: true,
        allowed: true,
        planId: result.state.planId,
        version: result.state.version,
        phase: result.state.phase,
        groundedOperations: result.state.groundedOperations.slice()
      };
    }
  });

  ctx.tools.register({
    name: toolNames.applyRevision,
    description: 'Revision Agent update of the synthetic plan after a real user revision request; keeps the approval gate closed until the revised plan is approved.',
    parameters: {
      type: 'object',
      properties: {
        planId: { type: 'string', description: 'Identifier of the plan awaiting revision.' },
        operations: {
          type: 'array',
          items: { type: 'string' },
          description: 'Revised sequence of synthetic operations.'
        }
      },
      required: ['planId', 'operations']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = sessionKeyOfSession(exec && exec.agent ? exec.agent.session : null);
      if (!key) return { ok: false, allowed: false, reason: 'cannot resolve session id' };
      const current = states.get(key) ?? null;
      const result = applyPlanRevision(current, {
        planId: args && args.planId,
        operations: args && args.operations
      });
      if (!result.ok) return { ok: false, allowed: false, reason: result.reason };
      states.set(key, result.state);
      return {
        ok: true,
        allowed: true,
        planId: result.state.planId,
        version: result.state.version,
        phase: result.state.phase,
        operations: result.state.operations.slice()
      };
    }
  });

  const boundGuard = registerGuard.bind(ctx.tools);
  const dispose = boundGuard((exec) => {
    if (!exec || (exec.name !== toolNames.groundNodes && exec.name !== toolNames.applyRevision)) {
      return undefined;
    }
    const args = parseToolArguments(exec.arguments);
    if (!args) return 'tool arguments must be a JSON object';
    const key = sessionKeyOfSession(exec.agent && exec.agent.session ? exec.agent.session : null);
    if (!key) return 'cannot resolve session id';
    const verdict = evaluateToolCall(states.get(key) ?? null, exec.name, args);
    return verdict.allow ? undefined : verdict.reason;
  });

  ctx.effect(() => {
    return () => {
      if (typeof dispose === 'function') {
        dispose();
      } else if (dispose && typeof dispose.dispose === 'function') {
        dispose.dispose();
      }
      states.clear();
    };
  });
}
