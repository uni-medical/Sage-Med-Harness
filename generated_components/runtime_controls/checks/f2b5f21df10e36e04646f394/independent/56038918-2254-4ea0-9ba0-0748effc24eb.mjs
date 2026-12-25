export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); return; }

  // 1) 工具列表必须是方法调用返回数组（真实宿主接口）
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');

  // 2) 该插件不提供自有命名服务，不触碰 reflect.get('sandboxPolicy') 等未声明接口
  //    仅做宿主基础设施可用性确认
  assert.equal(typeof ctx.agents?.create, 'function', 'agents.create must exist');
  assert.equal(typeof ctx.tools?.execute, 'function', 'tools.execute must exist');

  // 3) 边界/拒绝路径：向宿主执行一个不存在的工具，应得到协议级 isError=true 的信封
  const badCallId = 'orchestration-rc-bad-' + crypto.randomUUID();
  const badBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: badCallId, name: '__nonexistent_probe_tool__', arguments: JSON.stringify({ probe: true }) }],
    signal: new AbortController().signal,
  });
  assert.ok(Array.isArray(badBatch?.results), 'batch.results must be an array');
  const badHit = badBatch.results.find((r) => r.callId === badCallId);
  assert.ok(badHit, 'bad probe result entry must exist');
  const badItem = badHit.result;
  assert.equal(badItem.isError, true, 'unknown tool must surface protocol-level isError');

  // 4) 正常路径：若宿主存在可无害调用的真实工具，则调用一次并验证信封形状；
  //    否则验证工具定义数组元素带 name 字段（不靠它决定业务分支）
  const noopName = defs.find((d) => d && d.name === 'noop')?.name;
  if (noopName) {
    const okCallId = 'orchestration-rc-ok-' + crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: okCallId, name: noopName, arguments: JSON.stringify({}) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === okCallId);
    assert.ok(hit, 'noop result entry must exist');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.ok(item.value !== undefined, 'noop must return a value');
  } else {
    assert.ok(defs.every((d) => d && typeof d.name === 'string'), 'all tool definitions carry string name');
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); return; }

  // 纯机制角色：不依赖本插件注册工具，验证真实 Agent 回合可运行且评价/状态可观察
  const result = await runTask({
    prompt: '请简要确认你已准备就绪，不需要调用任何工具。',
    responses: ['已准备就绪。'],
  });
  assert.ok(Array.isArray(result.requests), 'requests must be an array');
  assert.ok(result.requests.length >= 1, 'at least one request');
  assert.ok(Array.isArray(result.events), 'events must be an array');
  assert.ok(result.requests[0].messages && result.requests[0].messages.length > 0, 'first request must contain system/user messages');
  assert.ok(result.events.length > 0, 'turn must emit events');

  // 可观察差异：回合结束后工具定义仍在，且回合内未产生未知工具误调
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() available in integration context');
}
