export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  } else {
    const toolName = 'intraCaseMemory';

    function makeUnique(prefix) {
      return prefix + '-' + globalThis.crypto.randomUUID();
    }

    function attemptFor(attemptId, value) {
      return {
        attemptId,
        priorityChanges: [{ objectiveId: attemptId + '-objective', from: 1, to: value }],
        dvhMetrics: { structureId: attemptId + '-structure', metric: 'synthetic-dvh', value },
        failedOrNearFailedGoals: [{ goalId: attemptId + '-goal', status: 'still-open' }]
      };
    }

    function markersFor(attempt) {
      return [
        attempt.attemptId,
        attempt.priorityChanges[0].objectiveId,
        attempt.dvhMetrics.structureId,
        attempt.failedOrNearFailedGoals[0].goalId
      ];
    }

    function collectText(value, out, seen, depth) {
      if (value === null || value === undefined || depth > 10) {
        return;
      }
      if (typeof value === 'string') {
        out.push(value);
        return;
      }
      if (typeof value !== 'object') {
        return;
      }
      if (seen.has(value)) {
        return;
      }
      seen.add(value);
      if (Array.isArray(value)) {
        for (const item of value) {
          collectText(item, out, seen, depth + 1);
        }
        return;
      }
      for (const key of Object.keys(value)) {
        collectText(value[key], out, seen, depth + 1);
      }
    }

    function assembledText(value) {
      const out = [];
      collectText(value, out, new Set(), 0);
      return out.join('\n');
    }

    async function invoke(args) {
      const callId = makeUnique('icm-call');
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal
      });
      assert.ok(batch && Array.isArray(batch.results), 'tool execution returns results');
      const hit = batch.results.find((entry) => entry.callId === callId);
      assert.ok(hit, 'tool result exists for call ' + callId);
      assert.ok(hit.result, 'tool result payload exists for call ' + callId);
      return hit.result;
    }

    async function invokeOk(args) {
      const item = await invoke(args);
      assert.equal(item.isError, false, item.error?.message);
      return item.value;
    }

    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'tool definitions returns an array');
    const installed = definitions.some((definition) => {
      if (!definition || typeof definition !== 'object') {
        return false;
      }
      return definition.name === toolName || (definition.definition && definition.definition.name === toolName);
    });
    assert.ok(installed, 'intraCaseMemory tool is registered');

    const caseA = makeUnique('icm-rt-case-a');
    const caseB = makeUnique('icm-rt-case-b');
    const attempts = [1, 2, 3, 4].map((index) => attemptFor(makeUnique('icm-rt-attempt-' + index), index + 1));

    try {
      const enabledResult = await invokeOk({ action: 'set', enabled: true });
      assert.equal(enabledResult.ok, true, enabledResult.reason);

      const resetAResult = await invokeOk({ action: 'reset', caseId: caseA });
      assert.equal(resetAResult.ok, true, resetAResult.reason);

      for (const attempt of attempts) {
        const recorded = await invokeOk({ action: 'record', caseId: caseA, attempt });
        assert.equal(recorded.ok, true, recorded.reason);
      }

      const promptText = assembledText(await ctx.systemPrompt.assemble({}));
      assert.ok(promptText.includes('[intra-case-memory]'), 'memory section header appears when enabled');
      for (const attempt of [attempts[1], attempts[2], attempts[3]]) {
        for (const marker of markersFor(attempt)) {
          assert.ok(promptText.includes(marker), 'latest attempt field appears in prompt: ' + marker);
        }
      }
      for (const marker of markersFor(attempts[0])) {
        assert.equal(promptText.includes(marker), false, 'older attempt beyond the three most recent is excluded: ' + marker);
      }

      const stateView = await invokeOk({ action: 'state' });
      assert.equal(stateView.ok, true);
      assert.equal(stateView.memory.enabled, true);
      assert.equal(stateView.memory.attemptCount, 4);
      assert.deepEqual(
        stateView.memory.latestAttempts.map((item) => item.attemptId),
        [attempts[1].attemptId, attempts[2].attemptId, attempts[3].attemptId]
      );

      const invalidItem = await invoke({
        action: 'record',
        caseId: caseA,
        attempt: {
          attemptId: makeUnique('icm-rt-invalid'),
          priorityChanges: [],
          dvhMetrics: 'not-an-array-or-object',
          failedOrNearFailedGoals: []
        }
      });
      assert.equal(invalidItem.isError, false, invalidItem.error?.message);
      assert.equal(invalidItem.value.ok, false, 'invalid attempt is rejected at the business layer');
      assert.ok(
        typeof invalidItem.value.reason === 'string' && invalidItem.value.reason.includes('dvhMetrics'),
        'invalid attempt rejection identifies dvhMetrics'
      );

      const afterInvalid = await invokeOk({ action: 'state' });
      assert.equal(afterInvalid.memory.attemptCount, 4, 'invalid attempt does not increase stored attempt count');
      assert.deepEqual(
        afterInvalid.memory.latestAttempts.map((item) => item.attemptId),
        [attempts[1].attemptId, attempts[2].attemptId, attempts[3].attemptId]
      );

      const resetBResult = await invokeOk({ action: 'reset', caseId: caseB });
      assert.equal(resetBResult.ok, true, resetBResult.reason);

      const afterBoundaryText = assembledText(await ctx.systemPrompt.assemble({}));
      assert.equal(afterBoundaryText.includes('[intra-case-memory]'), false, 'boundary reset clears injectable history');
      for (const marker of markersFor(attempts[3])) {
        assert.equal(afterBoundaryText.includes(marker), false, 'previous case attempt is invisible after reset: ' + marker);
      }

      const afterBoundaryView = await invokeOk({ action: 'state' });
      assert.equal(afterBoundaryView.memory.caseId, caseB);
      assert.equal(afterBoundaryView.memory.attemptCount, 0);
      assert.equal(afterBoundaryView.memory.latestAttempts.length, 0);

      const bAttempt = attemptFor(makeUnique('icm-rt-attempt-b'), 9);
      const recordB = await invokeOk({ action: 'record', caseId: caseB, attempt: bAttempt });
      assert.equal(recordB.ok, true, recordB.reason);

      const newCaseText = assembledText(await ctx.systemPrompt.assemble({}));
      assert.ok(newCaseText.includes('[intra-case-memory]'), 'new case attempt makes memory section appear');
      for (const marker of markersFor(bAttempt)) {
        assert.ok(newCaseText.includes(marker), 'new case attempt field appears in prompt: ' + marker);
      }
      for (const marker of markersFor(attempts[3])) {
        assert.equal(newCaseText.includes(marker), false, 'old case attempt stays invisible after new case record: ' + marker);
      }

      const disabledResult = await invokeOk({ action: 'set', enabled: false });
      assert.equal(disabledResult.ok, true, disabledResult.reason);

      const disabledText = assembledText(await ctx.systemPrompt.assemble({}));
      assert.equal(disabledText.includes('[intra-case-memory]'), false, 'disabled memory section is not injected');
      for (const marker of markersFor(bAttempt)) {
        assert.equal(disabledText.includes(marker), false, 'disabled memory does not inject prior attempt: ' + marker);
      }

      const disabledView = await invokeOk({ action: 'state' });
      assert.equal(disabledView.memory.enabled, false);
      assert.equal(disabledView.memory.attemptCount, 1);
      assert.equal(disabledView.memory.latestAttempts.length, 0);

      const reEnabledResult = await invokeOk({ action: 'set', enabled: true });
      assert.equal(reEnabledResult.ok, true, reEnabledResult.reason);
      const reEnabledText = assembledText(await ctx.systemPrompt.assemble({}));
      assert.ok(reEnabledText.includes(bAttempt.attemptId), 're-enabled memory retrieves current case attempt');
    } finally {
      try {
        await invoke({ action: 'reset' });
      } catch (_error) {
        // cleanup only
      }
      try {
        await invoke({ action: 'set', enabled: false });
      } catch (_error) {
        // cleanup only
      }
    }
  }
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (_error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (_error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (_error) {
      return raw;
    }
  }
  return raw;
}

