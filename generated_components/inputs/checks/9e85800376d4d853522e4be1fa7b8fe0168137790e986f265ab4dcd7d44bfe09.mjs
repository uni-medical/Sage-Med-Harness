export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const stepTool = 'adaptive-evidence-loop-control_step';
  const inspectTool = 'adaptive-evidence-loop-control_inspect';

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  const definitionNames = definitions.map((entry) => (entry && entry.name) ? entry.name : entry);
  assert.ok(definitionNames.indexOf(stepTool) >= 0, 'step tool must be registered');
  assert.ok(definitionNames.indexOf(inspectTool) >= 0, 'inspect tool must be registered');

  function makeId(prefix) {
    return prefix + ':' + globalThis.crypto.randomUUID();
  }

  function makeControlParams() {
    return {
      lowConfidenceMax: 0.4,
      highUncertaintyMin: 0.7,
      sufficentConsistencyMin: 0.9,
      maxReasoningDepth: 3
    };
  }

  async function callTool(toolName, args) {
    const callId = makeId('call');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool result entry for ' + toolName);
    const item = hit.result;
    assert.ok(item, 'missing tool result for ' + toolName);
    assert.equal(item.isError, false, item.error && item.error.message);
    return item.value;
  }

  const params = makeControlParams();

  const positiveRun = makeId('adaptive-positive');
  const firstStep = await callTool(stepTool, {
    runId: positiveRun,
    enabled: true,
    stepResult: { confidence: 0.2, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.4, nodeRef: 'synthetic-node-1' },
    actionStepPool: [],
    hypoteses: [{ id: 'h1' }],
    depth: 0,
    controlParams: params
  });

  assert.equal(firstStep.accepted, true);
  assert.equal(firstStep.loopStatus, 'continue');
  assert.equal(firstStep.addedSubgoals.length, 1);
  assert.equal(firstStep.actionStepPool.length, 1);
  assert.equal(firstStep.terminationReason, null);
  assert.equal(firstStep.trace.length, 1);
  assert.ok(firstStep.trigger && firstStep.trigger.triggered === true);
  assert.equal(firstStep.trigger.lowConfidence, true);
  assert.equal(firstStep.trigger.highUncertainty, false);
  const firstPlaceholder = firstStep.addedSubgoals[0];
  assert.equal(firstPlaceholder.kind, 'adaptive-evidence-loop-control/subgoal-placeholder');
  assert.equal(firstPlaceholder.id, positiveRun + ':subgoal:1');
  assert.equal(firstPlaceholder.insertedAtDepth, 0);
  assert.equal(firstPlaceholder.status, 'pending');
  assert.equal(firstPlaceholder.content, null);
  assert.equal(firstPlaceholder.trigger.lowConfidence, true);
  assert.equal(firstPlaceholder.trigger.highUncertainty, false);
  assert.equal(firstStep.trace[0].evidenceGraph.consistency, 0.4);
  assert.equal(firstStep.trace[0].insertedSubgoals.length, 1);
  assert.equal(firstStep.trace[0].terminationReason, null);

  const activeState = await callTool(inspectTool, { runId: positiveRun });
  assert.equal(activeState.found, true);
  assert.equal(activeState.loopStatus, 'active');
  assert.equal(activeState.terminated, false);
  assert.equal(activeState.actionStepPool.length, 1);
  assert.equal(activeState.trace.length, 1);

  const consistencyTerm = await callTool(stepTool, {
    runId: positiveRun,
    enabled: true,
    stepResult: { confidence: 0.1, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.9, nodeRef: 'synthetic-node-2' },
    actionStepPool: firstStep.actionStepPool,
    hypoteses: [{ id: 'h1' }],
    depth: 1,
    controlParams: params
  });

  assert.equal(consistencyTerm.accepted, true);
  assert.equal(consistencyTerm.loopStatus, 'terminated');
  assert.equal(consistencyTerm.addedSubgoals.length, 0);
  assert.equal(consistencyTerm.actionStepPool.length, 1);
  assert.ok(typeof consistencyTerm.terminationReason === 'string' && consistencyTerm.terminationReason.indexOf('consist') >= 0);
  assert.equal(consistencyTerm.terminationCondition.kind, 'consistency');
  assert.equal(consistencyTerm.terminationCondition.observed, 0.9);
  assert.equal(consistencyTerm.terminationCondition.threshold, 0.9);
  assert.equal(consistencyTerm.trace.length, 2);

  const afterConsistencyTerm = await callTool(stepTool, {
    runId: positiveRun,
    enabled: true,
    stepResult: { confidence: 0.1, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.1 },
    actionStepPool: consistencyTerm.actionStepPool,
    hypoteses: [{ id: 'h1' }],
    depth: 2,
    controlParams: params
  });

  assert.equal(afterConsistencyTerm.loopStatus, 'terminated');
  assert.equal(afterConsistencyTerm.addedSubgoals.length, 0);
  assert.equal(afterConsistencyTerm.actionStepPool.length, 1);
  assert.equal(afterConsistencyTerm.trace.length, 2);
  assert.ok(typeof afterConsistencyTerm.terminationReason === 'string' && afterConsistencyTerm.terminationReason.indexOf('consist') >= 0);

  const terminatedState = await callTool(inspectTool, { runId: positiveRun });
  assert.equal(terminatedState.found, true);
  assert.equal(terminatedState.loopStatus, 'terminated');
  assert.equal(terminatedState.terminated, true);
  assert.equal(terminatedState.actionStepPool.length, 1);
  assert.equal(terminatedState.trace.length, 2);

  const uncertaintyRun = makeId('adaptive-uncertainty-positive');
  const basePoolId = makeId('baseline-step');
  const firstUncertaintyStep = await callTool(stepTool, {
    runId: uncertaintyRun,
    enabled: true,
    stepResult: { confidence: 0.8, uncertainty: 0.7 },
    evidenceGraph: { consistency: 0.2, nodeRef: 'synthetic-node-u1' },
    actionStepPool: [{ id: basePoolId }],
    hypoteses: [{ id: 'h2' }],
    depth: 1,
    controlParams: params
  });

  assert.equal(firstUncertaintyStep.accepted, true);
  assert.equal(firstUncertaintyStep.loopStatus, 'continue');
  assert.equal(firstUncertaintyStep.addedSubgoals.length, 1);
  assert.equal(firstUncertaintyStep.actionStepPool.length, 2);
  assert.equal(firstUncertaintyStep.trigger.lowConfidence, false);
  assert.equal(firstUncertaintyStep.trigger.highUncertainty, true);
  const uncertaintyPlaceholder = firstUncertaintyStep.addedSubgoals[0];
  assert.equal(uncertaintyPlaceholder.id, uncertaintyRun + ':subgoal:1');
  assert.equal(uncertaintyPlaceholder.insertedAtDepth, 1);
  assert.equal(uncertaintyPlaceholder.trigger.lowConfidence, false);
  assert.equal(uncertaintyPlaceholder.trigger.highUncertainty, true);
  assert.equal(firstUncertaintyStep.trace.length, 1);
  assert.equal(firstUncertaintyStep.trace[0].insertedSubgoals.length, 1);

  const depthTerm = await callTool(stepTool, {
    runId: uncertaintyRun,
    enabled: true,
    stepResult: { confidence: 0.1, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.2 },
    actionStepPool: firstUncertaintyStep.actionStepPool,
    hypoteses: [{ id: 'h2' }],
    depth: 3,
    controlParams: params
  });

  assert.equal(depthTerm.accepted, true);
  assert.equal(depthTerm.loopStatus, 'terminated');
  assert.equal(depthTerm.addedSubgoals.length, 0);
  assert.equal(depthTerm.actionStepPool.length, 2);
  assert.ok(typeof depthTerm.terminationReason === 'string' && depthTerm.terminationReason.indexOf('depth') >= 0);
  assert.equal(depthTerm.terminationCondition.kind, 'max-depth');
  assert.equal(depthTerm.terminationCondition.observedDepth, 3);
  assert.equal(depthTerm.terminationCondition.maxReasoningDepth, 3);
  assert.equal(depthTerm.trace.length, 2);

  const depthTerminatedState = await callTool(inspectTool, { runId: uncertaintyRun });
  assert.equal(depthTerminatedState.found, true);
  assert.equal(depthTerminatedState.loopStatus, 'terminated');
  assert.equal(depthTerminatedState.terminated, true);
  assert.ok(typeof depthTerminatedState.terminationReason === 'string' && depthTerminatedState.terminationReason.indexOf('depth') >= 0);
  assert.equal(depthTerminatedState.terminationCondition.kind, 'max-depth');
  assert.equal(depthTerminatedState.terminationCondition.observedDepth, 3);
  assert.equal(depthTerminatedState.terminationCondition.maxReasoningDepth, 3);
  assert.equal(depthTerminatedState.actionStepPool.length, 2);
  assert.equal(depthTerminatedState.trace.length, 2);

  const disabledRun = makeId('adaptive-disabled');
  const disabledStep = await callTool(stepTool, {
    runId: disabledRun,
    enabled: false,
    stepResult: { confidence: 0.2, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.2 },
    actionStepPool: [{ id: makeId('disabled-baseline') }],
    hypoteses: [{ id: 'h3' }],
    depth: 0,
    controlParams: params
  });

  assert.equal(disabledStep.loopStatus, 'disabled');
  assert.equal(disabledStep.addedSubgoals.length, 0);
  assert.equal(disabledStep.actionStepPool.length, 1);
  assert.equal(disabledStep.trace.length, 0);
  assert.equal(disabledStep.terminationReason, null);

  const disabledState = await callTool(inspectTool, { runId: disabledRun });
  assert.equal(disabledState.found, false);
  assert.equal(disabledState.actionStepPool.length, 0);

  const nonTriggerRun = makeId('adaptive-no-trigger');
  const nonTriggerStep = await callTool(stepTool, {
    runId: nonTriggerRun,
    enabled: true,
    stepResult: { confidence: 0.8, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.2 },
    actionStepPool: [],
    hypoteses: [{ id: 'h4' }],
    depth: 0,
    controlParams: params
  });

  assert.equal(nonTriggerStep.accepted, true);
  assert.equal(nonTriggerStep.loopStatus, 'continue');
  assert.equal(nonTriggerStep.addedSubgoals.length, 0);
  assert.equal(nonTriggerStep.actionStepPool.length, 0);
  assert.equal(nonTriggerStep.trigger.triggered, false);
  assert.equal(nonTriggerStep.trace.length, 1);
  assert.equal(nonTriggerStep.trace[0].trigger.triggered, false);

  const nonTriggerState = await callTool(inspectTool, { runId: nonTriggerRun });
  assert.equal(nonTriggerState.found, true);
  assert.equal(nonTriggerState.loopStatus, 'active');
  assert.equal(nonTriggerState.actionStepPool.length, 0);
  assert.equal(nonTriggerState.trace.length, 1);

  const missingParamsRun = makeId('adaptive-missing-depth');
  const missingParams = {
    lowConfidenceMax: 0.4,
    highUncertaintyMin: 0.7,
    sufficentConsistencyMin: 0.9
  };
  const stoppedStep = await callTool(stepTool, {
    runId: missingParamsRun,
    enabled: true,
    stepResult: { confidence: 0.1, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.1 },
    actionStepPool: [],
    hypoteses: [],
    depth: 0,
    controlParams: missingParams
  });

  assert.equal(stoppedStep.accepted, false);
  assert.equal(stoppedStep.loopStatus, 'stopped');
  assert.equal(stoppedStep.addedSubgoals.length, 0);
  assert.equal(stoppedStep.missingConfig.length, 1);
  assert.equal(stoppedStep.missingConfig[0], 'controlParams.maxReasoningDepth');
  assert.equal(stoppedStep.invalidConfig.length, 0);
  assert.equal(stoppedStep.trace.length, 0);

  const stoppedState = await callTool(inspectTool, { runId: missingParamsRun });
  assert.equal(stoppedState.found, false);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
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

  const stepTool = 'adaptive-evidence-loop-control_step';
  const runId = 'adaptive-integration:' + globalThis.crypto.randomUUID();

  const args = {
    runId,
    enabled: true,
    stepResult: { confidence: 0.2, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.35, nodeRef: 'integration-node' },
    actionStepPool: [],
    hypoteses: [{ id: 'h-int' }],
    depth: 0,
    controlParams: {
      lowConfidenceMax: 0.4,
      highUncertaintyMin: 0.7,
      sufficentConsistencyMin: 0.9,
      maxReasoningDepth: 3
    }
  };

  const result = await runTask({
    prompt: 'Apply one synthetic adaptive evidence loop control step.',
    responses: [
      { tool: stepTool, arguments: args },
      'Synthetic adaptive evidence loop integration check completed.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests));
  assert.ok(result.requests.length >= 2, 'expected at least one tool call turn and a final turn');

  const call = result.events.find((event) => event.type === 'tool/call' && event.data.name === stepTool);
  assert.ok(call && call.data && call.data.callId, 'expected tool call event for step tool');

  const message = result.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'expected tool result associated with the step tool call');
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object');
  assert.equal(payload.accepted, true);
  assert.equal(payload.loopStatus, 'continue');
  assert.equal(payload.addedSubgoals.length, 1);
  assert.equal(payload.actionStepPool.length, 1);
  assert.equal(payload.terminationReason, null);
  assert.equal(payload.trace.length, 1);
  assert.equal(payload.trigger.triggered, true);
  assert.equal(payload.trigger.lowConfidence, true);
  assert.equal(payload.trigger.highUncertainty, false);
  assert.equal(payload.addedSubgoals[0].kind, 'adaptive-evidence-loop-control/subgoal-placeholder');
  assert.equal(payload.addedSubgoals[0].id, runId + ':subgoal:1');
  assert.equal(payload.addedSubgoals[0].content, null);
  assert.equal(payload.trace[0].evidenceGraph.consistency, 0.35);
  assert.equal(payload.trace[0].insertedSubgoals.length, 1);
}
