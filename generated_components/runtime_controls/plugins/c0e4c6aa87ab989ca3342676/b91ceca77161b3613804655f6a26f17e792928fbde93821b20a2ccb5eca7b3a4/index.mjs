// LOCKED: false
export const name = 'validation-repair-gate';
export const inject = ['tools'];
export const toolName = 'validationRepairGate';
export const serviceName = 'validationRepairGate';
export const validationFailedEventType = 'validationRepairGate/validation-failed';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isValidationFailureEvent(event) {
  return isRecord(event)
    && event.type === validationFailedEventType
    && typeof event.workflowId === 'string'
    && event.workflowId.trim().length > 0
    && isRecord(event.workflow)
    && isRecord(event.validation);
}

export function evaluateValidationFailure(options = {}) {
  const input = isRecord(options) ? options : {};
  const { gateEnabled, priorState, event } = input;
  if (!isValidationFailureEvent(event)) {
    return {
      triggered: false,
      action: 'ignore',
      blocked: false,
      allowedToExecution: false,
      plannedSteps: [],
      nextState: priorState ?? null
    };
  }
  if (gateEnabled !== true) {
    return {
      triggered: true,
      action: 'pass-through',
      blocked: false,
      allowedToExecution: true,
      plannedSteps: [],
      nextState: null
    };
  }
  let attempts = 1;
  if (isRecord(priorState)
    && priorState.status === 'blocked'
    && Number.isInteger(priorState.attempts)
    && priorState.attempts >= 0) {
    attempts = priorState.attempts + 1;
  }
  return {
    triggered: true,
    action: 'block-and-correct',
    blocked: true,
    allowedToExecution: false,
    plannedSteps: ['fix', 'recompile'],
    nextState: {
      workflowId: event.workflowId,
      status: 'blocked',
      attempts: attempts
    }
  };
}

export function evaluateRecompileResult(options = {}) {
  const input = isRecord(options) ? options : {};
  const { state, passed } = input;
  if (!isRecord(state) || state.status !== 'blocked' || typeof passed !== 'boolean') {
    return {
      valid: false,
      status: isRecord(state) && typeof state.status === 'string' ? state.status : 'invalid',
      allowedToExecution: false,
      nextState: isRecord(state) ? state : null
    };
  }
  if (passed) {
    return {
      valid: true,
      status: 'released',
      allowedToExecution: true,
      nextState: { ...state, status: 'released' }
    };
  }
  return {
    valid: true,
    status: 'blocked',
    allowedToExecution: false,
    nextState: { ...state, status: 'blocked' }
  };
}

export function readFixPortValue(value) {
  if (!isRecord(value)) {
    return { valid: false, reason: 'fix port result must be an object' };
  }
  if (!isRecord(value.workflow)) {
    return { valid: false, reason: 'fix port result must contain an object workflow' };
  }
  return { valid: true, workflow: value.workflow };
}

export function readRecompilePortValue(value) {
  if (!isRecord(value) || typeof value.passed !== 'boolean') {
    return { valid: false, reason: 'recompile port result must contain boolean passed' };
  }
  return { valid: true, passed: value.passed };
}

function readInitialToolName(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function validateToolConfig(value, key) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(key + ' must be a non-empty string or null');
  }
  return value.trim();
}

function errorText(error) {
  if (typeof error === 'string') return error;
  if (error && typeof error.message === 'string') return error.message;
  return 'tool error';
}

