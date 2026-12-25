// LOCKED: false
export const name = 'adaptive-query-revision';
export const inject = ['tools'];
export const queryRevisionToolName = 'adaptive-query-revision-search-result';

export function normalizeKeywords(value) {
  let text = value;
  if (Array.isArray(text)) text = text.join(' ');
  if (typeof text !== 'string') throw new TypeError('keywords must be a string');
  const normalized = text.trim().replace(/\s+/g, ' ');
  if (!normalized) throw new Error('keywords must not be empty');
  return normalized;
}

export function keywordsEqual(left, right) {
  try {
    return normalizeKeywords(left) === normalizeKeywords(right);
  } catch (error) {
    return false;
  }
}

export function resolvePolicy(args = {}, config = {}) {
  const source = args && typeof args === 'object' ? args : {};
  const conf = config && typeof config === 'object' ? config : {};
  const enabled = (source.enabled ?? conf.enabled ?? true) !== false;
  const required = source.requiredRelevantCount ?? conf.requiredRelevantCount;
  const max = source.maxRewrites ?? conf.maxRewrites;
  if (!Number.isInteger(required) || required < 1) return null;
  if (!Number.isInteger(max) || max < 0) return null;
  return { enabled, requiredRelevantCount: required, maxRewrites: max };
}

export function validateSearchInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'search input must be an object';
  if (typeof input.queryId !== 'string' || input.queryId.trim().length === 0) return 'queryId must be a non-empty string';
  try {
    normalizeKeywords(input.keywords);
  } catch (error) {
    return error instanceof Error ? error.message : 'keywords are invalid';
  }
  if (!Number.isInteger(input.candidateCount) || input.candidateCount < 0) return 'candidateCount must be a non-negative integer';
  if (!Number.isInteger(input.relevantCount) || input.relevantCount < 0) return 'relevantCount must be a non-negative integer';
  return null;
}

export function createSearchState(queryId) {
  return {
    queryId,
    searches: [],
    firstKeywords: null,
    latestKeywords: null,
    candidateCount: 0,
    relevantCount: 0,
    rewritesRequested: 0,
    keywordsChangedFromFirst: false,
    status: 'idle',
    pendingRequest: null,
    lastDecision: null,
    policy: null,
    seenResultKeys: []
  };
}

export function applySearchResult(state, input, policy) {
  const problem = validateSearchInput(input);
  if (problem) throw new Error(problem);
  if (input.relevantCount > input.candidateCount) throw new Error('relevantCount must not exceed candidateCount');
  const queryId = input.queryId.trim();
  const keywords = normalizeKeywords(input.keywords);
  const base = state && typeof state === 'object' && state.queryId === queryId ? state : createSearchState(queryId);
  const seen = Array.isArray(base.seenResultKeys) ? [...base.seenResultKeys] : [];
  const resultKey = typeof input.resultKey === 'string' && input.resultKey.length > 0 ? input.resultKey : null;
  if (resultKey && seen.includes(resultKey)) {
    return { state: base, decision: { action: 'none', reason: 'duplicate-result' } };
  }
  const providedPolicy = resolvePolicy(policy, {});
  const effectivePolicy = providedPolicy ?? resolvePolicy(base.policy, {});
  const searches = Array.isArray(base.searches) ? [...base.searches] : [];
  const isFirst = searches.length === 0;
  const firstKeywords = isFirst ? keywords : base.firstKeywords;
  const changedFromFirst = isFirst ? false : (base.keywordsChangedFromFirst === true || !keywordsEqual(keywords, firstKeywords));
  searches.push({ keywords, candidateCount: input.candidateCount, relevantCount: input.relevantCount });
  const candidateCount = (Number.isInteger(base.candidateCount) ? base.candidateCount : 0) + input.candidateCount;
  const relevantCount = (Number.isInteger(base.relevantCount) ? base.relevantCount : 0) + input.relevantCount;
  if (resultKey) {
    seen.push(resultKey);
    while (seen.length > 32) seen.shift();
  }
  let rewritesRequested = Number.isInteger(base.rewritesRequested) ? base.rewritesRequested : 0;
  let pendingRequest = null;
  let status;
  let decision;
  if (!effectivePolicy) {
    decision = { action: 'none', reason: 'policy-required', requiredRelevantCount: null, relevantCount, candidateCount };
    status = 'policy-required';
  } else if (effectivePolicy.enabled === false) {
    decision = { action: 'none', reason: 'intervention-disabled', requiredRelevantCount: effectivePolicy.requiredRelevantCount, relevantCount, candidateCount };
    status = 'disabled';
  } else if (relevantCount >= effectivePolicy.requiredRelevantCount) {
    decision = { action: 'stop', reason: 'coverage-met', requiredRelevantCount: effectivePolicy.requiredRelevantCount, relevantCount, candidateCount };
    status = 'coverage-met';
  } else if (rewritesRequested >= effectivePolicy.maxRewrites) {
    decision = { action: 'stop', reason: 'max-rewrites-reached', requiredRelevantCount: effectivePolicy.requiredRelevantCount, relevantCount, candidateCount, attempt: rewritesRequested, maxRewrites: effectivePolicy.maxRewrites };
    status = 'max-rewrites';
  } else {
    rewritesRequested += 1;
    pendingRequest = {
      kind: 'adaptive-query-revision/additional-search-request',
      queryId,
      attempt: rewritesRequested,
      maxRewrites: effectivePolicy.maxRewrites,
      previousKeywords: keywords,
      requiredRelevantCount: effectivePolicy.requiredRelevantCount,
      relevantCount,
      candidateCount,
      rewriteOwner: 'currentModel',
      mustChangeKeywords: true
    };
    decision = {
      action: 'retry',
      reason: 'coverage-insufficient',
      requiredRelevantCount: effectivePolicy.requiredRelevantCount,
      relevantCount,
      candidateCount,
      attempt: rewritesRequested,
      maxRewrites: effectivePolicy.maxRewrites,
      requiresModelRewrite: true,
      pendingRequest
    };
    status = 'retry-requested';
  }
  const next = {
    ...base,
    queryId,
    searches,
    firstKeywords,
    latestKeywords: keywords,
    candidateCount,
    relevantCount,
    rewritesRequested,
    keywordsChangedFromFirst: changedFromFirst,
    status,
    pendingRequest,
    lastDecision: decision,
    policy: effectivePolicy,
    seenResultKeys: seen
  };
  return { state: next, decision };
}

