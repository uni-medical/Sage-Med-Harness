// LOCKED: false
export const name = 'simulation-validator-rerun-memory';
export const inject = ['tools', 'agents'];

const USER_ERROR = 'user error';
const NO_ERROR = 'no error';
const NL = String.fromCharCode(10);

function checkedErrors(errors) {
  if (!Array.isArray(errors)) {
    throw new Error('errors must be an array');
  }
  for (const entry of errors) {
    if (typeof entry !== 'string') {
      throw new Error('errors must contain only strings');
    }
  }
  return errors;
}

export function parseValidationResult(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (_err) {
      throw new Error('validationResult must be valid JSON');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('validationResult must be an object');
  }
  const verdict = value.verdict;
  if (verdict !== USER_ERROR && verdict !== NO_ERROR) {
    throw new Error('validationResult.verdict must be user error or no error');
  }
  const explanation = value.errorExplanation;
  if (verdict === USER_ERROR) {
    if (typeof explanation !== 'string' || explanation.trim().length === 0) {
      throw new Error('validationResult.errorExplanation is required for user error');
    }
    return { verdict, errorExplanation: explanation };
  }
  return { verdict, errorExplanation: typeof explanation === 'string' ? explanation : '' };
}

export function buildPreviousUserErrorsPrompt(errors) {
  checkedErrors(errors);
  if (errors.length === 0) {
    return '';
  }
  return ['Previous user mistakes:', ...errors.map((entry) => `- ${entry}`)].join(NL);
}

export function evaluateValidationResult(currentErrors, validationResult) {
  const prior = checkedErrors(currentErrors).slice();
  const parsed = parseValidationResult(validationResult);
  if (parsed.verdict === NO_ERROR) {
    return {
      invalid: false,
      rerunRequired: false,
      evaluationAllowed: true,
      updatedErrors: prior,
      promptContext: ''
    };
  }
  const updatedErrors = prior.concat([parsed.errorExplanation]);
  return {
    invalid: true,
    rerunRequired: true,
    evaluationAllowed: false,
    updatedErrors,
    promptContext: buildPreviousUserErrorsPrompt(updatedErrors)
  };
}

