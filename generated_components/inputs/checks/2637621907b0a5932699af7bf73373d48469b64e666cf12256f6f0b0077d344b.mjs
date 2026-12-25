export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('failureStopOrReplanService') ?? ctx['failureStopOrReplanService'];
  assert.ok(service, 'failureStopOrReplanService is not registered');
  assert.ok(typeof service.submit === 'function', 'failureStopOrReplanService.submit is missing');
  assert.ok(typeof service.getLast === 'function', 'failureStopOrReplanService.getLast is missing');
  assert.ok(typeof service.getWorkflowState === 'function', 'failureStopOrReplanService.getWorkflowState is missing');
  assert.ok(typeof service.clear === 'function', 'failureStopOrReplanService.clear is missing');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() did not return an array');
  assert.ok(definitions.some((def) => def && def.name === 'failureStopOrReplan'), 'failureStopOrReplan tool is not registered');

  const unique = globalThis.crypto.randomUUID();
  const defaultSessionId = '__failureStopOrReplan_default__';
  const createdSessionIds = [];

  try {
    try { service.clear(defaultSessionId); } catch {}

    const stopSessionId = `fr-stop-${unique}`;
    createdSessionIds.push(stopSessionId);
    const stopWorkflowId = `wf-stop-${unique}`;
    const stopState = { workflowId: stopWorkflowId, currentStepId: 'step-stop-state', status: 'running' };
    const stopResult = service.submit(stopSessionId, {
      event: {
        kind: 'tool-failure',
        stepId: 'step-stop-event',
        toolName: 'synthetic_runtime_tool',
        message: 'synthetic runtime failure'
      },
      workflowState: stopState,
      alternativeStepAvailable: false
    });

    assert.equal(stopResult.triggered, true);
    assert.equal(stopResult.disposition, 'stop');
    assert.equal(stopResult.trigger, 'tool-failure');
    assert.equal(stopResult.continueOriginalStep, false);
    assert.equal(stopResult.originalStepBlocked, true);
    assert.equal(stopResult.revysedPlan, null);
    assert.ok(stopResult.stopDiagnostic);
    assert.equal(stopResult.stopDiagnostic.kind, 'stop-diagnostic');
    assert.equal(stopResult.stopDiagnostic.code, 'tool-failure');
    assert.equal(stopResult.stopDiagnostic.workflowId, stopWorkflowId);
    assert.equal(stopResult.stopDiagnostic.stepId, 'step-stop-event');
    assert.equal(stopResult.stopDiagnostic.toolName, 'synthetic_runtime_tool');
    assert.ok(stopResult.stopDiagnostic.message.includes('tool-failure'));
    assert.ok(stopResult.stopDiagnostic.message.includes('synthetic_runtime_tool'));
    assert.ok(stopResult.stopDiagnostic.message.includes('step-stop-event'));
    assert.ok(stopResult.stopDiagnostic.message.includes('synthetic runtime failure'));
    assert.equal(stopResult.workflowState.status, 'stopped');
    assert.equal(stopResult.workflowState.originalStepBlocked, true);
    assert.equal(stopResult.workflowState.lastDisposition, 'stop');
    assert.equal(stopResult.workflowState.lastTrigger, 'tool-failure');
    assert.equal(stopResult.workflowState.lastStepId, 'step-stop-event');
    assert.equal(stopState.status, 'running');

    const storedStop = service.getLast(stopSessionId);
    assert.ok(storedStop);
    assert.equal(storedStop.triggered, true);
    assert.equal(storedStop.disposition, 'stop');
    assert.equal(storedStop.stopDiagnostic.code, 'tool-failure');
    assert.equal(service.getWorkflowState(stopSessionId).status, 'stopped');
    assert.equal(service.clear(stopSessionId), true);
    assert.equal(service.getLast(stopSessionId), null);

    const replanSessionId = `fr-replan-${unique}`;
    createdSessionIds.push(replanSessionId);
    const replanWorkflowId = `wf-replan-${unique}`;
    const replanState = { workflowId: replanWorkflowId, currentStepId: 'step-replan-fallback', status: 'running' };
    const replanResult = service.submit(replanSessionId, {
      event: {
        kind: 'execution-condition-violation',
        message: 'synthetic condition violation'
      },
      workflowState: replanState,
      alternativeStepAvailable: true
    });

    assert.equal(replanResult.triggered, true);
    assert.equal(replanResult.disposition, 'revise-plan');
    assert.equal(replanResult.trigger, 'execution-condition-violation');
    assert.equal(replanResult.continueOriginalStep, false);
    assert.equal(replanResult.originalStepBlocked, true);
    assert.equal(replanResult.stopDiagnostic, null);
    assert.ok(replanResult.revysedPlan);
    assert.equal(replanResult.revysedPlan.kind, 'revised-plan');
    assert.equal(replanResult.revysedPlan.status, 'replan-requested');
    assert.equal(replanResult.revysedPlan.workflowId, replanWorkflowId);
    assert.equal(replanResult.revysedPlan.fromStepId, 'step-replan-fallback');
    assert.equal(replanResult.revysedPlan.trigger, 'execution-condition-violation');
    assert.equal(replanResult.revysedPlan.originalStepBlocked, true);
    assert.equal(replanResult.workflowState.status, 'replan-requested');
    assert.equal(replanResult.workflowState.originalStepBlocked, true);
    assert.equal(replanResult.workflowState.lastDisposition, 'revise-plan');
    assert.equal(replanResult.workflowState.lastTrigger, 'execution-condition-violation');
    assert.equal(replanResult.workflowState.lastStepId, 'step-replan-fallback');
    assert.equal(replanState.status, 'running');

    const storedReplan = service.getLast(replanSessionId);
    assert.ok(storedReplan);
    assert.equal(storedReplan.disposition, 'revise-plan');
    assert.equal(service.getWorkflowState(replanSessionId).status, 'replan-requested');

    const normalSessionId = `fr-normal-${unique}`;
    createdSessionIds.push(normalSessionId);
    const normalState = { workflowId: `wf-normal-${unique}`, currentStepId: 'step-normal', status: 'running' };
    const normalResult = service.submit(normalSessionId, {
      event: { kind: 'tool-success', message: 'ordinary result' },
      workflowState: normalState,
      alternativeStepAvailable: false
    });

    assert.equal(normalResult.triggered, false);
    assert.equal(normalResult.disposition, 'no-action');
    assert.equal(normalResult.trigger, 'tool-success');
    assert.equal(normalResult.continueOriginalStep, null);
    assert.equal(normalResult.originalStepBlocked, false);
    assert.equal(normalResult.stopDiagnostic, null);
    assert.equal(normalResult.revysedPlan, null);
    assert.deepEqual(normalResult.workflowState, normalState);
    assert.equal(service.getLast(normalSessionId), null);

    const invalidSessionId = `fr-invalid-${unique}`;
    createdSessionIds.push(invalidSessionId);
    let malformedThrew = false;
    try {
      service.submit(invalidSessionId, {
        event: { kind: 'tool-failure' },
        workflowState: {},
        alternativeStepAvailable: 'yes'
      });
    } catch (err) {
      malformedThrew = Boolean(err);
    }
    assert.equal(malformedThrew, true);
    assert.equal(service.getLast(invalidSessionId), null);

    let emptySessionThrew = false;
    try {
      service.submit('', {
        event: { kind: 'tool-failure' },
        workflowState: {},
        alternativeStepAvailable: false
      });
    } catch (err) {
      emptySessionThrew = Boolean(err);
    }
    assert.equal(emptySessionThrew, true);

    const toolNoActionWorkflowId = `wf-tool-noaction-${unique}`;
    const callNoActionId = `call-noaction-${unique}`;
    const noActionBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callNoActionId,
        name: 'failureStopOrReplan',
        arguments: JSON.stringify({
          event: { kind: 'tool-success', message: 'ordinary tool result' },
          workflowState: {
            workflowId: toolNoActionWorkflowId,
            currentStepId: 'step-tool-noaction',
            status: 'running'
          },
          alternativeStepAvailable: false
        })
      }],
      signal: new AbortController().signal
    });
    const noActionHit = noActionBatch.results.find((item) => item.callId === callNoActionId);
    assert.ok(noActionHit);
    const noActionItem = noActionHit.result;
    assert.equal(noActionItem.isError, false, noActionItem.error?.message);
    assert.ok(noActionItem.value);
    assert.equal(noActionItem.value.triggered, false);
    assert.equal(noActionItem.value.disposition, 'no-action');
    assert.equal(noActionItem.value.continueOriginalStep, null);
    assert.equal(noActionItem.value.originalStepBlocked, false);
    assert.equal(noActionItem.value.stopDiagnostic, null);
    assert.equal(noActionItem.value.revysedPlan, null);
    assert.deepEqual(noActionItem.value.workflowState, {
      workflowId: toolNoActionWorkflowId,
      currentStepId: 'step-tool-noaction',
      status: 'running'
    });
    assert.equal(service.getLast(defaultSessionId), null);

    const toolStopWorkflowId = `wf-tool-stop-${unique}`;
    const callStopId = `call-stop-${unique}`;
    const stopBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callStopId,
        name: 'failureStopOrReplan',
        arguments: JSON.stringify({
          event: {
            kind: 'tool-failure',
            stepId: 'step-tool-stop',
            toolName: 'synthetic_tool_tool',
            message: 'synthetic tool failure from tool'
          },
          workflowState: {
            workflowId: toolStopWorkflowId,
            currentStepId: 'step-tool-state',
            status: 'running'
          },
          alternativeStepAvailable: false
        })
      }],
      signal: new AbortController().signal
    });
    const stopHit = stopBatch.results.find((item) => item.callId === callStopId);
    assert.ok(stopHit);
    const stopItem = stopHit.result;
    assert.equal(stopItem.isError, false, stopItem.error?.message);
    assert.ok(stopItem.value);
    assert.equal(stopItem.value.triggered, true);
    assert.equal(stopItem.value.disposition, 'stop');
    assert.equal(stopItem.value.trigger, 'tool-failure');
    assert.equal(stopItem.value.continueOriginalStep, false);
    assert.equal(stopItem.value.originalStepBlocked, true);
    assert.equal(stopItem.value.revysedPlan, null);
    assert.ok(stopItem.value.stopDiagnostic);
    assert.equal(stopItem.value.stopDiagnostic.kind, 'stop-diagnostic');
    assert.equal(stopItem.value.stopDiagnostic.code, 'tool-failure');
    assert.equal(stopItem.value.stopDiagnostic.workflowId, toolStopWorkflowId);
    assert.equal(stopItem.value.stopDiagnostic.stepId, 'step-tool-stop');
    assert.ok(stopItem.value.stopDiagnostic.message.includes('synthetic_tool_tool'));
    assert.ok(stopItem.value.stopDiagnostic.message.includes('synthetic tool failure from tool'));
    assert.equal(stopItem.value.workflowState.status, 'stopped');
    assert.equal(stopItem.value.workflowState.originalStepBlocked, true);

    const storedFromTool = service.getLast(defaultSessionId);
    assert.ok(storedFromTool);
    assert.equal(storedFromTool.triggered, true);
    assert.equal(storedFromTool.disposition, 'stop');
    assert.equal(storedFromTool.workflowState.workflowId, toolStopWorkflowId);
  } finally {
    for (const sessionId of createdSessionIds) {
      try { service.clear(sessionId); } catch {}
    }
    try { service.clear(defaultSessionId); } catch {}
  }
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const unique = globalThis.crypto.randomUUID();

  const stopWorkflowId = `wf-int-stop-${unique}`;
  const stopRun = await runTask({
    prompt: `Run synthetic failure-stop-or-replan stop verification ${unique}.`,
    responses: [
      {
        tool: 'failureStopOrReplan',
        arguments: {
          event: {
            kind: 'tool-failure',
            stepId: 'step-int-stop',
            toolName: 'synthetic_integration_tool',
            message: 'integration synthetic tool failure'
          },
          workflowState: {
            workflowId: stopWorkflowId,
            currentStepId: 'step-int-stop',
            status: 'running'
          },
          alternativeStepAvailable: false
        }
      },
      'Synthetic stop verification complete.'
    ]
  });

  assert.ok(Array.isArray(stopRun.requests) && stopRun.requests.length >= 2, 'stop run did not produce at least two requests');
  const stopCall = stopRun.events.find((event) => event.type === 'tool/call' && event.data?.name === 'failureStopOrReplan');
  assert.ok(stopCall?.data?.callId, 'stop tool call event was not found');
  const stopMessage = stopRun.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === stopCall.data.callId)?.data?.message;
  assert.ok(stopMessage, 'stop tool result message was not found');
  assert.notEqual(stopMessage.isError, true, stopMessage.error?.message);
  const stopPayload = unwrap(stopMessage.content);
  assert.ok(stopPayload && typeof stopPayload === 'object');
  assert.equal(stopPayload.triggered, true);
  assert.equal(stopPayload.disposition, 'stop');
  assert.equal(stopPayload.trigger, 'tool-failure');
  assert.equal(stopPayload.continueOriginalStep, false);
  assert.equal(stopPayload.originalStepBlocked, true);
  assert.equal(stopPayload.revysedPlan, null);
  assert.ok(stopPayload.stopDiagnostic);
  assert.equal(stopPayload.stopDiagnostic.kind, 'stop-diagnostic');
  assert.equal(stopPayload.stopDiagnostic.code, 'tool-failure');
  assert.equal(stopPayload.stopDiagnostic.workflowId, stopWorkflowId);
  assert.equal(stopPayload.stopDiagnostic.stepId, 'step-int-stop');
  assert.equal(stopPayload.stopDiagnostic.toolName, 'synthetic_integration_tool');
  assert.ok(stopPayload.stopDiagnostic.message.includes('synthetic_integration_tool'));
  assert.ok(stopPayload.stopDiagnostic.message.includes('integration synthetic tool failure'));
  assert.equal(stopPayload.workflowState.status, 'stopped');
  assert.equal(stopPayload.workflowState.originalStepBlocked, true);

  const replanWorkflowId = `wf-int-replan-${unique}`;
  const replanRun = await runTask({
    prompt: `Run synthetic failure-stop-or-replan replan verification ${unique}.`,
    responses: [
      {
        tool: 'failureStopOrReplan',
        arguments: {
          event: {
            kind: 'execution-condition-violation',
            stepId: 'step-int-replan-event',
            message: 'integration synthetic condition violation'
          },
          workflowState: {
            workflowId: replanWorkflowId,
            currentStepId: 'step-int-replan-state',
            status: 'running'
          },
          alternativeStepAvailable: true
        }
      },
      'Synthetic replan verification complete.'
    ]
  });

  assert.ok(Array.isArray(replanRun.requests) && replanRun.requests.length >= 2, 'replan run did not produce at least two requests');
  const replanCall = replanRun.events.find((event) => event.type === 'tool/call' && event.data?.name === 'failureStopOrReplan');
  assert.ok(replanCall?.data?.callId, 'replan tool call event was not found');
  const replanMessage = replanRun.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === replanCall.data.callId)?.data?.message;
  assert.ok(replanMessage, 'replan tool result message was not found');
  assert.notEqual(replanMessage.isError, true, replanMessage.error?.message);
  const replanPayload = unwrap(replanMessage.content);
  assert.ok(replanPayload && typeof replanPayload === 'object');
  assert.equal(replanPayload.triggered, true);
  assert.equal(replanPayload.disposition, 'revise-plan');
  assert.equal(replanPayload.trigger, 'execution-condition-violation');
  assert.equal(replanPayload.continueOriginalStep, false);
  assert.equal(replanPayload.originalStepBlocked, true);
  assert.equal(replanPayload.stopDiagnostic, null);
  assert.ok(replanPayload.revysedPlan);
  assert.equal(replanPayload.revysedPlan.kind, 'revised-plan');
  assert.equal(replanPayload.revysedPlan.status, 'replan-requested');
  assert.equal(replanPayload.revysedPlan.workflowId, replanWorkflowId);
  assert.equal(replanPayload.revysedPlan.fromStepId, 'step-int-replan-event');
  assert.equal(replanPayload.revysedPlan.trigger, 'execution-condition-violation');
  assert.equal(replanPayload.revysedPlan.originalStepBlocked, true);
  assert.equal(replanPayload.workflowState.status, 'replan-requested');
  assert.equal(replanPayload.workflowState.originalStepBlocked, true);
  assert.equal(replanPayload.workflowState.lastDisposition, 'revise-plan');
  assert.equal(replanPayload.workflowState.lastTrigger, 'execution-condition-violation');
  assert.equal(replanPayload.workflowState.lastStepId, 'step-int-replan-event');
}
