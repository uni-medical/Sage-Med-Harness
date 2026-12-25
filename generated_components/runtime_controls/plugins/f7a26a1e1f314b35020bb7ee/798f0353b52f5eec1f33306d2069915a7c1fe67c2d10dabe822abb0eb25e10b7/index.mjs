// LOCKED: false
export const name = 'confidence-gate-flag-lock';

export const inject = ['tools', 'systemPrompt'];

export const TOOL_NAME = 'confidenceGateFlagLock';

export const LABELS = {
  LOW: 'Low credibility',
  MID: 'Medium credibility',
  HIGH: 'High credibility'
};

export const DEFAULT_SESSION_KEY = 'confidence-gate-flag-lock:default-session';

export const SECTION_NAME = 'confidence-gate-flag-lock:focus';

function normalizeNode(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('node must be an object');
  }
  if (typeof raw.id !== 'string') {
    throw new Error('node.id must be a string');
  }
  const id = raw.id.trim();
  if (id === '') {
    throw new Error('node.id must not be empty');
  }
  let normalized = '';
  if (typeof raw.label === 'string') {
    normalized = raw.label.trim().toLowerCase();
  }
  let label = '';
  if (normalized === 'low credibility') {
    label = LABELS.LOW;
  } else if (normalized === 'medium credibility') {
    label = LABELS.MID;
  } else if (normalized === 'high credibility') {
    label = LABELS.HIGH;
  } else {
    throw new Error('invalid node.label');
  }
  return { id, label };
}

function copyNodes(list) {
  if (!Array.isArray(list)) {
    throw new Error('state arrays required');
  }
  return list.map((node) => ({ id: node.id, label: node.label }));
}

export function gateNodesByLabel(currentState, nodes, enabled = true) {
  const cur = currentState ?? { flagged: [], locked: [] };
  const flagged = copyNodes(cur.flagged);
  const locked = copyNodes(cur.locked);
  if (enabled === false) {
    return { enabled: false, state: { flagged, locked }, applied: [] };
  }
  if (!Array.isArray(nodes)) {
    throw new Error('nodes must be an array');
  }
  const validated = [];
  for (const node of nodes) {
    validated.push(normalizeNode(node));
  }
  for (const node of validated) {
    for (let i = flagged.length - 1; i >= 0; i -= 1) {
      if (flagged[i].id === node.id) {
        flagged.splice(i, 1);
      }
    }
    for (let i = locked.length - 1; i >= 0; i -= 1) {
      if (locked[i].id === node.id) {
        locked.splice(i, 1);
      }
    }
    if (node.label === LABELS.LOW) {
      flagged.push(node);
    } else {
      locked.push(node);
    }
  }
  return { enabled: true, state: { flagged, locked }, applied: validated };
}

export function applyNodeBatch(store, sessionKey, nodes, enabled = true) {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new Error('store must be Map-like');
  }
  if (typeof sessionKey !== 'string' || sessionKey.trim() === '') {
    throw new Error('sessionKey must be non-empty');
  }
  if (enabled === false) {
    return { enabled: false, state: null, applied: [] };
  }
  const current = store.get(sessionKey) ?? { flagged: [], locked: [] };
  const result = gateNodesByLabel(current, nodes, true);
  store.set(sessionKey, result.state);
  return { enabled: true, state: result.state, applied: result.applied };
}

export function readDiscussionFocus(store, sessionKey, enabled = true) {
  if (enabled === false) {
    return [];
  }
  if (!store || typeof store.get !== 'function' || typeof sessionKey !== 'string') {
    return [];
  }
  const state = store.get(sessionKey);
  if (!state || !Array.isArray(state.flagged)) {
    return [];
  }
  return state.flagged.slice();
}

export function readLockedNodes(store, sessionKey, enabled = true) {
  if (enabled === false) {
    return [];
  }
  if (!store || typeof store.get !== 'function' || typeof sessionKey !== 'string') {
    return [];
  }
  const state = store.get(sessionKey);
  if (!state || !Array.isArray(state.locked)) {
    return [];
  }
  return state.locked.slice();
}

export function renderDiscussionFocus(focus, enabled = true) {
  if (enabled === false || !Array.isArray(focus) || focus.length === 0) {
    return '';
  }
  const lines = focus.map((node, index) => (index + 1) + '. ' + node.id + ' [' + node.label + ']');
  return ['[confidence-gate-flag-lock] 下一阶段讨论焦点（仅 Low credibility 待讨论节点）:'].concat(lines).join('\n');
}

export function resolveSessionKey(sessionLike) {
  if (typeof sessionLike === 'string' && sessionLike.trim() !== '') {
    return 'session:' + sessionLike.trim();
  }
  if (sessionLike && typeof sessionLike.id === 'string' && sessionLike.id.trim() !== '') {
    return 'session:' + sessionLike.id.trim();
  }
  return DEFAULT_SESSION_KEY;
}

export function resolveAssembleSessionKey(assembleCtx) {
  if (assembleCtx && typeof assembleCtx === 'object') {
    if (assembleCtx.session) {
      return resolveSessionKey(assembleCtx.session);
    }
    if (assembleCtx.agent && assembleCtx.agent.session) {
      return resolveSessionKey(assembleCtx.agent.session);
    }
    if (typeof assembleCtx.sessionId === 'string') {
      return resolveSessionKey(assembleCtx.sessionId);
    }
  }
  return DEFAULT_SESSION_KEY;
}

export function extractNodeBatch(event) {
  if (!event || typeof event !== 'object') {
    return null;
  }
  const candidates = [event.nodes, event.payload, event.data, event.detail];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
    if (candidate && typeof candidate === 'object' && Array.isArray(candidate.nodes)) {
      return candidate.nodes;
    }
  }
  return null;
}

export function apply(ctx, config = {}) {
  const isEnabled = config?.enabled !== false;
  const states = new Map();

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 650,
    text: (assembleCtx) => {
      if (!isEnabled) {
        return '';
      }
      const key = resolveAssembleSessionKey(assembleCtx);
      const focus = readDiscussionFocus(states, key, isEnabled);
      return renderDiscussionFocus(focus, isEnabled);
    }
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: '按既有 C-Agent 标签分流抽象逻辑节点：Low credibility 进入待讨论标记集并注册为下一阶段讨论焦点；Medium/High credibility 进入锁定集。不重新评分标签，不作临床判断。',
    parameters: {
      type: 'object',
      properties: {
        nodes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: {
                type: 'string',
                enum: [LABELS.LOW, LABELS.MID, LABELS.HIGH]
              }
            },
            required: ['id', 'label']
          }
        }
      },
      required: ['nodes']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = resolveSessionKey(exec?.agent?.session);
      if (!isEnabled) {
        return { enabled: false, applied: 0, flagged: [], locked: [] };
      }
      const result = applyNodeBatch(states, key, args.nodes, true);
      return {
        enabled: true,
        applied: result.applied.length,
        flagged: readDiscussionFocus(states, key, true),
        locked: readLockedNodes(states, key, true)
      };
    }
  });

  const onSessionEvent = (session, event) => {
    if (!isEnabled) {
      return;
    }
    const nodes = extractNodeBatch(event);
    if (!nodes) {
      return;
    }
    const key = resolveSessionKey(session);
    try {
      applyNodeBatch(states, key, nodes, true);
    } catch {
      // Malformed or unclassified batches leave state untouched.
    }
  };

  const off = ctx.on('session/event', onSessionEvent);
  if (typeof off === 'function') {
    ctx.effect(() => () => {
      off();
    });
  }
}