function collectText(value, out, seen, depth) {
  if (value === null || value === undefined || depth > 10) {
    return;
  }
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (typeof value !== 'object') {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectText(item, out, seen, depth + 1);
    }
    return;
  }
  for (const key of Object.keys(value)) {
    collectText(value[key], out, seen, depth + 1);
  }
}

function systemPromptText(request) {
  if (!request || typeof request !== 'object') {
    return '';
  }
  const out = [];
  const seen = new Set();
  for (const direct of [request.systemPrompt, request.system, request.instructions]) {
    if (direct !== undefined) {
      collectText(direct, out, seen, 0);
    }
  }
  const messages = Array.isArray(request.messages) ? request.messages : [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') {
      continue;
    }
    const role = typeof message.role === 'string' ? message.role : '';
    const type = typeof message.type === 'string' ? message.type : '';
    const kind = typeof message.kind === 'string' ? message.kind : '';
    if (
      role === 'system' ||
      role === 'developer' ||
      type === 'system' ||
      type === 'system-prompt' ||
      kind === 'system' ||
      kind === 'system-prompt'
    ) {
      collectText(message, out, seen, 0);
    }
  }
  if (out.length === 0 && typeof request.text === 'string') {
    out.push(request.text);
  }
  return out.join('\n');
}

