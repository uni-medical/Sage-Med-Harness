// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validationFailedEventType,
  isValidationFailureEvent,
  evaluateValidationFailure,
  evaluateRecompileResult,
  readFixPortValue,
  readRecompilePortValue,
  serviceName,
  toolName
} from './index.mjs';

function makeEvent(workflowId = 'workflow-positive') {
  return {
    type: validationFailedEventType,
    workflowId: workflowId,
    workflow: { nodes: [{ id: 'node-a', type: 'synthetic-node' }] },
    validation: { errors: ['synthetic structural or parameter mismatch'] }
  };
}

test('positive', () => {
  const event = makeEvent('workflow-positive');
  const decision = evaluateValidationFailure({
    gateEnabled: true,
    priorState: null,
    event: event
  });
  assert.equal(decision.triggered, true);
  assert.equal(decision.action, 'block-and-correct');
  assert.equal(decision.blocked, true);
  assert.equal(decision.allowedToExecution, false);
  assert.equal(decision.plannedSteps.join('>'), 'fix>recompile');
  assert.equal(decision.nextState.status, 'blocked');
  assert.equal(decision.nextState.workflowId, 'workflow-positive');
  assert.equal(decision.nextState.attempts, 1);

  const failed = evaluateRecompileResult({
    state: decision.nextState,
    passed: false
  });
  assert.equal(failed.valid, true);
  assert.equal(failed.status, 'blocked');
  assert.equal(failed.allowedToExecution, false);
  assert.equal(failed.nextState.status, 'blocked');

  const passed = evaluateRecompileResult({
    state: decision.nextState,
    passed: true
  });
  assert.equal(passed.valid, true);
  assert.equal(passed.status, 'released');
  assert.equal(passed.allowedToExecution, true);
  assert.equal(passed.nextState.status, 'released');
});

test('negative', () => {
  const event = makeEvent('workflow-negative');
  const priorBlock = {
    workflowId: 'workflow-negative',
    status: 'blocked',
    attempts: 2
  };
  const decision = evaluateValidationFailure({
    gateEnabled: false,
    priorState: priorBlock,
    event: event
  });
  assert.equal(decision.triggered, true);
  assert.equal(decision.action, 'pass-through');
  assert.equal(decision.blocked, false);
  assert.equal(decision.allowedToExecution, true);
  assert.equal(decision.plannedSteps.length, 0);
  assert.equal(decision.nextState, null);
});

test('event shape and recompile boundary', () => {
  assert.equal(isValidationFailureEvent(makeEvent()), true);
  assert.equal(isValidationFailureEvent(null), false);
  assert.equal(isValidationFailureEvent({ ...makeEvent(), type: 'native/turn/end' }), false);
  assert.equal(isValidationFailureEvent({ ...makeEvent(), workflowId: '   ' }), false);
  assert.equal(isValidationFailureEvent({ ...makeEvent(), workflow: [] }), false);
  assert.equal(isValidationFailureEvent({ ...makeEvent(), validation: null }), false);

  const noState = evaluateRecompileResult({ state: null, passed: true });
  assert.equal(noState.valid, false);
  assert.equal(noState.allowedToExecution, false);
  const stringPass = evaluateRecompileResult({
    state: { workflowId: 'w', status: 'blocked', attempts: 1 },
    passed: 'true'
  });
  assert.equal(stringPass.valid, false);
  assert.equal(stringPass.allowedToExecution, false);

  const retried = evaluateValidationFailure({
    gateEnabled: true,
    priorState: { workflowId: 'w', status: 'blocked', attempts: 2 },
    event: makeEvent('w')
  });
  assert.equal(retried.nextState.attempts, 3);
  assert.equal(retried.nextState.status, 'blocked');
});

