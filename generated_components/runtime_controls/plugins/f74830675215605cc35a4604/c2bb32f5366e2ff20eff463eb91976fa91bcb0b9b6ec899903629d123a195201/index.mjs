// LOCKED: false
export const name = 'sufficiency-retrieval-loop';
export const inject = ['tools'];

const TOOL_NAME = 'med_sufficiency_loop_round';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDocument(document) {
  return isObject(document) && typeof document.id === 'string' && document.id.length > 0;
}

function assertDocumentList(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  for (const document of value) {
    if (!isDocument(document)) throw new TypeError(`${label} documents require a non-empty string id`);
  }
}

function assertQueryList(value, label, allowEmpty = true) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  if (!allowEmpty && value.length === 0) throw new TypeError(`${label} must not be empty`);
  for (const query of value) {
    if (typeof query !== 'string' || query.length === 0) throw new TypeError(`${label} queries must be non-empty strings`);
  }
}

export function mergeEvidence(previousEvidence, retrieved) {
  assertDocumentList(previousEvidence, 'previousEvidence');
  assertDocumentList(retrieved, 'retrieved');
  const seen = new Set();
  const merged = [];
  for (const document of previousEvidence) {
    if (seen.has(document.id)) continue;
    seen.add(document.id);
    merged.push(document);
  }
  for (const document of retrieved) {
    if (seen.has(document.id)) continue;
    seen.add(document.id);
    merged.push(document);
  }
  return merged;
}

export function resolveLoopLimits(config, input) {
  const tmaxValue = input?.Tmax !== undefined ? input.Tmax : config?.Tmax;
  const mValue = input?.m !== undefined ? input.m : config?.m;
  const missing = [];
  if (tmaxValue === undefined || tmaxValue === null) missing.push('Tmax');
  if (mValue === undefined || mValue === null) missing.push('m');
  if (missing.length > 0) return { ok: false, reason: 'missing_config', missing };
  if (!Number.isInteger(tmaxValue) || tmaxValue < 1) return { ok: false, reason: 'invalid_config', field: 'Tmax' };
  if (!Number.isInteger(mValue) || mValue < 1) return { ok: false, reason: 'invalid_config', field: 'm' };
  return { ok: true, Tmax: tmaxValue, m: mValue };
}

export function evaluateRound(state, limits) {
  if (!isObject(state)) throw new TypeError('state must be an object');
  const { anchor, querySet, evidence, sufficiency, gap, nextQuerySet, t } = state;
  if (typeof anchor !== 'string' || anchor.length === 0) throw new TypeError('anchor must be a non-empty string');
  assertQueryList(querySet, 'querySet');
  assertQueryList(nextQuerySet, 'nextQuerySet');
  if (!Array.isArray(evidence)) throw new TypeError('evidence must be an array');
  if (sufficiency !== 0 && sufficiency !== 1) throw new TypeError('sufficiency must be 0 or 1');
  if (typeof gap !== 'string') throw new TypeError('gap must be a string');
  if (!Number.isInteger(t) || t < 1) throw new TypeError('t must be a positive integer');
  if (!isObject(limits)) throw new TypeError('limits must be an object');
  if (!Number.isInteger(limits.Tmax) || limits.Tmax < 1) throw new TypeError('limits.Tmax must be a positive integer');
  if (!Number.isInteger(limits.m) || limits.m < 1) throw new TypeError('limits.m must be a positive integer');
  const currentEvidence = mergeEvidence(evidence, []);
  if (sufficiency === 1) {
    return { ok: true, action: 'terminate', reason: 'sufficient', nextQuerySet: [], closedEvidence: currentEvidence, evidence: currentEvidence };
  }
  if (t >= limits.Tmax) {
    return { ok: true, action: 'terminate', reason: 'Tmax', nextQuerySet: [], closedEvidence: currentEvidence, evidence: currentEvidence };
  }
  if (nextQuerySet.length === 0) {
    return { ok: true, action: 'terminate', reason: 'stagnation', nextQuerySet: [], closedEvidence: currentEvidence, evidence: currentEvidence };
  }
  if (nextQuerySet.length !== limits.m) {
    return {
      ok: false,
      action: 'invalid',
      reason: 'nextQuerySet_count_mismatch',
      expected: limits.m,
      actual: nextQuerySet.length,
      evidence: currentEvidence
    };
  }
  return {
    ok: true,
    action: 'continue',
    reason: 'insufficient',
    nextQuerySet: nextQuerySet.slice(),
    closedEvidence: null,
    evidence: currentEvidence
  };
}

