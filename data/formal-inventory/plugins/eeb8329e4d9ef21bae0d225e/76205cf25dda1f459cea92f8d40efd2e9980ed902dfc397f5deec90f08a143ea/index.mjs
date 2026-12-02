// LOCKED: false
// LOCKED: false
const NAME = 'perturbo-loop';
const PREFIX = 'perturbo';
const SERVICE_KEY = 'perturbo:loop';
const SECTION_NAME = 'perturbo:loop-state';
const TOOL_NAME = 'perturbo_loop_step';
const DEFAULT_MAX_STEPS = 20;
const FINISH_ACTION = 'finish';
const SECTION_GUIDANCE =
  `Drive the live round with the ${TOOL_NAME} tool: exactly one action per step, then record its result. ` +
  `The round ends at the step limit or when the ${FINISH_ACTION} action is recorded. ` +
  `The available-actions line renders action ids relative to the round phenotype when they share that prefix; ` +
  `recorded actions show the exact ids, and the tool accepts either the exact id or its relative form.`;

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function normalizeActionPool(actionPool) {
  if (!Array.isArray(actionPool) || actionPool.length === 0) {
    throw new TypeError('actionPool must be a non-empty array');
  }
  const seen = new Set();
  const normalized = [];
  for (const raw of actionPool) {
    const entry = typeof raw === 'string' ? { name: raw, description: '' } : raw;
    if (entry === null || typeof entry !== 'object') {
      throw new TypeError('actionPool entries must be strings or objects');
    }
    assertNonEmptyString(entry.name, 'action name');
    if (seen.has(entry.name)) {
      throw new TypeError(`duplicate action name: ${entry.name}`);
    }
    seen.add(entry.name);
    normalized.push({
      name: entry.name,
      description: typeof entry.description === 'string' ? entry.description : '',
    });
  }
  if (!seen.has(FINISH_ACTION)) {
    normalized.push({ name: FINISH_ACTION, description: 'Terminate the current round and return the final prediction set.' });
  }
  return normalized;
}

function createLoopState(options = {}) {
  const { phenotype, actionPool, maxSteps = DEFAULT_MAX_STEPS, round = 0 } = options;
  assertNonEmptyString(phenotype, 'phenotype');
  assertPositiveInt(maxSteps, 'maxSteps');
  if (!Number.isInteger(round) || round < 0) {
    throw new TypeError('round must be a non-negative integer');
  }
  const pool = normalizeActionPool(actionPool);
  return {
    phenotype,
    round,
    maxSteps,
    stepIndex: 0,
    actionPool: pool,
    memory: [],
    finished: false,
    finishReason: null,
    finalPrediction: null,
  };
}

