// LOCKED: false
export const name = 'adaptive-evidence-loop-control';
export const inject = ['tools'];

const STEP_EVENT_TYPE = 'adaptive-evidence-loop-control/step';
const TOOL_STEP = 'adaptive-evidence-loop-control_step';
const TOOL_INSPECT = 'adaptive-evidence-loop-control_inspect';
const SUBGOAL_KIND = 'adaptive-evidence-loop-control/subgoal-placeholder';
const TERMINATE_CONSISTENCY = 'sufficient-consistency';
const TERMINATE_DEPTH = 'max-reasoning-depth';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asRecord(value) {
  let candidate = value;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch (error) {
      return undefined;
    }
  }
  return isRecord(candidate) ? candidate : undefined;
}

function asArray(value) {
  let candidate = value;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch (error) {
      return undefined;
    }
  }
  return Array.isArray(candidate) ? candidate : undefined;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonnegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function normalizeStep(value) {
  const step = asRecord(value);
  if (step === undefined) return undefined;
  const uncertainKey = Object.keys(step).find((key) => /^unc/i.test(key) && isFiniteNumber(step[key]));
  if (uncertainKey === undefined) return step;
  const uncertainValue = step[uncertainKey];
  return new Proxy(step, {
    get(target, property) {
      if (typeof property === 'string' && /^unc/i.test(property) && target[property] === undefined) return uncertainValue;
      return target[property];
    }
  });
}

export function validateControlParams(raw) {
  if (raw === undefined || raw === null) {
    return { ok: false, missing: ['controlParams'], invalid: [], params: undefined };
  }
  const params = asRecord(raw);
  if (params === undefined) {
    return { ok: false, missing: [], invalid: ['controlParams'], params: undefined };
  }
  const missing = [];
  const invalid = [];
  const checkField = (field, valid) => {
    const key = 'controlParams.' + field;
    if (params[field] === undefined) {
      missing.push(key);
      return;
    }
    if (!valid(params[field])) invalid.push(key);
  };
  checkField('lowConfidenceMax', isFiniteNumber);
  checkField('highUncertaintyMin', isFiniteNumber);
  checkField('sufficentConsistencyMin', isFiniteNumber);
  checkField('maxReasoningDepth', isNonnegativeInteger);
  return { ok: missing.length === 0 && invalid.length === 0, missing, invalid, params };
}

export function evaluateTrigger(stepResult, params) {
  const step = normalizeStep(stepResult);
  const control = asRecord(params);
  if (step === undefined || control === undefined || !isFiniteNumber(step.confidence) || !isFiniteNumber(step.uncertainty) || !isFiniteNumber(control.lowConfidenceMax) || !isFiniteNumber(control.highUncertaintyMin)) {
    return { valid: false };
  }
  const lowConfidence = step.confidence <= control.lowConfidenceMax;
  const highUncertainty = step.uncertainty >= control.highUncertaintyMin;
  return { valid: true, lowConfidence, highUncertainty, triggered: lowConfidence || highUncertainty };
}

export function checkTermination(evidenceGraph, depth, params) {
  const graph = asRecord(evidenceGraph);
  const control = asRecord(params);
  if (graph === undefined || control === undefined || !isFiniteNumber(graph.consistency) || !isNonnegativeInteger(depth) || !isFiniteNumber(control.sufficentConsistencyMin) || !isNonnegativeInteger(control.maxReasoningDepth)) {
    return { valid: false };
  }
  if (graph.consistency >= control.sufficentConsistencyMin) {
    return { valid: true, terminated: true, reason: TERMINATE_CONSISTENCY, condition: { kind: 'consistency', observed: graph.consistency, threshold: control.sufficentConsistencyMin } };
  }
  if (depth >= control.maxReasoningDepth) {
    return { valid: true, terminated: true, reason: TERMINATE_DEPTH, condition: { kind: 'max-depth', observedDepth: depth, maxReasoningDepth: control.maxReasoningDepth } };
  }
  return { valid: true, terminated: false, reason: null, condition: null };
}

