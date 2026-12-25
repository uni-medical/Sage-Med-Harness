// LOCKED: false
export const name = 'parse-failure-request-retry';
export const inject = ['tools'];
export const MAX_ATTEMPTS = 3;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function jsonEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!hasOwn(b, key) || !jsonEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function matchesType(value, type) {
  if (type === 'object') return isPlainObject(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'null') return value === null;
  return false;
}

export function validateValue(value, schema, path = '$') {
  if (!isPlainObject(schema)) throw new Error('JSON Schema node must be an object');
  const typeSpec = schema.type;
  if (typeSpec !== undefined) {
    const typeList = Array.isArray(typeSpec) ? typeSpec : [typeSpec];
    let matched = false;
    for (const typeName of typeList) {
      if (matchesType(value, typeName)) {
        matched = true;
        break;
      }
    }
    if (!matched) return path + ': type mismatch';
  }
  const enumSpec = schema['enum'];
  if (Array.isArray(enumSpec)) {
    let matchedEnum = false;
    for (const candidate of enumSpec) {
      if (jsonEqual(candidate, value)) {
        matchedEnum = true;
        break;
      }
    }
    if (!matchedEnum) return path + ': enum mismatch';
  }
  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !hasOwn(value, key)) return path + '.' + key + ': required';
      }
    }
    const props = isPlainObject(schema.properties) ? schema.properties : {};
    const propNames = Object.keys(props);
    for (const key of propNames) {
      if (hasOwn(value, key)) {
        const childError = validateValue(value[key], props[key], path + '.' + key);
        if (childError !== null) return childError;
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!hasOwn(props, key)) return path + '.' + key + ': additional property';
      }
    }
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    for (let i = 0; i < value.length; i += 1) {
      const childError = validateValue(value[i], schema.items, path + '[' + String(i) + ']');
      if (childError !== null) return childError;
    }
  }
  return null;
}

export function parseStructured(responseText, outputSchema) {
  if (!isPlainObject(outputSchema)) throw new Error('outputSchema must be a JSON Schema object');
  if (typeof responseText !== 'string') return { ok: false, error: 'response_text_not_string' };
  let value;
  try {
    value = JSON.parse(responseText.trim());
  } catch (error) {
    return { ok: false, error: 'invalid_json' };
  }
  const validationError = validateValue(value, outputSchema, '$');
  if (validationError !== null) return { ok: false, error: validationError };
  return { ok: true, value };
}

export function beginRecord(input) {
  if (!isPlainObject(input)) throw new Error('begin input must be an object');
  const { requestId, sessionId, prompt, outputSchema, agent = null } = input;
  if (typeof requestId !== 'string' || requestId.length === 0) throw new Error('requestId is required');
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('sessionId is required');
  if (typeof prompt !== 'string' || prompt.length === 0) throw new Error('prompt is required');
  if (!isPlainObject(outputSchema)) throw new Error('outputSchema must be a JSON Schema object');
  return {
    requestId,
    sessionId,
    prompt,
    outputSchema,
    agent,
    attempts: 1,
    status: 'awaiting_response',
    result: undefined,
    error: null,
    failureKind: null
  };
}

export function buildFollowupPayload(prompt, id) {
  if (typeof prompt !== 'string' || prompt.length === 0) throw new Error('prompt must be a non-empty string');
  if (typeof id !== 'string' || id.length === 0) throw new Error('id must be a non-empty string');
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] };
}

