// LOCKED: false
export const name = 'tool-loop-terminate';
export const toolName = 'tool_loop_terminate';
export const inject = ['tools'];

const DEFAULT_MAX_AUTO_TURNS = 16;

export function createLoopState(init = {}) {
  return {
    query: typeof init.query === 'string' ? init.query : null,
    goal: typeof init.goal === 'string' ? init.goal : null,
    log: [],
    terminated: false,
    pendingContinue: false,
    autoTurns: 0
  };
}

function resolveLimit(value) {
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_AUTO_TURNS;
}

export function applyLoopStep(state, input = {}) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.log)) {
    throw new Error('loop state with a log array is required');
  }
  if (input.controlEnabled === false) {
    return { state, action: 'pass-through', changed: false, handoff: null, autoTurnAllowed: false };
  }
  if (input.observation === undefined) throw new Error('observation is required');
  if (input.sufficiency !== 'sufficient' && input.sufficiency !== 'insufficient') {
    throw new Error('invalid sufficiency value');
  }
  const limit = resolveLimit(input.maxAutoTurns);
  const log = state.log.concat([input.observation]);
  if (input.sufficiency === 'sufficient') {
    const next = { ...state, log, terminated: true, pendingContinue: false };
    const handoff = { query: next.query, goal: next.goal, findings: next.log.slice() };
    return { state: next, action: 'terminate', changed: true, handoff, autoTurnAllowed: false };
  }
  const next = { ...state, log, terminated: false, pendingContinue: true };
  return { state: next, action: 'continue', changed: true, handoff: null, autoTurnAllowed: state.autoTurns < limit };
}

export function applyTurnEnd(state, input = {}) {
  if (!state || typeof state !== 'object') throw new Error('loop state is required');
  if (input.controlEnabled === false) return { autoTurn: false, state, reason: 'control-disabled' };
  if (state.terminated || state.pendingContinue !== true) return { autoTurn: false, state, reason: 'no-decision' };
  const limit = resolveLimit(input.maxAutoTurns);
  if (!(state.autoTurns < limit)) {
    return { autoTurn: false, state: { ...state, pendingContinue: false }, reason: 'auto-turn-limit' };
  }
  return { autoTurn: true, state: { ...state, pendingContinue: false, autoTurns: state.autoTurns + 1 }, reason: null };
}

function sessionKeyOf(exec) {
  const agent = exec && exec.agent;
  if (!agent || typeof agent !== 'object') return null;
  if (agent.session && typeof agent.session.id === 'string') return agent.session.id;
  return typeof agent.id === 'string' ? agent.id : null;
}

function validateArgs(args) {
  if (!args || typeof args !== 'object') throw new Error('arguments object is required');
  if (typeof args.observation !== 'string') throw new Error('observation must be a string');
  if (args.sufficiency !== 'sufficient' && args.sufficiency !== 'insufficient') throw new Error('invalid sufficiency value');
  if (args.query !== undefined && typeof args.query !== 'string') throw new Error('query must be a string');
  if (args.goal !== undefined && typeof args.goal !== 'string') throw new Error('goal must be a string');
  if (args.reset !== undefined && typeof args.reset !== 'boolean') throw new Error('reset must be a boolean');
  if (args.nextRequest !== undefined) {
    const request = args.nextRequest;
    if (!request || typeof request !== 'object' || typeof request.name !== 'string' || request.name.length === 0) {
      throw new Error('nextRequest.name must be a non-empty string');
    }
    if (request.name === toolName) throw new Error('nextRequest.name must not be the controller tool');
  }
}

