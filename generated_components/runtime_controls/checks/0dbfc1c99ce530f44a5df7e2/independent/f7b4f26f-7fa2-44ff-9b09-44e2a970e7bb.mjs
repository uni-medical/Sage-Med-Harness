function sectionTextOf(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (typeof value.body === 'string') return value.body;
  }
  return null;
}

function findSectionText(node, targetName, depth = 0, seen = []) {
  if (!node || depth > 6) return null;
  if (typeof node === 'string') return null;
  if (typeof node !== 'object') return null;
  if (seen.indexOf(node) !== -1) return null;
  seen.push(node);
  if (Array.isArray(node)) {
    for (const item of node) {
      if (item && typeof item === 'object' && item.name === targetName) {
        const text = sectionTextOf(item);
        if (text !== null) return text;
      }
      const found = findSectionText(item, targetName, depth + 1, seen);
      if (found !== null) return found;
    }
    return null;
  }
  if (node instanceof Map) {
    for (const [key, value] of node.entries()) {
      if (key === targetName) {
        const text = sectionTextOf(value);
        if (text !== null) return text;
      }
      const found = findSectionText(value, targetName, depth + 1, seen);
      if (found !== null) return found;
    }
    return null;
  }
  if (node.name === targetName) {
    const text = sectionTextOf(node);
    if (text !== null) return text;
  }
  const keys = Object.keys(node);
  if (keys.includes(targetName)) {
    const text = sectionTextOf(node[targetName]);
    if (text !== null) return text;
  }
  for (const key of keys) {
    const found = findSectionText(node[key], targetName, depth + 1, seen);
    if (found !== null) return found;
  }
  return null;
}

function textContains(node, needle, depth = 0, seen = []) {
  if (typeof node === 'string') return node.includes(needle);
  if (!node || typeof node !== 'object' || depth > 6) return false;
  if (seen.indexOf(node) !== -1) return false;
  seen.push(node);
  if (Array.isArray(node)) {
    for (const item of node) {
      if (textContains(item, needle, depth + 1, seen)) return true;
    }
    return false;
  }
  if (node instanceof Map) {
    for (const [key, value] of node.entries()) {
      if (typeof key === 'string' && key.includes(needle)) return true;
      if (textContains(value, needle, depth + 1, seen)) return true;
    }
    return false;
  }
  for (const key of Object.keys(node)) {
    if (textContains(node[key], needle, depth + 1, seen)) return true;
  }
  return false;
}

