const CONFIGURE_TOOL = 'audit-one-review-cap-' + 'configure';
const REASON_PREFIX = 'audit-one-review-cap';

function makeUniqueId() {
  return String(globalThis.crypto.randomUUID());
}

function numericTickFromId(id) {
  const digits = String(id).replace(/[^0-9]/g, '');
  const seed = (digits.length >= 4 ? digits : digits + '1234').slice(0, 4);
  return 20 + Number(seed);
}

function makeProbeDefinition(name, onExecute) {
  return {
    name,
    description: 'Synthetic probe tool for verifying the audit review capacity guard.',
    parameters: {
      type: 'object',
      properties: {
        tick: {}
      }
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      const count = onExecute(args);
      return { probed: true, executed: count, tick: args?.tick, probe: name };
    }
  };
}

function resultOfBatch(assert, batch, callId, label) {
  assert.ok(batch && Array.isArray(batch.results), `${label}: tool batch missing results`);
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, `${label}: missing tool-call result`);
  return hit.result;
}

function denialTextOf(item) {
  const pieces = [];
  if (item && typeof item === 'object') {
    if (typeof item.error === 'string') {
      pieces.push(item.error);
    } else if (item.error && typeof item.error.message === 'string') {
      pieces.push(item.error.message);
    }
    if (typeof item.value === 'string') {
      pieces.push(item.value);
    } else if (item.value && typeof item.value === 'object') {
      if (typeof item.value.reason === 'string') pieces.push(item.value.reason);
      try { pieces.push(JSON.stringify(item.value)); } catch (error) {}
    }
    if (typeof item.message === 'string') pieces.push(item.message);
    try { pieces.push(JSON.stringify(item)); } catch (error) {}
  }
  return pieces.join(' ');
}

function assertReviewAllowed(assert, item, label) {
  assert.equal(item?.isError, false, `${label}: ${String(item?.error?.message ?? '')}`);
  assert.equal(item?.value?.probed, true, `${label}: guarded probe tool did not execute`);
}

function assertReviewBlocked(assert, item, executed, expectedExecuted, label) {
  assert.equal(executed, expectedExecuted, `${label}: blocked review must not execute guarded probe`);
  const text = denialTextOf(item);
  assert.ok(text.includes(REASON_PREFIX), `${label}: denial reason must carry audit-one-review-cap prefix, got: ${text}`);
}

function decodeResultPayload(raw) {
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

function collectMessageText(message) {
  const pieces = [];
  const push = (value) => {
    if (typeof value === 'string' && value) pieces.push(value);
  };
  if (message && typeof message === 'object') {
    if (typeof message.error === 'string') push(message.error);
    else if (message.error) {
      push(message.error.message);
      try { push(JSON.stringify(message.error)); } catch (error) {}
    }
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (typeof block === 'string') push(block);
        else if (block && typeof block.text === 'string') push(block.text);
      }
    } else if (typeof message.content === 'string') {
      push(message.content);
    }
    try { push(JSON.stringify(message)); } catch (error) {}
  }
  return pieces.join(' ');
}