export function evaluateResponse(record, responseText, options = {}) {
  if (!isPlainObject(record)) throw new Error('record must be an object');
  if (record.status !== 'awaiting_response') throw new Error('record is not awaiting a response');
  if (!Number.isInteger(record.attempts) || record.attempts < 1) throw new Error('record attempts invalid');
  const turnActive = options !== null && options !== undefined && options.turnActive === true;
  const parsed = parseStructured(responseText, record.outputSchema);
  if (parsed.ok) {
    return {
      outcome: 'success',
      result: parsed.value,
      record: { ...record, status: 'succeeded', result: parsed.value, error: null, failureKind: null }
    };
  }
  if (record.attempts >= MAX_ATTEMPTS) {
    return {
      outcome: 'failed',
      error: parsed.error,
      record: { ...record, status: 'failed', result: undefined, error: parsed.error, failureKind: 'parse_exhausted' }
    };
  }
  if (turnActive) {
    return {
      outcome: 'queue',
      error: parsed.error,
      record: { ...record, status: 'retry_queued', error: parsed.error, failureKind: null }
    };
  }
  return {
    outcome: 'resend',
    error: parsed.error,
    record: { ...record, status: 'awaiting_response', error: parsed.error, failureKind: null }
  };
}

export function commitResend(record) {
  if (!isPlainObject(record)) throw new Error('record must be an object');
  if (record.status !== 'awaiting_response' && record.status !== 'retry_queued') {
    throw new Error('record cannot be resent');
  }
  if (!Number.isInteger(record.attempts) || record.attempts >= MAX_ATTEMPTS) {
    throw new Error('attempt limit reached');
  }
  return { ...record, status: 'awaiting_response', attempts: record.attempts + 1 };
}

export function markDispatchFailure(record, message) {
  if (!isPlainObject(record)) throw new Error('record must be an object');
  const errorMessage = typeof message === 'string' && message.length > 0 ? message : 'dispatch_failed';
  return { ...record, status: 'failed', failureKind: 'dispatch', error: errorMessage };
}

