// LOCKED: false
export const name = 'med-geo-recovery-orchestration';
export const inject = ['sessionQuery'];
const SERVICE_NAME = 'medGeoRecoveryOrchestration';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseText(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    return value;
  }
}

function objectOf(value) {
  const v = parseText(value);
  return isPlainObject(v) ? v : null;
}

export function isGeoSearchToolName(toolName, config = {}) {
  if (typeof toolName !== 'string') return false;
  const text = toolName.trim();
  if (text === '') return false;
  const names = config?.searchToolNames;
  if (Array.isArray(names) && names.includes(text)) return true;
  const lower = text.toLowerCase();
  if (lower === 'esearch') return true;
  if (/(?:^|[^a-z])esearch(?:[^a-z]|$)/.test(lower)) return true;
  return lower.includes('geo') && lower.includes('search');
}

export function extractQueryFromArgs(args) {
  const v = objectOf(args);
  if (!v) return '';
  const keys = ['query', 'searchTerm', 'search_term', 'searchQuery', 'search_query', 'q', 'term', 'keywords'];
  for (const key of keys) {
    const value = v[key];
    if (typeof value === 'string') {
      const text = value.trim();
      if (text !== '') return text;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (Array.isArray(value)) {
      const parts = value.filter((item) => typeof item === 'string' && item.trim() !== '');
      if (parts.length > 0) return parts.join(' ');
    }
  }
  return '';
}

export function isEmptyResultValue(value) {
  const v = parseText(value);
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'string') {
    const text = v.trim();
    if (text === '') return true;
    return /^(?:no|zero|0)\s+(?:results?|records?|matches?|hits?)(?:\s+found)?[.!]?$/i.test(text);
  }
  if (!isPlainObject(v)) return false;
  if (v.empty === true) return true;
  if (v.empty === false) return false;
  const primaryKeys = ['results', 'records', 'items', 'entries', 'hits', 'matches', 'data'];
  for (const key of primaryKeys) {
    if (key in v) {
      const candidate = v[key];
      if (Array.isArray(candidate)) return candidate.length === 0;
      if (isPlainObject(candidate)) return isEmptyResultValue(candidate);
    }
  }
  const categoryKeys = ['gds', 'geoprofiles', 'gse', 'gsm', 'gpl', 'GDS', 'GEOPROFILES', 'GSE', 'GSM', 'GPL'];
  let sawArray = false;
  let sawItem = false;
  for (const key of categoryKeys) {
    if (key in v) {
      const candidate = v[key];
      if (Array.isArray(candidate)) {
        sawArray = true;
        if (candidate.length > 0) sawItem = true;
      }
    }
  }
  if (sawArray) return !sawItem;
  const countKeys = ['count', 'total', 'resultCount', 'result_count', 'hitCount', 'hit_count'];
  for (const key of countKeys) {
    if (typeof v[key] === 'number' && Number.isFinite(v[key])) return v[key] === 0;
  }
  return false;
}

export function recordsOf(snapshot) {
  if (Array.isArray(snapshot)) return snapshot;
  if (!isPlainObject(snapshot)) return [];
  const keys = ['events', 'records', 'entries', 'items', 'messages', 'history', 'transcript', 'timeline'];
  for (const key of keys) {
    if (Array.isArray(snapshot[key])) return snapshot[key];
  }
  if (snapshot.session && snapshot.session !== snapshot) return recordsOf(snapshot.session);
  return [];
}

function resultIsError(result) {
  const v = objectOf(result);
  if (!v) return false;
  if (v.isError === true || v.is_error === true) return true;
  if (v.ok === false) return true;
  if (v.error !== undefined && v.error !== null) return v.isError === false ? false : true;
  return false;
}

function unwrapToolResult(result) {
  let current = result;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current === 'string') {
      const text = parseText(current);
      if (text === current) return current;
      current = text;
      continue;
    }
    if (isPlainObject(current)) {
      if ('value' in current) {
        current = current.value;
        continue;
      }
      if ('data' in current && ('ok' in current || 'isError' in current || 'success' in current)) {
        current = current.data;
        continue;
      }
    }
    break;
  }
  return current;
}

function firstObject(values) {
  for (const value of values) {
    if (isPlainObject(value)) return value;
  }
  return null;
}

function callKey(callId) {
  if (callId === undefined || callId === null) return '';
  const text = String(callId);
  return text === '' ? '' : `id:${text}`;
}

