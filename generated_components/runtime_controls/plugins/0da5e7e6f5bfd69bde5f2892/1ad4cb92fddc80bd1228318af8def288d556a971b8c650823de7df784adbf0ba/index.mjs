// LOCKED: false
export const name = 'med-guard-call-ceiling';
export const inject = ['tools'];

const DEFAULT_CEILING = 48;
const DEFAULT_MAX_TURNS = 12;

/**
 * 共享原始调用计数与上限裁决的纯状态机。
 * @param {{ceiling?: number, maxTurns?: number}} [config]
 */
export function createCallCeilingState(config) {
  const ceiling = config?.ceiling ?? DEFAULT_CEILING;
  const maxTurns = config?.maxTurns ?? DEFAULT_MAX_TURNS;
  if (!Number.isInteger(ceiling) || ceiling < 1) throw new Error('med-guard-call-ceiling: ceiling must be a positive integer');
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error('med-guard-call-ceiling: maxTurns must be a positive integer');
  const runs = new Map();

  function getRun(sessionId) {
    const key = sessionId === undefined || sessionId === null ? '__shared__' : String(sessionId);
    let run = runs.get(key);
    if (!run) {
      run = { rawCalls: 0, turnsUsed: 0, closed: false, reason: null };
      runs.set(key, run);
    }
    return run;
  }

  /** 在发起下一次公开调用前裁决是否放行。 */
  function admit(sessionId) {
    const run = getRun(sessionId);
    if (run.closed) return { allowed: false, reason: run.reason, rawCalls: run.rawCalls, ceiling };
    if (run.turnsUsed >= maxTurns) {
      run.closed = true;
      run.reason = 'turn-budjet-exhausted';
      return { allowed: false, reason: run.reason, rawCalls: run.rawCalls, ceiling };
    }
    if (run.rawCalls >= ceiling) {
      run.closed = true;
      run.reason = 'raw-call-ceiling';
      return { allowed: false, reason: run.reason, rawCalls: run.rawCalls, ceiling };
    }
    return { allowed: true, reason: 'within-budjet', rawCalls: run.rawCalls, ceiling };
  }

  /** 一次公开调用完成后累加原始计数。 */
  function record(sessionId) {
    const run = getRun(sessionId);
    run.rawCalls += 1;
    if (run.rawCalls >= ceiling) {
      run.closed = true;
      run.reason = 'raw-call-ceiling';
    }
    return { allowed: !run.closed, reason: run.reason || 'within-budjet', rawCalls: run.rawCalls, ceiling };
  }

  /** 宿主回合开始，累计已用回合数。 */
  function beginTurn(sessionId) {
    const run = getRun(sessionId);
    if (run.closed) return { allowed: false, reason: run.reason, turnsUsed: run.turnsUsed, maxTurns };
    if (run.turnsUsed >= maxTurns) {
      run.closed = true;
      run.reason = 'turn-budjet-exhausted';
      return { allowed: false, reason: run.reason, turnsUsed: run.turnsUsed, maxTurns };
    }
    run.turnsUsed += 1;
    return { allowed: true, reason: 'within-turn-budjet', turnsUsed: run.turnsUsed, maxTurns };
  }

  function finish(sessionId, status) {
    const run = getRun(sessionId);
    if (status === 'failed' || status === 'budjet-failed') {
      run.closed = true;
      run.reason = run.reason || 'budjet-exhausted';
    } else if (status === 'done' || status === 'succeeded') {
      run.closed = true;
      run.reason = 'completed';
    }
    return count(sessionId);
  }

  function count(sessionId) {
    const run = getRun(sessionId);
    return { rawCalls: run.rawCalls, turnsUsed: run.turnsUsed, ceiling, maxTurns, closed: run.closed, reason: run.reason };
  }

  function reset(sessionId) {
    if (sessionId === undefined || sessionId === null) { runs.clear(); return { reset: true }; }
    runs.delete(String(sessionId));
    return { reset: true };
  }

  function listRuns() {
    const out = [];
    for (const id of runs.keys()) out.push({ sessionId: id, ...count(id) });
    return out;
  }

  return { admit, record, beginTurn, finish, count, reset, listRuns };
}

function resolveSessionId(args, exec) {
  if (exec?.agent?.session?.id) return exec.agent.session.id;
  if (args?.sessionId) return String(args.sessionId);
  return '__shared__';
}

export function apply(ctx, config = {}) {
  const state = createCallCeilingState(config);
  ctx.provide('medGuardCallCeiling', {
    admit: (sessionId) => state.admit(sessionId),
    record: (sessionId) => state.record(sessionId),
    beginTurn: (sessionId) => state.beginTurn(sessionId),
    finish: (sessionId, status) => state.finish(sessionId, status),
    count: (sessionId) => state.count(sessionId),
    reset: (sessionId) => state.reset(sessionId),
    listRuns: () => state.listRuns()
  });

  const dispose = ctx.tools.guard((exec) => {
    const sessionId = exec?.agent?.session?.id;
    if (!sessionId) return undefined;
    const verdict = state.admit(sessionId);
    if (!verdict.allowed) return 'med-guard-call-ceiling: ' + verdict.reason;
    state.record(sessionId);
    return undefined;
  });
  if (typeof dispose === 'function') ctx.effect(() => dispose);

  ctx.tools.register({
    name: 'med_guard_call_ceiling',
    description: 'MedGuard shared raw-call ceiling counter. action=admit checks whether the next auto call is allowed; action=record increments raw-call count; action=begin_turn advances host turn usage; action=count returns counters; action=finish closes the run with a status; action=reset clears a session.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['admit', 'record', 'begin_turn', 'count', 'finish', 'reset'] },
        sessionId: { type: 'string' },
        status: { type: 'string' }
      },
      required: ['action']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = resolveSessionId(args, exec);
      switch (args.action) {
        case 'admit': return state.admit(sid);
        case 'record': return state.record(sid);
        case 'begin_turn': return state.beginTurn(sid);
        case 'count': return state.count(sid);
        case 'finish': return state.finish(sid, args.status || 'failed');
        case 'reset': return state.reset(sid);
        default: throw new Error('med_guard_call_ceiling: unknown action ' + args.action);
      }
    }
  });

  return void 0;
}
