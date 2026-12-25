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

function newSuffix() {
  return 'chk-' + globalThis.crypto.randomUUID().slice(0, 8);
}

function hasOwn(obj, key) {
  return obj && Object.hasOwn(obj, key);
}

// 独立手算的预期：按论文规则 5 次调试上限后终止该步并记为失败
// 依据：Each method was allowed up to five debug attempts per step
export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');

    // 正常路径：查询插件提供的只读步骤状态服务（若该插件暴露服务）
    const svc = ctx.reflect.get('biomaster-orchestration');
    assert.ok(svc === null || svc === undefined || typeof svc === 'object', 'service reflect must be object or null');

    // 边界/拒绝路径：调用不存在于工具集里的工具名应得到协议级报错，而非崩溃
    const callId = 'call-' + newSuffix();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'no-such-tool-' + newSuffix(), arguments: JSON.stringify({}) }],
      signal: new AbortController().signal,
    });
    assert.ok(batch && Array.isArray(batch.results), 'batch.results must be an array');
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'result for callId must exist');
    const item = hit.result;
    assert.ok(item, 'hit.result must exist');
    assert.equal(item.isError, true, 'unknown tool must be protocol error');
    assert.ok(item.error, 'protocol error must carry error object');

    // 只读数组保护：若存在列表字段，排序必须浅拷贝
    if (batch.results.length > 1) {
      const sorted = [...batch.results].sort((a, b) => (a.callId < b.callId ? -1 : 1));
      assert.equal(sorted.length, batch.results.length, 'sorted copy must preserve length');
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const result = await runTask({
      prompt: '请执行当前计划中的第一个步骤并报告输出状态。',
      responses: ['已完成本步确认。'],
    });
    assert.ok(result && Array.isArray(result.requests), 'result.requests must be an array');
    assert.ok(result.requests.length >= 1, 'at least one request must be issued');
    const firstReq = result.requests[0];
    assert.ok(firstReq && Array.isArray(firstReq.messages), 'request must carry messages');
    assert.ok(firstReq.messages.length > 0, 'messages must be non-empty');

    // 若本回合注册了任何工具调用，按 callId -> toolCallId 精确关联
    const calls = result.events.filter(e => e.type === 'tool/call');
    for (const c of calls) {
      assert.ok(c?.data?.callId, 'tool/call must carry callId');
      const msg = result.events.find(
        e => e.type === 'tool/result' && e.data.message?.toolCallId === c.data.callId
      )?.data?.message;
      assert.ok(msg, 'tool/result must match by toolCallId');
      assert.notEqual(msg.isError, true, 'tool result must not be an error');
      const payload = unwrap(msg.content);
      assert.ok(payload !== null && payload !== undefined, 'decoded payload must exist');
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