function assertToolCalls(result, expectedCount, assert) {
  assert.ok(Array.isArray(result.events), 'runTask returns events');
  const calls = result.events.filter(
    (event) => event.type === 'tool/call' && event.data && event.data.name === 'intraCaseMemory'
  );
  assert.equal(calls.length, expectedCount, 'unexpected number of intraCaseMemory tool calls');
  for (const call of calls) {
    const callId = call.data.callId;
    assert.ok(typeof callId === 'string' && callId.length > 0, 'tool call has callId');
    const resultEvent = result.events.find(
      (event) =>
        event.type === 'tool/result' &&
        event.data &&
        event.data.message &&
        event.data.message.toolCallId === callId
    );
    assert.ok(resultEvent, 'tool result is linked to call ' + callId);
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, 'tool result is not a protocol error');
    const payload = decodeToolPayload(message.content);
    assert.equal(payload.ok, true, payload.reason);
  }
}

function makeAttemptForIntegration(attemptId, value) {
  return {
    attemptId,
    priorityChanges: [{ objectiveId: attemptId + '-objective', from: 1, to: value }],
    dvhMetrics: { structureId: attemptId + '-structure', metric: 'synthetic-dvh', value },
    failedOrNearFailedGoals: [{ goalId: attemptId + '-goal', status: 'still-open' }]
  };
}

