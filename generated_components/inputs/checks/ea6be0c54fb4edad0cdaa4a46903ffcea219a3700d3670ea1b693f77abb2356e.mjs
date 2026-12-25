export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const definitions = await ctx.tools.definitions();
  assert.ok(definitions.some((definition) => definition.name === 'stageGateSwitch'), 'stageGateSwitch must be registered');

  const tag = globalThis.crypto.randomUUID();
  const stageNames = [`stage-${tag}-1`, `stage-${tag}-2`, `stage-${tag}-3`];
  const initialState = { stageNames, stageIndex: 0 };

  async function executeGate(args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'stageGateSwitch',
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    return batch.results.find((entry) => entry.callId === callId);
  }

  const heldHit = await executeGate({ state: initialState, judgment: 0 });
  assert.ok(heldHit, 'J=0 call must return a result');
  const heldItem = heldHit.result;
  assert.equal(heldItem.isError, false, heldItem.error?.message);
  const held = heldItem.value;
  assert.equal(held.advanced, false);
  assert.equal(held.previousStageIndex, 0);
  assert.equal(held.stageIndex, 0);
  assert.equal(held.nextStageOpen, false);
  assert.equal(held.gateEnabled, true);
  assert.equal(held.judgment, 0);
  assert.equal(held.stageName, stageNames[0]);
  assert.deepEqual(held.state, { stageNames, stageIndex: 0 });

  const advancedHit = await executeGate({ state: initialState, judgment: 1 });
  assert.ok(advancedHit, 'J=1 call must return a result');
  const advancedItem = advancedHit.result;
  assert.equal(advancedItem.isError, false, advancedItem.error?.message);
  const advanced = advancedItem.value;
  assert.equal(advanced.advanced, true);
  assert.equal(advanced.previousStageIndex, 0);
  assert.equal(advanced.stageIndex, 1);
  assert.equal(advanced.nextStageOpen, true);
  assert.equal(advanced.gateEnabled, true);
  assert.equal(advanced.judgment, 1);
  assert.equal(advanced.stageName, stageNames[1]);
  assert.deepEqual(advanced.state, { stageNames, stageIndex: 1 });
  assert.deepEqual(initialState, { stageNames, stageIndex: 0 });

  const secondHit = await executeGate({ state: advanced.state, judgment: 1 });
  assert.ok(secondHit, 'second advancement call must return a result');
  const secondItem = secondHit.result;
  assert.equal(secondItem.isError, false, secondItem.error?.message);
  const second = secondItem.value;
  assert.equal(second.advanced, true);
  assert.equal(second.previousStageIndex, 1);
  assert.equal(second.stageIndex, 2);
  assert.equal(second.nextStageOpen, true);
  assert.deepEqual(second.state, { stageNames, stageIndex: 2 });

  const terminalHit = await executeGate({ state: second.state, judgment: 1 });
  assert.ok(terminalHit, 'terminal-stage call must return a result');
  const terminalItem = terminalHit.result;
  assert.equal(terminalItem.isError, false, terminalItem.error?.message);
  const terminal = terminalItem.value;
  assert.equal(terminal.advanced, false);
  assert.equal(terminal.previousStageIndex, 2);
  assert.equal(terminal.stageIndex, 2);
  assert.equal(terminal.nextStageOpen, false);
  assert.deepEqual(terminal.state, { stageNames, stageIndex: 2 });

  const serializedHit = await executeGate({ state: JSON.stringify(initialState), judgment: 1 });
  assert.ok(serializedHit, 'serialized state call must return a result');
  const serializedItem = serializedHit.result;
  assert.equal(serializedItem.isError, false, serializedItem.error?.message);
  const serialized = serializedItem.value;
  assert.equal(serialized.advanced, true);
  assert.equal(serialized.previousStageIndex, 0);
  assert.equal(serialized.stageIndex, 1);
  assert.equal(serialized.nextStageOpen, true);
  assert.deepEqual(serialized.state, { stageNames, stageIndex: 1 });

  const invalidJudgmentHit = await executeGate({ state: initialState, judgment: 2 });
  assert.ok(invalidJudgmentHit, 'invalid judgment call must return a result');
  assert.equal(invalidJudgmentHit.result.isError, true);

  const duplicateName = `stage-${tag}-duplicate`;
  const invalidStateHit = await executeGate({
    state: { stageNames: [duplicateName, duplicateName], stageIndex: 0 },
    judgment: 1
  });
  assert.ok(invalidStateHit, 'invalid state call must return a result');
  assert.equal(invalidStateHit.result.isError, true);
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_err) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_err) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_err) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_err) { return raw; }
  }
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const advancedTag = globalThis.crypto.randomUUID();
  const advancedStageNames = [`integ-${advancedTag}-1`, `integ-${advancedTag}-2`, `integ-${advancedTag}-3`];
  const advancedStart = { stageNames: advancedStageNames, stageIndex: 0 };
  const advancedResult = await runTask({
    prompt: '请调用 stageGateSwitch，对给定合成阶段状态与外部判定结果 1 执行一次阶段切换。',
    responses: [
      { tool: 'stageGateSwitch', arguments: { state: advancedStart, judgment: 1 } },
      '已完成。'
    ]
  });
  assert.ok(advancedResult.requests.length >= 2, 'tool call turn must issue at least two requests');
  const advancedCall = advancedResult.events.find((event) => event.type === 'tool/call' && event.data.name === 'stageGateSwitch');
  assert.ok(advancedCall?.data?.callId, 'tool/call event must carry callId');
  const advancedMessage = advancedResult.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === advancedCall.data.callId)?.data?.message;
  assert.ok(advancedMessage, 'tool/result event must match the tool call');
  assert.notEqual(advancedMessage.isError, true);
  const advancedPayload = unwrap(advancedMessage.content);
  assert.equal(advancedPayload.advanced, true);
  assert.equal(advancedPayload.previousStageIndex, 0);
  assert.equal(advancedPayload.stageIndex, 1);
  assert.equal(advancedPayload.nextStageOpen, true);
  assert.deepEqual(advancedPayload.state, { stageNames: advancedStageNames, stageIndex: 1 });

  const heldTag = globalThis.crypto.randomUUID();
  const heldStageNames = [`integ-${heldTag}-1`, `integ-${heldTag}-2`, `integ-${heldTag}-3`];
  const heldStart = { stageNames: heldStageNames, stageIndex: 0 };
  const heldResult = await runTask({
    prompt: '请调用 stageGateSwitch，对给定合成阶段状态与外部判定结果 0 执行一次阶段切换。',
    responses: [
      { tool: 'stageGateSwitch', arguments: { state: heldStart, judgment: 0 } },
      '已完成。'
    ]
  });
  assert.ok(heldResult.requests.length >= 2, 'tool call turn must issue at least two requests');
  const heldCall = heldResult.events.find((event) => event.type === 'tool/call' && event.data.name === 'stageGateSwitch');
  assert.ok(heldCall?.data?.callId, 'tool/call event must carry callId');
  const heldMessage = heldResult.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === heldCall.data.callId)?.data?.message;
  assert.ok(heldMessage, 'tool/result event must match the tool call');
  assert.notEqual(heldMessage.isError, true);
  const heldPayload = unwrap(heldMessage.content);
  assert.equal(heldPayload.advanced, false);
  assert.equal(heldPayload.previousStageIndex, 0);
  assert.equal(heldPayload.stageIndex, 0);
  assert.equal(heldPayload.nextStageOpen, false);
  assert.deepEqual(heldPayload.state, { stageNames: heldStageNames, stageIndex: 0 });
}