export function buildNextRoundPrompt({ anchor, nextRound, nextQuerySet } = {}) {
  if (typeof anchor !== 'string' || anchor.length === 0) throw new TypeError('anchor must be a non-empty string');
  if (!Number.isInteger(nextRound) || nextRound < 1) throw new TypeError('nextRound must be a positive integer');
  assertQueryList(nextQuerySet, 'nextQuerySet', false);
  const queryLines = nextQuerySet.map((query, index) => `${index + 1}. ${query}`).join('\n');
  return `[sufficiency-retrieval-loop] Round ${nextRound}\nQ′: ${anchor}\nQueries Qt:\n${queryLines}`;
}

export function apply(ctx, config = {}) {
  const managed = new Map();

  const loopKeysFor = (agent) => {
    const keys = [];
    if (agent?.id !== undefined && agent?.id !== null && agent.id !== '') keys.push(agent.id);
    const sessionId = agent?.session?.id;
    if (sessionId !== undefined && sessionId !== null && sessionId !== '' && sessionId !== agent?.id) {
      keys.push(sessionId);
    }
    return keys;
  };

  const ensureLoop = (agent) => {
    const keys = loopKeysFor(agent);
    if (keys.length === 0) return null;
    let loop = null;
    for (const key of keys) {
      const found = managed.get(key);
      if (found) {
        loop = found;
        break;
      }
    }
    if (!loop) {
      loop = { agent: null, pending: null, terminated: false, closedEvidence: null };
    }
    for (const key of keys) managed.set(key, loop);
    if (!loop.agent || (typeof loop.agent.followup !== 'function' && typeof agent?.followup === 'function')) {
      loop.agent = agent;
    }
    return loop;
  };

  const sendFollowup = (agent, prompt) => {
    agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: prompt }]
    });
  };

  const issuePending = (loop) => {
    const agent = loop?.agent;
    const pending = loop?.pending;
    if (!pending || !agent || typeof agent.followup !== 'function') return false;
    loop.pending = null;
    try {
      sendFollowup(agent, pending.prompt);
      loop.lastFollowup = { prompt: pending.prompt, sessionId: agent.session?.id ?? agent.id };
      return true;
    } catch (error) {
      loop.pending = pending;
      loop.lastFollowupError = error?.message ?? String(error);
      return false;
    }
  };

  const dispatchRound = (loop, prompt) => {
    loop.pending = { prompt };
    const issued = issuePending(loop);
    if (!issued) {
      queueMicrotask(() => {
        if (loop.pending) issuePending(loop);
      });
    }
    return issued;
  };

  ctx.tools.register({
    name: TOOL_NAME,
    description: '消费一轮充分性检索状态：按文档 id 确定性去重后判断终止或续轮；st=1、t>=Tmax 或 Qt+1 为空时终止并固定当前 Ct，否则将 Qt+1 作为下一回合消息入队到当前 agent。',
    parameters: {
      type: 'object',
      properties: {
        anchor: { type: 'string' },
        querySet: { type: 'array', items: { type: 'string' } },
        evidence: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
        },
        previousEvidence: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
        },
        retrieved: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
        },
        sufficiency: { type: 'integer', enum: [0, 1] },
        gap: { type: 'string' },
        nextQuerySet: { type: 'array', items: { type: 'string' } },
        t: { type: 'integer', minimum: 1 },
        Tmax: { type: 'integer', minimum: 1 },
        m: { type: 'integer', minimum: 1 }
      },
      required: ['anchor', 'querySet', 'sufficiency', 'gap', 'nextQuerySet', 't']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const agent = exec?.agent;
      if (!isObject(agent) || agent.id === undefined || agent.id === null) {
        return { ok: false, reason: 'agent_context_required' };
      }
      const loop = ensureLoop(agent);
      if (!loop) return { ok: false, reason: 'agent_context_required' };
      if (!isObject(args)) return { ok: false, reason: 'invalid_state', detail: 'arguments must be an object' };
      const lim = resolveLoopLimits(config, args);
      if (!lim.ok) return lim;
      if (!Number.isInteger(args.t) || args.t < 1) {
        return { ok: false, reason: 'invalid_state', detail: 't must be a positive integer' };
      }
      if (loop.terminated && args.t !== 1) {
        return { ok: false, reason: 'loop_already_terminated', closedEvidence: loop.closedEvidence };
      }

      const hasEvidence = args.evidence !== undefined;
      const hasPrevious = args.previousEvidence !== undefined;
      const hasRetrieved = args.retrieved !== undefined;
      let currentEvidence;
      try {
        if (hasEvidence) {
          if (hasPrevious || hasRetrieved) return { ok: false, reason: 'ambiguous_evidence_input' };
          currentEvidence = mergeEvidence(args.evidence, []);
        } else if (hasPrevious || hasRetrieved) {
          const previous = hasPrevious ? args.previousEvidence : (args.t === 1 ? [] : undefined);
          if (previous === undefined) return { ok: false, reason: 'missing_previousEvidence' };
          currentEvidence = mergeEvidence(previous, hasRetrieved ? args.retrieved : []);
        } else {
          return { ok: false, reason: 'evidence_required' };
        }
      } catch (error) {
        return { ok: false, reason: 'invalid_evidence', detail: error?.message ?? String(error) };
      }

      let decision;
      try {
        decision = evaluateRound({ ...args, evidence: currentEvidence }, { Tmax: lim.Tmax, m: lim.m });
      } catch (error) {
        return { ok: false, reason: 'invalid_state', detail: error?.message ?? String(error) };
      }
      if (!decision.ok) return decision;

      if (args.t === 1) {
        loop.terminated = false;
        loop.closedEvidence = null;
        loop.pending = null;
      }

      if (decision.action === 'terminate') {
        loop.pending = null;
        loop.terminated = true;
        loop.closedEvidence = decision.closedEvidence;
        return { ...decision, autoFollowupScheduled: false };
      }

      const prompt = buildNextRoundPrompt({
        anchor: args.anchor,
        nextRound: args.t + 1,
        nextQuerySet: decision.nextQuerySet
      });
      const issued = dispatchRound(loop, prompt);
      return { ...decision, nextRound: args.t + 1, autoFollowupScheduled: true, autoFollowupDispatched: issued };
    }
  });

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent ?? (typeof payload?.followup === 'function' ? payload : null);
    if (agent) ensureLoop(agent);
  }, { global: true });

  const onSessionEvent = (session, event) => {
    if (!event || event.type !== 'turn/end') return;
    const key = session?.id;
    if (key === undefined || key === null) return;
    let loop = managed.get(key);
    if (!loop) {
      for (const candidate of managed.values()) {
        if (candidate?.agent?.id === key || candidate?.agent?.session?.id === key) {
          loop = candidate;
          break;
        }
      }
    }
    if (!loop || !loop.pending) return;
    if (!issuePending(loop)) {
      queueMicrotask(() => {
        if (loop.pending) issuePending(loop);
      });
    }
  };
  ctx.on('session/event', onSessionEvent, { global: true });
  ctx.on('session/event', onSessionEvent);

  ctx.effect(() => () => {
    managed.clear();
  });
}