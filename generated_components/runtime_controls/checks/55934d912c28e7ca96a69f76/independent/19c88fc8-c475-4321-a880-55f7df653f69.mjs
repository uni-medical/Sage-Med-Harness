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

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const toolName = 'reasoningLoopMemoryControl';
  const uid = globalThis.crypto.randomUUID();
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions array is available');
  const toolDef = defs.find((def) => def && def.name === toolName);
  assert.ok(toolDef, 'reasoningLoopMemoryControl tool is registered');
  const callTool = async (args) => {
    const callId = 'accept-call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result exists for callId');
    return hit.result;
  };

  const loopId = 'accept-runtime-' + uid;
  const r1 = { action: 'focus-1-' + uid, reasoning: 'synthetic evidence one ' + uid, decision: 'continue' };
  const r2 = { action: 'focus-2-' + uid, reasoning: 'synthetic evidence two ' + uid, decision: 'continue' };
  const r3 = { action: 'focus-3-' + uid, reasoning: 'synthetic evidence three ' + uid, decision: 'summarize' };
  const r4 = { action: 'focus-4-' + uid, reasoning: 'late synthetic evidence ' + uid, decision: 'continue' };

  const item1 = await callTool({ ...r1, loopId });
  assert.equal(item1.isError, false, item1.error?.message);
  const first = item1.value;
  assert.ok(first, 'continue round returns a result value');
  assert.equal(first.accepted, true);
  assert.equal(first.frozen, false);
  assert.equal(first.handoff, null);
  assert.equal(first.memory.length, 1);
  assert.deepEqual(first.memory, [r1]);
  assert.equal(first.continue.entry, 'evidence-acquisition');
  assert.equal(first.continue.nextRound, 2);
  assert.deepEqual(first.continue.contextMemory, [r1]);

  const item2 = await callTool({ ...r2, loopId });
  assert.equal(item2.isError, false, item2.error?.message);
  const second = item2.value;
  assert.equal(second.accepted, true);
  assert.equal(second.frozen, false);
  assert.equal(second.handoff, null);
  assert.equal(second.memory.length, 2);
  assert.deepEqual(second.memory, [r1, r2]);
  assert.equal(second.continue.entry, 'evidence-acquisition');
  assert.equal(second.continue.nextRound, 3);
  assert.deepEqual(second.continue.contextMemory, [r1, r2]);

  const item3 = await callTool({ ...r3, loopId });
  assert.equal(item3.isError, false, item3.error?.message);
  const third = item3.value;
  assert.equal(third.accepted, true);
  assert.equal(third.frozen, true);
  assert.equal(third.continue, null);
  assert.equal(third.memory.length, 3);
  assert.deepEqual(third.memory, [r1, r2, r3]);
  assert.equal(third.handoff.to, 'SUM');
  assert.deepEqual(third.handoff.reasoningChain, [r1, r2, r3]);

  const item4 = await callTool({ ...r4, loopId });
  assert.equal(item4.isError, false, item4.error?.message);
  const late = item4.value;
  assert.equal(late.accepted, false);
  assert.equal(late.frozen, true);
  assert.equal(late.continue, null);
  assert.equal(late.memory.length, 3);
  assert.deepEqual(late.memory, [r1, r2, r3]);
  assert.equal(late.handoff.to, 'SUM');
  assert.deepEqual(late.handoff.reasoningChain, [r1, r2, r3]);

  const invalidItem = await callTool({
    action: 'bad-focus-' + uid,
    reasoning: 'synthetic invalid evidence ' + uid,
    decision: 'pause',
    loopId: loopId + '-invalid'
  });
  assert.equal(invalidItem.isError, true);
  assert.ok(invalidItem.error, 'invalid decision is rejected by the tool contract');

  const isolatedLoopId = loopId + '-isolated';
  const isolatedRound = { action: 'focus-isolated-' + uid, reasoning: 'synthetic isolated evidence ' + uid, decision: 'continue' };
  const isolatedItem = await callTool({ ...isolatedRound, loopId: isolatedLoopId });
  assert.equal(isolatedItem.isError, false, isolatedItem.error?.message);
  const isolated = isolatedItem.value;
  assert.equal(isolated.accepted, true);
  assert.equal(isolated.frozen, false);
  assert.equal(isolated.memory.length, 1);
  assert.deepEqual(isolated.memory, [isolatedRound]);
  assert.equal(isolated.continue.nextRound, 2);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const toolName = 'reasoningLoopMemoryControl';
  const uid = globalThis.crypto.randomUUID();
  const loopId = 'accept-integration-' + uid;
  const r1 = { action: 'integration-focus-1-' + uid, reasoning: 'integration synthetic evidence one ' + uid, decision: 'continue' };
  const r2 = { action: 'integration-focus-2-' + uid, reasoning: 'integration synthetic evidence two ' + uid, decision: 'continue' };
  const r3 = { action: 'integration-focus-3-' + uid, reasoning: 'integration synthetic evidence three ' + uid, decision: 'summarize' };
  const r4 = { action: 'integration-focus-4-' + uid, reasoning: 'integration late synthetic evidence ' + uid, decision: 'continue' };

  const result = await runTask({
    prompt: 'Execute synthetic reasoning-loop rounds for acceptance and report completion.',
    responses: [
      { tool: toolName, arguments: { ...r1, loopId } },
      { tool: toolName, arguments: { ...r2, loopId } },
      { tool: toolName, arguments: { ...r3, loopId } },
      { tool: toolName, arguments: { ...r4, loopId } },
      'Synthetic reasoning-loop rounds completed.'
    ]
  });
  assert.ok(result.requests.length >= 2, 'real task produced at least two model requests');

  const toolCalls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === toolName);
  assert.ok(toolCalls.length >= 4, 'all synthetic rounds reached the registered tool');
  const toolMessages = toolCalls.map((callEvent) => {
    assert.ok(callEvent.data?.callId, 'tool/call carries callId');
    const resultEvent = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === callEvent.data.callId);
    assert.ok(resultEvent, 'tool/result is linked by callId');
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true);
    return message;
  });

  const payload1 = decodeToolPayload(toolMessages[0].content);
  assert.ok(payload1, 'first tool payload is decoded');
  assert.equal(payload1.accepted, true);
  assert.equal(payload1.frozen, false);
  assert.equal(payload1.handoff, null);
  assert.equal(payload1.memory.length, 1);
  assert.deepEqual(payload1.memory, [r1]);
  assert.equal(payload1.continue.entry, 'evidence-acquisition');
  assert.equal(payload1.continue.nextRound, 2);
  assert.deepEqual(payload1.continue.contextMemory, [r1]);

  const payload2 = decodeToolPayload(toolMessages[1].content);
  assert.ok(payload2, 'second tool payload is decoded');
  assert.equal(payload2.accepted, true);
  assert.equal(payload2.frozen, false);
  assert.equal(payload2.handoff, null);
  assert.equal(payload2.memory.length, 2);
  assert.deepEqual(payload2.memory, [r1, r2]);
  assert.equal(payload2.continue.entry, 'evidence-acquisition');
  assert.equal(payload2.continue.nextRound, 3);
  assert.deepEqual(payload2.continue.contextMemory, [r1, r2]);

  const payload3 = decodeToolPayload(toolMessages[2].content);
  assert.ok(payload3, 'third tool payload is decoded');
  assert.equal(payload3.accepted, true);
  assert.equal(payload3.frozen, true);
  assert.equal(payload3.continue, null);
  assert.equal(payload3.memory.length, 3);
  assert.deepEqual(payload3.memory, [r1, r2, r3]);
  assert.equal(payload3.handoff.to, 'SUM');
  assert.deepEqual(payload3.handoff.reasoningChain, [r1, r2, r3]);

  const payload4 = decodeToolPayload(toolMessages[3].content);
  assert.ok(payload4, 'fourth tool payload is decoded');
  assert.equal(payload4.accepted, false);
  assert.equal(payload4.frozen, true);
  assert.equal(payload4.continue, null);
  assert.equal(payload4.memory.length, 3);
  assert.deepEqual(payload4.memory, [r1, r2, r3]);
  assert.equal(payload4.handoff.to, 'SUM');
  assert.deepEqual(payload4.handoff.reasoningChain, [r1, r2, r3]);
}