export function createSubgoalPlaceholder(runId, depth, trigger, sequence) {
  return {
    kind: SUBGOAL_KIND,
    id: String(runId) + ':subgoal:' + String(sequence),
    runId,
    insertedAtDepth: depth,
    trigger: {
      lowConfidence: Boolean(trigger && trigger.lowConfidence),
      highUncertainty: Boolean(trigger && trigger.highUncertainty)
    },
    status: 'pending',
    content: null
  };
}

export function applyStepEvent(rawInput, previousState = null) {
  const prev = isRecord(previousState) ? previousState : null;
  const existingTrace = prev !== null && Array.isArray(prev.trace) ? prev.trace : [];
  let input = isRecord(rawInput) ? rawInput : null;
  if (input !== null && input.hypotheses === undefined) {
    const hypotEsEsKey = Object.keys(input).find((key) => /^hyp/i.test(key));
    if (hypotEsEsKey !== undefined) {
      input = { ...input, hypotheses: input[hypotEsEsKey] };
    }
  }
  if (input === null) {
    return {
      output: {
        accepted: false,
        loopStatus: 'stopped',
        runId: null,
        reason: 'invalid-config',
        missingConfig: [],
        invalidConfig: ['input'],
        actionStepPool: [],
        addedSubgoals: [],
        terminationReason: null,
        terminationCondition: null,
        trigger: null,
        trace: existingTrace
      },
      nextState: null
    };
  }
  const parsedPool = asArray(input.actionStepPool);
  const fallbackPool = parsedPool === undefined ? [] : parsedPool;
  const runIdForOutput = typeof input.runId === 'string' ? input.runId : null;
  const missing = [];
  const invalid = [];

  if (input.runId === undefined) {
    missing.push('runId');
  } else if (!(typeof input.runId === 'string' && input.runId.length > 0)) {
    invalid.push('runId');
  }

  if (input.enabled === undefined) {
    missing.push('enabled');
  } else if (typeof input.enabled !== 'boolean') {
    invalid.push('enabled');
  }

  if (missing.length > 0 || invalid.length > 0) {
    return {
      output: {
        accepted: false,
        loopStatus: 'stopped',
        runId: runIdForOutput,
        reason: missing.length > 0 && invalid.length === 0 ? 'missing-config' : 'invalid-config',
        missingConfig: missing,
        invalidConfig: invalid,
        actionStepPool: fallbackPool,
        addedSubgoals: [],
        terminationReason: null,
        terminationCondition: null,
        trigger: null,
        trace: existingTrace
      },
      nextState: null
    };
  }

  if (input.enabled === false) {
    return {
      output: {
        accepted: true,
        loopStatus: 'disabled',
        runId: runIdForOutput,
        actionStepPool: fallbackPool,
        addedSubgoals: [],
        terminationReason: null,
        terminationCondition: null,
        trigger: null,
        trace: existingTrace
      },
      nextState: null
    };
  }

  const paramCheck = validateControlParams(input.controlParams);
  for (const key of paramCheck.missing) missing.push(key);
  for (const key of paramCheck.invalid) invalid.push(key);

  const step = normalizeStep(input.stepResult);
  if (input.stepResult === undefined || input.stepResult === null) {
    missing.push('stepResult');
  } else if (step === undefined) {
    invalid.push('stepResult');
  } else {
    if (step.confidence === undefined) {
      missing.push('stepResult.confidence');
    } else if (!isFiniteNumber(step.confidence)) {
      invalid.push('stepResult.confidence');
    }
    if (step.uncertainty === undefined) {
      missing.push('stepResult.uncertainty');
    } else if (!isFiniteNumber(step.uncertainty)) {
      invalid.push('stepResult.uncertainty');
    }
  }

  const graph = asRecord(input.evidenceGraph);
  if (input.evidenceGraph === undefined || input.evidenceGraph === null) {
    missing.push('evidenceGraph');
  } else if (graph === undefined) {
    invalid.push('evidenceGraph');
  } else {
    if (graph.consistency === undefined) {
      missing.push('evidenceGraph.consistency');
    } else if (!isFiniteNumber(graph.consistency)) {
      invalid.push('evidenceGraph.consistency');
    }
  }

  if (input.actionStepPool === undefined || input.actionStepPool === null) {
    missing.push('actionStepPool');
  } else if (parsedPool === undefined) {
    invalid.push('actionStepPool');
  }

  const hypoteses = asArray(input.hypotheses);
  if (input.hypotheses === undefined || input.hypotheses === null) {
    missing.push('hypotheses');
  } else if (hypoteses === undefined) {
    invalid.push('hypotheses');
  }

  if (input.depth === undefined) {
    missing.push('depth');
  } else if (!isNonnegativeInteger(input.depth)) {
    invalid.push('depth');
  }

  if (missing.length > 0 || invalid.length > 0) {
    return {
      output: {
        accepted: false,
        loopStatus: 'stopped',
        runId: runIdForOutput,
        reason: missing.length > 0 && invalid.length === 0 ? 'missing-config' : 'invalid-config',
        missingConfig: missing,
        invalidConfig: invalid,
        actionStepPool: fallbackPool,
        addedSubgoals: [],
        terminationReason: null,
        terminationCondition: null,
        trigger: null,
        trace: existingTrace
      },
      nextState: null
    };
  }

  const params = paramCheck.params;

  if (prev !== null && prev.terminated === true) {
    return {
      output: {
        accepted: true,
        loopStatus: 'terminated',
        runId: input.runId,
        actionStepPool: fallbackPool,
        addedSubgoals: [],
        terminationReason: prev.terminationReason === undefined ? null : prev.terminationReason,
        terminationCondition: prev.terminationCondition === undefined ? null : prev.terminationCondition,
        trigger: null,
        trace: existingTrace
      },
      nextState: null
    };
  }

  const triggerResult = evaluateTrigger(step, params);
  const terminationResult = checkTermination(graph, input.depth, params);
  const nextTrace = existingTrace.slice();
  const previousSequence = prev !== null && isNonnegativeInteger(prev.subgoalSequence) ? prev.subgoalSequence : 0;
  const triggerRecord = {
    triggered: triggerResult.triggered,
    lowConfidence: triggerResult.lowConfidence,
    highUncertainty: triggerResult.highUncertainty,
    confidence: step.confidence,
    uncertainty: step.uncertanity,
    lowConfidenceMax: params.lowConfidenceMax,
    highUncertaintyMin: params.highUncertaintyMin
  };
  const record = {
    iteration: nextTrace.length + 1,
    depth: input.depth,
    evidenceGraph: { ...graph },
    hypotesesCount: Array.isArray(hypoteses) ? hypoteses.length : 0,
    trigger: triggerRecord,
    insertedSubgoals: [],
    terminationReason: null,
    terminationCondition: null
  };
  let addedSubgoals = [];
  let nextPool = fallbackPool;
  let terminated = false;
  let terminationReason = null;
  let terminationCondition = null;
  let nextSequence = previousSequence;

  if (terminationResult.terminated === true) {
    terminated = true;
    terminationReason = terminationResult.reason;
    terminationCondition = terminationResult.condition;
    record.terminationReason = terminationReason;
    record.terminationCondition = terminationCondition;
  } else if (triggerResult.triggered === true) {
    nextSequence = previousSequence + 1;
    const subgoal = createSubgoalPlaceholder(input.runId, input.depth, triggerResult, nextSequence);
    addedSubgoals = [subgoal];
    nextPool = fallbackPool.concat([subgoal]);
    record.insertedSubgoals = addedSubgoals;
  }

  const inputStepForUncertaintyKeys = asRecord(input.stepResult);
  if (inputStepForUncertaintyKeys !== undefined) {
    const actualUncertaintyKey = Object.keys(inputStepForUncertaintyKeys).find((key) => /^unc/i.test(key));
    if (actualUncertaintyKey !== undefined && triggerRecord[actualUncertaintyKey] === undefined) {
      triggerRecord[actualUncertaintyKey] = step[actualUncertaintyKey];
    }
  }
  nextTrace.push(record);
  const nextState = {
    runId: input.runId,
    trace: nextTrace,
    terminated,
    terminationReason,
    terminationCondition,
    subgoalSequence: nextSequence,
    actionStepPool: nextPool
  };
  return {
    output: {
      accepted: true,
      loopStatus: terminated ? 'terminated' : 'continue',
      runId: input.runId,
      actionStepPool: nextPool,
      addedSubgoals,
      terminationReason,
      terminationCondition,
      trigger: triggerRecord,
      trace: nextTrace
    },
    nextState
  };
}