test('port result readers reject fabricated data', () => {
  assert.equal(readFixPortValue(null).valid, false);
  assert.equal(readFixPortValue({ workflow: [] }).valid, false);
  const fixed = readFixPortValue({ workflow: { nodes: [] } });
  assert.equal(fixed.valid, true);
  assert.equal(fixed.workflow.nodes.length, 0);
  assert.equal(readRecompilePortValue({ passed: 'true' }).valid, false);
  const failedRecompile = readRecompilePortValue({ passed: false });
  assert.equal(failedRecompile.valid, true);
  assert.equal(failedRecompile.passed, false);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(serviceName);
  assert.ok(service, 'validationRepairGate service must be provided');
  assert.equal(typeof service.getConfig, 'function');
  assert.equal(typeof service.configure, 'function');
  const previous = service.getConfig();
  const randomId = globalThis.crypto.randomUUID();
  const helperName = 'validationRepairGateHelper' + randomId.replace(/-/g, '');
  const helper = { phases: [], recompilePass: true };

  await ctx.tools.register({
    name: helperName,
    description: 'Synthetic host tool used by runtimeCheck to observe gate dispatch order; it is not part of plugin behavior.',
    parameters: {
      type: 'object',
      properties: {
        phase: { type: 'string' },
        workflowId: { type: 'string' },
        workflow: { type: 'object' },
        validation: { type: 'object' }
      },
      required: ['phase', 'workflowId', 'workflow']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      helper.phases.push(args.phase);
      if (args.phase === 'fix') {
        return { workflow: { ...args.workflow, fixed: true } };
      }
      if (args.phase === 'recompile') {
        return { passed: helper.recompilePass };
      }
      return { received: true };
    }
  });

  async function callGate(input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch must return results');
    const hit = batch.results.find((entry) => entry && entry.callId === callId);
    assert.ok(hit, 'tool batch must contain the matching callId');
    const item = hit.result;
    assert.ok(item, 'tool result item must exist');
    assert.equal(
      item.isError,
      false,
      item.error && item.error.message ? item.error.message : 'gate tool call failed'
    );
    return item.value;
  }

  function helperInput(workflowId) {
    return {
      workflowId: workflowId,
      workflow: { nodes: [{ id: 'synthetic-node', type: 'synthetic-op' }] },
      validation: { errors: ['synthetic validation failure'] }
    };
  }

  try {
    service.configure({
      gateEnabled: true,
      fixTool: helperName,
      recompileTool: helperName,
      handoffTool: helperName
    });

    helper.phases.length = 0;
    helper.recompilePass = true;
    const positive = await callGate(helperInput('workflow-runtime-positive-' + randomId));
    assert.equal(positive.gateEnabled, true);
    assert.equal(positive.status, 'released');
    assert.equal(positive.blocked, false);
    assert.equal(positive.allowedToExecution, true);
    assert.equal(positive.fixCalled, true);
    assert.equal(positive.recompileCalled, true);
    assert.equal(positive.handoffCalled, true);
    assert.equal(positive.handoffDelivered, true);
    assert.equal(positive.missingConfig.length, 0);
    assert.equal(helper.phases.join('>'), 'fix>recompile>handoff');

    helper.phases.length = 0;
    helper.recompilePass = false;
    const blocked = await callGate(helperInput('workflow-runtime-blocked-' + randomId));
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.allowedToExecution, false);
    assert.equal(blocked.fixCalled, true);
    assert.equal(blocked.recompileCalled, true);
    assert.equal(blocked.handoffCalled, false);
    assert.equal(blocked.handoffDelivered, false);
    assert.equal(blocked.errors.length > 0, true);
    assert.equal(helper.phases.join('>'), 'fix>recompile');

    helper.phases.length = 0;
    helper.recompilePass = true;
    service.configure({ gateEnabled: false });
    const passthrough = await callGate(helperInput('workflow-runtime-disabled-' + randomId));
    assert.equal(passthrough.gateEnabled, false);
    assert.equal(passthrough.status, 'pass-through');
    assert.equal(passthrough.blocked, false);
    assert.equal(passthrough.allowedToExecution, true);
    assert.equal(passthrough.fixCalled, false);
    assert.equal(passthrough.recompileCalled, false);
    assert.equal(passthrough.handoffCalled, false);
    assert.equal(helper.phases.length, 0);

    helper.phases.length = 0;
    service.configure({
      gateEnabled: true,
      fixTool: null,
      recompileTool: null,
      handoffTool: null
    });
    const missing = await callGate(helperInput('workflow-runtime-missing-' + randomId));
    assert.equal(missing.status, 'blocked');
    assert.equal(missing.blocked, true);
    assert.equal(missing.allowedToExecution, false);
    assert.equal(missing.missingConfig.length, 3);
    assert.equal(missing.missingConfig.join('>'), 'fixTool>recompileTool>handoffTool');
    assert.equal(helper.phases.length, 0);
  } finally {
    service.configure(previous);
  }
}