function findToolResultMessage(assert, events, callEvent) {
  const hit = events.find((event) =>
    event.type === 'tool/result' && event.data?.message?.toolCallId === callEvent.data?.callId
  );
  assert.ok(hit, `missing tool/result for ${callEvent.data?.name} call ${callEvent.data?.callId}`);
  return hit.data.message;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  const runId = makeUniqueId();
  const suffix = runId.replace(/[^0-9a-f]/gi, '').slice(0, 10) || 'abc123';
  const probeA = `audit-one-review-cap-probe-a-${suffix}`;
  const probeB = `audit-one-review-cap-probe-b-${suffix}`;
  const baseTick = numericTickFromId(runId);
  let executed = 0;
  let disposeA;
  let disposeB;

  const invoke = async (toolName, args) => {
    const callId = `audit-one-review-cap-call-${makeUniqueId()}`;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    return resultOfBatch(assert, batch, callId, toolName);
  };

  try {
    disposeA = ctx.tools.register(makeProbeDefinition(probeA, () => {
      executed += 1;
      return executed;
    }));
    disposeB = ctx.tools.register(makeProbeDefinition(probeB, () => {
      executed += 1;
      return executed;
    }));

    const setFree = await invoke(CONFIGURE_TOOL, {
      capacityMode: 'unlimited',
      reviewToolName: probeA
    });
    assert.equal(setFree.isError, false, setFree.error?.message ?? '');
    assert.equal(setFree.value?.applied, true, 'unlimited configuration must be applied');

    const freeOne = await invoke(probeA, { tick: baseTick });
    assertReviewAllowed(assert, freeOne, 'unlimited first same-tick review');
    assert.equal(executed, 1, 'unlimited first review should execute once');

    const freeTwo = await invoke(probeA, { tick: baseTick });
    assertReviewAllowed(assert, freeTwo, 'unlimited second same-tick review');
    assert.equal(executed, 2, 'unlimited mode must allow every review in the same tick');

    const setCapped = await invoke(CONFIGURE_TOOL, {
      capacityMode: 'capped',
      reviewToolName: probeA
    });
    assert.equal(setCapped.isError, false, setCapped.error?.message ?? '');
    assert.equal(setCapped.value?.applied, true, 'capped configuration must be applied');

    const cappedFirst = await invoke(probeA, { tick: baseTick });
    assertReviewAllowed(assert, cappedFirst, 'capped first review in tick');
    assert.equal(executed, 3, 'first capped review should execute');

    const beforeSameTickBlock = executed;
    const cappedSecond = await invoke(probeA, { tick: baseTick });
    assertReviewBlocked(assert, cappedSecond, executed, beforeSameTickBlock, 'capped second review in same tick');

    const nextTickPass = await invoke(probeA, { tick: baseTick + 1 });
    assertReviewAllowed(assert, nextTickPass, 'new tick resets count and allows one review');
    assert.equal(executed, 4, 'first review in next tick should execute');

    const newTickSecond = await invoke(probeA, { tick: baseTick + 1 });
    assertReviewBlocked(assert, newTickSecond, executed, 4, 'second review in new tick must be blocked');

    const missingTick = await invoke(probeA, {});
    assertReviewBlocked(assert, missingTick, executed, 4, 'missing tick must fail closed');
    assert.ok(denialTextOf(missingTick).includes('tick'), 'missing tick denial should mention tick');

    const negativeTick = await invoke(probeA, { tick: -1 });
    assertReviewBlocked(assert, negativeTick, executed, 4, 'negative tick must fail closed');

    const stringTick = await invoke(probeA, { tick: String(baseTick + 2) });
    assertReviewBlocked(assert, stringTick, executed, 4, 'non-integer tick must fail closed');

    const recoveredTick = await invoke(probeA, { tick: baseTick + 2 });
    assertReviewAllowed(assert, recoveredTick, 'valid tick after rejected calls');
    assert.equal(executed, 5, 'valid review should execute after rejected calls');

    const recoveredSecond = await invoke(probeA, { tick: baseTick + 2 });
    assertReviewBlocked(assert, recoveredSecond, executed, 5, 'same-tick repeat after valid review must be blocked');

    const rename = await invoke(CONFIGURE_TOOL, {
      capacityMode: 'capped',
      reviewToolName: probeB
    });
    assert.equal(rename.isError, false, rename.error?.message ?? '');
    assert.equal(rename.value?.applied, true, 'reviewToolName change must be applied');
    assert.equal(rename.value?.reviewToolName, probeB, 'reviewToolName must update');

    const renamedFirst = await invoke(probeB, { tick: baseTick + 2 });
    assertReviewAllowed(assert, renamedFirst, 'renamed review tool must be allowed after reset');
    assert.equal(executed, 6, 'renamed tool first review should execute');

    const oldToolUnguarded = await invoke(probeA, { tick: baseTick + 2 });
    assertReviewAllowed(assert, oldToolUnguarded, 'non-configured probe tool must not be guarded');
    assert.equal(executed, 7, 'old unguarded probe should execute');

    const renamedSecond = await invoke(probeB, { tick: baseTick + 2 });
    assertReviewBlocked(assert, renamedSecond, executed, 7, 'renamed tool second same-tick review must be blocked');

    const disableCap = await invoke(CONFIGURE_TOOL, { capacityMode: 'unlimited' });
    assert.equal(disableCap.isError, false, disableCap.error?.message ?? '');
    assert.equal(disableCap.value?.applied, true, 'switching to unlim must apply');
    assert.equal(disableCap.value?.capacityMode, 'unlimited', 'capacity mode must be unlim');

    const freeAfterDisableOne = await invoke(probeB, { tick: baseTick + 2 });
    assertReviewAllowed(assert, freeAfterDisableOne, 'unlimited review one after disabling cap');
    assert.equal(executed, 8, 'first unlimited review after disabling should execute');

    const freeAfterDisableTwo = await invoke(probeB, { tick: baseTick + 2 });
    assertReviewAllowed(assert, freeAfterDisableTwo, 'unlimited review two after disabling cap');
    assert.equal(executed, 9, 'second unlimited review after disabling should execute');

    const badSelfName = await invoke(CONFIGURE_TOOL, {
      capacityMode: 'capped',
      reviewToolName: CONFIGURE_TOOL
    });
    assert.equal(badSelfName.isError, false, badSelfName.error?.message ?? '');
    assert.equal(badSelfName.value?.applied, false, 'configuration tool cannot be used as guarded tool');

    const badMode = await invoke(CONFIGURE_TOOL, { capacityMode: 'sometimes' });
    const badModeRejected = badMode.isError === true || badMode.value?.applied === false;
    assert.ok(badModeRejected, 'invalid capacityMode must be rejected');

    const stillFreeOne = await invoke(probeB, { tick: baseTick + 2 });
    assertReviewAllowed(assert, stillFreeOne, 'invalid config must not alter current mode one');
    assert.equal(executed, 10, 'first review after invalid config should execute');

    const stillFreeTwo = await invoke(probeB, { tick: baseTick + 2 });
    assertReviewAllowed(assert, stillFreeTwo, 'invalid config must not alter current mode two');
    assert.equal(executed, 11, 'second review after invalid config should execute');
  } finally {
    if (typeof disposeA === 'function') disposeA();
    if (typeof disposeB === 'function') disposeB();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  const runId = makeUniqueId();
  const suffix = runId.replace(/[^0-9a-f]/gi, '').slice(0, 10) || 'abc123';
  const probeName = `audit-one-review-cap-turn-probe-${suffix}`;
  const tickBase = numericTickFromId(runId);
  let executed = 0;
  let disposeProbe;

  try {
    disposeProbe = ctx.tools.register(makeProbeDefinition(probeName, () => {
      executed += 1;
      return executed;
    }));

    const result = await runTask({
      prompt: '请在同一会话中验证审计每 tick 复核容量门控：启用 capped 并将被控复核工具设为探针工具，随后在一个 tick 调用探针两次并在下一 tick 再调用一次，关闭上限后在同一 tick 调用两次。',
      responses: [
        { tool: CONFIGURE_TOOL, arguments: { capacityMode: 'capped', reviewToolName: probeName } },
        { tool: probeName, arguments: { tick: tickBase } },
        { tool: probeName, arguments: { tick: tickBase } },
        { tool: probeName, arguments: { tick: tickBase + 1 } },
        { tool: CONFIGURE_TOOL, arguments: { capacityMode: 'unlimited' } },
        { tool: probeName, arguments: { tick: tickBase + 2 } },
        { tool: probeName, arguments: { tick: tickBase + 2 } },
        '已完成容量门控验证。'
      ]
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(result.requests.length >= 2, 'expected at least two model requests');
    assert.ok(Array.isArray(result.events), 'runTask must return events');

    const callEvents = result.events.filter((event) =>
      event.type === 'tool/call' &&
      (event.data?.name === CONFIGURE_TOOL || event.data?.name === probeName)
    );
    assert.equal(callEvents.length, 7, 'expected seven controlled tool calls in the turn sequence');

    const expectedNames = [
      CONFIGURE_TOOL,
      probeName,
      probeName,
      probeName,
      CONFIGURE_TOOL,
      probeName,
      probeName
    ];
    for (let i = 0; i < expectedNames.length; i += 1) {
      assert.equal(callEvents[i].data?.name, expectedNames[i], `tool call ${i} name mismatch`);
    }

    const messages = callEvents.map((callEvent) =>
      findToolResultMessage(assert, result.events, callEvent)
    );
    const payloads = messages.map((message) => decodeResultPayload(message?.content));

    assert.notEqual(messages[0].isError, true, 'configure capped must not fail');
    assert.equal(payloads[0]?.applied, true, 'configure capped must apply');
    assert.equal(payloads[0]?.capacityMode, 'capped', 'configured mode must be capped');
    assert.equal(payloads[0]?.reviewToolName, probeName, 'configured review tool must match probe');

    assert.notEqual(messages[1].isError, true, 'first capped review should pass');
    assert.equal(payloads[1]?.probed, true, 'first capped review must execute probe');
    assert.equal(payloads[1]?.executed, 1, 'first capped review should be first probe execution');
    assert.equal(payloads[1]?.tick, tickBase, 'first capped review should keep tick');

    assert.notEqual(payloads[2]?.probed, true, 'second same-tick review must not execute probe');
    const blockedText = `${collectMessageText(messages[2])} ${JSON.stringify(payloads[2])}`;
    assert.ok(blockedText.includes(REASON_PREFIX), `blocked review must carry audit-one-review-cap prefix, got: ${blockedText}`);

    assert.notEqual(messages[3].isError, true, 'review in next tick should pass');
    assert.equal(payloads[3]?.probed, true, 'next-tick review must execute probe');
    assert.equal(payloads[3]?.executed, 2, 'next-tick review should be second probe execution');
    assert.equal(payloads[3]?.tick, tickBase + 1, 'next-tick review should keep new tick');

    assert.notEqual(messages[4].isError, true, 'configure unlim must not fail');
    assert.equal(payloads[4]?.applied, true, 'configure unlim must apply');
    assert.equal(payloads[4]?.capacityMode, 'unlimited', 'configured mode must be unlim');
    assert.equal(payloads[4]?.reviewToolName, probeName, 'review tool should remain probe');

    assert.notEqual(messages[5].isError, true, 'first unlim review should pass');
    assert.equal(payloads[5]?.probed, true, 'first unlim review must execute probe');
    assert.equal(payloads[5]?.executed, 3, 'first unlim review should be third probe execution');

    assert.notEqual(messages[6].isError, true, 'second unlim review should pass');
    assert.equal(payloads[6]?.probed, true, 'second unlim review must execute probe');
    assert.equal(payloads[6]?.executed, 4, 'second unlim review should be fourth probe execution');

    assert.equal(executed, 4, 'blocked same-tick review and unlim reviews must produce exactly four probe executions');
  } finally {
    if (typeof disposeProbe === 'function') disposeProbe();
  }
}
