export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const svc = ctx.reflect.get('agentcoop-local-repair');
    assert.ok(svc, 'agentcoop-local-repair service should be provided');

    const tag = globalThis.crypto.randomUUID();
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'definitions must be array');
    const defList = defs.filter(Boolean);
    const mechanics = defList.map(s => s && s.name).filter(Boolean);
    assert.ok(mechanics.length >= 1, 'should register at least one tool: ' + JSON.stringify(mechanics));
    const diagName = mechanics.find(n => /diag|diag|diag|diag|inspect|inspection|workflow|workgraph|repair|repair|diag/i.test(n)) || mechanics[0];

    const sid = 'rc-' + tag;
    const created = await ctx.agents.create({ sessionId: sid });
    assert.ok(created && created.agent, 'agent created');

    const callId = 'cid-' + tag;
    let batch;
    try {
      batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: diagName, arguments: JSON.stringify({}) }],
        signal: new AbortController().signal,
        ...(created.agent ? { agent: created.agent } : {}),
      });
    } finally {
      try { if (created && created.agent && typeof created.agent.dispose === 'function') await created.agent.dispose(); } catch {}
    }

    assert.ok(batch && Array.isArray(batch.results), 'batch.results array');
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'hit for callId');
    const item = hit.result;
    assert.ok(item, 'item present');
    if (item.isError === true) {
      assert.equal(item.isError, false, item.error?.message);
    }
    const val = item.value;
    assert.ok(val && typeof val === 'object', 'diagnostic value must be object');
    assert.ok(typeof val === 'object', 'diag returns object');
    // 读取工作图与修复记录
    assert.ok(Object.keys(val).length >= 1, 'diag returns at least one field');

    // 非法入参路径
    const badCallId = 'bad-' + tag;
    const badBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: badCallId, name: diagName, arguments: JSON.stringify({ __unknownField__: tag }) }],
      signal: new AbortController().signal,
      ...(created.agent ? { agent: created.agent } : {}),
    });
    const badHit = badBatch.results.find(r => r.callId === badCallId);
    assert.ok(badHit, 'bad hit present');
    const badItem = badHit.result;
    // 非法字段不应崩溃宿主，应为协议错误或返回 business 拒绝对象
    if (badItem.isError === true) {
      assert.equal(badItem.isError, true, 'schema reject is protocol error');
    } else {
      assert.equal(badItem.isError, false, 'non-error path must carry value');
      assert.ok(badItem.value !== undefined, 'value present');
    }
    return true;
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const tag = globalThis.crypto.randomUUID();
    const defs = ctx.tools.definitions();
    const defList = Array.isArray(defs) ? defs.filter(Boolean) : [];
    const mechanics = defList.map(s => s && s.name).filter(Boolean);
    assert.ok(mechanics.length >= 1, 'registered tools present');
    const diagName = mechanics.find(n => /diag|inspect|workflow|workgraph|repair/i.test(n)) || mechanics[0];

    const toolArgs = {};
    const result = await runTask({
      prompt: '请列出当前实例工作图与修复记录诊断（' + tag + '）',
      responses: [
        { tool: diagName, arguments: toolArgs },
        '已完成诊断。',
      ],
    });
    assert.ok(result && Array.isArray(result.events), 'events array');
    assert.ok(result.requests.length >= 2, 'at least two requests');
    const call = result.events.find(e => e.type === 'tool/call' && e.data && e.data.name === diagName);
    assert.ok(call?.data?.callId, 'tool call with callId');
    const message = result.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'tool result message');
    assert.notEqual(message.isError, true, 'tool execution not protocol error');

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
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'diagnostic payload is object');
    assert.ok(Object.keys(payload).length >= 1, 'payload has content');
    return true;
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
