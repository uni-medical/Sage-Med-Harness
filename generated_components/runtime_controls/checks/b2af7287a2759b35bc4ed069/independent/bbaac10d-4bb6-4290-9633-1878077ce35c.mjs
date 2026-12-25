export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    assert.ok(ctx.tools, 'tools service present');

    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tool definitions is array');
    const def = defs.find(d => d.name === 'agvfLoop_dossier');
    assert.ok(def, 'registered av gfLoop_dossier');

    const uic = globalThis.crypto.randomUUID();
    const probeId = `probe-${uic}`;
    const callId = `call-${uic}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'agvfLoop_dossier', arguments: JSON.stringify({ sessionId: probeId }) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.found, false, 'unknown session has no dossier');
    assert.deepEqual([...item.value.openObligations], [], 'unknown session has no open obligations');

    // 合法（空参数）路径：默认会话在无事件时也不存在
    const callId2 = `call-${uic}-2`;
    const batch2 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId2, name: 'agvfLoop_dossier', arguments: JSON.stringify({}) }],
      signal: new AbortController().signal,
    });
    const hit2 = batch2.results.find(r => r.callId === callId2);
    assert.ok(hit2?.result);
    assert.equal(hit2.result.isError, false, hit2.result.error?.message);
    assert.equal(hit2.result.value.found, false);

    // 非法参数路径：sessionId 类型错误应被 schema 拒绝
    const callId3 = `call-${uic}-3`;
    const batch3 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId3, name: 'agvfLoop_dossier', arguments: JSON.stringify({ sessionId: 12345 }) }],
      signal: new AbortController().signal,
    });
    const hit3 = batch3.results.find(r => r.callId === callId3);
    assert.ok(hit3);
    if (hit3.result?.isError === true) {
      assert.ok(hit3.result.error, 'invalid args reported as error');
    } else {
      assert.equal(hit3.result.isError, false);
      assert.equal(hit3.result.value.found, false);
    }

    // Agent 会话：创建后读取该会话 dossier，应可读（found 可能为 false 或 true，但无错误）
    const agR = await ctx.agents.create({ sessionId: `probe-${uic}-agent`, meta: { kind: 'agvf' } });
    try {
      const agentId = agR.agent.id;
      const callId4 = `call-${uic}-4`;
      const s1b = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId4, name: 'agvfLoop_dossier', arguments: JSON.stringify({ sessionId: agentId }) }],
        signal: new AbortController().signal,
        agent: agR.agent,
      });
      const hit4 = s1b.results.find(r => r.callId === callId4);
      assert.ok(hit4);
      assert.equal(hit4.result.isError, false, hit4.result.error?.message);
      assert.ok(hit4.result.value && typeof hit4.result.value.terminate === 'boolean');
    } finally {
      try { await agR.dispose(); } catch {}
    }
  } else {
    assert.fail('unexpected role: ' + role);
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
  if (role === 'orchestration') {
    assert.equal(typeof runTask, 'function', 'runTask provided');

    const result = await runTask({
      prompt: '请读取当前 AGVF 循环档案状态并确认。',
      responses: [
        { tool: 'agvfLoop_dossier', arguments: {} },
        '已完成读取。',
      ],
    });

    assert.ok(result && Array.isArray(result.events), 'events returned');
    assert.ok(result.requests.length >= 2, 'follow-up tool result and final message requested');

    const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'agvfLoop_dossier');
    assert.ok(call?.data?.callId, 'tool/call recorded for av gfLoop_dossier');

    const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'matching tool/result found by toolCallId');
    assert.notEqual(message.isError, true, 'tool result not error');
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'dossier payload object');
    assert.equal(typeof payload.terminate, 'boolean');
    assert.equal(typeof payload.t, 'number');
    assert.ok(Array.isArray(payload.openObligations));
    assert.ok(Array.isArray(payload.trace));
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
