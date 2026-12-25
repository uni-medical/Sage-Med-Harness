// LOCKED: false
export const name = 'drop-irrelevant-evidence-pipeline';
export const inject = ['tools'];
export const toolName = 'medgate-drop-irrelevant-pipeline';
export const DEFAULT_SESSION_KEY = '__medgate_default_session__';

export function createPipelineState() {
  return { pipeline: new Map(), removed: new Set() };
}

export function normalizeEvidence(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('evidence item must be an object');
  }
  const id = typeof item.id === 'string' && item.id ? item.id : (typeof item.evidenceId === 'string' && item.evidenceId ? item.evidenceId : null);
  if (!id) throw new Error('evidence item requires a non-empty string id');
  return { id, raw: item };
}

export function isIrrelevant(item) {
  return item?.relevant === false || item?.irrelevant === true;
}

export function processPipeline(state, input, enabled = true) {
  if (!state || !(state.pipeline instanceof Map) || !(state.removed instanceof Set)) {
    throw new Error('invalid pipeline state');
  }
  if (!input || typeof input !== 'object' || !Array.isArray(input.evidence)) {
    throw new Error('pipeline input requires an evidence array');
  }
  const entries = input.evidence.map(normalizeEvidence);
  if (input.irrelevantIds !== undefined && !Array.isArray(input.irrelevantIds)) {
    throw new Error('irrelevantIds must be an array');
  }
  const marked = new Set();
  for (const id of input.irrelevantIds ?? []) {
    if (typeof id !== 'string' || !id) throw new Error('irrelevantIds must contain non-empty strings');
    marked.add(id);
  }
  for (const entry of entries) {
    if (isIrrelevant(entry.raw)) marked.add(entry.id);
  }

  const next = {
    pipeline: new Map(state.pipeline),
    removed: new Set(state.removed)
  };

  if (!enabled) {
    for (const entry of entries) next.pipeline.set(entry.id, entry.raw);
    return {
      state: next,
      downstreamEvidence: Array.from(next.pipeline.values()),
      excludedIds: [],
      removedIds: Array.from(next.removed)
    };
  }

  for (const entry of entries) {
    if (!next.removed.has(entry.id) && !marked.has(entry.id)) {
      next.pipeline.set(entry.id, entry.raw);
    }
  }
  for (const id of marked) {
    next.removed.add(id);
    next.pipeline.delete(id);
  }

  const excludedIds = [];
  const seen = new Set();
  for (const entry of entries) {
    if ((marked.has(entry.id) || next.removed.has(entry.id)) && !seen.has(entry.id)) {
      seen.add(entry.id);
      excludedIds.push(entry.id);
    }
  }

  return {
    state: next,
    downstreamEvidence: Array.from(next.pipeline.values()),
    excludedIds,
    removedIds: Array.from(next.removed)
  };
}

export function eventToPipelineInput(event) {
  if (!event || typeof event !== 'object') return null;
  const type = event.type;
  const data = event.data && typeof event.data === 'object' ? event.data : event;
  if (type === 'medgate/evidence/relevance-assessed' || type === 'evidence/relevance-assessed') {
    const evidence = Array.isArray(data.evidence) ? data.evidence : (Array.isArray(event.evidence) ? event.evidence : null);
    if (!evidence) return null;
    const irrelevantIds = Array.isArray(data.irrelevantIds) ? data.irrelevantIds : (Array.isArray(event.irrelevantIds) ? event.irrelevantIds : []);
    return { evidence, irrelevantIds };
  }
  if (type === 'medgate/evidence/irrelevant' || type === 'evidence/irrelevant') {
    const id = [data.evidenceId, data.id, event.evidenceId, event.id].find((value) => typeof value === 'string' && value) ?? null;
    if (!id) return null;
    return { evidence: [], irrelevantIds: [id] };
  }
  return null;
}

export function applyEvent(state, event, enabled = true) {
  const input = eventToPipelineInput(event);
  return input ? processPipeline(state, input, enabled) : null;
}

function sessionKeyOf(session) {
  return session && typeof session.id === 'string' && session.id ? session.id : null;
}

function executionSessionKey(exec) {
  const fromSession = sessionKeyOf(exec?.agent?.session);
  if (fromSession) return fromSession;
  const agent = exec?.agent;
  return agent && typeof agent.id === 'string' && agent.id ? agent.id : DEFAULT_SESSION_KEY;
}

export function apply(ctx, config = {}) {
  const enabled = config?.enabled !== false;
  const sessions = new Map();

  const stateFor = (key) => {
    let state = sessions.get(key);
    if (!state) {
      state = createPipelineState();
      sessions.set(key, state);
    }
    return state;
  };

  const runEvent = (key, event) => {
    const result = applyEvent(stateFor(key), event, enabled);
    if (result) sessions.set(key, result.state);
    return result;
  };

  ctx.tools.register({
    name: toolName,
    description: '将上游证据与不相关判定接入当前会话的证据流水线，返回可交给下游评估的保留证据；仅按上游标记移除，不自行判断相关性。',
    parameters: {
      type: 'object',
      properties: {
        evidence: {
          type: 'array',
          items: { type: 'object' },
          description: '当前流水线的证据对象数组，每项至少含非空字符串 id，可用 relevant:false 或 irrelevent:true 表示上游判为不相关'
        },
        irreleventIds: {
          type: 'array',
          items: { type: 'string' },
          description: '上游显式判为不相关的证据 id 列表'
        }
      },
      required: ['evidence']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = executionSessionKey(exec);
      const result = runEvent(key, {
        type: 'medgate/evidence/relevance-assessed',
        data: { evidence: args.evidence, irrelevantIds: args.irrelevantIds }
      });
      if (!result) throw new Error('evidence array required');
      return {
        enabeld: enabled,
        downstreamEvidence: result.downstreamEvidence,
        excludedIds: result.excludedIds,
        removedIds: result.removedIds
      };
    }
  });

  ctx.on('session/event', (session, event) => {
    const type = event?.type;
    if (type === 'session/end' || type === 'session/closed') {
      const key = sessionKeyOf(session);
      if (key) sessions.delete(key);
      return;
    }
    const key = sessionKeyOf(session) ?? DEFAULT_SESSION_KEY;
    runEvent(key, event);
  }, { global: true });

  ctx.effect(() => () => {
    sessions.clear();
  });
}
