// LOCKED: false
export const name = 'gaze-based-responder-selection';
export const inject = ['agents'];
export const serviceName = 'gazeBasedResponderSelection';

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function failure(code, message) {
  return { ok: false, code, message };
}

function notTriggered(code, message) {
  return { triggered: false, code, message };
}

function normalizeCandidates(raw) {
  let items;
  if (Array.isArray(raw)) {
    if (raw.length !== 2) return failure('invalid-gaze-durations', 'two gaze durations are required');
    items = raw.map((item) => {
      if (!item || typeof item !== 'object') return null;
      const agentId = item.agentId ?? item.id ?? item.agent;
      const seconds = item.seconds ?? item.gazeSeconds ?? item.durationSeconds;
      return { agentId, seconds };
    });
  } else if (raw && typeof raw === 'object') {
    const ids = Object.keys(raw);
    if (ids.length !== 2) return failure('invalid-gaze-durations', 'two gaze durations are required');
    ids.sort();
    items = ids.map((agentId) => {
      const value = raw[agentId];
      const seconds = isNumber(value) ? value : (value && typeof value === 'object' ? (value.seconds ?? value.gazeSeconds ?? value.durationSeconds) : undefined);
      return { agentId, seconds };
    });
  } else {
    return failure('missing-gaze-durations', 'two gaze durations are required');
  }
  for (const item of items) {
    if (!item) return failure('invalid-gaze-candidate', 'each gaze candidate must be an object');
    if (typeof item.agentId !== 'string' || item.agentId.length === 0) {
      return failure('invalid-gaze-candidate', 'each gaze candidate needs a non-empty agentId');
    }
    if (!isNumber(item.seconds) || item.seconds < 0) {
      return failure('invalid-gaze-duration', 'each gaze duration must be a finite non-negative number of seconds');
    }
  }
  if (items[0].agentId === items[1].agentId) {
    return failure('duplicate-gaze-agent', 'two distinct candidate agents are required');
  }
  return { ok: true, value: items };
}

function drawRandom(random) {
  if (random === undefined || random === null) {
    return failure('missing-random-source', 'gaze difference is less than 1 second; host must supply event.data.random or config.randomSource');
  }
  let value = random;
  if (typeof random === 'function') {
    try {
      value = random();
    } catch (error) {
      return failure('random-source-failed', error?.message ?? 'host random source failed');
    }
  }
  if (!isNumber(value) || value < 0 || value >= 1) {
    return failure('invalid-random-source', 'host random source must yield a number in [0, 1)');
  }
  return { ok: true, value };
}

export function selectResponder(input = {}) {
  const normalized = normalizeCandidates(input?.candidates);
  if (!normalized.ok) return normalized;
  const first = normalized.value[0];
  const second = normalized.value[1];
  const difference = Math.abs(first.seconds - second.seconds);
  if (!isNumber(difference)) {
    return failure('invalid-gaze-duration', 'gaze duration difference is not a finite number');
  }
  const gazeLeaderId = first.seconds === second.seconds ? null : (first.seconds > second.seconds ? first.agentId : second.agentId);
  if (difference >= 1) {
    const selected = first.seconds > second.seconds ? first : second;
    return {
      ok: true,
      selectedAgentId: selected.agentId,
      mode: 'gaze-dominant',
      difference,
      gazeLeaderId,
      randomUsed: false,
    };
  }
  const drawn = drawRandom(input?.random);
  if (!drawn.ok) return drawn;
  const selected = drawn.value < 0.5 ? first : second;
  return {
    ok: true,
    selectedAgentId: selected.agentId,
    mode: 'random',
    difference,
    gazeLeaderId,
    randomUsed: true,
    randomValue: drawn.value,
  };
}

function readEventData(event) {
  const fromData = event?.data;
  if (fromData && typeof fromData === 'object') return fromData;
  const fromPayload = event?.payload;
  if (fromPayload && typeof fromPayload === 'object') return fromPayload;
  if (event && typeof event === 'object') return event;
  return null;
}

function extractGaze(data) {
  if (!data || typeof data !== 'object') {
    return failure('missing-gaze-state', 'turn event carries no gaze state');
  }
  const candidates = data.gazeDurations !== undefined ? data.gazeDurations : (data.gaze !== undefined ? data.gaze : data.candidates);
  if (candidates === undefined) {
    return failure('missing-gaze-durations', 'turn event carries no gazeDurations');
  }
  return { ok: true, candidates, random: data.random };
}

export function resolveTurnDecision(input = {}) {
  const enabled = input?.enabled ?? true;
  if (enabled !== true) return notTriggered('disabled', 'rule is disabled');
  const event = input?.event;
  if (!event || typeof event !== 'object') return notTriggered('not-turn-end', 'session event is missing');
  if (event.type !== 'turn/end') return notTriggered('not-turn-end', 'only turn/end is handled');
  const data = readEventData(event);
  const extracted = extractGaze(data);
  if (!extracted.ok) return notTriggered(extracted.code, extracted.message);
  const random = extracted.random !== undefined ? extracted.random : input?.randomSource;
  const selected = selectResponder({ candidates: extracted.candidates, random });
  if (!selected.ok) return notTriggered(selected.code, selected.message);
  const result = {
    triggered: true,
    selectedAgentId: selected.selectedAgentId,
    mode: selected.mode,
    difference: selected.difference,
    gazeLeaderId: selected.gazeLeaderId,
    randomUsed: selected.randomUsed,
  };
  if (selected.randomUsed) result.randomValue = selected.randomValue;
  return result;
}

