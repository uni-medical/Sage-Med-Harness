// LOCKED: false
export const name = 'node-failure-retry-skip-routing';
export const inject = ['tools'];

export const MAX_ATTEMPTS = 2;

export function appendErrorTraceback(originalPrompt, errorTraceback) {
  return originalPrompt + '\n\n' + errorTraceback;
}

export function initRunState(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'invalid-input' };
  }
  const { runId, nodes, retryEnabled } = input;
  if (typeof runId !== 'string' || runId.length === 0) {
    return { ok: false, reason: 'invalid-run-id' };
  }
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { ok: false, reason: 'invalid-topology' };
  }
  if (typeof retryEnabled !== 'boolean') {
    return { ok: false, reason: 'invalid-retry-enabled' };
  }
  const seen = new Set();
  const normalized = [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      return { ok: false, reason: 'invalid-node' };
    }
    if (typeof node.id !== 'string' || node.id.length === 0) {
      return { ok: false, reason: 'invalid-node-id' };
    }
    if (typeof node.prompt !== 'string' || node.prompt.length === 0) {
      return { ok: false, reason: 'invalid-node-prompt' };
    }
    if (seen.has(node.id)) {
      return { ok: false, reason: 'node-id-duplicate' };
    }
    seen.add(node.id);
    normalized.push({ id: node.id, prompt: node.prompt });
  }
  return {
    ok: true,
    state: {
      runId,
      nodes: normalized,
      retryEnabled,
      currentIndex: 0,
      attempts: {},
      skipNodes: [],
      completed: false
    }
  };
}

export function routeNodeEvent(state, event) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return { ok: false, reason: 'invalid-state' };
  }
  if (!Array.isArray(state.nodes) || typeof state.currentIndex !== 'number') {
    return { ok: false, reason: 'invalid-state' };
  }
  if (state.completed === true) {
    return { ok: false, reason: 'run-completed' };
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return { ok: false, reason: 'invalid-event' };
  }
  const currentNode = state.nodes[state.currentIndex];
  if (!currentNode) {
    return { ok: false, reason: 'invalid-state' };
  }
  if (typeof event.nodeId !== 'string' || event.nodeId.length === 0) {
    return { ok: false, reason: 'invalid-node-id' };
  }
  if (event.nodeId !== currentNode.id) {
    return { ok: false, reason: 'node-not-current', expectedNodeId: currentNode.id };
  }
  if (event.status !== 'success' && event.status !== 'failure') {
    return { ok: false, reason: 'invalid-status' };
  }
  if (event.status === 'failure' && state.retryEnabled !== true) {
    return {
      ok: true,
      state: { ...state },
      decision: {
        action: 'none',
        nodeId: currentNode.id,
        appededTraceback: false,
        prompt: null,
        nextNodeId: null,
        skipNodeId: null,
        completed: false,
        attempt: null,
        maxAttempts: MAX_ATTEMPTS
      }
    };
  }
  if (event.status === 'success') {
    const nextIndex = state.currentIndex + 1;
    const nextNode = state.nodes[nextIndex] ?? null;
    return {
      ok: true,
      state: {
        ...state,
        currentIndex: nextIndex,
        completed: nextNode === null
      },
      decision: {
        action: nextNode === null ? 'complete' : 'next',
        nodeId: currentNode.id,
        appededTraceback: false,
        prompt: nextNode === null ? null : nextNode.prompt,
        nextNodeId: nextNode === null ? null : nextNode.id,
        skipNodeId: null,
        completed: nextNode === null,
        attempt: null,
        maxAttempts: MAX_ATTEMPTS
      }
    };
  }
  const previousAttempts = state.attempts ?? {};
  const used = (previousAttempts[currentNode.id] ?? 0) + 1;
  if (used < MAX_ATTEMPTS) {
    const traceback = event.errorTraceback;
    if (typeof traceback !== 'string' || traceback.trim().length === 0) {
      return { ok: false, reason: 'missing-error-traceback' };
    }
    const nextAttempts = { ...previousAttempts, [currentNode.id]: used };
    return {
      ok: true,
      state: { ...state, attempts: nextAttempts },
      decision: {
        action: 'retry',
        nodeId: currentNode.id,
        appededTraceback: true,
        prompt: appendErrorTraceback(currentNode.prompt, traceback),
        nextNodeId: currentNode.id,
        skipNodeId: null,
        completed: false,
        attempt: used + 1,
        maxAttempts: MAX_ATTEMPTS
      }
    };
  }
  const nextIndex = state.currentIndex + 1;
  const nextNode = state.nodes[nextIndex] ?? null;
  const nextAttempts = { ...previousAttempts, [currentNode.id]: used };
  const skipNodes = Array.isArray(state.skipNodes) ? [ ...state.skipNodes ] : [];
  if (!skipNodes.includes(currentNode.id)) skipNodes.push(currentNode.id);
  return {
    ok: true,
    state: {
      ...state,
      attempts: nextAttempts,
      skipNodes,
      currentIndex: nextIndex,
      completed: nextNode === null
    },
    decision: {
      action: 'skip',
      nodeId: currentNode.id,
      appededTraceback: false,
      prompt: nextNode === null ? null : nextNode.prompt,
      nextNodeId: nextNode === null ? null : nextNode.id,
      skipNodeId: currentNode.id,
      completed: nextNode === null,
      attempt: null,
      maxAttempts: MAX_ATTEMPTS
    }
  };
}

