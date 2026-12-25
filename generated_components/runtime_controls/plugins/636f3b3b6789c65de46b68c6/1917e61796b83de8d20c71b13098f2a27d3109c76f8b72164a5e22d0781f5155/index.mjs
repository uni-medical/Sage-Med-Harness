// LOCKED: false
export const name = 'recycle-rejected-candidates';
export const inject = ['tools'];
export const TOOL_NAME = 'recycle-rejected-candidates';
export const DEFAULT_ROUNDS = 2;
export const VERDICT_EVENT_TYPE = 'recycle-rejected-candidates/verdict';
export const ROUNND_END_EVENT_TYPE = 'recycle-rejected-candidates/round-end';

function isNonemptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function isValidRounds(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

export function createState(runId, rounds = DEFAULT_ROUNDS) {
  if (!isNonemptyString(runId)) throw new Error('invalid run-id');
  if (!isValidRounds(rounds)) throw new Error('invalid rounds');
  return {
    runId,
    k: rounds,
    round: 1,
    closed: false,
    accepted: {},
    excluded: {},
    roundRejected: [],
    recycleRecord: [],
    pendingRecycle: []
  };
}

export function validateVerdict(verdict) {
  if (!isPlainObject(verdict)) throw new Error('verdict must be an object');
  if (!isNonemptyString(verdict.code)) throw new Error('verdict.code must be a non-empty string');
  if (!isNonemptyString(verdict.rationale)) throw new Error('verdict.rationale must be a non-empty string');
  if (!isNonemptyString(verdict.conclusion)) throw new Error('verdict.conclusion must be a non-empty string');
  if (typeof verdict.accepted !== 'boolean') throw new Error('verdict.accepted must be a boolean');
  return {
    code: verdict.code,
    rationale: verdict.rationale,
    conclusion: verdict.conclusion,
    accepted: verdict.accepted
  };
}

function recordRecycleResult(state, code, accepted, conclusion, round) {
  const record = state.recycleRecord.find(entry => entry.targetRound === round && entry.requests.some(request => request.code === code));
  if (record) {
    const existing = record.results.find(entry => entry.code === code);
    if (existing) {
      existing.accepted = accepted;
      existing.conclusion = conclusion;
    } else {
      record.results.push({ code, accepted, conclusion });
    }
  }
  for (const pending of state.pendingRecycle) {
    if (pending.code === code && pending.targetRound === round && pending.status === 'requested') {
      pending.status = 'returned';
    }
  }
}

export function applyVerdict(state, verdict) {
  if (!isPlainObject(state)) throw new Error('invalid state');
  const item = validateVerdict(verdict);
  const code = item.code;
  if (item.accepted) {
    state.accepted[code] = {
      code,
      si: item.conclusion,
      xi: item.rationale,
      round: state.round
    };
    if (hasOwn(state.excluded, code)) delete state.excluded[code];
    state.roundRejected = state.roundRejected.filter(entry => entry.code !== code);
    recordRecycleResult(state, code, true, item.conclusion, state.round);
  } else {
    state.excluded[code] = {
      code,
      xi: item.rationale,
      error: item.conclusion,
      round: state.round
    };
    const existing = state.roundRejected.find(entry => entry.code === code);
    if (existing) {
      existing.xi = item.rationale;
      existing.error = item.conclusion;
    } else {
      state.roundRejected.push({ code, xi: item.rationale, error: item.conclusion });
    }
    recordRecycleResult(state, code, false, item.conclusion, state.round);
  }
  return state;
}

export function applyVerdicts(state, verdicts) {
  if (!isPlainObject(state)) throw new Error('invalid state');
  if (!Array.isArray(verdicts)) throw new Error('verdicts must be an array');
  const normalized = verdicts.map(item => validateVerdict(item));
  for (const item of normalized) applyVerdict(state, item);
  return state;
}

export function closeRound(state) {
  if (!isPlainObject(state)) throw new Error('invalid state');
  if (state.closed) {
    return {
      recycled: false,
      requests: [],
      sourceRound: state.round,
      targetRound: state.round,
      reason: 'round-closed'
    };
  }
  const sourceRound = state.round;
  const rejected = state.roundRejected.map(entry => ({ code: entry.code, description: entry.error }));
  if (sourceRound < state.k && rejected.length > 0) {
    const targetRound = sourceRound + 1;
    const requests = rejected.map(entry => ({ code: entry.code, description: entry.description }));
    state.recycleRecord.push({
      sourceRound,
      targetRound,
      requests: requests.map(entry => ({ code: entry.code, description: entry.description })),
      results: []
    });
    state.pendingRecycle = requests.map(entry => ({
      code: entry.code,
      description: entry.description,
      sourceRound,
      targetRound,
      status: 'requested'
    }));
    state.round = targetRound;
    state.roundRejected = [];
    state.closed = false;
    return {
      recycled: true,
      requests,
      sourceRound,
      targetRound,
      reason: 'recycle-requested'
    };
  }
  state.closed = true;
  return {
    recycled: false,
    requests: [],
    sourceRound,
    targetRound: sourceRound,
    reason: sourceRound >= state.k ? 'max-rounds-reached' : 'no-rejected-candidates'
  };
}

export function buildResult(state) {
  if (!isPlainObject(state)) throw new Error('invalid state');
  const codes = Object.keys(state.accepted).sort();
  const finalSi = {};
  for (const code of codes) finalSi[code] = state.accepted[code].si;
  const finalExplanation = codes.map(code => `${code}: ${finalSi[code]}`).join('\n');
  const excluded = Object.keys(state.excluded).sort().map(code => {
    const entry = state.excluded[code];
    return {
      code: entry.code,
      xi: entry.xi,
      error: entry.error,
      round: entry.round
    };
  });
  const pendingRecycle = state.pendingRecycle.map(entry => ({
    code: entry.code,
    description: entry.description,
    sourceRound: entry.sourceRound,
    targetRound: entry.targetRound,
    status: entry.status
  }));
  const recycleRecord = state.recycleRecord.map(record => ({
    sourceRound: record.sourceRound,
    targetRound: record.targetRound,
    requests: record.requests.map(entry => ({ code: entry.code, description: entry.description })),
    results: record.results.map(entry => ({ code: entry.code, accepted: entry.accepted, conclusion: entry.conclusion }))
  }));
  return {
    ok: true,
    runId: state.runId,
    round: state.round,
    maxRounds: state.k,
    closed: state.closed,
    finalCodeSet: codes,
    finalExplanation,
    finalSi,
    excluded,
    pendingRecycle,
    recycleRecord
  };
}

export function parseSessionEvent(event) {
  if (!isPlainObject(event)) return null;
  const data = isPlainObject(event.data) ? event.data : (isPlainObject(event.payload) ? event.payload : event);
  if (event.type === VERDICT_EVENT_TYPE) {
    if (!isNonemptyString(data.runId)) return null;
    const verifications = Array.isArray(data.verdicts)
      ? data.verdicts
      : (Array.isArray(data.verifications) ? data.verifications : (isPlainObject(data.verdict) ? [data.verdict] : null));
    if (!verifications) return null;
    const configRounds = isPlainObject(data.runConfig) ? data.runConfig.rounds : undefined;
    return {
      kind: 'verdict',
      runId: data.runId,
      rounds: data.rounds !== undefined ? data.rounds : configRounds,
      verifications,
      closeRound: data.closeRound === true
    };
  }
  if (event.type === ROUNND_END_EVENT_TYPE) {
    if (!isNonemptyString(data.runId)) return null;
    return { kind: 'close-round', runId: data.runId };
  }
  return null;
}

export function apply(ctx, config = {}) {
  const defaultRounds = isValidRounds(config?.rounds) ? config.rounds : DEFAULT_ROUNDS;
  const statesBySession = new Map();

  const bucketFor = (sessionId) => {
    let bucket = statesBySession.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      statesBySession.set(sessionId, bucket);
    }
    return bucket;
  };

  const sessionKeyOfExec = (exec) => {
    const sessionId = exec?.agent?.session?.id;
    return isNonemptyString(sessionId) ? sessionId : '__bare__';
  };

  const getState = (sessionId, runId) => {
    const bucket = statesBySession.get(sessionId);
    return bucket ? bucket.get(runId) : undefined;
  };

  ctx.on('session/event', (session, event) => {
    const eventInfo = parseSessionEvent(event);
    if (!eventInfo) return;
    const sessionId = session?.id;
    if (!isNonemptyString(sessionId)) return;
    if (eventInfo.kind === 'close-round') {
      const state = getState(sessionId, eventInfo.runId);
      if (state) closeRound(state);
      return;
    }
    let state = getState(sessionId, eventInfo.runId);
    if (!state) {
      const rounds = eventInfo.rounds === undefined ? defaultRounds : eventInfo.rounds;
      if (!isValidRounds(rounds)) return;
      state = createState(eventInfo.runId, rounds);
      bucketFor(sessionId).set(eventInfo.runId, state);
    }
    try {
      applyVerdicts(state, eventInfo.verifications);
    } catch (error) {
      return;
    }
    if (eventInfo.closeRound) closeRound(state);
  }, { global: true });

  ctx.effect(() => () => {
    statesBySession.clear();
  });

  const tool = {
    name: TOOL_NAME,
    description: 'Maintain abstract candidate verification state, recycle rejected candidates up to configured K rounds, and return final code set, final explanations and recycle record.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['init', 'verdict', 'closeRound', 'status', 'clear'] },
        runId: { type: 'string' },
        rounds: { type: 'integer', minimum: 1 },
        runConfig: {
          type: 'object',
          properties: {
            rounds: { type: 'integer', minimum: 1 }
          }
        },
        closeRound: { type: 'boolean' },
        verdicts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              rational: { type: 'string' },
              rationale: { type: 'string' },
              conclusion: { type: 'string' },
              accepted: { type: 'boolean' }
            },
            required: ['code', 'rationale', 'conclusion', 'accepted']
          }
        }
      },
      required: ['action', 'runId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = sessionKeyOfExec(exec);
      const runId = args.runId;
      if (!isNonemptyString(runId)) return { ok: false, reason: 'invalid-run-id' };
      if (args.action === 'init') {
        const configRounds = isPlainObject(args.runConfig) ? args.runConfig.rounds : undefined;
        const rounds = args.rounds !== undefined ? args.rounds : (configRounds !== undefined ? configRounds : defaultRounds);
        if (!isValidRounds(rounds)) return { ok: false, reason: 'invalid-rounds', runId };
        const state = createState(runId, rounds);
        bucketFor(sessionId).set(runId, state);
        return buildResult(state);
      }
      if (args.action === 'clear') {
        const bucket = statesBySession.get(sessionId);
        let cleared = false;
        if (bucket && bucket.has(runId)) {
          bucket.delete(runId);
          cleared = true;
          if (bucket.size === 0) statesBySession.delete(sessionId);
        }
        return { ok: true, runId, cleared };
      }
      const state = getState(sessionId, runId);
      if (!state) return { ok: false, reason: 'unknown-run', runId };
      if (args.action === 'status') return buildResult(state);
      if (args.action === 'verdict') {
        if (!Array.isArray(args.verdicts)) return { ok: false, reason: 'verdicts-must-be-array', runId };
        try {
          applyVerdicts(state, args.verdicts);
        } catch (error) {
          return { ok: false, reason: 'invalid-verdict', message: error instanceof Error ? error.message : 'invalid' };
        }
        if (args.closeRound === true) closeRound(state);
        return buildResult(state);
      }
      if (args.action === 'closeRound') {
        const closeResult = closeRound(state);
        return { ...buildResult(state), closeResult };
      }
      return { ok: false, reason: 'unknown-action', runId };
    }
  };
  ctx.tools.register(tool);
}