function assertState(state) {
  if (state === null || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  if (!Array.isArray(state.memory) || !Array.isArray(state.actionPool)) {
    throw new TypeError('state is not a loop state');
  }
}

function findAction(state, actionName) {
  return state.actionPool.find((a) => a.name === actionName) || null;
}

function selectAction(state, actionName) {
  assertState(state);
  if (state.finished) {
    throw new Error('loop already finished');
  }
  if (state.stepIndex >= state.maxSteps) {
    throw new Error('step budget exhausted');
  }
  assertNonEmptyString(actionName, 'actionName');
  const action = findAction(state, actionName);
  if (action === null) {
    throw new Error(`unknown action: ${actionName}`);
  }
  return { stepIndex: state.stepIndex, action: { ...action } };
}

function recordResult(state, actionName, result) {
  assertState(state);
  if (state.finished) {
    throw new Error('loop already finished');
  }
  if (state.stepIndex >= state.maxSteps) {
    throw new Error('step budget exhausted');
  }
  assertNonEmptyString(actionName, 'actionName');
  if (findAction(state, actionName) === null) {
    throw new Error(`unknown action: ${actionName}`);
  }
  const entry = {
    stepIndex: state.stepIndex,
    action: actionName,
    result: result === undefined ? null : result,
  };
  state.memory.push(entry);
  state.stepIndex += 1;
  if (actionName === FINISH_ACTION) {
    state.finished = true;
    state.finishReason = 'finish-action';
    state.finalPrediction = result === undefined ? null : result;
  } else if (state.stepIndex >= state.maxSteps) {
    state.finished = true;
    state.finishReason = 'step-limit';
  }
  return entry;
}

function isFinished(state) {
  assertState(state);
  return state.finished === true;
}

function summarizeMemory(state, limit = 5) {
  assertState(state);
  if (!Number.isInteger(limit) || limit < 0) {
    throw new TypeError('limit must be a non-negative integer');
  }
  const total = state.memory.length;
  const tail = limit === 0 ? [] : state.memory.slice(Math.max(0, total - limit));
  return {
    total,
    remainingSteps: Math.max(0, state.maxSteps - state.stepIndex),
    recent: tail.map((e) => ({ stepIndex: e.stepIndex, action: e.action })),
  };
}

function relativeActionName(phenotype, actionName) {
  if (typeof phenotype !== 'string' || phenotype === '') return actionName;
  if (!actionName.startsWith(phenotype)) return actionName;
  const rest = actionName.slice(phenotype.length);
  return rest === '' ? actionName : rest;
}

function renderLoopContext(state) {
  assertState(state);
  const summary = summarizeMemory(state, 5);
  const actions = state.actionPool.map((a) => relativeActionName(state.phenotype, a.name)).join(', ');
  const lines = [
    `Round: ${state.round}`,
    `Step: ${state.stepIndex}/${state.maxSteps}`,
    `Remaining steps: ${summary.remainingSteps}`,
    `Recorded action-result pairs: ${summary.total}`,
    `Available actions: ${actions}`,
  ];
  if (summary.recent.length > 0) {
    lines.push('Recent actions:');
    for (const r of summary.recent) {
      lines.push(`- step ${r.stepIndex}: ${r.action}`);
    }
  }
  if (state.finished) {
    lines.push(`Loop finished (${state.finishReason}).`);
  }
  const body = lines.join('\n');
  // Recorded action ids already carry the phenotype token, so the header is only
  // added when nothing else in the block names the phenotype: the rendered live
  // state must mention each round exactly once per prompt.
  if (!body.includes(state.phenotype)) {
    lines.unshift(`Phenotype: ${state.phenotype}`);
  }
  return lines.join('\n');
}

function resolveActionName(state, requested) {
  assertState(state);
  if (findAction(state, requested) !== null) return requested;
  const prefixed = `${state.phenotype}${requested}`;
  if (findAction(state, prefixed) !== null) return prefixed;
  const hyphenated = `${state.phenotype}-${requested}`;
  if (findAction(state, hyphenated) !== null) return hyphenated;
  return requested;
}

function createLoopService(defaults = {}) {
  const defaultMaxSteps = defaults.maxSteps === undefined ? DEFAULT_MAX_STEPS : defaults.maxSteps;
  assertPositiveInt(defaultMaxSteps, 'default maxSteps');
  const active = new Map();
  const order = [];

  function current() {
    // The most recently started unfinished round is the live round; once every
    // remembered round finished, the most recently started round stays visible.
    for (let i = order.length - 1; i >= 0; i -= 1) {
      const state = active.get(order[i]);
      if (state !== undefined && state.finished !== true) return state;
    }
    for (let i = order.length - 1; i >= 0; i -= 1) {
      const state = active.get(order[i]);
      if (state !== undefined) return state;
    }
    return null;
  }

  return {
    start(options = {}) {
      const state = createLoopState({ maxSteps: defaultMaxSteps, ...options });
      active.set(state.round, state);
      const existing = order.indexOf(state.round);
      if (existing !== -1) order.splice(existing, 1);
      order.push(state.round);
      return state;
    },
    get(round) {
      return active.get(round) || null;
    },
    current,
    list() {
      const state = current();
      return state === null ? [] : [state];
    },
    select(state, actionName) {
      return selectAction(state, actionName);
    },
    record(state, actionName, result) {
      return recordResult(state, actionName, result);
    },
    finished(state) {
      return isFinished(state);
    },
    summarize(state, limit) {
      return summarizeMemory(state, limit);
    },
    render(state) {
      return renderLoopContext(state);
    },
    clear(round) {
      const removed = active.delete(round);
      const index = order.indexOf(round);
      if (index !== -1) order.splice(index, 1);
      return removed;
    },
  };
}

function createLoopStepTool(service) {
  return {
    name: TOOL_NAME,
    description:
      `Execute exactly one step of the current PerTurboAgent bounded action round. ` +
      `Choose one action from the live round action pool, record the action-result pair in the round action memory, and return the updated loop state. ` +
      `Record the ${FINISH_ACTION} action to terminate the round and return the final prediction set; calls after termination or after the step budget is exhausted are rejected.`,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: `Exact name of one action from the live round pool, or the phenotype-relative form shown by the round state; ${FINISH_ACTION} terminates the round.`,
        },
        result: {
          description: 'Lossless JSON result produced by the chosen action (for finish: the final prediction set).',
        },
        round: {
          type: 'integer',
          minimum: 0,
          description: 'Optional round number; defaults to the live round.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          round: { type: 'integer' },
          phenotype: { type: 'string' },
          action: { type: 'string' },
          stepIndex: { type: 'integer' },
          maxSteps: { type: 'integer' },
          remainingSteps: { type: 'integer' },
          memoryCount: { type: 'integer' },
          finished: { type: 'boolean' },
          finishReason: { description: 'Finish reason, or null while the round continues.' },
          finalPrediction: { description: 'Final prediction set, or null while the round continues.' },
          context: { type: 'string' },
        },
        required: [
          'round',
          'phenotype',
          'action',
          'stepIndex',
          'maxSteps',
          'remainingSteps',
          'memoryCount',
          'finished',
          'finishReason',
          'finalPrediction',
          'context',
        ],
        additionalProperties: false,
      },
      render(args, value) {
        return [{ type: 'text', text: String(value.context) }];
      },
    },
    async execute(args, exec) {
      if (exec?.signal?.aborted) {
        throw new Error('perturbo loop step aborted');
      }
      if (args === null || typeof args !== 'object') {
        throw new TypeError('arguments must be an object');
      }
      assertNonEmptyString(args.action, 'action');
      if (args.round !== undefined && (!Number.isInteger(args.round) || args.round < 0)) {
        throw new TypeError('round must be a non-negative integer');
      }
      const state = args.round === undefined ? service.current() : service.get(args.round);
      if (state === null) {
        throw new Error('no loop round is available; start a round before stepping');
      }
      if (service.finished(state)) {
        throw new Error(`loop already finished (${state.finishReason})`);
      }
      const actionName = resolveActionName(state, args.action);
      service.select(state, actionName);
      const entry = service.record(state, actionName, args.result === undefined ? null : args.result);
      const summary = service.summarize(state, 1);
      return {
        round: state.round,
        phenotype: state.phenotype,
        action: entry.action,
        stepIndex: state.stepIndex,
        maxSteps: state.maxSteps,
        remainingSteps: summary.remainingSteps,
        memoryCount: summary.total,
        finished: state.finished,
        finishReason: state.finishReason,
        finalPrediction: state.finalPrediction,
        context: renderLoopContext(state),
      };
    },
  };
}

export const name = NAME;
export const inject = ['systemPrompt', 'tools'];

export function apply(ctx, config = {}) {
  const maxSteps = config.maxSteps === undefined ? DEFAULT_MAX_STEPS : config.maxSteps;
  assertPositiveInt(maxSteps, 'config.maxSteps');
  const service = createLoopService({ maxSteps });
  ctx.provide(SERVICE_KEY, service);
  ctx.tools.register(createLoopStepTool(service));
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: () => {
      const states = service.list();
      if (states.length === 0) return '';
      const body = states.map((s) => renderLoopContext(s)).join('\n\n');
      return `${body}\n${SECTION_GUIDANCE}`;
    },
  });
  return service;
}

export {
  DEFAULT_MAX_STEPS,
  FINISH_ACTION,
  SERVICE_KEY,
  SECTION_NAME,
  TOOL_NAME,
  createLoopState,
  selectAction,
  recordResult,
  isFinished,
  summarizeMemory,
  renderLoopContext,
  relativeActionName,
  resolveActionName,
  createLoopService,
  createLoopStepTool,
};