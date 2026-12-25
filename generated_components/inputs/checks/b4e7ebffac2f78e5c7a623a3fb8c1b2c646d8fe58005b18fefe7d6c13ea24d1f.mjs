// ESM acceptance checks for orchestration-tmax-guard (single role: orchestration)
export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // --- host interface sanity (real ctx only) ---
  assert.ok(ctx && ctx.tools && typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions method present');
  assert.ok(ctx && ctx.agents && typeof ctx.agents.create === 'function', 'ctx.agents.create method present');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble method present');

  const rid = () => globalThis.crypto.randomUUID();
  const suffix = rid().replace(/-/g, '').slice(0, 12);
  const sid = 'orc-tmax-guard-' + suffix;

  const callTool = async (agent, nm, args) => {
    const callId = 'call-' + rid();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: nm, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {}),
    });
    assert.ok(batch && Array.isArray(batch.results), 'batch.results array present');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool call result present for ' + nm);
    assert.ok(hit.result, 'tool call result envelope present for ' + nm);
    return hit.result;
  };

  const created = await ctx.agents.create({ sessionId: sid });
  try {
    // 1) registered tools visible (definitions is a method => call with parentheses)
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tools.definitions() returns array');
    const names = defs.map((d) => d && d.name);
    assert.ok(names.includes('orc_get_state'), 'orc_get_state registered');
    assert.ok(names.includes('orc_reset_episode'), 'orc_reset_episode registered');
    // must not register a tool with the same name as the submission action
    assert.ok(!names.includes('SubmitDiagnosis'), 'no tool named SubmitDiagnosis registered');

    // 2) positive path: fresh episode state is deterministic
    const st = await callTool(created.agent, 'orc_get_state', { sessionId: sid });
    assert.equal(st.isError, false, st.error?.message);
    const v = st.value;
    assert.ok(v && typeof v === 'object', 'orc_get_state returns object');
    assert.equal(v.turn, 0, 'fresh episode turn is 0');
    assert.equal(v.cost, 0, 'fresh episode cost is 0');
    assert.equal(v.stopped, false, 'fresh episode not stopped');
    assert.equal(v.subMitted, false, 'fresh episode not submitted');
    assert.equal(v.forced, false, 'fresh episode not forced');
    assert.equal(typeof v.maxTurns, 'number', 'maxTurns reported');
    assert.equal(v.remainingTurns, v.maxTurns, 'remainingTurns == maxTurns at turn 0');
    assert.equal(v.costWithinCap, true, 'cost within cap at cost 0');

    // 3) reset path: resetting an untouched session keeps clean state and reports reset:true
    const rs = await callTool(created.agent, 'orc_reset_episode', { sessionId: sid });
    assert.equal(rs.isError, false, rs.error?.message);
    assert.equal(rs.value?.reset, true, 'orc_reset_episode reports reset:true');
    const stAfter = await callTool(created.agent, 'orc_get_state', { sessionId: sid });
    assert.equal(stAfter.isError, false, stAfter.error?.message);
    assert.equal(stAfter.value.turn, 0, 'turn stays 0 after reset');
    assert.equal(stAfter.value.stopped, false, 'still not stopped after reset');
    assert.equal(stAfter.value.forced, false, 'still not forced after reset');

    // 4) boundary/invalid path: schema-invalid arguments (wrong type for sessionId)
    const bad = await callTool(created.agent, 'orc_get_state', { sessionId: 12345 });
    assert.equal(bad.isError, true, 'schema-invalid sessionId rejected at protocol level');
    assert.ok(bad.error, 'protocol error message present for invalid arguments');

    // 5) system prompt before Tmax: forced-submit section must not inject forced text
    const assembled = await ctx.systemPrompt.assemble({});
    const flat = (x) =>
      Array.isArray(x)
        ? x.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join('\n')
        : JSON.stringify(x ?? '');
    const text0 = flat(assembled?.sections) + flat(assembled?.contexts);
    assert.equal(
      text0.includes('已达到本回合最大步数 Tmax'),
      false,
      'forced submit instruction absent before Tmax is reached'
    );

    // 6) negative/isolation path: another fresh session does not inherit state
    const sidB = sid + '-b';
    const createdB = await ctx.agents.create({ sessionId: sidB });
    try {
      const stB = await callTool(createdB.agent, 'orc_get_state', { sessionId: sidB });
      assert.equal(stB.isError, false, stB.error?.message);
      assert.equal(stB.value.turn, 0, 'separate session starts with turn 0');
      assert.equal(stB.value.stopped, false, 'separate session not stopped');
      assert.equal(stB.value.forced, false, 'separate session not forced');
      // state of the first session is unaffected (still clean after reset)
      const stA2 = await callTool(created.agent, 'orc_get_state', { sessionId: sid });
      assert.equal(stA2.isError, false, stA2.error?.message);
      assert.equal(stA2.value.turn, 0, 'primary session state isolated from second session');
    } finally {
      createdB.dispose?.();
    }
  } finally {
    created.dispose?.();
  }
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.ok(typeof runTask === 'function', 'runTask provided');

  // Real turn: the agent invokes the registered state tool once, then confirms.
  const result = await runTask({
    prompt: '请调用 orc_get_state 读取当前 episode 状态，然后确认。',
    responses: [
      { tool: 'orc_get_state', arguments: { sessionId: 'orc-tmax-guard-integ-' } },
      '状态已读取，完成确认。',
    ],
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask returns requests array');
  assert.ok(Array.isArray(result.events), 'runTask returns events array');
  assert.ok(result.requests.length >= 2, 'multi-request turn when a tool is called');

  // Link tool/result strictly by callId -> toolCallId (never by message.name)
  const call = result.events.find((e) => e.type === 'tool/call' && e.data?.name === 'orc_get_state');
  assert.ok(call?.data?.callId, 'tool/call event for orc_get_state present');
  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool/result event linked to toolCallId present');
  assert.notEqual(message.isError, true, 'tool/result not an error envelope');

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload is object');
  assert.equal(typeof payload.turn, 'number', 'turn reported as number');
  assert.ok(payload.turn >= 0, 'turn is non-negative');
  assert.equal(typeof payload.cost, 'number', 'cost reported as number');
  assert.equal(typeof payload.stopped, 'boolean', 'stopped flag boolean');
  assert.equal(typeof payload.forced, 'boolean', 'forced flag boolean');
  assert.equal(typeof payload.maxTurns, 'number', 'maxTurns reported');
  assert.ok(payload.maxTurns >= 1, 'maxTurns is at least 1');
  assert.equal(typeof payload.remainingTurns, 'number', 'remainingTurns reported');
  // independently derived: remaining = maxTurns - turn, floored at 0
  assert.equal(payload.remainingTurns, Math.max(0, payload.maxTurns - payload.turn), 'remainingTurns matches maxTurns - turn');
}