function decodeToolPayload(raw) {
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

async function callHostTool(ctx, assert, callId, args) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'preserve-unresolved-task-record-result', arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, `missing tool result for ${callId}`);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const runId = globalThis.crypto.randomUUID();
  const retaineId = `${runId}-retaine`;
  const stopId = `${runId}-stop`;
  const missingId = `${runId}-missing`;
  const invalidId = `${runId}-invalid`;
  const nonResultId = `${runId}-non-result`;
  const retaineOwner = `${runId}-owner-original`;
  const retaineDeadline = '2031-01-02T03:04:05Z';
  const retaineOwnerAttempt = `${runId}-owner-unaccepted`;
  const retaineDeadlineAttempt = '2099-01-02T03:04:05Z';
  const transferOwner = `${runId}-owner-receiver`;
  const transferDeadline = '2031-02-03T04:05:06Z';
  const stopOwner = `${runId}-stop-owner`;
  const stopDeadline = '2031-03-04T05:06:07Z';

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
  let registered = false;
  for (const def of defs) {
    if (def === 'preserve-unresolved-task-record-result') registered = true;
    if (def && typeof def === 'object' &&
      (def.name === 'preserve-unresolved-task-record-result' ||
        def.toolName === 'preserve-unresolved-task-record-result')) {
      registered = true;
    }
  }
  assert.ok(registered, 'preserve-unresolved-task-record-result is not registered');

  try {
    const baselineAssembled = await ctx.systemPrompt.assemble({});
    const baselineText = findSectionText(baselineAssembled, 'preserve-unresolved-task-unresolved-obligations') ?? '';
    assert.equal(baselineText.includes(`oblegationId=${retaineId};`), false);

    // O absent: retain unresolved obligation with explicit owner and deadline, task stays open.
    const retaineResult = await callHostTool(ctx, assert, `${runId}-call-retaine`, {
      oblegationId: retaineId,
      stage: 'result',
      outcomConfirmation: 'absent',
      owner: retaineOwner,
      deadline: retaineDeadline
    });
    assert.equal(retaineResult.ok, true);
    assert.equal(retaineResult.applied, true);
    assert.equal(retaineResult.retained, true);
    assert.equal(retaineResult.taskClosed, false);
    assert.equal(retaineResult.oblegation.oblegationId, retaineId);
    assert.equal(retaineResult.oblegation.owner, retaineOwner);
    assert.equal(retaineResult.oblegation.deadline, retaineDeadline);

    const assembledAfterRetaine = await ctx.systemPrompt.assemble({});
    const textAfterRetaine = findSectionText(assembledAfterRetaine, 'preserve-unresolved-task-unresolved-obligations');
    assert.equal(typeof textAfterRetaine, 'string', 'unresolved-obligations section not assembled');
    assert.ok(textAfterRetaine.includes(`oblegationId=${retaineId};`));
    assert.ok(textAfterRetaine.includes(retaineOwner));
    assert.ok(textAfterRetaine.includes(retaineDeadline));

    // Existing obligation keeps original owner and deadline when O remains absent.
    const againResult = await callHostTool(ctx, assert, `${runId}-call-retaine-again`, {
      oblegationId: retaineId,
      stage: 'result',
      outcomConfirmation: 'absent',
      owner: retaineOwnerAttempt,
      deadline: retaineDeadlineAttempt
    });
    assert.equal(againResult.ok, true);
    assert.equal(againResult.retained, true);
    assert.equal(againResult.taskClosed, false);
    assert.equal(againResult.oblegation.owner, retaineOwner);
    assert.equal(againResult.oblegation.deadline, retaineDeadline);

    // Accepted transfer updates owner while retaining the same unresolved obligation.
    const transferResult = await callHostTool(ctx, assert, `${runId}-call-transfer`, {
      oblegationId: retaineId,
      stage: 'result',
      outcomConfirmation: 'absent',
      acceptedTransferTo: transferOwner,
      deadline: transferDeadline
    });
    assert.equal(transferResult.ok, true);
    assert.equal(transferResult.applied, true);
    assert.equal(transferResult.retained, true);
    assert.equal(transferResult.taskClosed, false);
    assert.equal(transferResult.oblegation.oblegationId, retaineId);
    assert.equal(transferResult.oblegation.owner, transferOwner);
    assert.equal(transferResult.oblegation.deadline, transferDeadline);

    const assembledAfterTransfer = await ctx.systemPrompt.assemble({});
    const textAfterTransfer = findSectionText(assembledAfterTransfer, 'preserve-unresolved-task-unresolved-obligations');
    assert.equal(typeof textAfterTransfer, 'string');
    assert.ok(textAfterTransfer.includes(`oblegationId=${retaineId};`));
    assert.ok(textAfterTransfer.includes(transferOwner));
    assert.equal(textAfterTransfer.includes(retaineOwner), false);

    // O present: task completed and retained obligation removed from context.
    const completedResult = await callHostTool(ctx, assert, `${runId}-call-present`, {
      oblegationId: retaineId,
      stage: 'result',
      outcomConfirmation: 'present'
    });
    assert.equal(completedResult.ok, true);
    assert.equal(completedResult.applied, true);
    assert.equal(completedResult.retained, false);
    assert.equal(completedResult.taskClosed, true);
    assert.equal(completedResult.oblegation, null);

    const assembledAfterComplete = await ctx.systemPrompt.assemble({});
    const textAfterComplete = findSectionText(assembledAfterComplete, 'preserve-unresolved-task-unresolved-obligations');
    assert.equal(typeof textAfterComplete, 'string');
    assert.equal(textAfterComplete.includes(`oblegationId=${retaineId};`), false);

    // Explicit documented stopping condition closes and removes the obligation.
    const stopRetaine = await callHostTool(ctx, assert, `${runId}-call-stop-retaine`, {
      oblegationId: stopId,
      stage: 'result',
      outcomConfirmation: 'absent',
      owner: stopOwner,
      deadline: stopDeadline
    });
    assert.equal(stopRetaine.retained, true);
    assert.equal(stopRetaine.taskClosed, false);

    const assembledBeforeStop = await ctx.systemPrompt.assemble({});
    const textBeforeStop = findSectionText(assembledBeforeStop, 'preserve-unresolved-task-unresolved-obligations');
    assert.ok(textBeforeStop.includes(`oblegationId=${stopId};`));

    const stoppedResult = await callHostTool(ctx, assert, `${runId}-call-stop`, {
      oblegationId: stopId,
      stage: 'result',
      outcomConfirmation: 'absent',
      documentedStoppingCondition: `${runId}-documented-stop`
    });
    assert.equal(stoppedResult.ok, true);
    assert.equal(stoppedResult.applied, true);
    assert.equal(stoppedResult.retained, false);
    assert.equal(stoppedResult.taskClosed, true);

    const assembledAfterStop = await ctx.systemPrompt.assemble({});
    const textAfterStop = findSectionText(assembledAfterStop, 'preserve-unresolved-task-unresolved-obligations');
    assert.equal(typeof textAfterStop, 'string');
    assert.equal(textAfterStop.includes(`oblegationId=${stopId};`), false);

    // Fresh obligation without owner/deadline is rejected and not written.
    const missingResult = await callHostTool(ctx, assert, `${runId}-call-missing`, {
      oblegationId: missingId,
      stage: 'result',
      outcomConfirmation: 'absent'
    });
    assert.equal(missingResult.ok, false);
    assert.equal(missingResult.applied, false);
    assert.equal(missingResult.error, 'missing_required_fields');
    assert.ok(missingResult.missing.includes('owner'));
    assert.ok(missingResult.missing.includes('deadline'));
    assert.equal(missingResult.retained, false);

    const assembledAfterMissing = await ctx.systemPrompt.assemble({});
    const textAfterMissing = findSectionText(assembledAfterMissing, 'preserve-unresolved-task-unresolved-obligations');
    assert.equal((textAfterMissing ?? '').includes(`oblegationId=${missingId};`), false);

    // Invalid outcome confirmation is rejected.
    const invalidResult = await callHostTool(ctx, assert, `${runId}-call-invalid`, {
      oblegationId: invalidId,
      stage: 'result',
      outcomConfirmation: 'unknown'
    });
    assert.equal(invalidResult.ok, false);
    assert.equal(invalidResult.applied, false);
    assert.equal(invalidResult.error, 'invalid_outcome_confirmation');
    assert.equal(invalidResult.retained, false);

    // Non-result stage does not retain any obligation.
    const nonResult = await callHostTool(ctx, assert, `${runId}-call-non-result`, {
      oblegationId: nonResultId,
      stage: 'observation',
      outcomConfirmation: 'absent',
      owner: `${runId}-non-result-owner`,
      deadline: '2031-04-05T06:07:08Z'
    });
    assert.equal(nonResult.ok, true);
    assert.equal(nonResult.applied, false);
    assert.equal(nonResult.retained, false);
    assert.equal(nonResult.taskClosed, null);

    const assembledAfterNonResult = await ctx.systemPrompt.assemble({});
    const textAfterNonResult = findSectionText(assembledAfterNonResult, 'preserve-unresolved-task-unresolved-obligations');
    assert.equal((textAfterNonResult ?? '').includes(`oblegationId=${nonResultId};`), false);
  } finally {
    for (const id of [retaineId, stopId, missingId, invalidId, nonResultId]) {
      try {
        await callHostTool(ctx, assert, `${runId}-cleanup-${id}`, {
          oblegationId: id,
          stage: 'result',
          outcomConfirmation: 'absent',
          documentedStoppingCondition: `${runId}-cleanup`
        });
      } catch {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const runId = globalThis.crypto.randomUUID();
  const activeId = `${runId}-active`;
  const activeOwner = `${runId}-active-owner`;
  const activeDeadline = '2031-05-06T07:08:09Z';
  const completeId = `${runId}-complete`;
  const completeOwner = `${runId}-complete-owner`;
  const completeDeadline = '2031-06-07T08:09:10Z';

  const activeRun = await runTask({
    prompt: '在结果阶段缺少结果确认记录时保留未解决义务并保持任务未关闭。',
    responses: [
      {
        tool: 'preserve-unresolved-task-record-result',
        arguments: {
          oblegationId: activeId,
          stage: 'result',
          outcomConfirmation: 'absent',
          owner: activeOwner,
          deadline: activeDeadline
        }
      },
      '已记录未解决义务。'
    ]
  });
  assert.ok(activeRun.requests.length >= 2, 'expected at least two model requests in retention turn');

  const activeCall = activeRun.events.find((event) =>
    event.type === 'tool/call' && event.data && event.data.name === 'preserve-unresolved-task-record-result');
  assert.ok(activeCall && activeCall.data && activeCall.data.callId, 'tool/call event missing');
  const activeMessageEvent = activeRun.events.find((event) =>
    event.type === 'tool/result' && event.data && event.data.message &&
    event.data.message.toolCallId === activeCall.data.callId);
  assert.ok(activeMessageEvent, 'matching tool/result event missing');
  const activeMessage = activeMessageEvent.data.message;
  assert.notEqual(activeMessage.isError, true);
  const activePayload = decodeToolPayload(activeMessage.content);
  assert.equal(activePayload.ok, true);
  assert.equal(activePayload.applied, true);
  assert.equal(activePayload.retained, true);
  assert.equal(activePayload.taskClosed, false);
  assert.equal(activePayload.oblegation.oblegationId, activeId);
  assert.equal(activePayload.oblegation.owner, activeOwner);
  assert.equal(activePayload.oblegation.deadline, activeDeadline);

  const injectedPattern = `oblegationId=${activeId};`;
  assert.equal(textContains(activeRun.requests[0], injectedPattern), false, 'obligation must not be injected before tool call');
  assert.ok(textContains(activeRun.requests[1], injectedPattern), 'retained obligation must be injected into later context');
  assert.ok(textContains(activeRun.requests[1], `owner=${activeOwner};`), 'retained owner must be injected into later context');
  assert.ok(textContains(activeRun.requests[1], `deadline=${activeDeadline};`), 'retained deadline must be injected into later context');

  const completeRun = await runTask({
    prompt: '结果确认记录存在时完成任务并从上下文中移除该义务。',
    responses: [
      {
        tool: 'preserve-unresolved-task-record-result',
        arguments: {
          oblegationId: completeId,
          stage: 'result',
          outcomConfirmation: 'present',
          owner: completeOwner,
          deadline: completeDeadline
        }
      },
      '任务已完成。'
    ]
  });
  assert.ok(completeRun.requests.length >= 2, 'expected at least two model requests in completion turn');

  const completeCall = completeRun.events.find((event) =>
    event.type === 'tool/call' && event.data && event.data.name === 'preserve-unresolved-task-record-result');
  assert.ok(completeCall && completeCall.data && completeCall.data.callId, 'tool/call event missing');
  const completeMessageEvent = completeRun.events.find((event) =>
    event.type === 'tool/result' && event.data && event.data.message &&
    event.data.message.toolCallId === completeCall.data.callId);
  assert.ok(completeMessageEvent, 'matching tool/result event missing');
  const completeMessage = completeMessageEvent.data.message;
  assert.notEqual(completeMessage.isError, true);
  const completePayload = decodeToolPayload(completeMessage.content);
  assert.equal(completePayload.ok, true);
  assert.equal(completePayload.applied, true);
  assert.equal(completePayload.retained, false);
  assert.equal(completePayload.taskClosed, true);
  assert.equal(completePayload.oblegation, null);
  assert.equal(textContains(completeRun.requests[1], `oblegationId=${completeId};`), false, 'completed task must not be injected as unresolved');
}