export function apply(ctx, config = {}) {
  const recordsBySession = new Map();
  const activeTurns = new Set();
  const agentsByAliases = new Map();
  let turnCounter = 0;
  const openTurns = [];

  function addAlias(list, value) {
    if (typeof value === 'string' && value.length > 0 && !list.includes(value)) list.push(value);
    return list;
  }

  function agentAliases(agent) {
    const out = [];
    if (!agent) return out;
    addAlias(out, agent.id);
    addAlias(out, agent.sessionId);
    if (typeof agent.session === 'string') addAlias(out, agent.session);
    else if (agent.session) {
      addAlias(out, agent.session.id);
      addAlias(out, agent.session.sessionId);
    }
    return out;
  }

  function recordAliases(record) {
    const out = [];
    if (!record) return out;
    addAlias(out, record.sessionId);
    if (Array.isArray(record.sessionAliases)) {
      for (const id of record.sessionAliases) addAlias(out, id);
    }
    for (const id of agentAliases(record.agent)) addAlias(out, id);
    return out;
  }

  function registerAgent(agent, extraIds = []) {
    if (!agent) return;
    const aliases = agentAliases(agent);
    const all = [];
    for (const id of aliases) addAlias(all, id);
    for (const id of extraIds) addAlias(all, id);
    for (const id of all) {
      agentsByAliases.set(id, agent);
      if (activeTurns.has(id)) {
        for (const alias of aliases) activeTurns.add(alias);
      }
    }
    for (const store of recordsBySession.values()) {
      for (const record of [...store.values()]) {
        if (record.agent && typeof record.agent.followup === 'function') continue;
        const recordIds = recordAliases(record);
        let hit = false;
        for (const id of recordIds) {
          if (all.includes(id)) {
            hit = true;
            break;
          }
        }
        if (hit) putRecord({ ...record, agent });
      }
    }
  }

  function lookupAgent(aliases) {
    for (const id of aliases) {
      const agent = agentsByAliases.get(id);
      if (agent && typeof agent.followup === 'function') return agent;
    }
    return null;
  }

  function uniqueRegisteredAgents() {
    const out = [];
    for (const agent of agentsByAliases.values()) {
      if (agent && typeof agent.followup === 'function' && !out.includes(agent)) out.push(agent);
    }
    return out;
  }

  function processQueuedFor(sessionIds, turnToken = null, drainAll = false) {
    const wanted = [];
    const wantedAgents = new Set();
    for (const value of (Array.isArray(sessionIds) ? sessionIds : [sessionIds])) {
      addAlias(wanted, value);
      const matchedAgent = agentsByAliases.get(value);
      if (matchedAgent) {
        wantedAgents.add(matchedAgent);
        for (const alias of agentAliases(matchedAgent)) addAlias(wanted, alias);
      }
    }
    const registeredAgents = uniqueRegisteredAgents();
    if (registeredAgents.length === 1) {
      const onlyAgent = registeredAgents[0];
      wantedAgents.add(onlyAgent);
      for (const alias of agentAliases(onlyAgent)) addAlias(wanted, alias);
    }
    for (const store of recordsBySession.values()) {
      for (const record of [...store.values()]) {
        if (record.status !== 'retry_queued') continue;
        const aliases = recordAliases(record);
        let matches = drainAll === true;
        for (const id of wanted) {
          if (aliases.includes(id)) {
            matches = true;
            break;
          }
        }
        if (!matches && record.agent && wantedAgents.has(record.agent)) matches = true;
        if (!matches && turnToken !== null && record.turnToken === turnToken) matches = true;
        if (!matches) {
          let pendingCount = 0;
          let pendingRecord = null;
          for (const candidateStore of recordsBySession.values()) {
            for (const candidate of candidateStore.values()) {
              if (candidate.status === 'retry_queued') {
                pendingCount += 1;
                pendingRecord = candidate;
              }
            }
          }
          const knownAgents = [];
          for (const candidateAgent of agentsByAliases.values()) {
            if (candidateAgent && typeof candidateAgent.followup === 'function' && !knownAgents.includes(candidateAgent)) {
              knownAgents.push(candidateAgent);
            }
          }
          if (pendingCount === 1 && pendingRecord === record && knownAgents.length <= 1) matches = true;
        }
        if (!matches) continue;
        try {
          dispatchFollowup(record);
          putRecord(commitResend(record));
        } catch (error) {
          putRecord(markDispatchFailure(record, error && error.message ? error.message : String(error)));
        }
      }
    }
  }

  function getSessionStore(sessionId) {
    let store = recordsBySession.get(sessionId);
    if (!store) {
      store = new Map();
      recordsBySession.set(sessionId, store);
    }
    return store;
  }

  function lookupRecord(sessionId, requestId) {
    const store = recordsBySession.get(sessionId);
    const direct = store ? store.get(requestId) : undefined;
    if (direct) return direct;
    for (const candidateStore of recordsBySession.values()) {
      const candidate = candidateStore.get(requestId);
      if (!candidate) continue;
      if (typeof sessionId === 'string' && recordAliases(candidate).includes(sessionId)) return candidate;
    }
    return undefined;
  }

  function putRecord(record) {
    const store = getSessionStore(record.sessionId);
    const previous = store.get(record.requestId);
    let next = record;
    if (previous && previous.agent && !next.agent) next = { ...next, agent: previous.agent };
    store.set(next.requestId, next);
    return next;
  }

  function summary(record, extra = {}) {
    const out = {
      requestId: record.requestId,
      sessionId: record.sessionId,
      status: record.status,
      attempts: record.attempts,
      maxAttempts: MAX_ATTEMPTS
    };
    if (record.status === 'succeeded') out.result = record.result;
    if (record.error !== null && record.error !== undefined) out.error = record.error;
    if (record.failureKind !== null && record.failureKind !== undefined) out.failureKind = record.failureKind;
    return { ...out, ...extra };
  }

  function dispatchFollowup(record) {
    const candidates = [];
    const seen = new Set();
    function addCandidate(value, depth = 0) {
      if (!value || typeof value !== 'object' || seen.has(value) || depth > 3) return;
      seen.add(value);
      if (typeof value.followup === 'function') candidates.push(value);
      if (value.agent && typeof value.agent === 'object') addCandidate(value.agent, depth + 1);
    }
    addCandidate(record.agent);
    addCandidate(lookupAgent(recordAliases(record)));
    const registeredForDispatch = [];
    for (const candidateAgent of agentsByAliases.values()) {
      if (candidateAgent && typeof candidateAgent.followup === 'function' && !registeredForDispatch.includes(candidateAgent)) {
        registeredForDispatch.push(candidateAgent);
      }
    }
    if (registeredForDispatch.length === 1) {
      const preferred = registeredForDispatch[0];
      const at = candidates.indexOf(preferred);
      if (at === -1) candidates.unshift(preferred);
      else if (at > 0) {
        candidates.splice(at, 1);
        candidates.unshift(preferred);
      }
    }
    if (candidates.length === 0) {
      throw new Error('host agent is required to re-send request for session ' + record.sessionId);
    }
    let lastError = null;
    for (const candidate of candidates) {
      try {
        const payload = buildFollowupPayload(record.prompt, globalThis.crypto.randomUUID());
        candidate.followup(payload);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error('host agent is required to re-send request for session ' + record.sessionId);
  }

  function drainQueued(sessionId) {
    processQueuedFor([sessionId]);
  }

  function scheduleQueuedDispatch(record) {
    const run = () => {
      const latest = lookupRecord(record.sessionId, record.requestId);
      if (!latest || latest.status !== 'retry_queued') return;
      try {
        dispatchFollowup(latest);
        putRecord(commitResend(latest));
      } catch (error) {
        // Leave the record queued so the turn/end drain can retry or record the dispatch failure.
      }
    };
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(run);
      return;
    }
    if (typeof Promise === 'function' && typeof Promise.resolve === 'function') {
      Promise.resolve().then(run);
    }
  }

  const service = {
    begin(input) {
      if (!isPlainObject(input)) throw new Error('begin input must be an object');
      const { requestId, sessionId, prompt, outputSchema, agent = null, sessionAliases = null } = input;
      const existing = lookupRecord(sessionId, requestId);
      if (existing) return { accepted: false, reason: 'request_exists', ...summary(existing) };
      const record = beginRecord({ requestId, sessionId, prompt, outputSchema, agent });
      const stored = Array.isArray(sessionAliases)
        ? { ...record, sessionAliases: sessionAliases.filter(id => typeof id === 'string' && id.length > 0) }
        : record;
      putRecord(stored);
      return { accepted: true, ...summary(stored) };
    },
    submit(input) {
      if (!isPlainObject(input)) throw new Error('submit input must be an object');
      const { requestId, sessionId, responseText, agent = null, inTurn = false, sessionAliases = null } = input;
      const current = lookupRecord(sessionId, requestId);
      if (!current) return { accepted: false, requestId, sessionId, status: 'not_found' };
      if (current.status !== 'awaiting_response') {
        return { accepted: false, reason: 'request_not_awaiting_response', ...summary(current) };
      }
      let record = current;
      if (agent && (!record.agent || typeof record.agent.followup !== 'function')) {
        record = putRecord({ ...record, agent });
      }
      if (!record.agent || typeof record.agent.followup !== 'function') {
        let fallbackAgent = null;
        for (const alias of recordAliases(record)) {
          const candidateAgent = agentsByAliases.get(alias);
          if (candidateAgent && typeof candidateAgent.followup === 'function') {
            fallbackAgent = candidateAgent;
            break;
          }
        }
        if (!fallbackAgent) {
          const registeredForSession = [];
          for (const candidateAgent of agentsByAliases.values()) {
            if (candidateAgent && typeof candidateAgent.followup === 'function' && !registeredForSession.includes(candidateAgent)) {
              registeredForSession.push(candidateAgent);
            }
          }
          if (registeredForSession.length === 1) fallbackAgent = registeredForSession[0];
        }
        if (fallbackAgent) record = putRecord({ ...record, agent: fallbackAgent });
      }
      if (Array.isArray(sessionAliases) && sessionAliases.length > 0) {
        const merged = Array.isArray(record.sessionAliases) ? [...record.sessionAliases] : [];
        for (const id of sessionAliases) addAlias(merged, id);
        record = putRecord({ ...record, sessionAliases: merged });
      }
      const turnAliases = recordAliases(record);
      addAlias(turnAliases, sessionId);
      let turnActive = inTurn === true;
      if (!turnActive) {
        for (const id of turnAliases) {
          if (activeTurns.has(id)) {
            turnActive = true;
            break;
          }
        }
      }
      const decision = evaluateResponse(record, responseText, { turnActive });
      if (decision.outcome === 'success' || decision.outcome === 'failed') {
        const stored = putRecord(decision.record);
        return { accepted: true, resent: false, ...summary(stored) };
      }
      if (decision.outcome === 'queue') {
        let turnToken = null;
        if (openTurns.length > 0) {
          const queueAliases = recordAliases(decision.record);
          for (let i = openTurns.length - 1; i >= 0; i -= 1) {
            const candidateTurn = openTurns[i];
            let hit = false;
            for (const id of candidateTurn.ids) {
              if (queueAliases.includes(id)) {
                hit = true;
                break;
              }
            }
            if (hit) {
              turnToken = candidateTurn.token;
              break;
            }
          }
          if (turnToken === null) turnToken = openTurns[openTurns.length - 1].token;
        }
        const stored = putRecord({ ...decision.record, turnToken });
        scheduleQueuedDispatch(stored);
        return { accepted: true, resent: false, queued: true, ...summary(stored) };
      }
      try {
        dispatchFollowup(decision.record);
        const stored = putRecord(commitResend(decision.record));
        return { accepted: true, resent: true, ...summary(stored) };
      } catch (error) {
        const stored = putRecord(markDispatchFailure(decision.record, error && error.message ? error.message : String(error)));
        return { accepted: true, resent: false, ...summary(stored) };
      }
    },
    status(input) {
      if (!isPlainObject(input)) throw new Error('status input must be an object');
      const { requestId, sessionId } = input;
      const record = lookupRecord(sessionId, requestId);
      if (!record) return { requestId, sessionId, status: 'not_found' };
      return summary(record);
    },
    clear(input) {
      if (!isPlainObject(input)) throw new Error('clear input must be an object');
      const { requestId, sessionId } = input;
      const store = recordsBySession.get(sessionId);
      if (!store) return { requestId, sessionId, removed: false };
      const removed = store.delete(requestId);
      if (store.size === 0) recordsBySession.delete(sessionId);
      return { requestId, sessionId, removed };
    }
  };

  ctx.provide('parseFailureRequestRetry', service);

  ctx.on('session/event', (firstArg, secondArg, ...restArgs) => {
    const args = [firstArg, secondArg, ...restArgs];
    let event = null;
    let stringType = null;
    const sessionIds = [];
    const seen = new Set();

    function takeSessionFields(value, isTop) {
      if (!value || typeof value !== 'object') return;
      const typeName = typeof value.type === 'string' ? value.type : '';
      if (typeName !== 'turn/start' && typeName !== 'turn/end' && (isTop || typeName.indexOf('session') !== -1)) {
        addAlias(sessionIds, value.id);
      }
      addAlias(sessionIds, value.sessionId);
      if (typeof value.session === 'string') addAlias(sessionIds, value.session);
      else if (value.session && typeof value.session === 'object') {
        addAlias(sessionIds, value.session.id);
        addAlias(sessionIds, value.session.sessionId);
      }
    }

    function scan(value, depth, isTop) {
      if (value === null || value === undefined || depth > 4) return;
      if (typeof value === 'string') {
        if (value === 'turn/start' || value === 'turn/end') {
          if (stringType === null) stringType = value;
          return;
        }
        if (isTop && value.length > 0 && value.length <= 200) addAlias(sessionIds, value);
        return;
      }
      if (typeof value !== 'object') return;
      if (seen.has(value)) return;
      seen.add(value);
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length && i < 8; i += 1) scan(value[i], depth + 1, isTop);
        return;
      }
      if (value.type === 'turn/start' || value.type === 'turn/end') {
        if (event === null || isTop) event = value;
      }
      takeSessionFields(value, isTop);
      if (value.event) scan(value.event, depth + 1, false);
      if (value.data) scan(value.data, depth + 1, false);
      if (value.agent) scan(value.agent, depth + 1, false);
      if (value.meta) scan(value.meta, depth + 1, false);
    }

    for (const arg of args) scan(arg, 0, true);
    const type = event && (event.type === 'turn/start' || event.type === 'turn/end') ? event.type : stringType;
    if (type !== 'turn/start' && type !== 'turn/end') return;

    const allIds = [...sessionIds];
    for (const id of sessionIds) {
      const matched = agentsByAliases.get(id);
      if (matched) {
        for (const alias of agentAliases(matched)) addAlias(allIds, alias);
      }
    }

    if (type === 'turn/start') {
      for (const id of allIds) activeTurns.add(id);
      turnCounter += 1;
      openTurns.push({ token: turnCounter, ids: allIds.slice() });
      return;
    }

    for (const id of allIds) activeTurns.delete(id);
    let closing = null;
    if (allIds.length > 0) {
      for (let i = openTurns.length - 1; i >= 0; i -= 1) {
        const candidate = openTurns[i];
        let hit = false;
        for (const id of candidate.ids) {
          if (allIds.includes(id)) {
            hit = true;
            break;
          }
        }
        if (hit) {
          closing = candidate;
          openTurns.splice(i, 1);
          break;
        }
      }
    }
    if (!closing && openTurns.length > 0 && allIds.length === 0) {
      closing = openTurns.pop();
    }
    if (!closing && openTurns.length === 1) {
      closing = openTurns.pop();
    }
    if (closing) {
      for (const id of closing.ids) activeTurns.delete(id);
    }
    const turnToken = closing ? closing.token : null;
    const drainAll = allIds.length === 0 && closing === null;
    processQueuedFor(allIds, turnToken, drainAll);
  }, { global: true });

  ctx.on('agent/created', (payload) => {
    let agent = payload && typeof payload.followup === 'function' ? payload : (payload && payload.agent ? payload.agent : payload);
    for (let depth = 0; agent && typeof agent.followup !== 'function' && agent.agent && typeof agent.agent === 'object' && depth < 3; depth += 1) {
      agent = agent.agent;
    }
    if (!agent || typeof agent.followup !== 'function') return;
    const extraIds = [];
    if (payload && typeof payload.sessionId === 'string') addAlias(extraIds, payload.sessionId);
    if (payload && payload.session) {
      if (typeof payload.session === 'string') addAlias(extraIds, payload.session);
      else {
        addAlias(extraIds, payload.session.id);
        addAlias(extraIds, payload.session.sessionId);
      }
    }
    registerAgent(agent, extraIds);
  }, { global: true });

  ctx.tools.register({
    name: 'parse_failure_request_retry',
    description: 'Bounded parse-and-retry orchestration for model responses against a host-supplied JSON Schema. On a parse failure it re-sends the same prompt through the host Agent, stopping after three total attempts.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['begin', 'submit', 'status', 'clear'] },
        requestId: { type: 'string' },
        sessionId: { type: 'string' },
        prompt: { type: 'string' },
        outputSchema: { type: 'object' },
        responseText: { type: 'string' }
      },
      required: ['action', 'requestId'],
      additionalProperties: false
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = args.action;
      const requestId = args.requestId;
      if (typeof requestId !== 'string' || requestId.length === 0) throw new Error('requestId is required');
      const rawAgent = exec && typeof exec.followup === 'function' ? exec : (exec && exec.agent ? exec.agent : null);
      let agent = rawAgent;
      for (let depth = 0; agent && typeof agent.followup !== 'function' && agent.agent && typeof agent.agent === 'object' && depth < 3; depth += 1) {
        agent = agent.agent;
      }
      const sessionAliases = [];
      function collectAliases(source) {
        if (!source) return;
        if (typeof source === 'string') {
          addAlias(sessionAliases, source);
          return;
        }
        addAlias(sessionAliases, source.id);
        addAlias(sessionAliases, source.sessionId);
        if (typeof source.session === 'string') addAlias(sessionAliases, source.session);
        else if (source.session) {
          addAlias(sessionAliases, source.session.id);
          addAlias(sessionAliases, source.session.sessionId);
        }
      }
      collectAliases(rawAgent);
      collectAliases(agent);
      if (exec) {
        collectAliases(exec.sessionId);
        collectAliases(exec.session);
      }
      addAlias(sessionAliases, args.sessionId);
      let agentSessionId = null;
      if (agent) {
        if (agent.session && typeof agent.session === 'object' && typeof agent.session.id === 'string' && agent.session.id.length > 0) agentSessionId = agent.session.id;
        else if (typeof agent.id === 'string' && agent.id.length > 0) agentSessionId = agent.id;
        else if (typeof agent.session === 'string' && agent.session.length > 0) agentSessionId = agent.session;
      }
      if (!agentSessionId && exec) {
        if (typeof exec.sessionId === 'string' && exec.sessionId.length > 0) agentSessionId = exec.sessionId;
        else if (typeof exec.session === 'string' && exec.session.length > 0) agentSessionId = exec.session;
        else if (exec.session && typeof exec.session.id === 'string' && exec.session.id.length > 0) agentSessionId = exec.session.id;
      }
      if (!agent) {
        const registeredAgents = uniqueRegisteredAgents();
        if (registeredAgents.length === 1) {
          const onlyAgent = registeredAgents[0];
          const onlyAliases = agentAliases(onlyAgent);
          if (!agentSessionId || onlyAliases.includes(agentSessionId)) {
            agent = onlyAgent;
            for (const alias of onlyAliases) addAlias(sessionAliases, alias);
            if (!agentSessionId) {
              if (onlyAgent.session && typeof onlyAgent.session === 'object' && typeof onlyAgent.session.id === 'string' && onlyAgent.session.id.length > 0) agentSessionId = onlyAgent.session.id;
              else if (typeof onlyAgent.id === 'string' && onlyAgent.id.length > 0) agentSessionId = onlyAgent.id;
            }
          }
        }
      }
      let sessionId = typeof args.sessionId === 'string' && args.sessionId.length > 0 ? args.sessionId : agentSessionId;
      let inTurn = agent !== null || rawAgent !== null;
      if ((typeof sessionId !== 'string' || sessionId.length === 0) && openTurns.length > 0) {
        const activeTurn = openTurns[openTurns.length - 1];
        for (const id of activeTurn.ids) addAlias(sessionAliases, id);
        sessionId = activeTurn.ids.length > 0 ? activeTurn.ids[0] : ('turn-' + String(activeTurn.token));
        inTurn = true;
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('sessionId is required');
      if (agentSessionId && args.sessionId && args.sessionId !== agentSessionId) {
        return { accepted: false, reason: 'session_mismatch', requestId, sessionId: args.sessionId };
      }
      if (action === 'begin') {
        if (typeof args.prompt !== 'string' || args.prompt.length === 0) throw new Error('prompt is required');
        if (!isPlainObject(args.outputSchema)) throw new Error('outputSchema object is required');
        return service.begin({ requestId, sessionId, prompt: args.prompt, outputSchema: args.outputSchema, agent, sessionAliases });
      }
      if (action === 'submit') {
        if (typeof args.responseText !== 'string') throw new Error('responseText is required');
        return service.submit({ requestId, sessionId, responseText: args.responseText, agent, inTurn, sessionAliases });
      }
      if (action === 'status') return service.status({ requestId, sessionId });
      if (action === 'clear') return service.clear({ requestId, sessionId });
      throw new Error('unknown action');
    }
  });

  ctx.effect(() => () => {
    recordsBySession.clear();
    activeTurns.clear();
  });
}
