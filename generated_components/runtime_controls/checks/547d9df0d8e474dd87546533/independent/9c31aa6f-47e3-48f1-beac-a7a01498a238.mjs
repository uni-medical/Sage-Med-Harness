export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const toolName = 'pending_subtask_adaptive_schedule';
  const suffix = globalThis.crypto.randomUUID();
  const sessionId = 'pssa-runtime-' + suffix;
  const idA = 'T1-' + suffix;
  const idB = 'T2-' + suffix;
  const idC = 'T3-' + suffix;
  const idD = 'T4-' + suffix;

  async function callTool(input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch missing');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool result missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  try {
    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'tool definitions missing');
    assert.ok(definitions.some((d) => d.name === toolName), 'registered tool missing');

    const priorInstruction = { kind: 'baseline-' + suffix, targetSubtaskId: idA };
    const recorded = await callTool({
      action: 'record_prior_round',
      sessionId,
      taskGroup: [idA, idB, idC],
      pendingSet: [idA, idB, idC],
      currentSubtaskId: idA,
      inquiryInstruction: priorInstruction
    });
    assert.equal(recorded.ok, true);
    assert.deepEqual(recorded.state.pendingSet, [idA, idB, idC]);

    const dialogContext = { round: 2, synthetic: true, tag: suffix };
    const syntheticCaseState = { section: 'synthetic', tag: suffix };
    // Independent derivation: idA score 0.95 > 0.85 is removed; idB 0.4 and idC 0.5 remain;
    // among [idB, idC] external priorities 1 and 3 select idC.
    const expectedInstruction = {
      kind: 'pending-subtask-inquiry',
      targetSubtaskId: idC,
      dialogContext,
      syntheticCaseState
    };

    const processed = await callTool({
      action: 'process_round',
      sessionId,
      taskGroup: [idA, idB, idC],
      scores: { [idA]: 0.95, [idB]: 0.4, [idC]: 0.5 },
      priorityBySubtask: { [idA]: 10, [idB]: 1, [idC]: 3 },
      dialogContext,
      syntheticCaseState
    });
    assert.equal(processed.ok, true);
    assert.equal(processed.applied, true);
    assert.deepEqual(processed.removed, [idA]);
    assert.deepEqual(processed.pendingSet, [idB, idC]);
    assert.equal(processed.currentSubtaskId, idC);
    assert.deepEqual(processed.inquiryInstruction, expectedInstruction);

    const read = await callTool({ action: 'read_state', sessionId });
    assert.equal(read.ok, true);
    assert.deepEqual(read.state.pendingSet, [idB, idC]);
    assert.equal(read.state.currentSubtaskId, idC);
    assert.deepEqual(read.inquiryInstruction, expectedInstruction);

    const service = ctx.reflect.get('pendingSubtaskAdaptiveSchedule');
    assert.ok(service && typeof service.getInquiryInstruction === 'function', 'service missing');
    assert.equal(typeof service.recordPriorRound, 'function');
    assert.equal(typeof service.processRound, 'function');
    assert.equal(typeof service.readState, 'function');
    assert.equal(typeof service.clear, 'function');
    assert.deepEqual(service.getInquiryInstruction(sessionId), expectedInstruction);
    assert.deepEqual(service.readState(sessionId), read.state);

    // Boundary: score exactly 0.85 has no rule in the source; must refuse rather than invent a rule.
    const equalThreshold = await callTool({
      action: 'process_round',
      sessionId,
      taskGroup: [idA, idB, idC],
      scores: { [idB]: 0.85, [idC]: 0.5 },
      priorityBySubtask: { [idB]: 1, [idC]: 3 },
      dialogContext,
      syntheticCaseState
    });
    assert.equal(equalThreshold.ok, false);
    assert.equal(equalThreshold.applied, false);
    assert.ok(String(equalThreshold.reason).includes('score-equals-threshold-unspecified'));

    const afterReject = await callTool({ action: 'read_state', sessionId });
    assert.deepEqual(afterReject.state.pendingSet, [idB, idC]);
    assert.equal(afterReject.state.currentSubtaskId, idC);
    assert.deepEqual(afterReject.inquiryInstruction, expectedInstruction);

    // Boundary: changed task group must not inherit or mutate the previous pending set.
    const changedGroup = await callTool({
      action: 'process_round',
      sessionId,
      taskGroup: [idA, idB, idC, idD],
      scores: { [idA]: 0.1, [idB]: 0.1, [idC]: 0.1 },
      priorityBySubtask: { [idA]: 1, [idB]: 2, [idC]: 3 },
      dialogContext,
      syntheticCaseState
    });
    assert.equal(changedGroup.ok, false);
    assert.equal(changedGroup.applied, false);
    assert.equal(changedGroup.reason, 'task-group-changed');

    const afterGroupChange = await callTool({ action: 'read_state', sessionId });
    assert.deepEqual(afterGroupChange.state.pendingSet, [idB, idC]);
    assert.equal(afterGroupChange.state.currentSubtaskId, idC);
    assert.deepEqual(afterGroupChange.inquiryInstruction, expectedInstruction);
  } finally {
    try {
      await callTool({ action: 'clear', sessionId });
    } catch (error) {
      void error;
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const toolName = 'pending_subtask_adaptive_schedule';
  const suffix = globalThis.crypto.randomUUID();
  const idA = 'R1-' + suffix;
  const idB = 'R2-' + suffix;
  const idC = 'R3-' + suffix;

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

  const priorInstruction = { kind: 'baseline-' + suffix, targetSubtaskId: idA };
  const dialogContext = { round: 2, synthetic: true, tag: suffix };
  const syntheticCaseState = { section: 'synthetic', tag: suffix };
  // Independent derivation: idA score 0.95 > 0.85 is removed; idB 0.4 and idC 0.5 remain;
  // among [idB, idC] external priorities 1 and 3 select idC.
  const expectedInstruction = {
    kind: 'pending-subtask-inquiry',
    targetSubtaskId: idC,
    dialogContext,
    syntheticCaseState
  };

  const result = await runTask({
    prompt: 'Run the abstract pending-subtask scheduling check using only synthetic task identifiers.',
    responses: [
      {
        tool: toolName,
        arguments: {
          action: 'record_prior_round',
          taskGroup: [idA, idB, idC],
          pendingSet: [idA, idB, idC],
          currentSubtaskId: idA,
          inquiryInstruction: priorInstruction
        }
      },
      {
        tool: toolName,
        arguments: {
          action: 'process_round',
          taskGroup: [idA, idB, idC],
          scores: { [idA]: 0.95, [idB]: 0.4, [idC]: 0.5 },
          priorityBySubtask: { [idA]: 10, [idB]: 1, [idC]: 3 },
          dialogContext,
          syntheticCaseState
        }
      },
      'Synthetic scheduling check complete.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'task result requests missing');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests');
  assert.ok(Array.isArray(result.events), 'task result events missing');

  const calls = result.events.filter((e) => e.type === 'tool/call' && e.data.name === toolName);
  assert.equal(calls.length, 2);

  const firstMessage = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === calls[0].data.callId
  )?.data?.message;
  assert.ok(firstMessage, 'first tool result message missing');
  assert.notEqual(firstMessage.isError, true);
  const firstPayload = unwrap(firstMessage.content);
  assert.equal(firstPayload.ok, true);
  assert.equal(firstPayload.state.currentSubtaskId, idA);
  assert.deepEqual(firstPayload.state.pendingSet, [idA, idB, idC]);

  const secondMessage = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === calls[1].data.callId
  )?.data?.message;
  assert.ok(secondMessage, 'second tool result message missing');
  assert.notEqual(secondMessage.isError, true);
  const secondPayload = unwrap(secondMessage.content);
  assert.equal(secondPayload.ok, true);
  assert.equal(secondPayload.applied, true);
  assert.deepEqual(secondPayload.removed, [idA]);
  assert.deepEqual(secondPayload.pendingSet, [idB, idC]);
  assert.equal(secondPayload.currentSubtaskId, idC);
  assert.deepEqual(secondPayload.inquiryInstruction, expectedInstruction);
}
