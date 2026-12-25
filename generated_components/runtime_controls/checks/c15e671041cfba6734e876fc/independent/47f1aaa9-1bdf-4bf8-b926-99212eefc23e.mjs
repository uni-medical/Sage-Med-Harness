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

function watchCheck(ctx, name) {
  const records = [];
  const off = ctx.on('tools/result', (exec, res) => {
    if (exec?.name !== name) return;
    let args = exec?.arguments;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = null; } }
    records.push({ callId: exec?.callId, args, value: unwrap(res?.value), isError: res?.isError === true });
  }, { global: true });
  return { records, dispose: () => { if (typeof off === 'function') off(); } };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const gateToolName = 'medBudgetEarlyStopGate';
  const checkToolName = 'medBudgetEarlyStopCheck';
  const tokenLimit = 120000;

  const definitions = ctx.tools.definitions();
  const names = definitions.map(entry => entry?.name);
  assert.ok(names.includes(gateToolName), 'gate tool must be registered');
  assert.ok(names.includes(checkToolName), 'check tool must be registered');

  const signal = new AbortController().signal;

  async function invoke(toolName, args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'batch results must be present');
    const hit = batch.results.find(entry => entry.callId === callId);
    assert.ok(hit, 'matching tool result must be present');
    assert.ok(hit.result, 'tool result item must be present');
    return hit.result;
  }

  const base = 'med-accept-' + globalThis.crypto.randomUUID();

  // 1. Under the 120,000 limit: retrieval continues and the gate dispatches nextTool exactly once.
  const allowInnerKey = base + '-allow-inner';
  const allowItem = await invoke(gateToolName, {
    estimatedTokens: 50000,
    contextNodes: [
      { sectionId: base + '-sec-1', text: 'first' },
      { sectionId: base + '-sec-1', text: 'duplicate' }
    ],
    sessionKey: base + '-allow',
    nextTool: {
      name: checkToolName,
      arguments: { estimatedTokens: 70000, sessionKey: allowInnerKey }
    }
  });
  assert.equal(allowItem.isError, false, allowItem.error?.message);
  assert.equal(allowItem.value.halted, false);
  assert.equal(allowItem.value.phase, 'retrieval');
  assert.equal(allowItem.value.nextToolExecuted, true);
  assert.equal(allowItem.value.dedupNodeCount, 1);
  assert.equal(allowItem.value.answerSynthesisEntry, null);

  // The dispatched tool must have really executed in the host on the inner key.
  const allowInner = await invoke(checkToolName, { estimatedTokens: 0, sessionKey: allowInnerKey });
  assert.equal(allowInner.isError, false, allowInner.error?.message);
  assert.equal(allowInner.value.estimatedTokens, 70000);
  assert.equal(allowInner.value.phase, 'retrieval');
  assert.equal(allowInner.value.halted, false);

  // 2. Exact boundary: 120,000 is not strictly over the limit.
  const boundaryItem = await invoke(gateToolName, {
    estimatedTokens: tokenLimit,
    sessionKey: base + '-boundary',
    nextTool: {
      name: checkToolName,
      arguments: { estimatedTokens: 10, sessionKey: base + '-boundary-inner' }
    }
  });
  assert.equal(boundaryItem.isError, false, boundaryItem.error?.message);
  assert.equal(boundaryItem.value.halted, false);
  assert.equal(boundaryItem.value.phase, 'retrieval');
  assert.equal(boundaryItem.value.nextToolExecuted, true);
  const boundaryInner = await invoke(checkToolName, { estimatedTokens: 0, sessionKey: base + '-boundary-inner' });
  assert.equal(boundaryInner.isError, false, boundaryInner.error?.message);
  assert.equal(boundaryInner.value.estimatedTokens, 10);

  // 3. Over the limit: retrieval halts, no nextTool dispatched, answer-synthesis entry provided.
  const overInnerKey = base + '-over-inner';
  const overItem = await invoke(gateToolName, {
    estimatedTokens: 120001,
    contextNodes: [
      { sectionId: base + '-sec-2', text: 'first' },
      { sectionId: base + '-sec-2', text: 'duplicate' },
      { sectionId: base + '-sec-3', text: 'other' }
    ],
    sessionKey: base + '-over',
    nextTool: {
      name: checkToolName,
      arguments: { estimatedTokens: 70000, sessionKey: overInnerKey }
    }
  });
  assert.equal(overItem.isError, false, overItem.error?.message);
  assert.equal(overItem.value.halted, true);
  assert.equal(overItem.value.phase, 'answer-synthesis');
  assert.equal(overItem.value.nextToolExecuted, false);
  assert.equal(overItem.value.dedupNodeCount, 2);
  assert.ok(overItem.value.answerSynthesisEntry, 'answer synthesis entry must be present when halted');
  assert.equal(overItem.value.answerSynthesisEntry.phase, 'answer-synthesis');
  assert.equal(overItem.value.answerSynthesisEntry.contextNodes.length, 2);

  // The blocked nextTool must not have run: same inner key still at 0.
  const overInner = await invoke(checkToolName, { estimatedTokens: 0, sessionKey: overInnerKey });
  assert.equal(overInner.isError, false, overInner.error?.message);
  assert.equal(overInner.value.estimatedTokens, 0);
  assert.equal(overInner.value.phase, 'retrieval');

  // 4. Continued attempts in the same halted scope stay halted and keep blocking nextTool even with lower estimates.
  const afterHaltInnerKey = base + '-after-inner';
  const afterHaltItem = await invoke(gateToolName, {
    estimatedTokens: 1,
    sessionKey: base + '-over',
    nextTool: {
      name: checkToolName,
      arguments: { estimatedTokens: 80000, sessionKey: afterHaltInnerKey }
    }
  });
  assert.equal(afterHaltItem.isError, false, afterHaltItem.error?.message);
  assert.equal(afterHaltItem.value.halted, true);
  assert.equal(afterHaltItem.value.phase, 'answer-synthesis');
  assert.equal(afterHaltItem.value.nextToolExecuted, false);
  const afterHaltInner = await invoke(checkToolName, { estimatedTokens: 0, sessionKey: afterHaltInnerKey });
  assert.equal(afterHaltInner.isError, false, afterHaltInner.error?.message);
  assert.equal(afterHaltInner.value.estimatedTokens, 0);

  // 5. Session isolation: a distinct session key is unaffected by the halted one.
  const isoItem = await invoke(gateToolName, {
    estimatedTokens: 100,
    sessionKey: base + '-isolated',
    nextTool: {
      name: checkToolName,
      arguments: { estimatedTokens: 200, sessionKey: base + '-isolated-inner' }
    }
  });
  assert.equal(isoItem.isError, false, isoItem.error?.message);
  assert.equal(isoItem.value.halted, false);
  assert.equal(isoItem.value.phase, 'retrieval');
  assert.equal(isoItem.value.nextToolExecuted, true);

  // 6. Check tool records state independently.
  const recordKey = base + '-record';
  const record1 = await invoke(checkToolName, { estimatedTokens: 60000, sessionKey: recordKey });
  assert.equal(record1.isError, false, record1.error?.message);
  assert.equal(record1.value.halted, false);
  assert.equal(record1.value.phase, 'retrieval');
  const record2 = await invoke(checkToolName, { estimatedTokens: 120001, sessionKey: recordKey });
  assert.equal(record2.isError, false, record2.error?.message);
  assert.equal(record2.value.halted, true);
  assert.equal(record2.value.phase, 'answer-synthesis');

  // 7. Invalid input path: negative token estimate must be rejected.
  const invalid = await invoke(checkToolName, { estimatedTokens: -5, sessionKey: base + '-invalid' });
  assert.equal(invalid.isError, true);
  assert.ok(invalid.error, 'invalid input must carry a protocol error');
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask must be available');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask must be available');

  const gateToolName = 'medBudgetEarlyStopGate';
  const checkToolName = 'medBudgetEarlyStopCheck';
  const tokenLimit = 120000;

  // Enabled over-budget path: the model attempts a retrieval tool via the gate.
  const overKey = 'med-integ-over-' + globalThis.crypto.randomUUID();
  const overWatch = watchCheck(ctx, checkToolName);
  let overResult;
  try {
    overResult = await runTask({
    prompt: '检索患者资料并汇总答案。',
    responses: [
      {
        tool: gateToolName,
        arguments: {
          estimatedTokens: 145000,
          contextNodes: [
            { sectionId: 'sec-a', text: 'first' },
            { sectionId: 'sec-a', text: 'dup' }
          ],
          sessionKey: overKey,
          nextTool: {
            name: checkToolName,
            arguments: { estimatedTokens: 500, sessionKey: overKey + '-inner' }
          }
        }
      },
      '已完成答案合成。'
    ]
    });
  } finally {
    overWatch.dispose();
  }
  assert.ok(overResult.requests.length >= 2, 'expected at least two model requests');

  const overCall = overResult.events.find(e => e.type === 'tool/call' && e.data.name === gateToolName);
  assert.ok(overCall?.data?.callId, 'gate tool call must be present');
  const overMessage = overResult.events.find(
    e => e.type === 'tool/result' && e.data.message?.toolCallId === overCall.data.callId
  )?.data?.message;
  assert.ok(overMessage, 'gate tool result must be present');
  assert.notEqual(overMessage.isError, true);
  const overPayload = unwrap(overMessage.content);
  assert.equal(overPayload.halted, true);
  assert.equal(overPayload.phase, 'answer-synthesis');
  assert.equal(overPayload.nextToolExecuted, false);
  assert.ok(overPayload.answerSynthesisEntry);
  assert.equal(overPayload.answerSynthesisEntry.phase, 'answer-synthesis');
  assert.equal(overPayload.dedupNodeCount, 1);
  assert.equal(overPayload.estimatedTokens, 145000);

  // The inner check tool must not have been invoked in this turn.
  const overInnerCall = overResult.events.find(
    e => e.type === 'tool/call' && e.data.name === checkToolName
  );
  assert.equal(overInnerCall, undefined, 'blocked nextTool must not be dispatched after halt');
  assert.equal(overWatch.records.length, 0, 'blocked nextTool must not reach the check receiver');

  // Under-budget path: the gate must dispatch the next retrieval tool, observed as a real tool call.
  const underKey = 'med-integ-under-' + globalThis.crypto.randomUUID();
  const underInnerKey = underKey + '-inner';
  const underWatch = watchCheck(ctx, checkToolName);
  let underResult;
  try {
    underResult = await runTask({
    prompt: '检索患者资料并汇总答案。',
    responses: [
      {
        tool: gateToolName,
        arguments: {
          estimatedTokens: 80000,
          contextNodes: [{ sectionId: 'sec-u', text: 'only' }],
          sessionKey: underKey,
          nextTool: {
            name: checkToolName,
            arguments: { estimatedTokens: 90000, sessionKey: underInnerKey }
          }
        }
      },
      '继续完成检索。'
    ]
    });
  } finally {
    underWatch.dispose();
  }
  assert.ok(underResult.requests.length >= 2, 'expected at least two model requests');

  const underCall = underResult.events.find(e => e.type === 'tool/call' && e.data.name === gateToolName);
  assert.ok(underCall?.data?.callId, 'gate tool call must be present');
  const underMessage = underResult.events.find(
    e => e.type === 'tool/result' && e.data.message?.toolCallId === underCall.data.callId
  )?.data?.message;
  assert.ok(underMessage, 'gate tool result must be present');
  assert.notEqual(underMessage.isError, true);
  const underPayload = unwrap(underMessage.content);
  assert.equal(underPayload.halted, false);
  assert.equal(underPayload.phase, 'retrieval');
  assert.equal(underPayload.nextToolExecuted, true);

  // The internal dispatch must be observed at the real host receiver.
  assert.equal(underWatch.records.length, 1, 'under-budget gate must dispatch the next tool exactly once');
  const d = underWatch.records[0];
  assert.equal(typeof d.callId, 'string');
  assert.equal(d.isError, false);
  assert.equal(d.args?.estimatedTokens, 90000);
  assert.equal(d.args?.sessionKey, underInnerKey);
  assert.equal(d.value?.estimatedTokens, 90000);
  assert.equal(d.value?.halted, false);
  assert.equal(d.value?.phase, 'retrieval');

  // Exact boundary through the real turn: 120,000 must not halt.
  const boundaryKey = 'med-integ-boundary-' + globalThis.crypto.randomUUID();
  const boundaryWatch = watchCheck(ctx, checkToolName);
  let boundaryResult;
  try {
    boundaryResult = await runTask({
    prompt: '检索患者资料并汇总答案。',
    responses: [
      {
        tool: gateToolName,
        arguments: {
          estimatedTokens: tokenLimit,
          sessionKey: boundaryKey,
          nextTool: {
            name: checkToolName,
            arguments: { estimatedTokens: 10, sessionKey: boundaryKey + '-inner' }
          }
        }
      },
      '继续检索。'
    ]
    });
  } finally {
    boundaryWatch.dispose();
  }
  const boundaryCall = boundaryResult.events.find(e => e.type === 'tool/call' && e.data.name === gateToolName);
  assert.ok(boundaryCall?.data?.callId);
  const boundaryMessage = boundaryResult.events.find(
    e => e.type === 'tool/result' && e.data.message?.toolCallId === boundaryCall.data.callId
  )?.data?.message;
  assert.ok(boundaryMessage);
  assert.notEqual(boundaryMessage.isError, true);
  const boundaryPayload = unwrap(boundaryMessage.content);
  assert.equal(boundaryPayload.halted, false);
  assert.equal(boundaryPayload.phase, 'retrieval');
  assert.equal(boundaryPayload.nextToolExecuted, true);
  assert.equal(boundaryWatch.records.length, 1, 'boundary gate must dispatch the next tool exactly once');
  const bd = boundaryWatch.records[0];
  assert.equal(bd.isError, false);
  assert.equal(bd.args?.estimatedTokens, 10);
  assert.equal(bd.args?.sessionKey, boundaryKey + '-inner');
  assert.equal(bd.value?.estimatedTokens, tokenLimit);
  assert.equal(bd.value?.phase, 'retrieval');

  // Disabled/unmounted control: an over-budget retrieval request still executes in the baseline profile.
  const baselineMarker = JSON.stringify({
    estimatedTokens: 145000,
    phase: 'retrieval',
    action: 'retrieve',
    marker: 'over-budget-retrieval-continues'
  });
  const baselineResult = await runBaselineTask({
    prompt: '检索患者资料并汇总答案。',
    responses: [
      { tool: '__med_probe__', arguments: { value: baselineMarker } },
      '完成。'
    ]
  });
  assert.ok(baselineResult.requests.length >= 2, 'baseline must complete a real model turn');
  assert.equal(
    baselineResult.events.some(e => e.type === 'tool/call' && (e.data.name === gateToolName || e.data.name === checkToolName)),
    false,
    'disabled baseline must not invoke budget gate or check tools'
  );
  const baselineCall = baselineResult.events.find(
    e => e.type === 'tool/call' && e.data.name === baselineResult.probeTool
  );
  assert.ok(baselineCall?.data?.callId, 'over-budget retrieval must execute when budget gating is disabled');
  const baselineArgs = JSON.parse(baselineCall.data.arguments);
  const baselineInput = JSON.parse(baselineArgs.value);
  assert.equal(baselineInput.estimatedTokens, 145000, 'disabled control carries the same over-budget estimate');
  assert.equal(baselineInput.phase, 'retrieval');
  assert.equal(baselineInput.action, 'retrieve');
  const baselineMsg = baselineResult.events.find(
    e => e.type === 'tool/result' && e.data.message?.toolCallId === baselineCall.data.callId
  )?.data?.message;
  assert.ok(baselineMsg, 'over-budget baseline retrieval result must be present');
  assert.notEqual(baselineMsg.isError, true);
  const baselinePayload = unwrap(baselineMsg.content);
  assert.equal(baselinePayload?.observation, baselineArgs.value, 'disabled baseline retrieval must reach the host receiver');
}
