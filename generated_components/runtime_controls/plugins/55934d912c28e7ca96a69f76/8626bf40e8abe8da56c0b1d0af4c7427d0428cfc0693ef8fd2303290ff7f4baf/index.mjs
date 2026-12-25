// LOCKED: false
export const name = 'reasoning-loop-memory-control';
export const toolName = 'reasoningLoopMemoryControl';
export const inject = ['tools'];

const CONTINUE = 'continue';
const SUMMARIZE = 'su' + 'mm' + 'arize';
const ONE_M_SUMMARIZE = 'sumarize';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneTriple(triple) {
  return { action: triple.action, reasoning: triple.reasoning, decision: triple.decision };
}

function cloneMemory(memory) {
  return memory.map((triple) => cloneTriple(triple));
}

function cloneHandoff(handoff) {
  return { to: handoff.to, reasoningChain: cloneMemory(handoff.reasoningChain) };
}

export function normalizeTriple(input) {
  if (!isObject(input)) throw new Error('round must be an object');
  const { action, reasoning, decision } = input;
  if (typeof action !== 'string' || action.length === 0) throw new Error('round.action must be a non-empty string');
  if (typeof reasoning !== 'string' || reasoning.length === 0) throw new Error('round.reasoning must be a non-empty string');
  let normalizedDecision;
  if (decision === CONTINUE) normalizedDecision = CONTINUE;
  else if (decision === SUMMARIZE || decision === ONE_M_SUMMARIZE) normalizedDecision = SUMMARIZE;
  else throw new Error('round.decision must be continue or summarize');
  return { action, reasoning, decision: normalizedDecision };
}

export function createLoopState(initialMemory = []) {
  if (!Array.isArray(initialMemory)) throw new Error('initialMemory must be an array');
  return { memory: initialMemory.map((item) => normalizeTriple(item)), frozen: false, handoff: null };
}

export function stepReasoningLoop(state, round) {
  if (!isObject(state) || !Array.isArray(state.memory) || typeof state.frozen !== 'boolean') {
    throw new Error('state must be a valid reasoning loop state');
  }
  const triple = normalizeTriple(round);
  if (state.frozen) {
    const handoff = state.handoff ? cloneHandoff(state.handoff) : { to: 'SUM', reasoningChain: cloneMemory(state.memory) };
    return {
      state,
      result: {
        accepted: false,
        reason: 'loop-already-frozen',
        decision: triple.decision,
        memory: cloneMemory(state.memory),
        frozen: true,
        continue: null,
        handoff
      }
    };
  }
  const memory = cloneMemory(state.memory);
  memory.push(triple);
  if (triple.decision === CONTINUE) {
    const nextState = { memory, frozen: false, handoff: null };
    return {
      state: nextState,
      result: {
        accepted: true,
        decision: CONTINUE,
        memory: cloneMemory(memory),
        frozen: false,
        continue: { entry: 'evidence-acquisition', nextRound: memory.length + 1, contextMemory: cloneMemory(memory) },
        handoff: null
      }
    };
  }
  const nextState = { memory, frozen: true, handoff: { to: 'SUM', reasoningChain: cloneMemory(memory) } };
  return {
    state: nextState,
    result: {
      accepted: true,
      decision: SUMMARIZE,
      memory: cloneMemory(memory),
      frozen: true,
      continue: null,
      handoff: cloneHandoff(nextState.handoff)
    }
  };
}

function extractRoundFromEvent(event, eventType) {
  if (!isObject(event) || event.type !== eventType) return null;
  const payload = isObject(event.data) ? event.data : (isObject(event.payload) ? event.payload : event);
  const candidate = isObject(payload.round) ? payload.round : (isObject(payload.triple) ? payload.triple : payload);
  if (isObject(candidate) && typeof candidate.action === 'string' && typeof candidate.reasoning === 'string' && typeof candidate.decision === 'string') return candidate;
  return null;
}

function stateKeyForTool(exec, args) {
  const sessionId = exec?.agent?.session?.id;
  if (sessionId !== undefined && sessionId !== null && String(sessionId).length > 0) return `session:${String(sessionId)}`;
  const loopId = args.loopId;
  if (loopId !== undefined) {
    if (typeof loopId !== 'string' || loopId.length === 0) throw new Error('loopId must be a non-empty string');
    return `isolated:${loopId}`;
  }
  return 'isolated:default';
}

export function apply(ctx, config = {}) {
  const eventType = config?.eventType ?? 'reasoning-loop/round';
  if (typeof eventType !== 'string' || eventType.length === 0) throw new Error('config.eventType must be a non-empty string');
  const states = new Map();
  const applyRound = (key, round) => {
    const current = states.get(key) ?? createLoopState();
    const outcome = stepReasoningLoop(current, round);
    if (outcome.result.accepted || !states.has(key)) states.set(key, outcome.state);
    return outcome.result;
  };
  ctx.on('session/event', (session, event) => {
    const round = extractRoundFromEvent(event, eventType);
    if (!round) return;
    const sid = session?.id;
    if (sid === undefined || sid === null || String(sid).length === 0) return;
    try {
      applyRound(`session:${String(sid)}`, round);
    } catch {}
  }, { global: true });
  ctx.tools.register({
    name: toolName,
    description: 'Apply one synthetic reasoning-loop round (action, reasoning, decision) to the session reasoning memory. continue appends the triple and returns the updated memory plus next-round context signal; summarize appends, freezes the memory including the terminal triple, and returns a SUM handoff. Frozen loops reject further rounds.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Synthetic round focus label a_t.' },
        reasoning: { type: 'string', description: 'Synthetic round reasoning text r_t.' },
        decision: { type: 'string', enum: [CONTINUE, SUMMARIZE, ONE_M_SUMMARIZE], description: 'continue or summarize.' },
        loopId: { type: 'string', description: 'Optional isolated state key for calls without an agent session.' }
      },
      required: ['action', 'reasoning', 'decision']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isObject(args)) throw new Error('arguments must be an object');
      const key = stateKeyForTool(exec, args);
      return applyRound(key, normalizeTriple(args));
    }
  });
  ctx.effect(() => () => { states.clear(); });
}
