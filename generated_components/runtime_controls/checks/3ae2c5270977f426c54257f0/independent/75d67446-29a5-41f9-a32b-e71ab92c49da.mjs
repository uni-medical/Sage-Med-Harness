export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const toolName = 'tool_loop_terminate';
  const created = [];

  try {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tool definitions must be an array');
    assert.ok(defs.some((d) => d && d.name === toolName), 'tool_loop_terminate is not registered');

    const a = await ctx.agents.create({ sessionId: 'tlt-rt-a-' + globalThis.crypto.randomUUID() });
    created.push(a);

    // 1) valid continue path (insufficient) -> log grows, action=continue
    const call1 = globalThis.crypto.randomUUID();
    const batch1 = await ctx.tools.execute({
      agent: a.agent,
      calls: [{
        type: 'tool-call',
        id: call1,
        name: toolName,
        arguments: JSON.stringify({
          query: 'rt-query',
          goal: 'rt-goal',
          observation: 'obs-one',
          sufficiency: 'insufficient'
        })
      }],
      signal: new AbortController().signal
    });
    const hit1 = batch1.results.find((r) => r.callId === call1);
    assert.ok(hit1, 'continue branch result missing');
    const item1 = hit1.result;
    assert.ok(item1, 'continue branch item missing');
    assert.equal(item1.isError, false, item1.error?.message);
    const val1 = item1.value;
    assert.equal(val1.action, 'continue');
    assert.equal(val1.logLength, 1);
    assert.equal(val1.handoff, null);
    assert.equal(val1.autoTurnPending, true);

    // 2) same session, next observation, sufficient -> terminate and handoff accumulated findings
    const call2 = globalThis.crypto.randomUUID();
    const batch2 = await ctx.tools.execute({
      agent: a.agent,
      calls: [{
        type: 'tool-call',
        id: call2,
        name: toolName,
        arguments: JSON.stringify({
          observation: 'obs-two',
          sufficiency: 'sufficient'
        })
      }],
      signal: new AbortController().signal
    });
    const hit2 = batch2.results.find((r) => r.callId === call2);
    assert.ok(hit2, 'terminate branch result missing');
    const item2 = hit2.result;
    assert.equal(item2.isError, false, item2.error?.message);
    const val2 = item2.value;
    assert.equal(val2.action, 'terminate');
    assert.equal(val2.logLength, 2);
    assert.equal(val2.autoTurnPending, false);
    assert.deepEqual(val2.handoff.findings, ['obs-one', 'obs-two']);

    // 3) after terminate the session state is cleared: a fresh call starts a new log
    const call3 = globalThis.crypto.randomUUID();
    const batch3 = await ctx.tools.execute({
      agent: a.agent,
      calls: [{
        type: 'tool-call',
        id: call3,
        name: toolName,
        arguments: JSON.stringify({
          observation: 'obs-fresh',
          sufficiency: 'sufficient'
        })
      }],
      signal: new AbortController().signal
    });
    const hit3 = batch3.results.find((r) => r.callId === call3);
    assert.ok(hit3, 'fresh-after-terminate result missing');
    const item3 = hit3.result;
    assert.equal(item3.isError, false, item3.error?.message);
    assert.equal(item3.value.logLength, 1);
    assert.deepEqual(item3.value.handoff.findings, ['obs-fresh']);

    // 4) session isolation: another session keeps its own log
    const b = await ctx.agents.create({ sessionId: 'tlt-rt-b-' + globalThis.crypto.randomUUID() });
    created.push(b);
    const call4 = globalThis.crypto.randomUUID();
    const batch4 = await ctx.tools.execute({
      agent: b.agent,
      calls: [{
        type: 'tool-call',
        id: call4,
        name: toolName,
        arguments: JSON.stringify({
          query: 'rt-query-b',
          observation: 'obs-b1',
          sufficiency: 'insufficient'
        })
      }],
      signal: new AbortController().signal
    });
    const hit4 = batch4.results.find((r) => r.callId === call4);
    assert.ok(hit4);
    assert.equal(hit4.result.isError, false, hit4.result.error?.message);
    assert.equal(hit4.result.value.logLength, 1);

    // 5) boundary: missing required observation -> protocol error
    const call5 = globalThis.crypto.randomUUID();
    const batch5 = await ctx.tools.execute({
      agent: b.agent,
      calls: [{
        type: 'tool-call',
        id: call5,
        name: toolName,
        arguments: JSON.stringify({ sufficiency: 'sufficient' })
      }],
      signal: new AbortController().signal
    });
    const hit5 = batch5.results.find((r) => r.callId === call5);
    assert.ok(hit5, 'invalid-observation result missing');
    assert.equal(hit5.result.isError, true, 'missing observation must be rejected');

    // 6) boundary: invalid sufficiency enum -> protocol error
    const call6 = globalThis.crypto.randomUUID();
    const batch6 = await ctx.tools.execute({
      agent: b.agent,
      calls: [{
        type: 'tool-call',
        id: call6,
        name: toolName,
        arguments: JSON.stringify({ observation: 'obs-x', sufficiency: 'unknown' })
      }],
      signal: new AbortController().signal
    });
    const hit6 = batch6.results.find((r) => r.callId === call6);
    assert.ok(hit6, 'invalid-sufficiency result missing');
    assert.equal(hit6.result.isError, true, 'invalid sufficiency must be rejected');

    // 7) boundary: nextRequest naming the controller itself -> error result, not thrown batch failure
    const call7 = globalThis.crypto.randomUUID();
    const batch7 = await ctx.tools.execute({
      agent: b.agent,
      calls: [{
        type: 'tool-call',
        id: call7,
        name: toolName,
        arguments: JSON.stringify({
          observation: 'obs-recursive',
          sufficiency: 'insufficient',
          nextRequest: { name: toolName, arguments: {} }
        })
      }],
      signal: new AbortController().signal
    });
    const hit7 = batch7.results.find((r) => r.callId === call7);
    assert.ok(hit7, 'recursive-nextRequest result missing');
    assert.equal(hit7.result.isError, true, 'nextRequest naming controller tool must be rejected');
  } finally {
    for (const item of created) {
      try {
        if (item && typeof item.dispose === 'function') await item.dispose();
      } catch {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const toolName = 'tool_loop_terminate';
  const unwrap = (raw) => {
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
  };

  const prompt = 'Synthetic reflection task: report obs-one as insufficient, then obs-two as sufficient using tool_loop_terminate.';
  const responses = [
    {
      tool: toolName,
      arguments: { query: 'int-query', goal: 'int-goal', observation: 'obs-one', sufficiency: 'insufficient' }
    },
    {
      tool: toolName,
      arguments: { observation: 'obs-two', sufficiency: 'sufficient' }
    },
    'synthetic-loop-done'
  ];

  const result = await runTask({ prompt, responses });

  assert.ok(Array.isArray(result.requests), 'requests must be an array');
  assert.ok(result.requests.length >= 3, 'expected three model requests (two tool calls and a final turn)');

  const calls = result.events.filter((e) => e.type === 'tool/call' && e.data.name === toolName);
  assert.equal(calls.length, 2, 'expected two tool_loop_terminate calls');

  const results = [];
  for (const call of calls) {
    const msg = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(msg, 'missing tool/result for call ' + call.data.callId);
    assert.notEqual(msg.isError, true, 'tool call unexpectedly errored');
    results.push(msg);
  }

  const first = results[0];
  const firstPayload = unwrap(first.content);
  assert.equal(firstPayload.action, 'continue');
  assert.equal(firstPayload.logLength, 1);
  assert.equal(firstPayload.autoTurnPending, true);
  assert.equal(firstPayload.handoff, null);
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask is required');
  const baseline = await runBaselineTask({ prompt, responses });
  assert.ok(Array.isArray(baseline.requests), 'baseline requests must be an array');
  assert.ok(Array.isArray(baseline.events), 'baseline events must be an array');
  assert.ok(baseline.requests.length >= 2, 'baseline loop must continue scripted turns');
  const second = results[1];
  const secondPayload = unwrap(second.content);
  assert.equal(secondPayload.action, 'terminate');
  assert.equal(secondPayload.logLength, 2);
  assert.equal(secondPayload.autoTurnPending, false);
  assert.deepEqual(secondPayload.handoff.findings, ['obs-one', 'obs-two']);
  const baselineCalls = baseline.events.filter((e) => e.type === 'tool/call' && e.data?.name === toolName);
  for (const call of baselineCalls) {
    const msg = baseline.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(msg);
    assert.equal(msg.isError, true, 'disabled control must not return a decision');
  }
  for (const event of baseline.events) {
    if (event.type !== 'tool/result' || !event.data?.message) continue;
    const p = unwrap(event.data.message.content);
    assert.ok(!p || typeof p !== 'object' || (p.action !== 'continue' && p.action !== 'terminate' && p.handoff == null));
  }
}
