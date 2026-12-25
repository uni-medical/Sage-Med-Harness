// LOCKED: false
export const name = 'bounds-ask-orchestration';
export const inject = ['tools'];

const TOOL_NAME = 'boundsaskOrchestrationStep';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function valueKey(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  const encoded = JSON.stringify(value);
  return typeof value + ':' + (encoded === undefined ? 'undefined' : encoded);
}

function normalizeFacts(facts) {
  if (!isPlainObject(facts)) throw new Error('facts must be an object');
  const output = {};
  for (const id of Object.keys(facts)) {
    const item = facts[id];
    if (!isPlainObject(item)) throw new Error(`fact ${id} must be an object`);
    if (item.status !== 'present' && item.status !== 'absent' && item.status !== 'unknown') {
      throw new Error(`fact ${id} has invalid status`);
    }
    if (item.status === 'present' && !Object.hasOwn(item, 'value')) {
      throw new Error(`present fact ${id} must have a value`);
    }
    output[id] = { ...item };
  }
  return output;
}

function normalizeDomain(domain, facts) {
  if (!isPlainObject(domain)) throw new Error('domain must be an object');
  const categories = domain.categories;
  if (!Array.isArray(categories) || categories.length === 0) {
    throw new Error('domain.categories must be a non-empty array');
  }
  const categorySet = new Set();
  for (const category of categories) {
    if (typeof category !== 'string' || category.length === 0) {
      throw new Error('domain.categories items must be non-empty strings');
    }
    if (categorySet.has(category)) {
      throw new Error('domain.categories must not contain duplicates');
    }
    categorySet.add(category);
  }
  const table = domain.table;
  if (!Array.isArray(table) || table.length === 0) {
    throw new Error('domain.table must be a non-empty array');
  }
  const unknownIds = Object.keys(facts).filter((id) => facts[id].status === 'unknown');
  const rows = [];
  for (let index = 0; index < table.length; index += 1) {
    const row = table[index];
    if (!isPlainObject(row) || !isPlainObject(row.values)) {
      throw new Error(`domain.table row ${index} must have a values object`);
    }
    if (typeof row.category !== 'string' || !categorySet.has(row.category)) {
      throw new Error(`domain.table row ${index} has a category outside domain.categories`);
    }
    for (const id of unknownIds) {
      if (!Object.hasOwn(row.values, id)) {
        throw new Error(`domain.table row ${index} missing unknown input ${id}`);
      }
    }
    rows.push({ values: { ...row.values }, category: row.category });
  }
  return { categories: categories.slice(), table: rows };
}