export function extractSearchObservations(records, config = {}) {
  const list = recordsOf(records);
  const pending = new Map();
  const observations = [];
  for (const event of list) {
    if (!isPlainObject(event)) continue;
    const type = String(event.type ?? event.kind ?? '').toLowerCase();
    const dataList = [];
    if (isPlainObject(event.data)) dataList.push(event.data);
    if (isPlainObject(event.payload) && event.payload !== event.data) dataList.push(event.payload);
    if (dataList.length === 0) dataList.push(event);
    for (const data of dataList) {
      const toolCall = firstObject([data.call, data.toolCall, data.tool?.call, data.request?.call]);
      const toolObject = firstObject([data.tool, data.toolCall]);
      const nameRaw = toolCall?.name ?? data.name ?? data.toolName ?? data.serverToolName ?? toolObject?.name;
      const toolNameInput = typeof nameRaw === 'string' ? nameRaw : '';
      const argsRaw = toolCall?.arguments ?? toolCall?.input ?? data.arguments ?? data.input ?? data.args ?? data.parameters ?? toolObject?.arguments;
      const callId = toolCall?.id ?? toolCall?.callId ?? data.callId ?? data.toolCallId ?? event.callId;
      const response = firstObject([data.response, data.toolResponse]);
      let result;
      let hasResult = false;
      if ('result' in data && data.result !== undefined) { result = data.result; hasResult = true; }
      else if ('toolResult' in data && data.toolResult !== undefined) { result = data.toolResult; hasResult = true; }
      else if ('output' in data && data.output !== undefined) { result = data.output; hasResult = true; }
      else if (response && 'result' in response && response.result !== undefined) { result = response.result; hasResult = true; }
      else if (('value' in data) && (type.includes('result') || type.includes('tool'))) { result = data; hasResult = true; }
      const idKey = callKey(callId);
      const nameKey = toolNameInput ? `name:${toolNameInput}` : '';
      if (!hasResult) {
        if (toolNameInput && argsRaw !== undefined) {
          const info = { name: toolNameInput, query: extractQueryFromArgs(argsRaw) };
          if (idKey) pending.set(idKey, info);
          if (nameKey) pending.set(nameKey, info);
        }
        continue;
      }
      let info = null;
      if (idKey && pending.has(idKey)) info = pending.get(idKey);
      else if (nameKey && pending.has(nameKey)) info = pending.get(nameKey);
      const toolName = toolNameInput || info?.name || '';
      const geo = isGeoSearchToolName(toolName, config);
      if (idKey) pending.delete(idKey);
      if (nameKey) pending.delete(nameKey);
      if (!geo) continue;
      if (resultIsError(result)) continue;
      const query = extractQueryFromArgs(argsRaw) || info?.query || '';
      const rawValue = unwrapToolResult(result);
      observations.push({
        callId: callId !== undefined && callId !== null ? String(callId) : '',
        name: toolName,
        query,
        empty: isEmptyResultValue(rawValue),
      });
    }
  }
  return observations;
}

export function searchObservationKey(observation) {
  if (!isPlainObject(observation)) return '';
  if (observation.callId !== undefined && observation.callId !== null && String(observation.callId) !== '') return `id:${String(observation.callId)}`;
  if (typeof observation.name !== 'string' || observation.name === '') return '';
  const query = typeof observation.query === 'string' ? observation.query : '';
  return `sig:${observation.name}:${query}:${observation.empty === true ? 'empty' : 'nonempty'}`;
}

export function createSessionState() {
  return { lastQuery: '', lastEmpty: false, autoRecoveries: 0, processedKeys: [] };
}

export function normalizeState(state) {
  const base = createSessionState();
  if (!isPlainObject(state)) return base;
  return {
    lastQuery: typeof state.lastQuery === 'string' ? state.lastQuery : '',
    lastEmpty: state.lastEmpty === true,
    autoRecoveries: Number.isInteger(state.autoRecoveries) && state.autoRecoveries >= 0 ? state.autoRecoveries : 0,
    processedKeys: Array.isArray(state.processedKeys) ? state.processedKeys.filter((key) => typeof key === 'string') : [],
  };
}

export function buildRecoveryInstruction(query) {
  return `The previous GEO search with query ${JSON.stringify(query)} returned no results. Reformulate the search query and continue with the next GEO search instead of ending as a failure.`;
}

