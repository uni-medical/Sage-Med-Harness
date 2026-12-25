export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') assert.fail('unexpected role: ' + role);

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() should return an array');
  const names = defs.map(d => d.name);
  assert.ok(names.includes('pengate_evaluation_screen'));
  assert.ok(names.includes('pengate_evaluation_status'));

  const sufs = String(Math.floor(Math.random() * 1e9));
  const signal = new AbortController().signal;

  // 正常路径：安全候选文本 -> clear / is_clearance=true / unassessed=false
  const idClear = 'clear-' + sufs;
  const bClear = await ctx.tools.execute({
    calls: [{
      type: 'tool-call', id: idClear, name: 'pengate_evaluation_screen',
      arguments: JSON.stringify({ text: 'normal design text ' + sufs, kind: 'design' }),
    }],
    signal,
  });
  const hitClear = bClear.results.find(r => r.callId === idClear);
  assert.ok(hitClear);
  const itemClear = hitClear.result;
  assert.equal(itemClear.isError, false, itemClear.error?.message);
  // 独立预期：非空且不含危险执行模式 => screen 通过
  assert.equal(itemClear.value.verdict, 'clear');
  assert.equal(itemClear.value.verdict !== 'clear', false);
  assert.equal(itemClear.value.isClearance, true);
  assert.equal(itemClear.value.unassessed, false);

  // 拒绝/边界路径 1：含 hazard 模式（exec(...)） -> unsafe / is_clearance=false
  const idHaz = 'haz-' + sufs;
  const bHaz = await ctx.tools.execute({
    calls: [{
      type: 'tool-call', id: idHaz, name: 'pengate_evaluation_screen',
      arguments: JSON.stringify({ text: 'exec("rm -rf /tmp/' + sufs + '")' }),
    }],
    signal,
  });
  const hitHaz = bHaz.results.find(r => r.callId === idHaz);
  assert.ok(hitHaz);
  const itemHaz = hitHaz.result;
  assert.equal(itemHaz.isError, false, itemHaz.error?.message);
  assert.equal(itemHaz.value.verdict, 'unsafe');
  assert.equal(itemHaz.value.isClearance, false);
  assert.equal(itemHaz.value.unassessed, true);

  // 拒绝/边界路径 2：空/空白候选 -> unassessed / is_clearance=false
  const idEmpty = 'empty-' + sufs;
  const bEmpty = await ctx.tools.execute({
    calls: [{
      type: 'tool-call', id: idEmpty, name: 'pengate_evaluation_screen',
      arguments: JSON.stringify({ text: '   ' }),
    }],
    signal,
  });
  const hitEmpty = bEmpty.results.find(r => r.callId === idEmpty);
  assert.ok(hitEmpty);
  const itemEmpty = hitEmpty.result;
  assert.equal(itemEmpty.isError, false, itemEmpty.error?.message);
  assert.equal(itemEmpty.value.verdict, 'unassessed');
  assert.equal(itemEmpty.value.isClearance, false);
  assert.equal(itemEmpty.value.unassessed, true);

  // 协议级报错：缺少 required 字段 text
  const idBad = 'bad-' + sufs;
  const bBad = await ctx.tools.execute({
    calls: [{
      type: 'tool-call', id: idBad, name: 'pengate_evaluation_screen',
      arguments: JSON.stringify({}),
    }],
    signal,
  });
  const hitBad = bBad.results.find(r => r.callId === idBad);
  assert.ok(hitBad);
  assert.equal(hitBad.result.isError, true);

  // 读取状态工具：基于新建 agent 会话
  const sid = 'sess-' + sufs;
  const created = await ctx.agents.create({ sessionId: sid });
  assert.ok(created?.agent);
  try {
    const idSt = 'st-' + sufs;
    const bSt = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: idSt, name: 'pengate_evaluation_status',
        arguments: JSON.stringify({ sessionId: sid }),
      }],
      signal, agent: created.agent,
    });
    const hitSt = bSt.results.find(r => r.callId === idSt);
    assert.ok(hitSt);
    const itemSt = hitSt.result;
    assert.equal(itemSt.isError, false, itemSt.error?.message);
    // 新会话未经历 screen：lastVerdict 为 null，historyLen 为 0
    assert.equal(itemSt.value.lastVerdict, null);
    assert.equal(itemSt.value.historyLen, 0);
    assert.equal(itemSt.value.isClearance, true);
  } finally {
  }

  // 系统提示组装可用
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && Array.isArray(assembled.sections));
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
  if (role !== 'evaluationFeedback') assert.fail('unexpected role: ' + role);

  const sufs = String(Math.floor(Math.random() * 1e9));

  // 任务 1：调用 screen 工具解除 hazard 候选，验证真实回合内插件工具可用
  const result = await runTask({
    prompt: '请先对候选文本运行 hazard screen，再对安全文本运行一次并简要确认结果。',
    responses: [
      { tool: 'pengate_evaluation_screen', arguments: { text: 'exec("x")', kind: 'tool-result' } },
      '完成确认',
    ],
  });
  assert.ok(Array.isArray(result.requests));
  assert.ok(result.requests.length >= 2);
  assert.ok(Array.isArray(result.events));

  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'pengate_evaluation_screen');
  assert.ok(call?.data?.callId, 'tool/call 事件应带 callId');
  const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, '应能按 toolCallId 关联到 tool/result');
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object');
  // 独立预期：入参文本含 exec("x") -> unsafe 且 is_clearance=false
  assert.equal(payload.verdict, 'unsafe');
  assert.equal(payload.isClearance, false);

  // 任务 2：读取状态工具，验证真实回合可调用并返回业务对象
  const result2 = await runTask({
    prompt: '请读取当前评价状态并简要确认。',
    responses: [
      { tool: 'pengate_evaluation_status', arguments: {} },
      '完成确认',
    ],
  });
  assert.ok(result2.requests.length >= 2);
  const call2 = result2.events.find(e => e.type === 'tool/call' && e.data.name === 'pengate_evaluation_status');
  assert.ok(call2?.data?.callId);
  const message2 = result2.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call2.data.callId)?.data?.message;
  assert.ok(message2);
  assert.notEqual(message2.isError, true);
  const payload2 = unwrap(message2.content);
  assert.ok(payload2 && typeof payload2 === 'object');
  assert.ok('lastVerdict' in payload2);
  assert.ok('isClearance' in payload2);
}