async function callHostTool(ctx, targetName, args) {
  const callId = globalThis.crypto.randomUUID();
  let batch;
  try {
    batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: targetName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
  const hit = batch?.results?.find((entry) => entry?.callId === callId);
  if (!hit) return { ok: false, error: 'host returned no matching tool result' };
  const item = hit.result;
  if (!item || item.isError === true) {
    return { ok: false, error: item ? errorText(item.error) : 'missing tool result payload' };
  }
  return { ok: true, value: item.value };
}

function resolveScope(exec) {
  const session = exec?.agent?.session;
  if (session && typeof session.id === 'string' && session.id.length > 0) {
    return 'session:' + session.id;
  }
  return 'isolated-default';
}

function readSessionEvent(sessionEvent) {
  if (!isRecord(sessionEvent) || sessionEvent.type !== validationFailedEventType) {
    return null;
  }
  const source = isRecord(sessionEvent.data) && !('workflowId' in sessionEvent)
    ? sessionEvent.data
    : sessionEvent;
  const candidate = {
    type: validationFailedEventType,
    workflowId: source.workflowId,
    workflow: source.workflow,
    validation: source.validation
  };
  return isValidationFailureEvent(candidate) ? candidate : null;
}

export function apply(ctx, config = {}) {
  const runtime = {
    gateEnabled: typeof config?.gateEnabled === 'boolean' ? config.gateEnabled : true,
    fixTool: readInitialToolName(config?.fixTool),
    recompileTool: readInitialToolName(config?.recompileTool),
    handoffTool: readInitialToolName(config?.handoffTool)
  };
  const states = new Map();

  function getState(scope, workflowId) {
    const byWorkflow = states.get(scope);
    if (!byWorkflow) return null;
    return byWorkflow.get(workflowId) ?? null;
  }

  function setState(scope, state) {
    let byWorkflow = states.get(scope);
    if (!byWorkflow) {
      byWorkflow = new Map();
      states.set(scope, byWorkflow);
    }
    byWorkflow.set(state.workflowId, state);
  }

  function clearState(scope, workflowId) {
    const byWorkflow = states.get(scope);
    if (!byWorkflow) return;
    byWorkflow.delete(workflowId);
    if (byWorkflow.size === 0) states.delete(scope);
  }

  function snapshot() {
    return {
      gateEnabled: runtime.gateEnabled,
      fixTool: runtime.fixTool,
      recompileTool: runtime.recompileTool,
      handoffTool: runtime.handoffTool
    };
  }

  async function processValidationFailure(scope, event) {
    const workflowId = event.workflowId;
    const prior = getState(scope, workflowId);
    const decision = evaluateValidationFailure({
      gateEnabled: runtime.gateEnabled,
      priorState: prior,
      event: event
    });
    if (decision.action === 'ignore') {
      throw new Error('invalid validation failure event');
    }
    if (decision.action === 'pass-through') {
      clearState(scope, workflowId);
      return {
        workflowId: workflowId,
        gateEnabled: runtime.gateEnabled,
        status: 'pass-through',
        blocked: false,
        allowedToExecution: true,
        attempts: prior?.attempts ?? 0,
        fixCalled: false,
        recompileCalled: false,
        handoffCalled: false,
        handoffDelivered: false,
        missingConfig: [],
        errors: []
      };
    }
    const state = decision.nextState;
    setState(scope, state);
    const out = {
      workflowId: workflowId,
      gateEnabled: runtime.gateEnabled,
      status: 'blocked',
      blocked: true,
      allowedToExecution: false,
      attempts: state.attempts,
      fixCalled: false,
      recompileCalled: false,
      handoffCalled: false,
      handoffDelivered: false,
      missingConfig: [],
      errors: []
    };
    const missing = [];
    if (!runtime.fixTool) missing.push('fixTool');
    if (!runtime.recompileTool) missing.push('recompileTool');
    if (!runtime.handoffTool) missing.push('handoffTool');
    out.missingConfig = missing;
    if (missing.length > 0) return out;

    const fixResult = await callHostTool(ctx, runtime.fixTool, {
      phase: 'fix',
      workflowId: workflowId,
      workflow: event.workflow,
      validation: event.validation
    });
    out.fixCalled = fixResult.ok;
    if (!fixResult.ok) {
      out.errors.push('fixTool: ' + fixResult.error);
      return out;
    }
    const fixed = readFixPortValue(fixResult.value);
    if (!fixed.valid) {
      out.errors.push('fixTool: ' + fixed.reason);
      return out;
    }

    const recompileResult = await callHostTool(ctx, runtime.recompileTool, {
      phase: 'recompile',
      workflowId: workflowId,
      workflow: fixed.workflow,
      validation: event.validation
    });
    out.recompileCalled = recompileResult.ok;
    if (!recompileResult.ok) {
      out.errors.push('recompileTool: ' + recompileResult.error);
      return out;
    }
    const recompiled = readRecompilePortValue(recompileResult.value);
    if (!recompiled.valid) {
      out.errors.push('recompileTool: ' + recompiled.reason);
      return out;
    }
    const gateResult = evaluateRecompileResult({ state: state, passed: recompiled.passed });
    if (!gateResult.valid) {
      out.errors.push('recompile gate: invalid blocked workflow state');
      return out;
    }
    setState(scope, gateResult.nextState);
    out.status = gateResult.status;
    out.blocked = gateResult.allowedToExecution !== true;
    out.allowedToExecution = gateResult.allowedToExecution === true;
    if (!out.allowedToExecution) {
      out.errors.push('recompile validation did not pass');
      return out;
    }
    clearState(scope, workflowId);

    const handoffResult = await callHostTool(ctx, runtime.handoffTool, {
      phase: 'handoff',
      workflowId: workflowId,
      workflow: fixed.workflow
    });
    out.handoffCalled = handoffResult.ok;
    if (!handoffResult.ok) {
      out.errors.push('handoffTool: ' + handoffResult.error);
      return out;
    }
    out.handoffDelivered = true;
    return out;
  }

  const service = {
    configure(patch = {}) {
      if (!isRecord(patch)) throw new Error('configure patch must be an object');
      if ('gateEnabled' in patch) {
        if (typeof patch.gateEnabled !== 'boolean') {
          throw new Error('gateEnabled must be a boolean');
        }
        runtime.gateEnabled = patch.gateEnabled;
        if (patch.gateEnabled === false) states.clear();
      }
      if ('fixTool' in patch) {
        runtime.fixTool = validateToolConfig(patch.fixTool, 'fixTool');
      }
      if ('recompileTool' in patch) {
        runtime.recompileTool = validateToolConfig(patch.recompileTool, 'recompileTool');
      }
      if ('handoffTool' in patch) {
        runtime.handoffTool = validateToolConfig(patch.handoffTool, 'handoffTool');
      }
      return snapshot();
    },
    getConfig() {
      return snapshot();
    }
  };

  ctx.provide(serviceName, service);
  ctx.effect(() => () => {
    states.clear();
  });
  ctx.on('session/event', (session, sessionEvent) => {
    const event = readSessionEvent(sessionEvent);
    if (!event || !session || typeof session.id !== 'string' || session.id.length === 0) return;
    void processValidationFailure('session:' + session.id, event).catch(() => {});
  }, { global: true });

  ctx.tools.register({
    name: toolName,
    description: 'Gate an abstract workflow whose structural or parameter validation failed: when enabled, block execution handoff, dispatch the configured fix and recompile host tools, and allow handoff only after recompile reports passed. It only processes synthetic workflow state.',
    parameters: {
      type: 'object',
      properties: {
        workflowId: { type: 'string', description: 'Abstract workflow identifier.' },
        workflow: { type: 'object', description: 'Abstract workflow graph payload.' },
        validation: { type: 'object', description: 'Abstract validation failure report.' }
      },
      required: ['workflowId', 'workflow', 'validation']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (typeof args?.workflowId !== 'string'
        || args.workflowId.trim().length === 0
        || !isRecord(args.workflow)
        || !isRecord(args.validation)) {
        throw new Error('workflowId must be a non-empty string and workflow/validation must be objects');
      }
      const event = {
        type: validationFailedEventType,
        workflowId: args.workflowId.trim(),
        workflow: args.workflow,
        validation: args.validation
      };
      return await processValidationFailure(resolveScope(exec), event);
    }
  });
}