function readUtterance(data) {
  if (!data || typeof data !== 'object') return null;
  const raw = data.utterance ?? data.utteranceText ?? data.userText ?? data.text;
  if (typeof raw === 'string' && raw.trim().length > 0) return raw;
  const message = data.message;
  if (typeof message === 'string' && message.trim().length > 0) return message;
  const content = data.content;
  if (Array.isArray(content)) {
    const pieces = [];
    for (const part of content) {
      if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
        pieces.push(part.text);
      }
    }
    const text = pieces.join('');
    if (text.trim().length > 0) return text;
  }
  return null;
}

export function apply(ctx, config = {}) {
  let enabled = config?.enabled ?? true;
  if (typeof enabled !== 'boolean') {
    throw new TypeError('config.enabled must be a boolean');
  }
  const randomSourceFromConfig = config?.randomSource;
  if (randomSourceFromConfig !== undefined && typeof randomSourceFromConfig !== 'function') {
    throw new TypeError('config.randomSource must be a function returning a number in [0, 1)');
  }
  const agentsById = new Map();
  const lastResults = new Map();

  function finish(sessionId, result) {
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      lastResults.set(sessionId, result);
    }
    return result;
  }

  async function release(disposable) {
    if (typeof disposable === 'function') {
      try {
        await disposable();
      } catch (error) {
        void error;
      }
    }
  }

  async function processTurn(sessionId, event, signal) {
    const decision = resolveTurnDecision({ enabled, event, randomSource: randomSourceFromConfig });
    if (!decision.triggered) {
      return finish(sessionId, { ...decision, scheduled: false });
    }
    const data = readEventData(event);
    const utterance = readUtterance(data);
    if (utterance === null) {
      return finish(sessionId, {
        ...decision,
        scheduled: false,
        code: 'missing-utterance',
        message: 'host must supply the user utterance on the turn for Agent.followup',
      });
    }
    const agentId = decision.selectedAgentId;
    let agent = agentsById.get(agentId) ?? null;
    let disposable = null;
    if (!agent && ctx.agents && typeof ctx.agents.resume === 'function') {
      try {
        const options = { sessionId: agentId };
        if (signal !== undefined) options.signal = signal;
        const resumed = await ctx.agents.resume(options);
        agent = resumed?.agent ?? null;
        disposable = resumed?.dispose ?? null;
      } catch (error) {
        return finish(sessionId, {
          ...decision,
          scheduled: false,
          code: 'agent-resume-failed',
          message: error?.message ?? 'selected agent could not be resumed',
        });
      }
    }
    if (!enabled) {
      await release(disposable);
      return finish(sessionId, {
        triggered: false,
        scheduled: false,
        code: 'disabled',
        message: 'rule was disabled before dispatch',
      });
    }
    if (!agent || typeof agent.followup !== 'function') {
      await release(disposable);
      return finish(sessionId, {
        ...decision,
        scheduled: false,
        code: 'agent-unavailable',
        message: 'selected agent is not registered and cannot be resumed',
      });
    }
    try {
      agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: utterance }],
      });
    } catch (error) {
      await release(disposable);
      return finish(sessionId, {
        ...decision,
        scheduled: false,
        code: 'followup-failed',
        message: error?.message ?? 'Agent.followup failed',
      });
    }
    await release(disposable);
    return finish(sessionId, { ...decision, scheduled: true, action: 'followup' });
  }

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent ?? payload;
    const id = agent?.id ?? agent?.sessionId ?? agent?.session?.id;
    if (typeof id === 'string' && id.length > 0 && typeof agent?.followup === 'function') {
      agentsById.set(id, agent);
    }
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'session/end' || event.type === 'session/close' || event.type === 'session/closed') {
      const id = session?.id;
      if (typeof id === 'string') {
        agentsById.delete(id);
        lastResults.delete(id);
      }
      return;
    }
    if (!enabled) return;
    if (event.type !== 'turn/end') return;
    const sessionId = typeof session?.id === 'string' ? session.id : null;
    void processTurn(sessionId, event, undefined).catch((error) => {
      finish(sessionId, {
        triggered: false,
        scheduled: false,
        code: 'internal-error',
        message: error?.message ?? 'unexpected internal error',
      });
    });
  }, { global: true });

  ctx.effect(() => () => {
    agentsById.clear();
    lastResults.clear();
  });

  ctx.provide(serviceName, {
    setEnabled(next) {
      if (typeof next !== 'boolean') throw new TypeError('enabled flag must be a boolean');
      enabled = next;
      return enabled;
    },
    isEnabled() {
      return enabled;
    },
    async applyGazeState(input = {}) {
      if (!input || typeof input !== 'object') throw new TypeError('input must be an object');
      const eventData = input.eventData;
      if (!eventData || typeof eventData !== 'object') throw new TypeError('input.eventData must be an object');
      const sessionId = typeof input.sessionId === 'string' && input.sessionId.length > 0 ? input.sessionId : null;
      return processTurn(sessionId, { type: 'turn/end', data: eventData }, input.signal);
    },
    getLastResult(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
      const result = lastResults.get(sessionId);
      return result ? { ...result } : null;
    },
  });
}
