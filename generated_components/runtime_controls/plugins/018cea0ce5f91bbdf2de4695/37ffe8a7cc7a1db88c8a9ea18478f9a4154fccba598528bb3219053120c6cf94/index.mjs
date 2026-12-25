// LOCKED: false
export const name = 'bounded-refinement-loop';
export const inject = ['tools'];

const ALLOWED_METRICS = new Set(['auroc', 'aurocr', 'coverage', 'utility', 'u', 'youdensj', 'youdenj', 'jaccard']);

export function resolveMaxSteps(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return null;
  return value;
}

export function parseMetrics(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'metrics must be a flat object' };
  }
  const keys = Object.keys(input);
  if (keys.length === 0) return { ok: false, reason: 'metrics must not be empty' };
  const metrics = {};
  for (const key of keys) {
    const value = input[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, reason: `metric ${key} must be a finite number` };
    }
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!ALLOWED_METRICS.has(normalized)) {
      return { ok: false, reason: `metric ${key} is not an allowed aggregate statistic` };
    }
    metrics[key] = value;
  }
  return { ok: true, metrics };
}

export function planRevisionEnd(input = {}) {
  const steps = input?.steps;
  const maxSteps = input?.maxSteps;
  const metrics = input?.metrics;
  if (!Number.isInteger(steps) || steps < 0) {
    throw new Error('steps must be a non-negative integer');
  }
  const limit = resolveMaxSteps(maxSteps);
  if (limit === null) {
    return { enabled: false, action: 'disabled', steps, reason: 'maxSteps is not configured' };
  }
  const checked = parseMetrics(metrics);
  if (!checked.ok) {
    return { enabled: true, action: 'noop', steps, maxSteps: limit, reason: checked.reason };
  }
  const nextSteps = steps + 1;
  if (nextSteps < limit) {
    return { enabled: true, action: 'feedback', steps: nextSteps, maxSteps: limit, done: false, metrics: checked.metrics };
  }
  return { enabled: true, action: 'stop', steps: nextSteps, maxSteps: limit, done: true, finalMetrics: checked.metrics };
}