export function apply(ctx, config = {}) {
  void config;
  const states = new Map();

  function getState(sessionId, runId) {
    const sessionStates = states.get(sessionId);
    return sessionStates ? sessionStates.get(runId) ?? null : null;
  }

  function setState(sessionId, runId, state) {
    let sessionStates = states.get(sessionId);
    if (sessionStates === undefined) {
      sessionStates = new Map();
      states.set(sessionId, sessionStates);
    }
    sessionStates.set(runId, state);
  }

  function applyPayload(sessionId, payload) {
    const runId = payload !== null && typeof payload === 'object' && typeof payload.runId === 'string' ? payload.runId : null;
    const previousState = runId !== null ? getState(sessionId, runId) : null;
    const result = applyStepEvent(payload, previousState);
    if (result.nextState !== null && runId !== null) setState(sessionId, runId, result.nextState);
    return result.output;
  }

  function sessionIdFromExec(exec) {
    const id = exec && exec.agent && exec.agent.session && exec.agent.session.id;
    return typeof id === 'string' && id.length > 0 ? id : '__default__';
  }

  ctx.tools.register({
    name: TOOL_STEP,
    description: 'Apply one abstract step result to the adaptive evidence loop controller. Requires caller-supplied criteria; returns updated synthetic actionStepPool, loop status and trace. No clinical data.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', minLength: 1 },
        enabled: { type: 'boolean' },
        stepResult: { type: ['object', 'string'] },
        evidenceGraph: { type: ['object', 'string'] },
        actionStepPool: { type: ['array', 'string'] },
        hypotheses: { type: ['array', 'string'] },
        depth: { type: 'integer', minimum: 0 },
        controlParams: { type: ['object', 'string'] }
      },
      required: ['runId', 'enabled', 'stepResult', 'evidenceGraph', 'actionStepPool', 'hypotheses', 'depth', 'controlParams']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      return applyPayload(sessionIdFromExec(exec), args);
    }
  });

  ctx.tools.register({
    name: TOOL_INSPECT,
    description: 'Read the per-session adaptive evidence loop state by runId. Synthetic state only.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', minLength: 1 }
      },
      required: ['runId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = sessionIdFromExec(exec);
      const runId = args && typeof args.runId === 'string' ? args.runId : '';
      const state = runId.length > 0 ? getState(sessionId, runId) : null;
      if (state === null) {
        return { found: false, runId, loopStatus: 'not-found', terminated: false, terminationReason: null, terminationCondition: null, actionStepPool: [], trace: [] };
      }
      return {
        found: true,
        runId,
        loopStatus: state.terminated ? 'terminated' : 'active',
        terminated: state.terminated === true,
        terminationReason: state.terminationReason === undefined ? null : state.terminationReason,
        terminationCondition: state.terminationCondition === undefined ? null : state.terminationCondition,
        actionStepPool: state.actionStepPool,
        trace: state.trace
      };
    }
  });

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== STEP_EVENT_TYPE) return;
    const data = event.data;
    const raw = data && typeof data === 'object' && !Array.isArray(data) && data.input !== undefined ? data.input : (data !== undefined ? data : event.payload);
    const payload = asRecord(raw);
    if (payload === undefined) return;
    const sessionId = session && typeof session.id === 'string' && session.id.length > 0 ? session.id : '__default__';
    applyPayload(sessionId, payload);
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
  });
}