export function buildRetryPrompt(state, request, searchToolName) {
  if (!state || !request) throw new Error('state and request are required');
  const target = typeof searchToolName === 'string' && searchToolName.trim().length > 0 ? `'${searchToolName.trim()}'` : 'the host-configured abstract Paper Search path';
  return [
    'adaptive query revision request (synthetic orchestration).',
    `Query: ${state.queryId}`,
    `Previous keywords: ${request.previousKeywords}`,
    `Synthetic coverage: ${state.relevantCount} relevant of ${state.candidateCount} candidates; required ${request.requiredRelevantCount}; attempt ${request.attempt}/${request.maxRewrites}.`,
    `Use currentModel to rewrite the keywords so they differ from the previous keywords, then issue one additional Paper Search through ${target}.`,
    `Report only synthetic candidateCount and relevantCount to tool '${queryRevisionToolName}' for the same queryId. Do not use real literature systems or personal records.`
  ].join('\n');
}

function snapshotSearchState(state) {
  return {
    ...state,
    searches: Array.isArray(state.searches) ? state.searches.map((item) => ({ ...item })) : [],
    pendingRequest: state.pendingRequest ? { ...state.pendingRequest } : null,
    lastDecision: state.lastDecision ? { ...state.lastDecision } : null,
    policy: state.policy ? { ...state.policy } : null,
    seenResultKeys: Array.isArray(state.seenResultKeys) ? [...state.seenResultKeys] : []
  };
}

function sessionKeyFromAgent(agent) {
  if (!agent) return null;
  const sessionId = agent.session?.id ?? agent.id;
  return typeof sessionId === 'string' && sessionId.length > 0 ? `session:${sessionId}` : null;
}

function findSearchPayload(value, depth, seen) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length === 0 || text.length > 200000) return null;
    if (text[0] !== '{' && text[0] !== '[') return null;
    try {
      return findSearchPayload(JSON.parse(text), depth + 1, seen);
    } catch (error) {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  const keywordsLike = typeof value.keywords === 'string' || Array.isArray(value.keywords);
  if (keywordsLike && Number.isInteger(value.candidateCount) && Number.isInteger(value.relevantCount)) return value;
  if (depth >= 6) return null;
  let inspected = 0;
  for (const key of Object.keys(value)) {
    if (inspected++ > 200) break;
    const found = findSearchPayload(value[key], depth + 1, seen);
    if (found) return found;
  }
  return null;
}

