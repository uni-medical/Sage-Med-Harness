// LOCKED: false
export const name = 'critic-gate-revision-loop';
export const inject = ['tools'];

const OPERATIONS = new Set(['propose', 'decision', 'revise', 'requestExecution']);
const DEFAULT_SESSION = 'critic-gate-loop:default';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireString(object, field) {
  const value = object[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(field + ' must be a non-empty string');
  }
  return value;
}

function requireRevision(value) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error('revision must be a positive integer');
  }
  return value;
}

function normalizeEvent(input) {
  if (!isObject(input)) throw new Error('gate event must be an object');
  const operation = input.operation;
  if (!OPERATIONS.has(operation)) throw new Error('operation is invalid');
  const event = {
    operation,
    proposalId: requireString(input, 'proposalId'),
    iterationId: requireString(input, 'iterationId')
  };
  if (operation === 'propose') {
    if (!isObject(input.proposal)) throw new Error('proposal must be an object');
    event.proposal = input.proposal;
  } else if (operation === 'decision') {
    event.revision = requireRevision(input.revision);
    if (input.decision !== 'release' && input.decision !== 'reject') {
      throw new Error('decision must be release or reject');
    }
    event.decision = input.decision;
    if (input.decision === 'reject') {
      event.reason = requireString(input, 'reason');
    } else if (input.reason !== undefined) {
      if (typeof input.reason !== 'string') throw new Error('reason must be a string');
      event.reason = input.reason;
    }
  } else if (operation === 'revise') {
    event.revision = requireRevision(input.revision);
    if (!isObject(input.proposal)) throw new Error('proposal must be an object');
    event.proposal = input.proposal;
  } else if (input.revision !== undefined) {
    event.revision = requireRevision(input.revision);
  }
  return event;
}

function fail(code) {
  return { ok: false, code };
}

function proposalView(record) {
  return {
    proposalId: record.proposalId,
    iterationId: record.iterationId,
    revision: record.revision,
    proposal: record.proposal
  };
}

function blocked(code, proposalId, iterationId, revision, extra) {
  const result = {
    ok: true,
    allowed: false,
    outcome: 'blocked',
    code,
    proposalId,
    iterationId
  };
  if (revision !== undefined) result.revision = revision;
  return Object.assign(result, extra);
}

export function createGateState() {
  return { records: {} };
}

