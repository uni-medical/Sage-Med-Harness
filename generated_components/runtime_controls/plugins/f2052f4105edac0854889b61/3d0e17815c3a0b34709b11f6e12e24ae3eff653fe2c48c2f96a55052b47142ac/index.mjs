// LOCKED: false
export const name = 'march-iteration-stop-gate';
export const inject = ['tools'];

const NEXT_EVENT = 'march/iteration-stop-gate/next-round-request';
const END_EVENT = 'march/iteration-stop-gate/iteration-termination';

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

export function evaluateStopGate(state) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('evaluateStopGate expects an object');
  }
  const { round, maxRounds, stableConsensus } = state;
  if (!isNonNegativeInteger(round)) {
    throw new TypeError('round must be a non-negative integer');
  }
  if (!isNonNegativeInteger(maxRounds)) {
    throw new TypeError('maxRounds must be a non-negative integer');
  }
  if (typeof stableConsensus !== 'boolean') {
    throw new TypeError('stableConsensus must be a boolean');
  }
  const atMaxRounds = round >= maxRounds;
  if (stableConsensus && atMaxRounds) {
    return { action: 'terminate', reason: 'stable-consensus+max-rounds' };
  }
  if (stableConsensus) {
    return { action: 'terminate', reason: 'stable-consensus' };
  }
  if (atMaxRounds) {
    return { action: 'terminate', reason: 'max-rounds' };
  }
  return { action: 'continue', nextRound: round + 1 };
}

export function createRunState() {
  return {
    current: null,
    pending: null,
    nextRoundRequest: null,
    termination: null,
    terminated: false
  };
}

export function stageUpdate(run, runId, update, configMaxRounds) {
  if (!run || typeof run !== 'object') {
    return { accepted: false, reason: 'invalid-run' };
  }
  if (typeof runId !== 'string' || runId.length === 0) {
    return { accepted: false, reason: 'missing-run-id' };
  }
  if (run.terminated) {
    return { accepted: false, reason: 'iteration-terminated' };
  }
  if (run.pending) {
    return { accepted: false, reason: 'pending-not-consumed' };
  }
  if (!update || typeof update !== 'object') {
    return { accepted: false, reason: 'invalid-input' };
  }
  const { report, round, maxRounds, stableConsensus } = update;
  if (typeof report !== 'string') {
    return { accepted: false, reason: 'invalid-input' };
  }
  if (!isNonNegativeInteger(round)) {
    return { accepted: false, reason: 'invalid-input' };
  }
  if (typeof stableConsensus !== 'boolean') {
    return { accepted: false, reason: 'invalid-input' };
  }
  if (configMaxRounds !== undefined && !isNonNegativeInteger(configMaxRounds)) {
    return { accepted: false, reason: 'invalid-config-maxRounds' };
  }
  if (maxRounds !== undefined && !isNonNegativeInteger(maxRounds)) {
    return { accepted: false, reason: 'invalid-maxRounds' };
  }
  const existingMaxRounds = run.current ? run.current.maxRounds : undefined;
  let resolvedMaxRounds;
  if (configMaxRounds !== undefined) {
    if (maxRounds !== undefined && maxRounds !== configMaxRounds) {
      return { accepted: false, reason: 'maxRounds-conflict' };
    }
    resolvedMaxRounds = configMaxRounds;
  } else if (existingMaxRounds !== undefined) {
    if (maxRounds !== undefined && maxRounds !== existingMaxRounds) {
      return { accepted: false, reason: 'maxRounds-conflict' };
    }
    resolvedMaxRounds = existingMaxRounds;
  } else if (maxRounds !== undefined) {
    resolvedMaxRounds = maxRounds;
  } else {
    return { accepted: false, reason: 'missing-maxRounds' };
  }
  run.pending = {
    report,
    round,
    maxRounds: resolvedMaxRounds,
    stableConsensus
  };
  return {
    accepted: true,
    runId,
    round,
    maxRounds: resolvedMaxRounds,
    awaitTurnEnd: true
  };
}

