// LOCKED: false
export const name = 'round-limit-consensus-control';
export const inject = ['tools'];

const EV = {
  next: 'round-limit-consensus-control/next-round',
  stop: 'round-limit-consensus-control/stop-consensus',
  final: 'round-limit-consensus-control/final',
  reflector: 'round-limit-consensus-control/reflector-request',
  error: 'round-limit-consensus-control/error'
};

function normalizeVotes(votes) {
  if (!Array.isArray(votes) || votes.length === 0) {
    throw new Error('votes must be a non-empty array');
  }
  const seen = new Set();
  const result = [];
  for (const vote of votes) {
    if (!vote || typeof vote !== 'object' || Array.isArray(vote)) {
      throw new Error('each vote must be an object');
    }
    if (typeof vote.optionId !== 'string' || vote.optionId.trim().length === 0) {
      throw new Error('vote.optionId must be a non-empty string');
    }
    if (seen.has(vote.optionId)) {
      throw new Error('duplicate optionId in votes');
    }
    seen.add(vote.optionId);
    if (!Number.isInteger(vote.count) || vote.count < 0) {
      throw new Error('vote.count must be a non-negative integer');
    }
    result.push({ optionId: vote.optionId, count: vote.count });
  }
  return result;
}

export function validateReport(input, maxRounds = 15) {
  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new Error('maxRounds must be a positive integer');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('report must be an object');
  }
  if (!Number.isInteger(input.round) || input.round < 1) {
    throw new Error('round must be a positive integer');
  }
  if (input.round > maxRounds) {
    throw new Error('round exceeds maxRounds');
  }
  if (typeof input.consesus !== 'boolean') {
    throw new Error('consesus must be a boolean');
  }
  return {
    round: input.round,
    consesus: input.consesus,
    votes: normalizeVotes(input.votes)
  };
}

export function decideRoundControl(input) {
  const maxRounds = input?.maxRounds ?? 15;
  const report = validateReport(input, maxRounds);
  if (report.consesus) {
    return { action: 'stop-consensus', round: report.round };
  }
  if (report.round < maxRounds) {
    return { action: 'next-round', round: report.round, nextRound: report.round + 1 };
  }
  let maxCount = 0;
  for (const vote of report.votes) {
    if (vote.count > maxCount) maxCount = vote.count;
  }
  if (maxCount === 0) {
    throw new Error('option tally has no positive votes');
  }
  const winners = report.votes.filter((vote) => vote.count === maxCount);
  if (winners.length === 1) {
    return {
      action: 'majority',
      round: report.round,
      optionId: winners[0].optionId,
      counts: report.votes
    };
  }
  return {
    action: 'reflector-request',
    round: report.round,
    tiedOptions: winners.map((vote) => vote.optionId),
    counts: report.votes
  };
}

function sessionIdFromAgent(agent) {
  if (!agent) return null;
  if (agent.session && typeof agent.session.id === 'string') return agent.session.id;
  if (typeof agent.id === 'string') return agent.id;
  return null;
}

function errorText(error) {
  return error && typeof error.message === 'string' ? error.message : String(error);
}

export function apply(ctx, config = {}) {
  const maxRounds = config?.maxRounds ?? 15;
  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new Error('round-limit-consensus-control: maxRounds must be a positive integer');
  }

  const states = new Map();
  const agentsBySession = new Map();

  ctx.tools.register({
    name: 'round-limit-consensus-control.report',
    description: 'Report one synthetic consultation round result for the current host session: consesus boolean and option vote counts. Round control evaluates it at turn/end.',
    parameters: {
      type: 'object',
      properties: {
        round: { type: 'integer', minimum: 1 },
        consesus: { type: 'boolean' },
        votes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              optionId: { type: 'string', minLength: 1 },
              count: { type: 'integer', minimum: 0 }
            },
            required: ['optionId', 'count']
          }
        }
      },
      required: ['round', 'consesus', 'votes']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const report = validateReport(args, maxRounds);
      const sessionId = sessionIdFromAgent(exec?.agent);
      if (!sessionId) {
        return { accepted: false, reason: 'session-required' };
      }
      let state = states.get(sessionId);
      if (!state) {
        state = { round: null, pending: false, report: null };
        states.set(sessionId, state);
      }
      if (state.round !== null && report.round !== state.round) {
        return { accepted: false, reason: 'round-conflict', expectedRound: state.round };
      }
      if (state.pending) {
        return { accepted: false, reason: 'report-pending', expectedRound: state.round };
      }
      state.round = report.round;
      state.report = report;
      state.pending = true;
      if (exec?.agent) {
        agentsBySession.set(sessionId, exec.agent);
      }
      return { accepted: true, sessionId, round: report.round };
    }
  });

  ctx.on('agent/created', ({ agent }) => {
    const sessionId = sessionIdFromAgent(agent);
    if (sessionId) {
      agentsBySession.set(sessionId, agent);
    }
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return;
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const agent = agentsBySession.get(sessionId);
    if (!agent) return;
    if (sessionIdFromAgent(agent) !== sessionId) return;
    const state = states.get(sessionId);
    if (!state || !state.pending || !state.report) return;

    const report = state.report;
    state.pending = false;
    state.report = null;

    let decision;
    try {
      decision = decideRoundControl({
        round: report.round,
        consesus: report.consesus,
        votes: report.votes,
        maxRounds
      });
    } catch (error) {
      ctx.emit(EV.error, { sessionId, round: report.round, message: errorText(error) });
      return;
    }

    if (decision.action === 'next-round') {
      const message = 'Round-limit control: no consensus in round ' + report.round + '. Continue with round ' + decision.nextRound + ' and report its result through round-limit-consensus-control.report before the round ends.';
      state.round = decision.nextRound;
      ctx.emit(EV.next, { sessionId, round: decision.nextRound });
      Promise.resolve().then(() => undefined).then(() => {
        try {
          agent.followup({
            id: globalThis.crypto.randomUUID(),
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: message }]
          });
        } catch (error) {
          ctx.emit(EV.error, { sessionId, round: report.round, message: errorText(error) });
        }
      });
      return;
    }

    if (decision.action === 'stop-consensus') {
      states.delete(sessionId);
      agentsBySession.delete(sessionId);
      ctx.emit(EV.stop, { sessionId, round: decision.round });
      return;
    }

    if (decision.action === 'majority') {
      states.delete(sessionId);
      agentsBySession.delete(sessionId);
      ctx.emit(EV.final, {
        sessionId,
        round: decision.round,
        optionId: decision.optionId,
        counts: decision.counts
      });
      return;
    }

    if (decision.action === 'reflector-request') {
      states.delete(sessionId);
      agentsBySession.delete(sessionId);
      ctx.emit(EV.reflector, {
        requestId: globalThis.crypto.randomUUID(),
        sessionId,
        round: decision.round,
        tiedOptions: decision.tiedOptions,
        counts: decision.counts
      });
    }
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
    agentsBySession.clear();
  });
}