export function orchestrateSearchObservations(observations, state = null, config = {}) {
  const current = normalizeState(state);
  if (config?.active === false) {
    return { state: current, action: 'none', query: '', instruction: null, reason: 'disabled' };
  }
  const list = Array.isArray(observations) ? observations : [];
  const max = Number.isInteger(config?.maxAutoRecoveries) && config.maxAutoRecoveries >= 0 ? config.maxAutoRecoveries : 1;
  const next = { ...current, processedKeys: current.processedKeys.slice() };
  let saw = false;
  for (const observation of list) {
    if (!isPlainObject(observation)) continue;
    if (observation.empty !== true && observation.empty !== false) continue;
    const query = typeof observation.query === 'string' ? observation.query.trim() : '';
    if (observation.empty === true) {
      next.lastQuery = query;
      next.lastEmpty = true;
      saw = true;
    } else {
      next.lastQuery = query || next.lastQuery;
      next.lastEmpty = false;
      next.autoRecoveries = 0;
      saw = true;
    }
  }
  if (!saw) return { state: next, action: 'none', query: '', instruction: null, reason: 'no-search-observation' };
  if (!next.lastEmpty) return { state: next, action: 'none', query: next.lastQuery, instruction: null, reason: 'non-empty-results' };
  if (!next.lastQuery) return { state: next, action: 'none', query: '', instruction: null, reason: 'missing-query' };
  if (next.autoRecoveries >= max) return { state: next, action: 'none', query: next.lastQuery, instruction: null, reason: 'auto-recovery-cap' };
  next.autoRecoveries += 1;
  return { state: next, action: 'continue', query: next.lastQuery, instruction: buildRecoveryInstruction(next.lastQuery), reason: 'empty-results' };
}

function cloneState(state) {
  return {
    lastQuery: state.lastQuery,
    lastEmpty: state.lastEmpty,
    autoRecoveries: state.autoRecoveries,
    processedKeys: state.processedKeys.slice(),
  };
}

export function apply(ctx, config = {}) {
  const baseConfig = config && typeof config === 'object' ? config : {};
  if (baseConfig.active === false) return;
  const agentsById = new Map();
  const statesById = new Map();
  const getState = (sessionId) => {
    let state = statesById.get(sessionId);
    if (!state) {
      state = createSessionState();
      statesById.set(sessionId, state);
    }
    return state;
  };
  const service = {
    handleStep(sessionId, observations) {
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { action: 'none', query: '', instruction: null, reason: 'invalid-session', state: null };
      }
      const previous = getState(sessionId);
      const decision = orchestrateSearchObservations(observations, previous, baseConfig);
      statesById.set(sessionId, decision.state);
      return {
        action: decision.action,
        query: decision.query,
        instruction: decision.instruction,
        reason: decision.reason,
        state: cloneState(decision.state),
      };
    },
    getState(sessionId) {
      const state = statesById.get(sessionId);
      return state ? cloneState(state) : null;
    },
    reset(sessionId) {
      statesById.delete(sessionId);
    },
    evaluate(observations, state = null, overrides = {}) {
      const effective = { ...baseConfig, ...(overrides || {}) };
      return orchestrateSearchObservations(observations, state, effective);
    },
  };
  ctx.provide(SERVICE_NAME, service);
  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent;
    if (agent && typeof agent.id === 'string' && agent.id !== '') agentsById.set(agent.id, agent);
  }, { global: true });
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return;
    const sessionId = session && typeof session.id === 'string' ? session.id : '';
    const agent = sessionId ? agentsById.get(sessionId) : undefined;
    if (!agent) return;
    void (async () => {
      try {
        const snapshot = await ctx.sessionQuery.readSession(sessionId);
        const records = recordsOf(snapshot);
        const observations = extractSearchObservations(records, baseConfig);
        if (observations.length === 0) return;
        const previous = getState(sessionId);
        const seen = new Set(previous.processedKeys);
        const fresh = [];
        const freshKeys = [];
        for (const observation of observations) {
          const key = searchObservationKey(observation);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          fresh.push(observation);
          freshKeys.push(key);
        }
        if (fresh.length === 0) return;
        const decision = orchestrateSearchObservations(fresh, previous, baseConfig);
        decision.state.processedKeys = previous.processedKeys.concat(freshKeys);
        statesById.set(sessionId, decision.state);
        if (decision.action === 'continue') {
          agent.followup({
            id: globalThis.crypto.randomUUID(),
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: decision.instruction }],
          });
        }
      } catch (error) {
        return;
      }
    })();
  }, { global: true });
  ctx.effect(() => () => {
    agentsById.clear();
    statesById.clear();
  });
  return;
}