export async function apply(ctx, config = {}) {
  const states = new Map();
  const agents = new Map();
  const ownedDisposers = new Set();

  function stateFor(sessionId) {
    let state = states.get(sessionId);
    if (!state) {
      state = { errors: [], invalidCount: 0, turnEnds: 0 };
      states.set(sessionId, state);
    }
    return state;
  }

  function agentSessionId(agent) {
    if (!agent) return null;
    if (agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) {
      return agent.session.id;
    }
    if (typeof agent.id === 'string' && agent.id.length > 0) {
      return agent.id;
    }
    return null;
  }

  function noteAgent(agent) {
    const sid = agentSessionId(agent);
    if (sid) agents.set(sid, agent);
  }

  function resolveSessionId(args, exec) {
    if (args && typeof args.sessionId === 'string' && args.sessionId.trim().length > 0) {
      return args.sessionId;
    }
    return agentSessionId(exec?.agent);
  }

  function readErrors(sessionId) {
    const state = states.get(sessionId);
    return state ? state.errors.slice() : [];
  }

  function readPromptContext(sessionId) {
    return buildPreviousUserErrorsPrompt(readErrors(sessionId));
  }

  async function obtainAgent(sessionId, exec) {
    let agent = agents.get(sessionId);
    if (agent) return { agent, reason: null };
    const execAgent = exec?.agent;
    if (execAgent && agentSessionId(execAgent) === sessionId) {
      noteAgent(execAgent);
      return { agent: execAgent, reason: null };
    }
    try {
      const created = await ctx.agents.create({ sessionId });
      agent = created?.agent;
      if (!agent) {
        return { agent: null, reason: 'agent creation returned no agent' };
      }
      noteAgent(agent);
      if (typeof created?.dispose === 'function') {
        ownedDisposers.add(() => created.dispose());
      }
      return { agent, reason: null };
    } catch (err) {
      return { agent: null, reason: `agent unavailable: ${err?.message ?? String(err)}` };
    }
  }

  ctx.tools.register({
    name: 'simulation-validator-rerun-submit',
    description: 'Submit a validation result for a completed simulation trace. On user error, mark the trace invalid, append the explanation to session error memory, and trigger a rerun on the same session agent via followup. On no error, leave memory unchanged and allow rule evaluation.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Task session id. May be omitted when exec.agent identifies the session.'
        },
        trace: {
          type: 'string',
          description: 'Completed simulation dialogue trace reviewed by the validator.'
        },
        validationResult: {
          type: ['object', 'string'],
          description: 'Validator verdict object or serialized JSON with verdict and optional errorExplanation.',
          properties: {
            verdict: { type: 'string', enum: [USER_ERROR, NO_ERROR] },
            errorExplanation: { type: 'string' }
          },
          required: ['verdict']
        }
      },
      required: ['trace', 'validationResult']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args.trace !== 'string' || args.trace.trim().length === 0) {
        throw new Error('trace must be a non-empty string');
      }
      const sessionId = resolveSessionId(args, exec);
      if (!sessionId) {
        return {
          invalid: false,
          evaluationAllowed: false,
          rerunRequired: false,
          rerunTriggered: false,
          followupId: null,
          rerunReason: 'missing sessionId and no exec.agent session',
          updatedErrors: [],
          promptContext: '',
          rejected: true,
          reason: 'missing sessionId and no exec.agent session'
        };
      }
      const state = stateFor(sessionId);
      const result = evaluateValidationResult(state.errors, args.validationResult);
      state.errors = result.updatedErrors;
      if (result.invalid) state.invalidCount += 1;
      let rerunTriggered = false;
      let followupId = null;
      let rerunReason = null;
      if (result.rerunRequired) {
        const agentInfo = await obtainAgent(sessionId, exec);
        if (agentInfo.agent) {
          followupId = globalThis.crypto.randomUUID();
          try {
            agentInfo.agent.followup({
              id: followupId,
              role: 'user',
              source: { kind: 'user' },
              content: [{ type: 'text', text: 'Rerun the original task for this simulation.' }]
            });
            rerunTriggered = true;
          } catch (err) {
            followupId = null;
            rerunReason = `followup failed: ${err?.message ?? String(err)}`;
          }
        } else {
          rerunReason = agentInfo.reason;
        }
      }
      return {
        invalid: result.invalid,
        evaluationAllowed: result.evaluationAllowed,
        rerunRequired: result.rerunRequired,
        rerunTriggered,
        followupId,
        rerunReason,
        updatedErrors: state.errors.slice(),
        promptContext: result.promptContext,
        invalidCount: state.invalidCount,
        observedTurnEnds: state.turnEnds
      };
    }
  });

  ctx.tools.register({
    name: 'simulation-validator-rerun-ctx',
    description: 'Read accumulated previous user mistakes for a simulation session and the prompt fragments to inject into subsequent rerun verifier and reflection prompts.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Task session id. May be omitted when exec.agent identifies the session.'
        }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = resolveSessionId(args ?? {}, exec);
      if (!sessionId) {
        return {
          rejected: true,
          reason: 'missing sessionId and no exec.agent session',
          previousUserErrors: [],
          verifierPromptContext: '',
          reflectionPromptContext: '',
          rerunPromptContext: '',
          observedTurnEnds: 0
        };
      }
      const state = states.get(sessionId);
      const previousUserErrors = readErrors(sessionId);
      const promptContext = buildPreviousUserErrorsPrompt(previousUserErrors);
      return {
        previousUserErrors,
        verifierPromptContext: promptContext,
        reflectionPromptContext: promptContext,
        rerunPromptContext: promptContext,
        observedTurnEnds: state ? state.turnEnds : 0
      };
    }
  });

  const memoryService = {
    previousUserErrors: (sessionId) => readErrors(sessionId),
    promptContext: (sessionId) => readPromptContext(sessionId)
  };
  ctx.provide('simulationValidatorRerunMemory', memoryService);

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent ?? payload;
    noteAgent(agent);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string' || session.id.length === 0) return;
    if (!event || event.type !== 'turn/end') return;
    const state = states.get(session.id);
    if (state) state.turnEnds += 1;
  }, { global: true });

  ctx.effect(() => () => {
    for (const dispose of ownedDisposers) {
      try {
        dispose();
      } catch (_err) {}
    }
    ownedDisposers.clear();
    agents.clear();
    states.clear();
  });
}