function normalizeIdList(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const result = [];
  const seen = new Set();
  for (const id of value) {
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error(`${label} must contain non-empty strings`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

export function normalizeControllerState(input, defaultPolicy = 'abstain') {
  if (!isPlainObject(input)) throw new Error('controller input must be an object');
  const facts = normalizeFacts(input.facts);
  const domain = normalizeDomain(input.domain, facts);
  const unknownIds = Object.keys(facts).filter((id) => facts[id].status === 'unknown');
  const rawAskable = input.askable === undefined ? unknownIds : normalizeIdList(input.askable, 'askable');
  const askable = rawAskable.filter((id) => Object.hasOwn(facts, id) && facts[id].status === 'unknown');
  const asked = normalizeIdList(input.asked, 'asked');
  const policy = input.policy === undefined ? defaultPolicy : input.policy;
  if (policy !== 'abstain' && policy !== 'fallback') {
    throw new Error('policy must be abstain or fallback');
  }
  return { facts, domain, unknownIds, askable, asked, policy };
}

function viewOfState(state) {
  const seenCategories = new Set();
  for (const row of state.domain.table) seenCategories.add(row.category);
  const possibleCategories = state.domain.categories.filter((category) => seenCategories.has(category));
  const relevantUnknowns = [];
  for (const candidate of state.unknownIds) {
    const groups = new Map();
    for (const row of state.domain.table) {
      const otherKey = JSON.stringify(
        state.unknownIds
          .filter((id) => id !== candidate)
          .map((id) => valueKey(row.values[id]))
      );
      const candidateKey = valueKey(row.values[candidate]);
      let byValue = groups.get(otherKey);
      if (!byValue) {
        byValue = new Map();
        groups.set(otherKey, byValue);
      }
      let categories = byValue.get(candidateKey);
      if (!categories) {
        categories = new Set();
        byValue.set(candidateKey, categories);
      }
      categories.add(row.category);
    }
    let relevant = false;
    for (const byValue of groups.values()) {
      if (byValue.size < 2) continue;
      const merged = new Set();
      for (const categories of byValue.values()) {
        for (const category of categories) merged.add(category);
      }
      if (merged.size > 1) {
        relevant = true;
        break;
      }
    }
    if (relevant) relevantUnknowns.push(candidate);
  }
  return {
    possibleCategories,
    determined: possibleCategories.length === 1,
    relevantUnknowns
  };
}

export function analyse(input, defaultPolicy = 'abstain') {
  const state = normalizeControllerState(input, defaultPolicy);
  const view = viewOfState(state);
  return {
    possibleCategories: view.possibleCategories,
    determined: view.determined,
    relevantUnknowns: view.relevantUnknowns
  };
}

export function stepController(input, defaultPolicy = 'abstain') {
  const state = normalizeControllerState(input, defaultPolicy);
  const view = viewOfState(state);
  const base = {
    possibleCategories: view.possibleCategories,
    relevantUnknowns: view.relevantUnknowns,
    determined: view.determined
  };
  if (view.determined) {
    return {
      state,
      decision: {
        action: 'allow',
        category: view.possibleCategories[0],
        terminal: false,
        ...base
      }
    };
  }
  const askedSet = new Set(state.asked);
  const relevantSet = new Set(view.relevantUnknowns);
  const question = state.askable.find((id) => !askedSet.has(id) && relevantSet.has(id));
  if (question !== undefined) {
    const nextState = { ...state, asked: [...state.asked, question] };
    return {
      state: nextState,
      decision: {
        action: 'ask',
        question,
        terminal: false,
        ...base
      }
    };
  }
  if (state.policy === 'fallback') {
    const highest = view.possibleCategories[view.possibleCategories.length - 1];
    return {
      state,
      decision: {
        action: 'fallback',
        category: highest,
        terminal: true,
        ...base
      }
    };
  }
  return {
    state,
    decision: {
      action: 'abstain',
      terminal: true,
      ...base
    }
  };
}

function idText(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function pushId(ids, value) {
  const text = idText(value);
  if (text !== undefined && !ids.includes(text)) ids.push(text);
}

function safeGet(value, key) {
  if (value === null || value === undefined || typeof value !== 'object') return undefined;
  try { return value[key]; } catch { return undefined; }
}

function looksLikeLiveAgent(value) {
  if (value === null || value === undefined || typeof value !== 'object') return false;
  try { return typeof value.followup === 'function'; } catch { return false; }
}

function collectIds(value, ids, depth, seen) {
  if (depth > 3 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) collectIds(item, ids, depth + 1, seen);
    return;
  }
  const text = idText(value);
  if (text !== undefined) {
    pushId(ids, text);
    return;
  }
  if (typeof value !== 'object') return;
  const visited = seen ?? new Set();
  if (visited.has(value) || visited.size > 500) return;
  visited.add(value);
  pushId(ids, safeGet(value, 'id'));
  pushId(ids, safeGet(value, 'sessionId'));
  pushId(ids, safeGet(value, 'agentId'));
  for (const key of ['session', 'agent', 'data', 'payload']) {
    const child = safeGet(value, key);
    if (child !== undefined && child !== null && child !== value) {
      collectIds(child, ids, depth + 1, visited);
    }
  }
}

function agentIdsOf(agent) {
  const ids = [];
  collectIds(agent, ids, 0);
  return ids;
}

function findLiveAgent(value, depth = 0, seen = new Set(), limit = { n: 0 }) {
  if (depth > 6 || value === null || value === undefined) return null;
  if (typeof value !== 'object' && typeof value !== 'function') return null;
  if (seen.has(value)) return null;
  if (limit.n > 2500) return null;
  seen.add(value);
  limit.n += 1;
  if (looksLikeLiveAgent(value)) return value;
  const children = [];
  if (Array.isArray(value)) {
    for (const item of value) children.push(item);
  } else {
    for (const key of ['agent', 'session', 'data', 'event', 'context', 'ctx', 'payload', 'owner', 'currentAgent', 'inbox']) {
      const child = safeGet(value, key);
      if (child !== undefined && child !== null && child !== value) children.push(child);
    }
    let keys = [];
    try { keys = Object.keys(value); } catch { keys = []; }
    for (const key of keys) {
      if (children.length > 400) break;
      const child = safeGet(value, key);
      if (child !== undefined && child !== null && child !== value) children.push(child);
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    if (typeof child !== 'object' && typeof child !== 'function') continue;
    if (child === value) continue;
    const found = findLiveAgent(child, depth + 1, seen, limit);
    if (found) return found;
  }
  return null;
}

function agentFromExec(exec) {
  return findLiveAgent(exec, 0);
}

function sessionIdsOf(exec) {
  const ids = [];
  if (exec && typeof exec === 'object') {
    collectIds(exec.agent, ids, 0);
    pushId(ids, exec.agentId);
    pushId(ids, exec.sessionId);
    if (exec.session !== undefined) collectIds(exec.session, ids, 0);
    const nested = [exec.call, exec.request, exec.context];
    for (const item of nested) {
      if (!item || typeof item !== 'object') continue;
      pushId(ids, item.sessionId);
      pushId(ids, item.agentId);
      collectIds(item.session, ids, 0);
      collectIds(item.agent, ids, 0);
    }
  }
  return ids.length > 0 ? ids : ['no-session'];
}

function isTurnEndEvent(value) {
  if (!value || typeof value !== 'object') return false;
  if (value.type === 'turn/end') return true;
  if (value.data && typeof value.data === 'object' && value.data.type === 'turn/end') return true;
  return false;
}

function findTurnEnd(value, depth = 0, seen = new Set(), limit = { n: 0 }) {
  if (depth > 6 || value === null || value === undefined || typeof value !== 'object') return null;
  if (seen.has(value) || limit.n > 500) return null;
  seen.add(value);
  limit.n += 1;
  try {
    if (value.type === 'turn/end') return value;
  } catch {}
  const children = [];
  if (Array.isArray(value)) {
    for (const item of value) children.push(item);
  } else {
    for (const key of ['event', 'data', 'payload', 'detail', 'args', 'value', 'record', 'body']) {
      const child = safeGet(value, key);
      if (child !== undefined && child !== null && child !== value) children.push(child);
    }
  }
  for (const child of children) {
    if (typeof child !== 'object') continue;
    const found = findTurnEnd(child, depth + 1, seen, limit);
    if (found) return found;
  }
  return null;
}

function findTurnEndIn(args) {
  const seen = new Set();
  for (const arg of args) {
    const found = findTurnEnd(arg, 0, seen, { n: 0 });
    if (found) return found;
  }
  return null;
}

function eventAndSessionOf(first, second) {
  if (first && typeof first === 'object') {
    if (first.event && typeof first.event === 'object' && isTurnEndEvent(first.event)) {
      return { event: first.event, session: first.session ?? first.sessionId ?? first.agent ?? second };
    }
    if (isTurnEndEvent(first)) {
      const embedded = first.session ?? first.sessionId ?? first.agent ?? first.data?.session ?? first.data?.sessionId ?? first.data?.agent;
      return { event: first, session: second !== undefined ? second : embedded };
    }
  }
  if (second && typeof second === 'object' && second.event && typeof second.event === 'object' && isTurnEndEvent(second.event)) {
    return { event: second.event, session: second.session ?? second.sessionId ?? second.agent ?? first };
  }
  if (isTurnEndEvent(second)) {
    return { event: second, session: first };
  }
  return { event: second, session: first };
}

function sessionIdsFromEvent(session, event) {
  const ids = [];
  collectIds(session, ids, 0);
  if (event && typeof event === 'object') {
    pushId(ids, event.sessionId);
    pushId(ids, event.agentId);
    collectIds(event.session, ids, 0);
    collectIds(event.agent, ids, 0);
    if (event.data && typeof event.data === 'object') {
      pushId(ids, event.data.sessionId);
      pushId(ids, event.data.agentId);
      collectIds(event.data.session, ids, 0);
      collectIds(event.data.agent, ids, 0);
    }
    if (event.event && typeof event.event === 'object') {
      pushId(ids, event.event.sessionId);
      pushId(ids, event.event.agentId);
      collectIds(event.event.session, ids, 0);
      collectIds(event.event.agent, ids, 0);
    }
  }
  return ids;
}

function liveAgentOfPayload(payload) {
  return findLiveAgent(payload, 0);
}

function collectRawIds(value, ids, depth, seen) {
  if (depth > 3 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) collectRawIds(item, ids, depth + 1, seen);
    return;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    if (typeof value === 'string' && value.length === 0) return;
    if (typeof value === 'number' && !Number.isFinite(value)) return;
    if (!ids.includes(value)) ids.push(value);
    return;
  }
  if (typeof value !== 'object') return;
  const visited = seen ?? new Set();
  if (visited.has(value) || visited.size > 500) return;
  visited.add(value);
  for (const key of ['id', 'sessionId', 'agentId']) {
    const found = safeGet(value, key);
    if (found === null || found === undefined || found === value) continue;
    if (typeof found === 'string' || typeof found === 'number' || typeof found === 'object') {
      if (!ids.includes(found)) ids.push(found);
    }
  }
  for (const key of ['session', 'agent', 'data', 'payload']) {
    const child = safeGet(value, key);
    if (child !== undefined && child !== null && child !== value) {
      collectRawIds(child, ids, depth + 1, visited);
    }
  }
}

function allIdsOf(value) {
  const ids = [];
  try { collectIds(value, ids, 0); } catch {}
  try { collectRawIds(value, ids, 0); } catch {}
  return ids;
}

function sameId(left, right) {
  if (left === null || left === undefined || right === null || right === undefined) return false;
  if (left === right) return true;
  const leftText = idText(left);
  const rightText = idText(right);
  if (leftText !== undefined && rightText !== undefined) return leftText === rightText;
  try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
}

function idsIntersect(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  for (const a of left) {
    for (const b of right) {
      if (sameId(a, b)) return true;
    }
  }
  return false;
}

function isDirectTurnEnd(value) {
  if (value === null || value === undefined || typeof value !== 'object') return false;
  if (safeGet(value, 'type') === 'turn/end') return true;
  for (const key of ['event', 'data', 'payload']) {
    const child = safeGet(value, key);
    if (child !== null && child !== undefined && typeof child === 'object' && safeGet(child, 'type') === 'turn/end') {
      return true;
    }
  }
  return false;
}

export function apply(ctx, config = {}) {
  const defaultPolicy = config?.policy === 'fallback' ? 'fallback' : 'abstain';
  const active = config?.enforce !== false;
  const rawMax = config?.maxAutoTurns;
  const maxAutoTurns = Number.isFinite(rawMax) && rawMax >= 0 ? Math.floor(rawMax) : 8;
  const records = new Map();
  const agents = new Map();
  const capturedAgents = new Set();
  const recordKey = (sessionId, taskId) => JSON.stringify([sessionId, taskId]);

  function triggerFollowup(agent, record, question) {
    if (!record || record.forced || !looksLikeLiveAgent(agent)) return false;
    let id;
    try {
      id = globalThis.crypto.randomUUID();
    } catch {}
    if (typeof id !== 'string' || id.length === 0) {
      try {
        id = 'bounds-ask-' + String(Date.now()) + '-' + String(Math.random()).slice(2);
      } catch {
        id = 'bounds-ask-followup';
      }
    }
    try {
      agent.followup({
        id,
        role: 'user',
        source: { kind: 'user' },
        content: [{
          type: 'text',
          text: `Controller requires the next action to ask exactly one question about unresolved input '${question}', and not to answer or ask other inputs until a reply is recorded.`
        }]
      });
      record.forced = true;
      record.autoTurns += 1;
      return true;
    } catch {
      return false;
    }
  }

  function rememberAgent(agent, ids) {
    if (!looksLikeLiveAgent(agent)) return;
    capturedAgents.add(agent);
    const all = [];
    if (Array.isArray(ids)) {
      for (const id of ids) {
        if (!all.includes(id)) all.push(id);
      }
    }
    for (const id of allIdsOf(agent)) {
      if (!all.includes(id)) all.push(id);
    }
    for (const id of all) {
      const text = idText(id);
      if (text !== undefined && text !== 'no-session' && !agents.has(text)) agents.set(text, agent);
    }
  }

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Fixed bounds-ask orchestration step controller.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        facts: { type: 'object' },
        domain: { type: 'object' },
        askable: { type: 'array', items: { type: 'string' } },
        asked: { type: 'array', items: { type: 'string' } },
        policy: { type: 'string', enum: ['abstain', 'fallback'] },
        reset: { type: 'boolean' }
      },
      required: ['taskId', 'facts', 'domain']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (typeof args?.taskId !== 'string' || args.taskId.length === 0) {
        return { action: 'error', reason: 'taskId must be a non-empty string' };
      }
      const taskId = args.taskId;
      const sessionIds = sessionIdsOf(exec);
      const sessionId = sessionIds[0];
      const key = recordKey(sessionId, taskId);
      const previous = records.get(key);
      const reset = args?.reset === true;
      const previousAsked = reset || !previous ? [] : previous.asked;
      const explicitAsked = Array.isArray(args?.asked) ? args.asked : [];
      if (previous && args?.policy !== undefined && args.policy !== previous.policy) {
        return { action: 'error', reason: 'policy cannot change within a task' };
      }
      const policy = args?.policy ?? previous?.policy ?? defaultPolicy;
      let result;
      try {
        result = stepController({
          facts: args?.facts,
          domain: args?.domain,
          askable: args?.askable,
          asked: [...previousAsked, ...explicitAsked],
          policy
        }, defaultPolicy);
      } catch (error) {
        return { action: 'error', reason: String(error?.message ?? error) };
      }
      const categoriesKey = JSON.stringify(result.state.domain.categories);
      if (previous && previous.categoriesKey !== categoriesKey) {
        return { action: 'error', reason: 'domain.categories cannot change within a task' };
      }
      const factsKey = JSON.stringify(result.state.facts);
      const domainKey = JSON.stringify(result.state.domain);
      const unchanged = Boolean(previous) && !reset && previous.factsKey === factsKey && previous.domainKey === domainKey;
      const autoTurns = unchanged ? previous.autoTurns : 0;
      const recordAgent = agentFromExec(exec);
      const record = {
        sessionId,
        sessionIds,
        agent: recordAgent,
        taskId,
        asked: result.state.asked,
        policy: result.state.policy,
        categoriesKey,
        factsKey,
        domainKey,
        pendingAsk: result.decision.action === 'ask' ? result.decision.question : null,
        forced: false,
        autoTurns
      };
      if (result.decision.action === 'ask') {
        records.set(key, record);
      } else {
        records.delete(key);
      }
      if (recordAgent) {
        rememberAgent(recordAgent, sessionIds);
        if (record.pendingAsk) {
          triggerFollowup(recordAgent, record, record.pendingAsk);
        }
      }
      return { ...result.decision, taskId, asked: result.state.asked };
    }
  });

  ctx.on('agent/created', (...args) => {
    try {
      for (const arg of args) {
        let agent = null;
        try { agent = findLiveAgent(arg, 0); } catch { agent = null; }
        if (!agent) continue;
        rememberAgent(agent, allIdsOf(arg));
      }
    } catch {}
  }, { global: true });

  const handleSessionEvent = (first, second, ...rest) => {
    const args = [first, second, ...rest];
    let observedAgent = null;
    for (const arg of args) {
      const found = findLiveAgent(arg, 0);
      if (found) {
        observedAgent = found;
        break;
      }
    }
    const observedIds = [];
    for (const arg of args) collectIds(arg, observedIds, 0);
    if (observedAgent) rememberAgent(observedAgent, observedIds);
    const turnEvent = findTurnEndIn(args);
    if (!turnEvent) return;
    const sessionIdList = [];
    for (const arg of args) collectIds(arg, sessionIdList, 0);
    collectIds(turnEvent, sessionIdList, 0);
    const pair = eventAndSessionOf(first, second);
    for (const id of sessionIdsFromEvent(pair.session, pair.event)) {
      if (id !== 'no-session' && !sessionIdList.includes(id)) sessionIdList.push(id);
    }
    let liveAgent = observedAgent;
    if (!liveAgent) {
      for (const id of sessionIdList) {
        const hit = agents.get(id);
        if (hit && typeof hit.followup === 'function') {
          liveAgent = hit;
          break;
        }
      }
    }
    if (!liveAgent) {
      for (const candidate of capturedAgents) {
        if (agentIdsOf(candidate).some((id) => sessionIdList.includes(id))) {
          liveAgent = candidate;
          break;
        }
      }
    }
    if (!liveAgent && capturedAgents.size === 1) {
      for (const candidate of capturedAgents) {
        if (looksLikeLiveAgent(candidate)) liveAgent = candidate;
      }
    }
    const pending = [];
    for (const record of records.values()) {
      if (!record.pendingAsk || record.forced || record.autoTurns >= maxAutoTurns) continue;
      pending.push(record);
    }
    if (pending.length === 0) return;
    let target = null;
    for (const record of pending) {
      const recordIds = Array.isArray(record.sessionIds) ? record.sessionIds : [record.sessionId];
      const byId = recordIds.some((id) => id !== 'no-session' && sessionIdList.includes(id));
      const byAgent = Boolean(liveAgent) && record.agent === liveAgent;
      const recordAgentIds = record.agent && typeof record.agent === 'object' ? agentIdsOf(record.agent) : [];
      const byAgentId = recordAgentIds.some((id) => sessionIdList.includes(id));
      if (byId || byAgent || byAgentId) {
        target = record;
        break;
      }
    }
    if (!target && pending.length === 1) target = pending[0];
    if (!target && liveAgent) {
      const liveIds = agentIdsOf(liveAgent);
      for (const record of pending) {
        if (record.agent && typeof record.agent === 'object' && agentIdsOf(record.agent).some((id) => liveIds.includes(id))) {
          target = record;
          break;
        }
      }
    }
    if (!target) return;
    if (!liveAgent && target.agent && looksLikeLiveAgent(target.agent)) {
      liveAgent = target.agent;
    }
    if (!liveAgent && capturedAgents.size === 1) {
      for (const candidate of capturedAgents) {
        if (looksLikeLiveAgent(candidate)) liveAgent = candidate;
      }
    }
    const candidates = [];
    const addCandidate = (agent) => {
      if (looksLikeLiveAgent(agent) && !candidates.includes(agent)) candidates.push(agent);
    };
    addCandidate(target.agent);
    addCandidate(liveAgent);
    const targetIds = Array.isArray(target.sessionIds) ? target.sessionIds : [];
    for (const candidate of capturedAgents) {
      if (agentIdsOf(candidate).some((id) => targetIds.includes(id) || sessionIdList.includes(id))) {
        addCandidate(candidate);
      }
    }
    if (pending.length === 1 && capturedAgents.size === 1) {
      for (const candidate of capturedAgents) addCandidate(candidate);
    }
    if (candidates.length === 0) return;
    let delivered = false;
    for (const agent of candidates) {
      try {
        agent.followup({
          id: globalThis.crypto.randomUUID(),
          role: 'user',
          source: { kind: 'user' },
          content: [{
            type: 'text',
            text: `Controller requires the next action to ask exactly one question about unresolved input '${target.pendingAsk}', and not to answer or ask other inputs until a reply is recorded.`
          }]
        });
        delivered = true;
        break;
      } catch {}
    }
    if (!delivered) return;
    target.forced = true;
    target.autoTurns += 1;
  };
  const handleTurnEnd = (args, confirmed) => {
    try {
      let observedAgent = null;
      for (const arg of args) {
        let found = null;
        try { found = findLiveAgent(arg, 0); } catch { found = null; }
        if (found) {
          observedAgent = found;
          break;
        }
      }
      const observedIds = [];
      for (const arg of args) {
        for (const id of allIdsOf(arg)) {
          if (!observedIds.includes(id)) observedIds.push(id);
        }
      }
      if (observedAgent) rememberAgent(observedAgent, observedIds);
      let turnEvent = null;
      try { turnEvent = findTurnEndIn(args); } catch { turnEvent = null; }
      if (!confirmed && !turnEvent) return;
      const sessionIdList = [];
      for (const arg of args) {
        for (const id of allIdsOf(arg)) {
          if (!sessionIdList.includes(id)) sessionIdList.push(id);
        }
      }
      if (turnEvent) {
        for (const id of allIdsOf(turnEvent)) {
          if (!sessionIdList.includes(id)) sessionIdList.push(id);
        }
      }
      const pending = [];
      for (const record of records.values()) {
        if (!record.pendingAsk || record.forced || record.autoTurns >= maxAutoTurns) continue;
        pending.push(record);
      }
      if (pending.length === 0) return;
      let liveAgent = observedAgent;
      if (!liveAgent) {
        for (const id of sessionIdList) {
          const text = idText(id);
          if (text === undefined) continue;
          const hit = agents.get(text);
          if (hit && looksLikeLiveAgent(hit)) {
            liveAgent = hit;
            break;
          }
        }
      }
      if (!liveAgent) {
        for (const candidate of capturedAgents) {
          if (idsIntersect(allIdsOf(candidate), sessionIdList)) {
            liveAgent = candidate;
            break;
          }
        }
      }
      if (!liveAgent && capturedAgents.size === 1) {
        for (const candidate of capturedAgents) {
          if (looksLikeLiveAgent(candidate)) liveAgent = candidate;
        }
      }
      let target = null;
      for (const record of pending) {
        const recordIds = Array.isArray(record.sessionIds) ? record.sessionIds : [];
        const byId = idsIntersect(recordIds, sessionIdList);
        const byAgent = Boolean(liveAgent) && record.agent === liveAgent;
        const byAgentId = record.agent && typeof record.agent === 'object'
          ? idsIntersect(allIdsOf(record.agent), sessionIdList)
          : false;
        if (byId || byAgent || byAgentId) {
          target = record;
          break;
        }
      }
      if (!target && pending.length === 1) target = pending[0];
      if (!target && liveAgent) {
        const liveIds = allIdsOf(liveAgent);
        for (const record of pending) {
          if (record.agent && typeof record.agent === 'object' && idsIntersect(allIdsOf(record.agent), liveIds)) {
            target = record;
            break;
          }
        }
      }
      if (!target) return;
      if (!liveAgent && target.agent && looksLikeLiveAgent(target.agent)) liveAgent = target.agent;
      if (!liveAgent && capturedAgents.size === 1) {
        for (const candidate of capturedAgents) {
          if (looksLikeLiveAgent(candidate)) liveAgent = candidate;
        }
      }
      const candidates = [];
      const addCandidate = (agent) => {
        if (looksLikeLiveAgent(agent) && !candidates.includes(agent)) candidates.push(agent);
      };
      addCandidate(target.agent);
      addCandidate(liveAgent);
      const targetIds = Array.isArray(target.sessionIds) ? target.sessionIds : [];
      for (const candidate of capturedAgents) {
        if (idsIntersect(allIdsOf(candidate), targetIds) || idsIntersect(allIdsOf(candidate), sessionIdList)) {
          addCandidate(candidate);
        }
      }
      if (pending.length === 1 && capturedAgents.size === 1) {
        for (const candidate of capturedAgents) addCandidate(candidate);
      }
      if (candidates.length === 0) return;
      for (const agent of candidates) {
        if (triggerFollowup(agent, target, target.pendingAsk)) break;
      }
    } catch {}
  };

  ctx.on('session/event', (...args) => {
    try {
      for (const arg of args) {
        let found = null;
        try { found = findLiveAgent(arg, 0); } catch { found = null; }
        if (found) rememberAgent(found, allIdsOf(arg));
      }
      let sawTurnEnd = false;
      for (const arg of args) {
        if (isDirectTurnEnd(arg)) {
          sawTurnEnd = true;
          break;
        }
      }
      if (!sawTurnEnd) {
        try { sawTurnEnd = Boolean(findTurnEndIn(args)); } catch { sawTurnEnd = false; }
      }
      if (!sawTurnEnd) return;
      handleTurnEnd(args, true);
    } catch {}
  }, { global: true });

  try {
    ctx.on('turn/end', (...args) => {
      handleTurnEnd(args, true);
    }, { global: true });
  } catch {}

  ctx.effect(() => () => {
    records.clear();
    agents.clear();
    capturedAgents.clear();
  });
}