export function reduceGateEvent(state, rawEvent) {
  if (!isObject(state) || !isObject(state.records)) throw new Error('gate state is invalid');
  const event = normalizeEvent(rawEvent);
  const key = 'p:' + event.proposalId;
  const records = state.records;
  const record = records[key];

  if (event.operation === 'propose') {
    if (record) return { state, result: fail('PROPOSAL_EXISTS') };
    const next = {
      proposalId: event.proposalId,
      iterationId: event.iterationId,
      revision: 1,
      proposal: event.proposal,
      status: 'pending',
      reason: null,
      history: [{ type: 'proposed', revision: 1 }]
    };
    return {
      state: { records: { ...records, [key]: next } },
      result: {
        ok: true,
        outcome: 'pending-review',
        proposalId: event.proposalId,
        iterationId: event.iterationId,
        revision: 1
      }
    };
  }

  if (event.operation === 'requestExecution') {
    if (!record) {
      return {
        state,
        result: blocked('UNKNOWN_PROPOSAL', event.proposalId, event.iterationId, event.revision)
      };
    }
    if (event.iterationId !== record.iterationId) {
      return {
        state,
        result: blocked('ITERATION_MISMATCH', event.proposalId, event.iterationId, record.revision)
      };
    }
    if (event.revision !== undefined && event.revision !== record.revision) {
      return {
        state,
        result: blocked('REVISION_MISMATCH', event.proposalId, event.iterationId, record.revision)
      };
    }
    if (record.status === 'released') {
      return {
        state,
        result: {
          ok: true,
          allowed: true,
          outcome: 'released',
          proposalId: record.proposalId,
          iterationId: record.iterationId,
          revision: record.revision,
          releasedProposal: proposalView(record)
        }
      };
    }
    if (record.status === 'returned') {
      const view = proposalView(record);
      return {
        state,
        result: blocked('AWAITING_REVISION', record.proposalId, record.iterationId, record.revision, {
          revisionRequired: true,
          reason: record.reason,
          returnedProposal: { ...view, reason: record.reason }
        })
      };
    }
    return {
      state,
      result: blocked('AWAITING_REVIEW', record.proposalId, record.iterationId, record.revision, {
        revisionRequired: false
      })
    };
  }

  if (!record) return { state, result: fail('PROPOSAL_NOT_FOUND') };
  if (event.iterationId !== record.iterationId) {
    return { state, result: fail('ITERATION_MISMATCH') };
  }
  if (event.revision !== record.revision) {
    return { state, result: fail('REVISION_MISMATCH') };
  }

  if (event.operation === 'decision') {
    if (record.status !== 'pending') {
      return { state, result: fail('NOT_AWAITING_REVIEW') };
    }
    if (event.decision === 'reject') {
      const next = {
        ...record,
        status: 'returned',
        reason: event.reason,
        history: record.history.concat([
          { type: 'returned', revision: record.revision, reason: event.reason }
        ])
      };
      return {
        state: { records: { ...records, [key]: next } },
        result: {
          ok: true,
          outcome: 'returned',
          proposalId: next.proposalId,
          iterationId: next.iterationId,
          revision: next.revision,
          revisionRequired: true,
          returnedProposal: { ...proposalView(next), reason: event.reason }
        }
      };
    }
    const next = {
      ...record,
      status: 'released',
      reason: null,
      history: record.history.concat([
        { type: 'released', revision: record.revision }
      ])
    };
    return {
      state: { records: { ...records, [key]: next } },
      result: {
        ok: true,
        outcome: 'released',
        allowed: true,
        proposalId: next.proposalId,
        iterationId: next.iterationId,
        revision: next.revision,
        releasedProposal: proposalView(next)
      }
    };
  }

  if (record.status !== 'returned') {
    return { state, result: fail('NOT_RETURNED') };
  }
  const nextRevision = record.revision + 1;
  const next = {
    ...record,
    revision: nextRevision,
    proposal: event.proposal,
    status: 'pending',
    reason: null,
    history: record.history.concat([{ type: 'revised', revision: nextRevision }])
  };
  return {
    state: { records: { ...records, [key]: next } },
    result: {
      ok: true,
      outcome: 'pending-review',
      proposalId: next.proposalId,
      iterationId: next.iterationId,
      revision: nextRevision,
      returnedFrom: record.revision
    }
  };
}

export function extractGateEvent(event) {
  if (!isObject(event) || !isObject(event.data)) return null;
  if (isObject(event.data.criticGateLoop)) return event.data.criticGateLoop;
  return null;
}

function sessionKeyOf(session) {
  const id = session && session.id;
  return typeof id === 'string' && id.trim().length > 0
    ? 'session:' + id
    : DEFAULT_SESSION;
}

export function apply(ctx, config = {}) {
  if (config?.enabled === false) return;
  const states = new Map();

  function processGateEvent(sessionKey, input) {
    const current = states.get(sessionKey) ?? createGateState();
    const outcome = reduceGateEvent(current, input);
    states.set(sessionKey, outcome.state);
    ctx.emit('critic-gate-loop/event', { sessionKey, result: outcome.result });
    return outcome.result;
  }

  ctx.tools.register({
    name: 'critic-gate-loop',
    description: 'Quality-assurance gate loop for abstract planning proposals. Records Critic release or reject decisions, returns rejected proposals with a reason for same-iteration revision, and permits execution requests only after release.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['propose', 'decision', 'revise', 'requestExecution']
        },
        proposalId: { type: 'string' },
        iterationId: { type: 'string' },
        revision: { type: 'integer', minimum: 1 },
        proposal: { type: 'object' },
        decision: { type: 'string', enum: ['release', 'reject'] },
        reason: { type: 'string' }
      },
      required: ['operation', 'proposalId', 'iterationId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      return processGateEvent(sessionKeyOf(exec?.agent?.session), args);
    }
  });

  ctx.effect(() => {
    const off = ctx.on('session/event', (session, event) => {
      const input = extractGateEvent(event);
      if (!input) return;
      const sessionKey = sessionKeyOf(session);
      try {
        processGateEvent(sessionKey, input);
      } catch (error) {
        ctx.emit('critic-gate-loop/error', {
          sessionKey,
          message: String(error?.message ?? error)
        });
      }
    });
    return () => {
      if (typeof off === 'function') off();
      states.clear();
    };
  });
}
