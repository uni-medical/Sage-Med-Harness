export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const service = ctx.reflect.get('selfConsistencySwitch');
  assert.ok(service, 'service selfConsistencySwitch is not registered');
  assert.equal(typeof service.registerHandler, 'function');
  assert.equal(typeof service.unregisterHandler, 'function');
  assert.equal(typeof service.runStage, 'function');
  const toolName = 'self-consistency-switch-run-stage';
  const stage = 'detection';
  const gradingStage = 'grading';
  const nonApplicableStage = 'attribution';
  const handlerId = newUniqueId('handler');
  const workerOnlyHandlerId = newUniqueId('handler');
  const unregisteredHandlerId = newUniqueId('handler');
  const suffix = newUniqueId('synthetic');
  const coherenceRule = 'caller rule: majority vote for discrete categories; otherwise choose the most coherent extraction';
  const baseInput = { syntheticMarker: suffix, levels: ['alpha', 2], nested: { value: 7 } };
  const inputSnapshot = JSON.parse(JSON.stringify(baseInput));
  let workerCalls = 0;
  let resolveCalls = 0;
  let seenInputs = [];
  let seenMetas = [];
  let resolveCapture = null;
  let workerOnlyCalls = 0;

  const primaryWorker = async (input, meta) => {
    workerCalls += 1;
    seenInputs.push(JSON.parse(JSON.stringify(input)));
    seenMetas.push({ runId: meta.runId, index: meta.index, stage: meta.stage, mode: meta.mode });
    input.changedByWorker = true;
    return { workerMarker: suffix, stage: meta.stage, index: meta.index, modeSeen: meta.mode };
  };

  const primaryResolve = async ({ stage: resolvedStage, coherenceRule: rule, candidates }) => {
    resolveCalls += 1;
    resolveCapture = {
      stage: resolvedStage,
      coherenceRule: rule,
      candidates: candidates.map((item) => ({ index: item.index, runId: item.runId, output: item.output }))
    };
    const ordered = candidates.slice().sort((a, b) => a.index - b.index);
    const chosen = ordered[1];
    return {
      resolvedMarker: suffix,
      resolvedSource: 'resolve',
      chosenIndex: chosen.index,
      chosenRunId: chosen.runId,
      chosenOutput: chosen.output,
      candidateIndexes: ordered.map((item) => item.index)
    };
  };

  service.registerHandler({
    handlerId,
    stage,
    worker: primaryWorker,
    resolve: primaryResolve
  });
  service.registerHandler({
    handlerId,
    stage: gradingStage,
    worker: primaryWorker,
    resolve: primaryResolve
  });
  service.registerHandler({
    handlerId,
    stage: nonApplicableStage,
    worker: primaryWorker,
    resolve: primaryResolve
  });
  service.registerHandler({
    handlerId: workerOnlyHandlerId,
    stage,
    worker: async (input, meta) => {
      workerOnlyCalls += 1;
      return { workerOnlyMarker: suffix, index: meta.index, inputMarker: input.syntheticMarker };
    }
  });

  try {
    workerCalls = 0;
    resolveCalls = 0;
    seenInputs = [];
    seenMetas = [];
    resolveCapture = null;
    const enabledItem = await callPluginTool(ctx, assert, toolName, {
      handlerId,
      stage,
      switchConfig: true,
      stageInput: baseInput,
      coherenceRule
    });
    assert.equal(enabledItem.isError, false, enabledItem.error?.message);
    const enabled = enabledItem.value;
    assert.equal(enabled.ok, true, enabled.reason);
    assert.equal(enabled.mode, 'self-consistency');
    assert.equal(workerCalls, 3);
    assert.equal(resolveCalls, 1);
    assert.equal(seenInputs.length, 3);
    for (const seen of seenInputs) assert.deepEqual(seen, inputSnapshot);
    for (const seen of seenMetas) {
      assert.equal(seen.stage, stage);
      assert.equal(seen.mode, 'self-consistency');
      assert.ok(seen.index >= 0 && seen.index <= 2);
    }
    assert.equal(new Set(seenMetas.map((meta) => meta.runId)).size, 3);
    assert.equal(countEvents(enabled.trace, 'stage-call/start'), 3);
    assert.equal(countEvents(enabled.trace, 'resolution/start'), 1);
    const callStartPositions = indexList(enabled.trace, 'stage-call/start');
    const resolutionPositions = indexList(enabled.trace, 'resolution/start');
    assert.equal(callStartPositions.length, 3);
    assert.equal(resolutionPositions.length, 1);
    for (const position of callStartPositions) {
      assert.ok(position < resolutionPositions[0], 'stage calls must precede judge resolution');
    }
    assert.ok(resolveCapture, 'resolve must be called');
    assert.equal(resolveCapture.stage, stage);
    assert.equal(resolveCapture.coherenceRule, coherenceRule);
    assert.equal(resolveCapture.candidates.length, 3);
    assert.equal(new Set(resolveCapture.candidates.map((item) => item.index)).size, 3);
    assert.equal(new Set(resolveCapture.candidates.map((item) => item.runId)).size, 3);
    for (const candidate of resolveCapture.candidates) {
      assert.ok(candidate.index >= 0 && candidate.index <= 2);
      assert.equal(candidate.output.workerMarker, suffix);
      assert.equal(candidate.output.index, candidate.index);
    }
    assert.equal(enabled.result.resolvedSource, 'resolve');
    assert.equal(enabled.result.resolvedMarker, suffix);
    assert.equal(enabled.result.chosenIndex, 1);
    assert.equal(enabled.result.chosenOutput.index, 1);
    assert.deepEqual(enabled.result.candidateIndexes, [0, 1, 2]);
    assert.deepEqual(baseInput, inputSnapshot);

    workerCalls = 0;
    resolveCalls = 0;
    resolveCapture = null;
    const gradingItem = await callPluginTool(ctx, assert, toolName, {
      handlerId,
      stage: gradingStage,
      switchConfig: true,
      stageInput: baseInput,
      coherenceRule
    });
    assert.equal(gradingItem.isError, false, gradingItem.error?.message);
    assert.equal(gradingItem.value.ok, true, gradingItem.value.reason);
    assert.equal(gradingItem.value.mode, 'self-consistency');
    assert.equal(workerCalls, 3);
    assert.equal(resolveCalls, 1);
    assert.equal(countEvents(gradingItem.value.trace, 'stage-call/start'), 3);
    assert.equal(countEvents(gradingItem.value.trace, 'resolution/start'), 1);
    assert.equal(gradingItem.value.result.resolvedSource, 'resolve');

    workerCalls = 0;
    resolveCalls = 0;
    seenInputs = [];
    seenMetas = [];
    resolveCapture = null;
    const disabledItem = await callPluginTool(ctx, assert, toolName, {
      handlerId,
      stage,
      switchConfig: false,
      stageInput: baseInput,
      coherenceRule
    });
    assert.equal(disabledItem.isError, false, disabledItem.error?.message);
    const disabled = disabledItem.value;
    assert.equal(disabled.ok, true, disabled.reason);
    assert.equal(disabled.mode, 'single-inference');
    assert.equal(workerCalls, 1);
    assert.equal(resolveCalls, 0);
    assert.equal(seenInputs.length, 1);
    assert.deepEqual(seenInputs[0], inputSnapshot);
    assert.equal(seenMetas[0].mode, 'single-inference');
    assert.equal(countEvents(disabled.trace, 'stage-call/start'), 1);
    assert.equal(countEvents(disabled.trace, 'resolution/start'), 0);
    assert.equal(disabled.result.workerMarker, suffix);
    assert.equal(disabled.result.index, 0);
    assert.equal(disabled.result.modeSeen, 'single-inference');
    assert.equal(disabled.result.resolvedSource, undefined);
    assert.deepEqual(baseInput, inputSnapshot);

    workerCalls = 0;
    resolveCalls = 0;
    resolveCapture = null;
    const nonApplicableItem = await callPluginTool(ctx, assert, toolName, {
      handlerId,
      stage: nonApplicableStage,
      switchConfig: true,
      stageInput: baseInput,
      coherenceRule
    });
    assert.equal(nonApplicableItem.isError, false, nonApplicableItem.error?.message);
    const nonApplicable = nonApplicableItem.value;
    assert.equal(nonApplicable.ok, true, nonApplicable.reason);
    assert.equal(nonApplicable.mode, 'single-inference');
    assert.equal(workerCalls, 1);
    assert.equal(resolveCalls, 0);
    assert.equal(countEvents(nonApplicable.trace, 'stage-call/start'), 1);
    assert.equal(countEvents(nonApplicable.trace, 'resolution/start'), 0);
    assert.equal(nonApplicable.result.index, 0);
    assert.equal(nonApplicable.result.modeSeen, 'single-inference');

    workerCalls = 0;
    resolveCalls = 0;
    resolveCapture = null;
    const missingCoherenceItem = await callPluginTool(ctx, assert, toolName, {
      handlerId,
      stage,
      switchConfig: true,
      stageInput: baseInput
    });
    assert.equal(missingCoherenceItem.isError, false, missingCoherenceItem.error?.message);
    const missingCoherence = missingCoherenceItem.value;
    assert.equal(missingCoherence.ok, false);
    assert.equal(missingCoherence.reason, 'missing_configuration');
    assert.ok(missingCoherence.missing.includes('coherenceRule'));
    assert.equal(workerCalls, 0);
    assert.equal(resolveCalls, 0);
    assert.ok(Array.isArray(missingCoherence.trace));

    workerOnlyCalls = 0;
    const disabledWorkerOnlyItem = await callPluginTool(ctx, assert, toolName, {
      handlerId: workerOnlyHandlerId,
      stage,
      switchConfig: false,
      stageInput: baseInput
    });
    assert.equal(disabledWorkerOnlyItem.isError, false, disabledWorkerOnlyItem.error?.message);
    const disabledWorkerOnly = disabledWorkerOnlyItem.value;
    assert.equal(disabledWorkerOnly.ok, true, disabledWorkerOnly.reason);
    assert.equal(disabledWorkerOnly.mode, 'single-inference');
    assert.equal(workerOnlyCalls, 1);
    assert.equal(countEvents(disabledWorkerOnly.trace, 'stage-call/start'), 1);
    assert.equal(countEvents(disabledWorkerOnly.trace, 'resolution/start'), 0);
    assert.equal(disabledWorkerOnly.result.workerOnlyMarker, suffix);
    assert.equal(disabledWorkerOnly.result.index, 0);
    assert.equal(disabledWorkerOnly.result.inputMarker, suffix);

    workerOnlyCalls = 0;
    const missingResolveItem = await callPluginTool(ctx, assert, toolName, {
      handlerId: workerOnlyHandlerId,
      stage,
      switchConfig: true,
      stageInput: baseInput,
      coherenceRule
    });
    assert.equal(missingResolveItem.isError, false, missingResolveItem.error?.message);
    const missingResolve = missingResolveItem.value;
    assert.equal(missingResolve.ok, false);
    assert.equal(missingResolve.reason, 'missing_configuration');
    assert.ok(missingResolve.missing.includes('resolve'));
    assert.equal(workerOnlyCalls, 0);
    assert.ok(Array.isArray(missingResolve.trace));

    const missingWorkerItem = await callPluginTool(ctx, assert, toolName, {
      handlerId: unregisteredHandlerId,
      stage,
      switchConfig: true,
      stageInput: baseInput,
      coherenceRule
    });
    assert.equal(missingWorkerItem.isError, false, missingWorkerItem.error?.message);
    const missingWorker = missingWorkerItem.value;
    assert.equal(missingWorker.ok, false);
    assert.equal(missingWorker.reason, 'missing_configuration');
    assert.ok(missingWorker.missing.includes('worker'));
    assert.ok(missingWorker.missing.includes('resolve'));
    assert.ok(Array.isArray(missingWorker.trace));

    workerCalls = 0;
    resolveCalls = 0;
    const invalidTypeItem = await callPluginTool(ctx, assert, toolName, {
      handlerId,
      stage,
      switchConfig: 'true',
      stageInput: baseInput,
      coherenceRule
    });
    assert.equal(invalidTypeItem.isError, true);
    assert.ok(invalidTypeItem.error);
    assert.equal(workerCalls, 0);
    assert.equal(resolveCalls, 0);

    service.registerHandler({
      handlerId,
      stage,
      worker: async (input, meta) => {
        workerCalls += 1;
        if (meta.index === 1) throw new Error('synthetic worker failure');
        return { workerMarker: suffix, index: meta.index };
      },
      resolve: primaryResolve
    });
    workerCalls = 0;
    resolveCalls = 0;
    resolveCapture = null;
    const failedWorkerItem = await callPluginTool(ctx, assert, toolName, {
      handlerId,
      stage,
      switchConfig: true,
      stageInput: baseInput,
      coherenceRule
    });
    assert.equal(failedWorkerItem.isError, false, failedWorkerItem.error?.message);
    const failedWorker = failedWorkerItem.value;
    assert.equal(failedWorker.ok, false);
    assert.equal(failedWorker.reason, 'stage_call_failed');
    assert.equal(workerCalls, 3);
    assert.equal(resolveCalls, 0);
    assert.equal(countEvents(failedWorker.trace, 'resolution/start'), 0);
    assert.ok(countEvents(failedWorker.trace, 'stage-call/failed') >= 1);
    assert.ok(failedWorker.trace.length > 0);

    service.registerHandler({
      handlerId,
      stage,
      worker: async (input, meta) => {
        workerCalls += 1;
        return { workerMarker: suffix, index: meta.index };
      },
      resolve: async () => {
        resolveCalls += 1;
        return 'not-an-object';
      }
    });
    workerCalls = 0;
    resolveCalls = 0;
    resolveCapture = null;
    const badResolutionItem = await callPluginTool(ctx, assert, toolName, {
      handlerId,
      stage,
      switchConfig: true,
      stageInput: baseInput,
      coherenceRule
    });
    assert.equal(badResolutionItem.isError, false, badResolutionItem.error?.message);
    const badResolution = badResolutionItem.value;
    assert.equal(badResolution.ok, false);
    assert.equal(badResolution.reason, 'invalid_resolution_output');
    assert.equal(workerCalls, 3);
    assert.equal(resolveCalls, 1);
    assert.ok(countEvents(badResolution.trace, 'resolution/failed') >= 1);
  } finally {
    service.unregisterHandler({ handlerId, stage });
    service.unregisterHandler({ handlerId, stage: gradingStage });
    service.unregisterHandler({ handlerId, stage: nonApplicableStage });
    service.unregisterHandler({ handlerId: workerOnlyHandlerId, stage });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const service = ctx.reflect.get('selfConsistencySwitch');
  assert.ok(service, 'service selfConsistencySwitch is not registered');
  const toolName = 'self-consistency-switch-run-stage';
  const stage = 'detection';
  const handlerId = newUniqueId('handler');
  const suffix = newUniqueId('synthetic');
  const coherenceRule = 'caller rule: majority vote for discrete categories; otherwise choose the most coherent extraction';
  const stageInput = { syntheticMarker: suffix, nested: { value: 11 } };
  let workerCalls = 0;
  let resolveCalls = 0;

  service.registerHandler({
    handlerId,
    stage,
    worker: async (input, meta) => {
      workerCalls += 1;
      input.changedByWorker = true;
      return { workerMarker: suffix, index: meta.index, modeSeen: meta.mode };
    },
    resolve: async ({ stage: resolvedStage, coherenceRule: rule, candidates }) => {
      resolveCalls += 1;
      const ordered = candidates.slice().sort((a, b) => a.index - b.index);
      const chosen = ordered[1];
      return {
        resolvedMarker: suffix,
        resolvedSource: 'resolve',
        stageSeen: resolvedStage,
        ruleSeen: rule,
        chosenIndex: chosen.index,
        chosenOutput: chosen.output,
        candidateIndexes: ordered.map((item) => item.index)
      };
    }
  });

  try {
    workerCalls = 0;
    resolveCalls = 0;
    const enabledResult = await runTask({
      prompt: 'Run the self-consistency switch stage tool with switchConfig enabled, then confirm completion.',
      responses: [
        {
          tool: toolName,
          arguments: {
            handlerId,
            stage,
            switchConfig: true,
            stageInput,
            coherenceRule
          }
        },
        'Completed the enabled self-consistency stage run.'
      ]
    });
    assert.ok(enabledResult.requests.length >= 2);
    const enabledPayload = getTurnToolPayload(enabledResult, assert, toolName);
    assert.ok(enabledPayload && typeof enabledPayload === 'object', 'enabled tool payload must be an object');
    assert.equal(enabledPayload.ok, true, enabledPayload.reason);
    assert.equal(enabledPayload.mode, 'self-consistency');
    assert.equal(workerCalls, 3);
    assert.equal(resolveCalls, 1);
    assert.equal(countEvents(enabledPayload.trace, 'stage-call/start'), 3);
    assert.equal(countEvents(enabledPayload.trace, 'resolution/start'), 1);
    assert.equal(enabledPayload.result.resolvedSource, 'resolve');
    assert.equal(enabledPayload.result.resolvedMarker, suffix);
    assert.equal(enabledPayload.result.stageSeen, stage);
    assert.equal(enabledPayload.result.ruleSeen, coherenceRule);
    assert.equal(enabledPayload.result.chosenIndex, 1);
    assert.equal(enabledPayload.result.chosenOutput.index, 1);
    assert.deepEqual(enabledPayload.result.candidateIndexes, [0, 1, 2]);

    workerCalls = 0;
    resolveCalls = 0;
    const disabledResult = await runTask({
      prompt: 'Run the self-consistency switch stage tool with switchConfig disabled, then confirm completion.',
      responses: [
        {
          tool: toolName,
          arguments: {
            handlerId,
            stage,
            switchConfig: false,
            stageInput,
            coherenceRule
          }
        },
        'Completed the single-inference stage run.'
      ]
    });
    assert.ok(disabledResult.requests.length >= 2);
    const disabledPayload = getTurnToolPayload(disabledResult, assert, toolName);
    assert.ok(disabledPayload && typeof disabledPayload === 'object', 'disabled tool payload must be an object');
    assert.equal(disabledPayload.ok, true, disabledPayload.reason);
    assert.equal(disabledPayload.mode, 'single-inference');
    assert.equal(workerCalls, 1);
    assert.equal(resolveCalls, 0);
    assert.equal(countEvents(disabledPayload.trace, 'stage-call/start'), 1);
    assert.equal(countEvents(disabledPayload.trace, 'resolution/start'), 0);
    assert.equal(disabledPayload.result.workerMarker, suffix);
    assert.equal(disabledPayload.result.index, 0);
    assert.equal(disabledPayload.result.modeSeen, 'single-inference');
  } finally {
    service.unregisterHandler({ handlerId, stage });
  }
}

function newUniqueId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

async function callPluginTool(ctx, assert, toolName, args) {
  const callId = newUniqueId('call');
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool result entry missing for call ' + callId);
  return hit.result;
}

function countEvents(trace, type) {
  return trace.filter((event) => event.type === type).length;
}

function indexList(trace, type) {
  const list = [];
  for (let i = 0; i < trace.length; i += 1) {
    if (trace[i].type === type) list.push(i);
  }
  return list;
}

function decodeTurnToolResult(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function getTurnToolPayload(result, assert, toolName) {
  const call = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === toolName);
  assert.ok(call, 'tool/call event for ' + toolName + ' not found');
  assert.ok(call.data && call.data.callId, 'tool/call callId missing');
  const resultEvent = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
  assert.ok(resultEvent, 'tool/result for toolCallId ' + call.data.callId + ' not found');
  const message = resultEvent.data.message;
  assert.notEqual(message.isError, true, message.error?.message);
  return decodeTurnToolResult(message.content);
}