function extractExternalSearchResult(event, searchToolName) {
  if (typeof searchToolName !== 'string' || searchToolName.trim().length === 0) return null;
  const type = typeof event?.type === 'string' ? event.type : '';
  const resultLike = /result|complete|end$/i.test(type) || type.includes('/end') || type.includes('_end') || type === 'tool';
  if (!resultLike) return null;
  const data = event?.data ?? event?.payload ?? event?.body ?? event;
  const toolName = data?.toolName ?? data?.name ?? event?.toolName ?? event?.name ?? data?.tool?.name;
  if (toolName !== searchToolName || toolName === queryRevisionToolName) return null;
  const payload = findSearchPayload(event, 0, new Set());
  if (!payload) return null;
  const rawKey = typeof event?.id === 'string' ? event.id : (typeof data?.callId === 'string' ? data.callId : (typeof data?.toolCallId === 'string' ? data.toolCallId : ''));
  return {
    queryId: typeof payload.queryId === 'string' && payload.queryId.trim().length > 0 ? payload.queryId.trim() : null,
    keywords: payload.keywords,
    candidateCount: payload.candidateCount,
    relevantCount: payload.relevantCount,
    resultKey: rawKey ? `event:${rawKey}` : undefined
  };
}

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const states = new Map();
  const agents = new Map();

  function handleSearchResult(sessionKey, input, policy, providedAgent) {
    const current = states.get(sessionKey) ?? null;
    const outcome = applySearchResult(current, input, policy);
    let state = outcome.state;
    let decision = outcome.decision;
    if (decision.action === 'retry') {
      const agent = providedAgent ?? agents.get(sessionKey) ?? null;
      if (agent && typeof agent.followup === 'function') {
        try {
          const prompt = buildRetryPrompt(state, state.pendingRequest, cfg.searchToolName);
          agent.followup({
            id: globalThis.crypto.randomUUID(),
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: prompt }]
          });
          decision = { ...decision, followupSent: true };
        } catch (error) {
          decision = { ...decision, followupSent: false, followupError: error instanceof Error ? error.message : 'followup failed' };
        }
      } else {
        decision = { ...decision, followupSent: false };
      }
      state = { ...state, lastDecision: decision };
    }
    if (decision.action !== 'none' || decision.reason !== 'duplicate-result') {
      states.set(sessionKey, state);
    }
    return { queryId: state.queryId, decision, state: snapshotSearchState(state) };
  }

  ctx.tools.register({
    name: queryRevisionToolName,
    description: 'Record an abstract Paper Search result in synthetic session state and request an adaptive keyword rewrite and additional Paper Search when coverage is below the explicitly supplied threshold. No real literature access.',
    parameters: {
      type: 'object',
      properties: {
        queryId: { type: 'string', description: 'Query identifier. A new queryId starts a fresh synthetic search state.' },
        keywords: { type: 'string', description: 'Keywords used for this abstract Paper Search.' },
        candidateCount: { type: 'integer', minimum: 0 },
        relevantCount: { type: 'integer', minimum: 0 },
        requiredRelevantCount: { type: 'integer', minimum: 1, description: 'Required synthetic relevant-paper coverage supplied by host or user; no default.' },
        maxRewrites: { type: 'integer', minimum: 0, description: 'Maximum number of additional search requests; no default.' },
        enabled: { type: 'boolean', description: 'Set false to stop the intervention.' }
      },
      required: ['queryId', 'keywords', 'candidateCount', 'relevantCount']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const problem = validateSearchInput(args);
      if (problem) throw new Error(problem);
      if (args.relevantCount > args.candidateCount) {
        return { accepted: false, reason: 'relevantCount must not exceed candidateCount' };
      }
      const policy = resolvePolicy(args, cfg);
      const sessionKey = sessionKeyFromAgent(exec?.agent) ?? 'default';
      const input = {
        queryId: args.queryId,
        keywords: args.keywords,
        candidateCount: args.candidateCount,
        relevantCount: args.relevantCount
      };
      const result = handleSearchResult(sessionKey, input, policy, exec?.agent);
      return { accepted: true, ...result };
    }
  });

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent;
    const key = sessionKeyFromAgent(agent);
    if (key) agents.set(key, agent);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    const key = typeof session?.id === 'string' && session.id.length > 0 ? `session:${session.id}` : null;
    if (!key) return;
    const eventType = typeof event?.type === 'string' ? event.type : '';
    if (eventType === 'session/end' || eventType === 'session/closed') {
      states.delete(key);
      agents.delete(key);
      return;
    }
    const extracted = extractExternalSearchResult(event, cfg.searchToolName);
    if (!extracted) return;
    const current = states.get(key);
    const queryId = extracted.queryId ?? current?.queryId ?? null;
    if (!queryId) return;
    const input = {
      queryId,
      keywords: extracted.keywords,
      candidateCount: extracted.candidateCount,
      relevantCount: extracted.relevantCount,
      resultKey: extracted.resultKey
    };
    const problem = validateSearchInput(input);
    if (problem || input.relevantCount > input.candidateCount) return;
    handleSearchResult(key, input, resolvePolicy({}, cfg), agents.get(key));
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
    agents.clear();
  });
}
