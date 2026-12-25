export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const callTool = async (name, args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool call result missing for ' + name);
    return hit.result;
  };

  const suffix = globalThis.crypto.randomUUID();
  const unsetCaseId = 'RT-unset-' + suffix;
  const passingId = 'RT-pass-' + suffix;
  const coveredId = 'RT-covered-' + suffix;
  const lowId = 'RT-low-' + suffix;
  const disabledId = 'RT-disabled-' + suffix;
  const invalidId = 'RT-invalid-' + suffix;
  const planMarker = 'RT-plan-marker-' + suffix;
  const planEvent = { category: 'synthetic-followup', marker: planMarker };

  const unsetRecord = await callTool('discrepancy_buffer_record', {
    caseId: unsetCaseId,
    planEvent,
    coverage_gate: false,
    confidence: 0.9
  });
  assert.equal(unsetRecord.isError, false, unsetRecord.error?.message);
  assert.equal(unsetRecord.value.allowed, false);
  assert.equal(unsetRecord.value.recorded, false);
  assert.equal(unsetRecord.value.buffer_flag, false);

  const unsetReplay = await callTool('discrepancy_buffer_replay', {});
  assert.equal(unsetReplay.isError, false, unsetReplay.error?.message);
  assert.equal(unsetReplay.value.allowed, false);
  assert.equal(unsetReplay.value.replayed, false);
  assert.equal(unsetReplay.value.replayedCaseIds.length, 0);
  assert.equal(unsetReplay.value.results.length, 0);

  const afterUnsetText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.equal(afterUnsetText.includes(unsetCaseId), false);

  const controlOn = await callTool('discrepancy_buffer_control', { enabled: true });
  assert.equal(controlOn.isError, false, controlOn.error?.message);
  assert.equal(controlOn.value.ok, true);

  const beforeText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.equal(beforeText.includes(passingId), false);

  const covered = await callTool('discrepancy_buffer_record', {
    caseId: coveredId,
    planEvent,
    coverage_gate: true,
    confidence: 0.95
  });
  assert.equal(covered.isError, false, covered.error?.message);
  assert.equal(covered.value.allowed, true);
  assert.equal(covered.value.recorded, false);
  assert.equal(covered.value.buffer_flag, false);
  const countAfterCovered = covered.value.bufferedCount;

  const low = await callTool('discrepancy_buffer_record', {
    caseId: lowId,
    planEvent,
    coverage_gate: false,
    confidence: 0.79
  });
  assert.equal(low.isError, false, low.error?.message);
  assert.equal(low.value.allowed, true);
  assert.equal(low.value.recorded, false);
  assert.equal(low.value.buffer_flag, false);
  assert.equal(low.value.bufferedCount, countAfterCovered);

  // 原文阈值：coverage_gate=False 且 confidence≥0.8 才进入 buffer；0.8 为闭区间边界。
  const recorded = await callTool('discrepancy_buffer_record', {
    caseId: passingId,
    planEvent,
    coverage_gate: false,
    confidence: 0.8
  });
  assert.equal(recorded.isError, false, recorded.error?.message);
  assert.equal(recorded.value.allowed, true);
  assert.equal(recorded.value.recorded, true);
  assert.equal(recorded.value.buffer_flag, true);
  assert.equal(recorded.value.bufferedCount, countAfterCovered + 1);
  assert.equal(recorded.value.reason, null);

  const afterRecordText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterRecordText.includes(passingId), 'buffered case must appear in assembled system prompt');
  assert.equal(afterRecordText.includes(coveredId), false);
  assert.equal(afterRecordText.includes(lowId), false);
  assert.equal(afterRecordText.includes(planMarker), false, 'planEvent must not be injected before replay trigger');

  const duplicateMarker = planMarker + '-duplicate';
  const duplicate = await callTool('discrepancy_buffer_record', {
    caseId: passingId,
    planEvent: { category: 'synthetic-followup', marker: duplicateMarker },
    coverage_gate: false,
    confidence: 0.95
  });
  assert.equal(duplicate.isError, false, duplicate.error?.message);
  assert.equal(duplicate.value.allowed, true);
  assert.equal(duplicate.value.recorded, false);
  assert.equal(duplicate.value.reason, 'caseId already buffered');
  assert.equal(duplicate.value.bufferedCount, countAfterCovered + 1);
  const afterDuplicateText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.equal(afterDuplicateText.includes(duplicateMarker), false);

  const invalid = await callTool('discrepancy_buffer_record', {
    caseId: invalidId,
    planEvent,
    coverage_gate: false,
    confidence: 1.5
  });
  assert.equal(invalid.isError, true);
  assert.ok(invalid.error, 'invalid plan check must produce a protocol error');
  const afterInvalidText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.equal(afterInvalidText.includes(invalidId), false);
  assert.ok(afterInvalidText.includes(passingId));

  const replay = await callTool('discrepancy_buffer_replay', {});
  assert.equal(replay.isError, false, replay.error?.message);
  assert.equal(replay.value.allowed, true);
  assert.equal(replay.value.replayed, true);
  assert.ok(typeof replay.value.replayId === 'string' && replay.value.replayId.length > 0);
  assert.ok(replay.value.replayedCaseIds.includes(passingId), 'buffered case must be re-injected on replay');
  assert.equal(replay.value.replayedCaseIds.includes(coveredId), false);
  assert.equal(replay.value.replayedCaseIds.includes(lowId), false);
  assert.equal(replay.value.replayedCaseIds.length, replay.value.results.length);
  const ownResult = replay.value.results.find((result) => result.caseId === passingId);
  assert.ok(ownResult, 'replay result record missing for buffered case');
  assert.equal(ownResult.replayId, replay.value.replayId);
  assert.equal(ownResult.status, 're-injected');
  assert.equal(ownResult.coverage_gate, false);
  assert.equal(ownResult.confidence, 0.8);
  assert.equal(ownResult.planEvent.marker, planMarker);

  const afterReplayText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterReplayText.includes('buffer_replay retry context'));
  assert.ok(afterReplayText.includes('run=' + replay.value.replayId));
  assert.ok(afterReplayText.includes('caseId=' + passingId + '; coverage_gate=false; confidence=0.8; buffer_flag=true; replays=1'));
  assert.ok(afterReplayText.includes(planMarker));
  assert.equal(afterReplayText.includes(duplicateMarker), false);

  const replay2 = await callTool('discrepancy_buffer_replay', {});
  assert.equal(replay2.isError, false, replay2.error?.message);
  assert.equal(replay2.value.allowed, true);
  assert.equal(replay2.value.replayed, true);
  assert.ok(replay2.value.replayId !== replay.value.replayId, 'each buffer_replay must produce a distinct replayId');
  const own2 = replay2.value.results.find((result) => result.caseId === passingId);
  assert.ok(own2, 'second replay result record missing for buffered case');
  assert.equal(own2.replayId, replay2.value.replayId);
  assert.equal(own2.status, 're-injected');
  const afterReplay2Text = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterReplay2Text.includes('run=' + replay2.value.replayId));
  assert.ok(afterReplay2Text.includes('caseId=' + passingId + '; coverage_gate=false; confidence=0.8; buffer_flag=true; replays=2'));

  const beforeOffText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  const controlOff = await callTool('discrepancy_buffer_control', { enabled: false });
  assert.equal(controlOff.isError, false, controlOff.error?.message);
  assert.equal(controlOff.value.ok, true);

  const offRecord = await callTool('discrepancy_buffer_record', {
    caseId: disabledId,
    planEvent,
    coverage_gate: false,
    confidence: 0.95
  });
  assert.equal(offRecord.isError, false, offRecord.error?.message);
  assert.equal(offRecord.value.allowed, false);
  assert.equal(offRecord.value.recorded, false);
  assert.equal(offRecord.value.buffer_flag, false);
  assert.equal(offRecord.value.bufferedCount, countAfterCovered + 1);

  const offReplay = await callTool('discrepancy_buffer_replay', {});
  assert.equal(offReplay.isError, false, offReplay.error?.message);
  assert.equal(offReplay.value.allowed, false);
  assert.equal(offReplay.value.replayed, false);
  assert.equal(offReplay.value.replayedCaseIds.length, 0);
  assert.equal(offReplay.value.results.length, 0);

  const afterOffText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.equal(afterOffText.includes(disabledId), false);
  assert.ok(afterOffText.includes(passingId));
  assert.ok(afterOffText.includes('run=' + replay2.value.replayId));

  const controlBack = await callTool('discrepancy_buffer_control', { enabled: true });
  assert.equal(controlBack.isError, false, controlBack.error?.message);
  assert.equal(controlBack.value.ok, true);
  assert.equal(controlBack.value.enabled, true);
  const afterBackText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.equal(afterBackText, beforeOffText, 'disabled write/replay attempts must not mutate existing buffer or replay results');

  const reenabledId = 'RT-reenabled-' + suffix;
  const reenabledRecord = await callTool('discrepancy_buffer_record', {
    caseId: reenabledId,
    planEvent,
    coverage_gate: false,
    confidence: 0.9
  });
  assert.equal(reenabledRecord.isError, false, reenabledRecord.error?.message);
  assert.equal(reenabledRecord.value.allowed, true);
  assert.equal(reenabledRecord.value.recorded, true);
  assert.equal(reenabledRecord.value.buffer_flag, true);
  assert.equal(reenabledRecord.value.bufferedCount, countAfterCovered + 2);
  const afterReenabledText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterReenabledText.includes(reenabledId), 're-enabled control must allow a new buffered case to be rendered');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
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

  const getToolRuns = (taskResult, toolName) => {
    const calls = taskResult.events.filter((event) => event.type === 'tool/call' && event.data?.name === toolName);
    return calls.map((call) => {
      const callId = call.data?.callId;
      assert.ok(callId, 'tool callId missing for ' + toolName);
      const resultEvent = taskResult.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === callId);
      assert.ok(resultEvent, 'tool result event missing for ' + toolName);
      const message = resultEvent.data.message;
      assert.ok(message.isError !== true, message.error?.message || ('tool error for ' + toolName));
      const payload = unwrap(message.content);
      return { call, message, payload };
    });
  };

  const suffix = globalThis.crypto.randomUUID();
  const passingId = 'INT-pass-' + suffix;
  const coveredId = 'INT-covered-' + suffix;
  const lowId = 'INT-low-' + suffix;
  const disabledId = 'INT-disabled-' + suffix;
  const planMarker = 'INT-plan-marker-' + suffix;
  const planEvent = { category: 'synthetic-followup', marker: planMarker };

  const task1 = await runTask({
    prompt: 'Exercise the synthetic discrepancy buffer: enable control, reject covered and low-confidence cases, buffer a high-confidence coverage failure, and trigger buffer_replay.',
    responses: [
      { tool: 'discrepancy_buffer_control', arguments: { enabled: true } },
      { tool: 'discrepancy_buffer_record', arguments: { caseId: coveredId, planEvent, coverage_gate: true, confidence: 0.95 } },
      { tool: 'discrepancy_buffer_record', arguments: { caseId: lowId, planEvent, coverage_gate: false, confidence: 0.79 } },
      { tool: 'discrepancy_buffer_record', arguments: { caseId: passingId, planEvent, coverage_gate: false, confidence: 0.8 } },
      { tool: 'discrepancy_buffer_replay', arguments: {} },
      'done'
    ]
  });
  assert.ok(task1.requests.length >= 2, 'task1 must issue multiple model requests');

  const controlRuns1 = getToolRuns(task1, 'discrepancy_buffer_control');
  assert.equal(controlRuns1.length, 1);
  assert.equal(controlRuns1[0].payload.ok, true);

  const recordRuns1 = getToolRuns(task1, 'discrepancy_buffer_record');
  assert.equal(recordRuns1.length, 3);
  assert.equal(recordRuns1[0].payload.allowed, true);
  assert.equal(recordRuns1[0].payload.recorded, false);
  assert.equal(recordRuns1[1].payload.allowed, true);
  assert.equal(recordRuns1[1].payload.recorded, false);
  assert.equal(recordRuns1[1].payload.bufferedCount, recordRuns1[0].payload.bufferedCount);
  assert.equal(recordRuns1[2].payload.allowed, true);
  assert.equal(recordRuns1[2].payload.recorded, true);
  assert.equal(recordRuns1[2].payload.buffer_flag, true);
  assert.equal(recordRuns1[2].payload.bufferedCount, recordRuns1[0].payload.bufferedCount + 1);

  const replayRuns1 = getToolRuns(task1, 'discrepancy_buffer_replay');
  assert.equal(replayRuns1.length, 1);
  const replayPayload = replayRuns1[0].payload;
  assert.equal(replayPayload.allowed, true);
  assert.equal(replayPayload.replayed, true);
  assert.ok(typeof replayPayload.replayId === 'string' && replayPayload.replayId.length > 0);
  assert.ok(replayPayload.replayedCaseIds.includes(passingId));
  assert.equal(replayPayload.replayedCaseIds.includes(coveredId), false);
  assert.equal(replayPayload.replayedCaseIds.includes(lowId), false);
  const replayedOwn = replayPayload.results.find((result) => result.caseId === passingId);
  assert.ok(replayedOwn, 'integration replay result record missing for buffered case');
  assert.equal(replayedOwn.replayId, replayPayload.replayId);
  assert.equal(replayedOwn.status, 're-injected');

  const afterTask1 = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterTask1.includes(passingId));
  assert.equal(afterTask1.includes(coveredId), false);
  assert.equal(afterTask1.includes(lowId), false);
  assert.ok(afterTask1.includes('run=' + replayPayload.replayId));
  assert.ok(afterTask1.includes(planMarker));

  const task2 = await runTask({
    prompt: 'Disable the synthetic discrepancy buffer control, attempt a high-confidence coverage-failure record and replay, then restore the control.',
    responses: [
      { tool: 'discrepancy_buffer_control', arguments: { enabled: false } },
      { tool: 'discrepancy_buffer_record', arguments: { caseId: disabledId, planEvent, coverage_gate: false, confidence: 0.95 } },
      { tool: 'discrepancy_buffer_replay', arguments: {} },
      { tool: 'discrepancy_buffer_control', arguments: { enabled: true } },
      'done'
    ]
  });
  assert.ok(task2.requests.length >= 2, 'task2 must issue multiple model requests');

  const controlRuns2 = getToolRuns(task2, 'discrepancy_buffer_control');
  assert.equal(controlRuns2.length, 2);
  assert.equal(controlRuns2[0].payload.ok, true);
  assert.equal(controlRuns2[1].payload.ok, true);

  const recordRuns2 = getToolRuns(task2, 'discrepancy_buffer_record');
  assert.equal(recordRuns2.length, 1);
  assert.equal(recordRuns2[0].payload.allowed, false);
  assert.equal(recordRuns2[0].payload.recorded, false);
  assert.equal(recordRuns2[0].payload.buffer_flag, false);

  const replayRuns2 = getToolRuns(task2, 'discrepancy_buffer_replay');
  assert.equal(replayRuns2.length, 1);
  assert.equal(replayRuns2[0].payload.allowed, false);
  assert.equal(replayRuns2[0].payload.replayed, false);
  assert.equal(replayRuns2[0].payload.replayedCaseIds.length, 0);
  assert.equal(replayRuns2[0].payload.results.length, 0);

  const afterTask2 = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.equal(afterTask2.includes(disabledId), false);
  assert.ok(afterTask2.includes(passingId));
  assert.ok(afterTask2.includes('run=' + replayPayload.replayId));
}