export function apply(ctx, config = {}) {
  if (config?.disabled === true) {
    return undefined;
  }
  const maxAutoTurns = resolveLimit(config?.maxAutoTurns);
  const states = new Map();
  const agents = new Map();

  ctx.on('agent/created', (payload = {}) => {
    const agent = payload.agent;
    if (agent && typeof agent.id === 'string') agents.set(agent.id, agent);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== 'turn/end') return;
    const key = typeof session.id === 'string' ? session.id : null;
    if (!key) return;
    const state = states.get(key);
    if (!state) return;
    const turn = applyTurnEnd(state, { controlEnabled: true, maxAutoTurns });
    if (!turn.autoTurn) {
      if (turn.state !== state) states.set(key, turn.state);
      return;
    }
    const agent = agents.get(key);
    if (!agent) {
      states.set(key, { ...state, pendingContinue: false });
      return;
    }
    states.set(key, turn.state);
    try {
      agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{
          type: 'text',
          text: 'The tool-loop reflection reported insufficient information. Continue the loop: choose the next tool call from the accumulated log, then report the new observation and sufficiency through ' + toolName + '.'
        }]
      });
    } catch {
      states.set(key, { ...state, pendingContinue: false });
    }
  }, { global: true });

  ctx.tools.register({
    name: toolName,
    description: 'Record one post-tool observation and caller-supplied sufficiency reflection for the synthetic reasoning log. Returns continue or terminate and hands off accumulated findings when terminated.',
    parameters: {
      type: 'object',
      properties: {
        observation: { type: 'string' },
        sufficiency: { type: 'string', enum: ['sufficient', 'insufficient'] },
        query: { type: 'string' },
        goal: { type: 'string' },
        reset: { type: 'boolean' },
        nextRequest: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            arguments: {}
          },
          required: ['name']
        }
      },
      required: ['observation', 'sufficiency']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      validateArgs(args);
      const key = sessionKeyOf(exec);
      if (key && exec && exec.agent) agents.set(key, exec.agent);
      let state = args.reset === true ? null : states.get(key);
      if (!state) {
        state = createLoopState({ query: args.query, goal: args.goal });
      } else if (args.query !== undefined || args.goal !== undefined) {
        state = {
          ...state,
          query: args.query !== undefined ? args.query : state.query,
          goal: args.goal !== undefined ? args.goal : state.goal
        };
      }
      const step = applyLoopStep(state, {
        observation: args.observation,
        sufficiency: args.sufficiency,
        controlEnabled: true,
        maxAutoTurns
      });
      if (step.action === 'terminate') {
        states.delete(key);
        if (key) agents.delete(key);
        return {
          action: 'terminate',
          log: step.state.log.slice(),
          logLength: step.state.log.length,
          autoTurnPending: false,
          toolCall: null,
          handoff: step.handoff
        };
      }
      let nextState = step.state;
      let toolCall = null;
      if (args.nextRequest !== undefined) {
        const callId = globalThis.crypto.randomUUID();
        if (!exec || !exec.signal) {
          toolCall = { id: callId, name: args.nextRequest.name, isError: true, error: { message: 'missing signal for next tool call' } };
        } else {
          const rawArgs = typeof args.nextRequest.arguments === 'string'
            ? args.nextRequest.arguments
            : JSON.stringify(args.nextRequest.arguments === undefined ? {} : args.nextRequest.arguments);
          try {
            const batchInput = {
              calls: [{ type: 'tool-call', id: callId, name: args.nextRequest.name, arguments: rawArgs }],
              signal: exec.signal
            };
            if (exec.agent) batchInput.agent = exec.agent;
            const batch = await ctx.tools.execute(batchInput);
            const hit = batch && Array.isArray(batch.results)
              ? batch.results.find((entry) => entry.callId === callId)
              : null;
            const item = hit && hit.result;
            if (!item) {
              toolCall = { id: callId, name: args.nextRequest.name, isError: true, error: { message: 'next tool call returned no result' } };
            } else if (item.isError) {
              toolCall = { id: callId, name: args.nextRequest.name, isError: true, error: item.error === undefined ? { message: 'next tool call failed' } : item.error };
            } else {
              const value = item.value === undefined ? null : item.value;
              toolCall = { id: callId, name: args.nextRequest.name, isError: false, value };
              nextState = { ...nextState, log: nextState.log.concat([value]) };
            }
          } catch (error) {
            toolCall = {
              id: callId,
              name: args.nextRequest.name,
              isError: true,
              error: { message: error && typeof error.message === 'string' ? error.message : 'next tool call failed' }
            };
          }
        }
      }
      states.set(key, nextState);
      return {
        action: 'continue',
        log: nextState.log.slice(),
        logLength: nextState.log.length,
        autoTurnPending: step.autoTurnAllowed,
        toolCall,
        handoff: null
      };
    }
  });

  ctx.effect(() => () => {
    states.clear();
    agents.clear();
  });
  return undefined;
}