function integrationMarkersFor(attempt) {
  return [
    attempt.attemptId,
    attempt.priorityChanges[0].objectiveId,
    attempt.dvhMetrics.structureId,
    attempt.failedOrNearFailedGoals[0].goalId
  ];
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  } else {
    const toolName = 'intraCaseMemory';

    function makeUnique(prefix) {
      return prefix + '-' + globalThis.crypto.randomUUID();
    }

    function lastRequestText(result) {
      assert.ok(result && Array.isArray(result.requests), 'runTask returns requests');
      const request = result.requests[result.requests.length - 1];
      return systemPromptText(request);
    }

    const caseA = makeUnique('icm-int-case-a');
    const attemptsA = [1, 2, 3, 4].map((index) =>
      makeAttemptForIntegration(makeUnique('icm-int-a-' + index), index + 1)
    );

    const resultA = await runTask({
      prompt: 'Verify enabled intra-case memory retrieval for synthetic case ' + caseA,
      responses: [
        { tool: toolName, arguments: { action: 'set', enabled: true } },
        { tool: toolName, arguments: { action: 'reset', caseId: caseA } },
        { tool: toolName, arguments: { action: 'record', caseId: caseA, attempt: attemptsA[0] } },
        { tool: toolName, arguments: { action: 'record', caseId: caseA, attempt: attemptsA[1] } },
        { tool: toolName, arguments: { action: 'record', caseId: caseA, attempt: attemptsA[2] } },
        { tool: toolName, arguments: { action: 'record', caseId: caseA, attempt: attemptsA[3] } },
        'Enabled intra-case memory verification complete.'
      ]
    });
    assert.ok(resultA.requests.length >= 2, 'enabled scenario runs multiple LLM requests');
    assertToolCalls(resultA, 6, assert);

    const initialText = systemPromptText(resultA.requests[0]);
    assert.equal(
      initialText.includes(attemptsA[3].attemptId),
      false,
      'initial request has no prior attempt from the active session'
    );

    const enabledText = lastRequestText(resultA);
    assert.ok(enabledText.includes('[intra-case-memory]'), 'enabled request carries the memory section');
    for (const attempt of [attemptsA[1], attemptsA[2], attemptsA[3]]) {
      for (const marker of integrationMarkersFor(attempt)) {
        assert.ok(enabledText.includes(marker), 'latest three attempt field is injected: ' + marker);
      }
    }
    for (const marker of integrationMarkersFor(attemptsA[0])) {
      assert.equal(enabledText.includes(marker), false, 'fourth attempt is not injected: ' + marker);
    }

    const caseOld = makeUnique('icm-int-case-old');
    const caseNew = makeUnique('icm-int-case-new');
    const oldAttempts = [1, 2].map((index) =>
      makeAttemptForIntegration(makeUnique('icm-int-old-' + index), index + 1)
    );
    const newAttempt = makeAttemptForIntegration(makeUnique('icm-int-new-1'), 7);

    const resultB = await runTask({
      prompt: 'Verify boundary reset between synthetic cases ' + caseOld + ' and ' + caseNew,
      responses: [
        { tool: toolName, arguments: { action: 'set', enabled: true } },
        { tool: toolName, arguments: { action: 'reset', caseId: caseOld } },
        { tool: toolName, arguments: { action: 'record', caseId: caseOld, attempt: oldAttempts[0] } },
        { tool: toolName, arguments: { action: 'record', caseId: caseOld, attempt: oldAttempts[1] } },
        { tool: toolName, arguments: { action: 'reset', caseId: caseNew } },
        { tool: toolName, arguments: { action: 'record', caseId: caseNew, attempt: newAttempt } },
        'Boundary reset verification complete.'
      ]
    });
    assert.ok(resultB.requests.length >= 2, 'boundary scenario runs multiple LLM requests');
    assertToolCalls(resultB, 6, assert);

    const boundaryText = lastRequestText(resultB);
    assert.ok(boundaryText.includes('[intra-case-memory]'), 'new case memory section appears after boundary reset');
    for (const marker of integrationMarkersFor(newAttempt)) {
      assert.ok(boundaryText.includes(marker), 'new case attempt field is injected: ' + marker);
    }
    for (const attempt of oldAttempts) {
      for (const marker of integrationMarkersFor(attempt)) {
        assert.equal(boundaryText.includes(marker), false, 'old case attempt is not injected after boundary reset: ' + marker);
      }
    }

    const caseOff = makeUnique('icm-int-case-off');
    const offAttempts = [1, 2].map((index) =>
      makeAttemptForIntegration(makeUnique('icm-int-off-' + index), index + 1)
    );

    const resultC = await runTask({
      prompt: 'Verify disabled intra-case memory for synthetic case ' + caseOff,
      responses: [
        { tool: toolName, arguments: { action: 'set', enabled: false } },
        { tool: toolName, arguments: { action: 'reset', caseId: caseOff } },
        { tool: toolName, arguments: { action: 'record', caseId: caseOff, attempt: offAttempts[0] } },
        { tool: toolName, arguments: { action: 'record', caseId: caseOff, attempt: offAttempts[1] } },
        'Disabled intra-case memory verification complete.'
      ]
    });
    assert.ok(resultC.requests.length >= 2, 'disabled scenario runs multiple LLM requests');
    assertToolCalls(resultC, 4, assert);

    const offText = lastRequestText(resultC);
    assert.equal(offText.includes('[intra-case-memory]'), false, 'disabled memory section is not injected');
    for (const attempt of offAttempts) {
      for (const marker of integrationMarkersFor(attempt)) {
        assert.equal(offText.includes(marker), false, 'disabled memory does not inject prior attempts: ' + marker);
      }
    }
  }
}