export function apply(ctx, config = {}) {
  const runtimeMaxSteps = resolveMaxSteps(config?.maxSteps);
  const sessions = new Map();

  function readSessionId(args, exec) {
    const direct = args?.sessionId;
    if (typeof direct === 'string' && direct.trim().length > 0) return direct;
    const agent = exec?.agent;
    const fromAgent = agent?.id;
    if (typeof fromAgent === 'string' && fromAgent.trim().length > 0) return fromAgent;
    const fromSession = agent?.session?.id;
    if (typeof fromSession === 'string' && fromSession.trim().length > 0) return fromSession;
    return null;
  }

  function sendFeedback(agent, feedback) {
    try {
      if (!agent || typeof agent.followup !== 'function') return false;
      agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: JSON.stringify(feedback) }]
      });
      return true;
    } catch (error) {
      return false;
    }
  }

  function completeRevision(sessionId, agentHint) {
    const state = sessions.get(sessionId);
    if (!state) {
      return { ok: false, action: 'disabled', reason: 'no active runtime policy for session' };
    }
    if (agentHint) state.agent = agentHint;
    if (state.pendingFeedback) {
      if (!state.agent) {
        return { ok: false, action: 'await-agent', sessionId, steps: state.steps, maxSteps: state.maxSteps, delivered: false };
      }
      const sent = sendFeedback(state.agent, state.pendingFeedback);
      if (sent) {
        state.pendingFeedback = null;
        state.lastDelivery = 'agent/followup';
      }
      return { ok: false, action: sent ? 'feedback-sent' : 'await-agent', sessionId, steps: state.steps, maxSteps: state.maxSteps, delivered: sent };
    }
    if (!state.latestMetrics) {
      return { ok: false, action: 'await-metrics', sessionId, steps: state.steps, maxSteps: state.maxSteps };
    }
    const plan = planRevisionEnd({ steps: state.steps, maxSteps: state.maxSteps, metrics: state.latestMetrics });
    if (!plan.enabled || plan.action === 'noop') {
      return { ok: false, action: plan.action, reason: plan.reason, sessionId, steps: state.steps, maxSteps: state.maxSteps };
    }
    if (plan.action === 'feedback') {
      state.latestMetrics = null;
      state.steps = plan.steps;
      const feedback = {
        type: 'bounded-refinement-loop.feedback',
        step: plan.steps,
        maxSteps: plan.maxSteps,
        metrics: plan.metrics
      };
      state.lastFeedback = feedback;
      const sent = sendFeedback(state.agent, feedback);
      if (sent) {
        state.pendingFeedback = null;
        state.lastDelivery = 'agent/followup';
      } else {
        state.pendingFeedback = feedback;
        state.lastDelivery = 'pending';
      }
      return {
        ok: true,
        action: 'feedback',
        sessionId,
        steps: state.steps,
        maxSteps: state.maxSteps,
        done: false,
        delivered: sent,
        carrier: sent ? 'agent/followup' : 'pending',
        feedback
      };
    }
    const finalMetrics = plan.finalMetrics;
    sessions.delete(sessionId);
    return {
      ok: true,
      action: 'stop',
      sessionId,
      steps: plan.steps,
      maxSteps: plan.maxSteps,
      done: true,
      finalMetrics
    };
  }

  function onSessionEvent(session, event) {
    if (!session || typeof session.id !== 'string' || !event || event.type !== 'turn/end') return;
    completeRevision(session.id, null);
  }

  function onAgentCreated(payload) {
    const agent = payload?.agent ?? payload;
    if (!agent) return;
    const sessionId = typeof agent.id === 'string' ? agent.id : (typeof agent.session?.id === 'string' ? agent.session.id : null);
    if (!sessionId) return;
    const state = sessions.get(sessionId);
    if (!state) return;
    state.agent = agent;
    if (state.pendingFeedback) {
      const sent = sendFeedback(agent, state.pendingFeedback);
      if (sent) {
        state.pendingFeedback = null;
        state.lastDelivery = 'agent/followup';
      }
    }
  }

  ctx.on('session/event', onSessionEvent, { global: true });
  ctx.on('agent/created', onAgentCreated, { global: true });

  ctx.tools.register({
    name: 'bounded-refinement-loop.configure',
    description: 'Configure the bounded refinement loop for one session; maxSteps must come from runtime configuration and has no default.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session/agent id; optional when an agent is attached to the tool call.' },
        maxSteps: { type: 'integer', minimum: 1, description: 'Fixed revision-step upper limit from runtime configuration.' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = readSessionId(args, exec);
      if (!sessionId) return { ok: false, reason: 'sessionId is required when no agent is attached' };
      let maxSteps = runtimeMaxSteps;
      if (args?.maxSteps !== undefined) {
        maxSteps = resolveMaxSteps(args.maxSteps);
        if (maxSteps === null) throw new Error('maxSteps must be an integer >= 1');
      }
      if (maxSteps === null) return { ok: false, reason: 'maxSteps is required by runtime configuration' };
      const prior = sessions.get(sessionId);
      const agent = exec?.agent ?? prior?.agent ?? null;
      sessions.set(sessionId, {
        sessionId,
        maxSteps,
        steps: 0,
        status: 'active',
        latestMetrics: null,
        finalMetrics: null,
        lastFeedback: null,
        pendingFeedback: null,
        lastDelivery: 'none',
        agent
      });
      return { ok: true, sessionId, maxSteps, steps: 0, status: 'active' };
    }
  });

  ctx.tools.register({
    name: 'bounded-refinement-loop.metrics',
    description: 'Store updated aggregate evaluation statistics for the current session revision; record-level or unknown fields are rejected.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session/agent id; optional when an agent is attached to the tool call.' },
        metrics: { type: 'object', description: 'Flat finite aggregate metrics only.' }
      },
      required: ['metrics']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = readSessionId(args, exec);
      if (!sessionId) return { accepted: false, reason: 'sessionId is required when no agent is attached' };
      if (args?.metrics === undefined || args.metrics === null || typeof args.metrics !== 'object' || Array.isArray(args.metrics)) {
        throw new Error('metrics must be a JSON object');
      }
      const state = sessions.get(sessionId);
      if (!state || state.status !== 'active') return { accepted: false, reason: 'no active runtime policy for session' };
      if (state.pendingFeedback) return { accepted: false, reason: 'previous feedback has not been delivered' };
      const checked = parseMetrics(args.metrics);
      if (!checked.ok) return { accepted: false, reason: checked.reason };
      state.latestMetrics = checked.metrics;
      return { accepted: true, sessionId, metrics: checked.metrics };
    }
  });

  ctx.tools.register({
    name: 'bounded-refinement-loop.revision-end',
    description: 'Apply one revision-end decision through the same path as session/event turn/end; callable equivalent for hosts and diagnostics.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session/agent id; optional when an agent is attached to the tool call.' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = readSessionId(args, exec);
      if (!sessionId) return { ok: false, action: 'disabled', reason: 'sessionId is required when no agent is attached' };
      return completeRevision(sessionId, exec?.agent ?? null);
    }
  });

  ctx.tools.register({
    name: 'bounded-refinement-loop.clear',
    description: 'Remove bounded-refinement-loop state for one session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session/agent id; optional when an agent is attached to the tool call.' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = readSessionId(args, exec);
      if (!sessionId) return { ok: false, reason: 'sessionId is required when no agent is attached' };
      const existed = sessions.delete(sessionId);
      return { ok: true, sessionId, existed };
    }
  });
}