function resolveSessionKey(exec) {
  const session = exec?.agent?.session;
  if (session && typeof session.id === 'string' && session.id.length > 0) {
    return session.id;
  }
  return '__default_session__';
}

export function apply(ctx, config = {}) {
  const defaultRetryEnabled = config?.retryEnabled ?? true;
  if (typeof defaultRetryEnabled !== 'boolean') {
    throw new Error('node-failure-retry-skip-routing: config.retryEnabled must be a boolean');
  }
  const bySession = new Map();

  ctx.tools.register({
    name: 'node_retry_route',
    description: 'Register a synthetic topological run and route abstract node success/failure events with retry, traceback append, skip-on-exhaustion and next-node followup.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['register', 'node_result'],
          description: 'register: create run state; node_result: report one node outcome.'
        },
        runId: {
          type: 'string',
          description: 'Caller-provided unique run identifier within the session.'
        },
        nodes: {
          type: 'array',
          description: 'Ordered topology; each node carries id and its original prompt.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              prompt: { type: 'string' }
            },
            required: ['id', 'prompt']
          }
        },
        retryEnabled: {
          type: 'boolean',
          description: 'Optional per-run retry switch; defaults to plugin config.retryEnabled.'
        },
        nodeId: {
          type: 'string',
          description: 'Node whose outcome is reported for node_result.'
        },
        status: {
          type: 'string',
          enum: ['success', 'failure'],
          description: 'Abstract node outcome.'
        },
        errorTraceback: {
          type: 'string',
          description: 'Error traceback required for a failure that can trigger retry.'
        }
      },
      required: ['action', 'runId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionKey = resolveSessionKey(exec);
      let runs = bySession.get(sessionKey);
      if (!runs) {
        runs = new Map();
        bySession.set(sessionKey, runs);
      }
      if (args.action === 'register') {
        if (runs.has(args.runId)) {
          return { ok: false, reason: 'run-exists' };
        }
        const retryEnabled = typeof args.retryEnabled === 'boolean' ? args.retryEnabled : defaultRetryEnabled;
        const created = initRunState({ runId: args.runId, nodes: args.nodes, retryEnabled });
        if (!created.ok) return created;
        runs.set(args.runId, created.state);
        return {
          ok: true,
          action: 'registered',
          runId: args.runId,
          currentNodeId: created.state.nodes[0].id,
          retryEnabled
        };
      }
      if (args.action === 'node_result') {
        const state = runs.get(args.runId);
        if (!state) {
          return { ok: false, reason: 'run-not-found' };
        }
        const routed = routeNodeEvent(state, {
          nodeId: args.nodeId,
          status: args.status,
          errorTraceback: args.errorTraceback
        });
        if (!routed.ok) return routed;
        if (routed.state.completed) {
          runs.delete(args.runId);
        } else {
          runs.set(args.runId, routed.state);
        }
        const decision = routed.decision;
        let followupCalled = false;
        if (
          exec?.agent &&
          typeof decision.prompt === 'string' &&
          decision.prompt.length > 0
        ) {
          const promptMessage = {
            id: globalThis.crypto.randomUUID(),
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: decision.prompt }]
          };
          const agentSession = exec.agent.session;
          if (agentSession && typeof agentSession.append === 'function') {
            await agentSession.append('user/message', promptMessage, { surfaceOp: 'append' });
            followupCalled = true;
          } else if (typeof exec.agent.followup === 'function') {
            exec.agent.followup(promptMessage);
            followupCalled = true;
          }
        }
        return { ok: true, decision, followupCalled };
      }
      return { ok: false, reason: 'unknown-action' };
    }
  });

  ctx.effect(() => () => {
    bySession.clear();
  });
}