export function evaluatePending(run, runId) {
  if (!run || !run.pending || run.terminated) {
    return { action: 'noop' };
  }
  const update = run.pending;
  run.pending = null;
  const { report, round, maxRounds, stableConsensus } = update;
  run.current = { report, round, maxRounds, stableConsensus };
  const decision = evaluateStopGate({ round, maxRounds, stableConsensus });
  if (decision.action === 'terminate') {
    run.terminated = true;
    run.nextRoundRequest = null;
    const termination = {
      type: 'iteration-termination',
      runId,
      round,
      maxRounds,
      stableConsensus,
      reason: decision.reason,
      report
    };
    run.termination = termination;
    return { action: 'terminate', termination };
  }
  const nextRoundRequest = {
    type: 'next-round-request',
    runId,
    round: round + 1,
    previousRound: round,
    maxRounds,
    report
  };
  run.nextRoundRequest = nextRoundRequest;
  run.termination = null;
  return { action: 'continue', nextRoundRequest };
}

export function apply(ctx, config = {}) {
  const configMaxRounds = config?.maxRounds;
  if (configMaxRounds !== undefined && !isNonNegativeInteger(configMaxRounds)) {
    throw new TypeError('config.maxRounds must be a non-negative integer');
  }
  const runs = new Map();

  function getOrCreateRun(runId) {
    let run = runs.get(runId);
    if (!run) {
      run = createRunState();
      runs.set(runId, run);
    }
    return run;
  }

  function submitUpdate(runId, update) {
    if (typeof runId !== 'string' || runId.length === 0) {
      return { accepted: false, reason: 'missing-run-id' };
    }
    const run = getOrCreateRun(runId);
    const result = stageUpdate(run, runId, update, configMaxRounds);
    if (!result.accepted && !run.current && !run.pending && !run.terminated) {
      runs.delete(runId);
    }
    return result;
  }

  function flushPending(runId) {
    if (typeof runId !== 'string' || runId.length === 0) {
      return { action: 'noop' };
    }
    const run = runs.get(runId);
    const result = evaluatePending(run, runId);
    if (result.action === 'continue') {
      ctx.emit(NEXT_EVENT, result.nextRoundRequest);
    } else if (result.action === 'terminate') {
      ctx.emit(END_EVENT, result.termination);
    }
    return result;
  }

  ctx.provide('marchIterationGate', {
    submitUpdate: (runId, update) => submitUpdate(runId, update),
    flushPending: (runId) => flushPending(runId),
    clearRun: (runId) => {
      runs.delete(runId);
    }
  });

  ctx.tools.register({
    name: 'march_iteration_gate_submit',
    description: '提交 Attending 每轮聚合后的抽象共识状态；门控在回合边界判定续轮或终止。',
    parameters: {
      type: 'object',
      properties: {
        report: { type: 'string' },
        round: { type: 'integer', minimum: 0 },
        maxRounds: { type: 'integer', minimum: 0 },
        stableConsensus: { type: 'boolean' },
        runId: { type: 'string' }
      },
      required: ['report', 'round', 'stableConsensus']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = exec?.agent?.session?.id;
      const requestedRunId = args?.runId;
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        if (typeof requestedRunId === 'string' && requestedRunId.length > 0 && requestedRunId !== sessionId) {
          return { accepted: false, reason: 'runId-must-match-session' };
        }
        return submitUpdate(sessionId, {
          report: args.report,
          round: args.round,
          maxRounds: args.maxRounds,
          stableConsensus: args.stableConsensus
        });
      }
      if (typeof requestedRunId !== 'string' || requestedRunId.length === 0) {
        return { accepted: false, reason: 'missing-run-id' };
      }
      return submitUpdate(requestedRunId, {
        report: args.report,
        round: args.round,
        maxRounds: args.maxRounds,
        stableConsensus: args.stableConsensus
      });
    }
  });

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') {
      return;
    }
    const runId = session?.id;
    if (typeof runId !== 'string' || runId.length === 0) {
      return;
    }
    const run = runs.get(runId);
    if (!run || !run.pending) {
      return;
    }
    flushPending(runId);
  }, { global: true });

  ctx.effect(() => () => {
    runs.clear();
  });
}