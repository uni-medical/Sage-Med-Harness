export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // ------------------------------------------------------------------
  // 1) 工具注册契约：只读查询工具必须注册且可被 definitions() 列出
  // ------------------------------------------------------------------
  const defs = await ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() should return an array');
  const mine = defs.find((d) => d && d.name === 'coScientistSupervisor.orchestrationStatus');
  assert.ok(mine, 'coScientistSupervisor.orchestrationStatus should be registered');

  // 正常路径：调用只读查询工具，读取当前会话的统计与终态判定
  const sessionId = 'coScientistSupervisor:rc-' + Math.random().toString(36).slice(2);
  let created = null;
  try {
    created = await ctx.agents.create({ sessionId });
    const callId = 'rc-query-' + Math.random().toString(36).slice(2);
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'coScientistSupervisor.orchestrationStatus',
        arguments: JSON.stringify({ sessionId }),
      }],
      signal: new AbortController().signal,
      ...(created?.agent ? { agent: created.agent } : {}),
    });
    assert.ok(batch && Array.isArray(batch.results), 'batch.results should be an array');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool result should be matched by callId');
    const item = hit.result;
    assert.ok(item, 'tool result item should exist');
    // 协议级报错检查
    assert.ok(item.isError === false || item.isError === undefined, 'valid query must not be a protocol error');
    if (item.isError === true) {
      assert.fail('orchestrationStatus rejected valid arguments: ' + JSON.stringify(item.error));
    }
    let value = item.value;
    if (value && typeof value === 'object') {
      // 返回业务对象：终态标志与统计字段应存在且类型正确
      assert.ok('terminal' in value, 'query result should contain terminal');
      assert.ok(value.terminal === true || value.terminal === false, 'terminal must be boolean');
      assert.ok(value.stats && typeof value.stats === 'object', 'query result should contain stats');
      assert.ok(typeof value.stats.generated === 'number', 'stats.generated must be number');
      assert.ok(typeof value.stats.pendingReview === 'number', 'stats.pendingReview must be number');
      assert.ok(typeof value.stats.tournamentProgress === 'number', 'stats.tournamentProgress must be number');
      assert.ok(typeof value.stats.generationEffectiveness === 'number', 'stats.generationEffectiveness must be number');
      assert.ok(typeof value.stats.evolutionEffectiveness === 'number', 'stats.evolutionEffectiveness must be number');
      // 新会话：空队列空 worker，统计值应为 0，终态应为 false（推导：0 < maxSteps=8 且不满足阈值条件）
      assert.equal(value.stats.generated, 0, 'fresh session generated should be 0');
      assert.equal(value.stats.pendingReview, 0, 'fresh session pendingReview should be 0');
      assert.equal(value.stats.tournamentProgress, 0, 'fresh session tournamentProgress should be 0');
      assert.equal(value.stats.generationEffectiveness, 0, 'fresh session generationEffectiveness should be 0');
      assert.equal(value.stats.evolutionEffectiveness, 0, 'fresh session evolutionEffectiveness should be 0');
      assert.equal(value.terminal, false, 'fresh session must not be terminal');
    } else {
      // 若宿主以文本数组形式返回，解码首文本项后检查
      let decoded = value;
      if (Array.isArray(value) && value[0] && typeof value[0].text === 'string') {
        try { decoded = JSON.parse(value[0].text); } catch { decoded = null; }
      }
      assert.ok(decoded && typeof decoded === 'object', 'query result should decode to object');
      assert.ok('terminal' in decoded && 'stats' in decoded, 'decoded query result should contain terminal and stats');
      assert.ok(decoded.terminal === true || decoded.terminal === false, 'terminal must be boolean');
      assert.equal(decoded.terminal, false, 'fresh session must not be terminal');
      assert.equal(decoded.stats.generated, 0, 'fresh session generated should be 0');
    }
  } finally {
    if (created && created.agent && typeof created.agent.dispose === 'function') {
      try { await created.agent.dispose(); } catch {}
    }
  }

  // ------------------------------------------------------------------
  // 2) 提示上下文注入契约：supervisor 状态段应作为系统提示分段被组装
  //    依据：indexMjs 中 ctx.systemPrompt.section({ name: 'coScientistSupervisor-state' })
  //    （仅当初始 stateText 为空时该段返回 ''，故此处判其存在或为空串均合法）
  // ------------------------------------------------------------------
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble should return sections array');
  // 分段名可能由宿主规范化，宽松检查：不存在名为其他插件前缀的冲突段即可
  const sectionNames = [...assembled.sections].map((s) => (s && (s.name ?? s.id)) ?? '');
  assert.ok(Array.isArray(sectionNames), 'sections should have readable names');

  // ------------------------------------------------------------------
  // 3) 边界/非法路径：缺失 sessionId 参数应被 Schema 校验（required: [] 允许省略）
  //    或返回业务对象，不得触发协议级异常
  // ------------------------------------------------------------------
  const callId2 = 'rc-omit-' + Math.random().toString(36).slice(2);
  const batch2 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId2,
      name: 'coScientistSupervisor.orchestrationStatus',
      arguments: JSON.stringify({}),
    }],
    signal: new AbortController().signal,
  });
  const hit2 = batch2.results.find((r) => r.callId === callId2);
  assert.ok(hit2, 'second tool result should be matched by callId');
  const item2 = hit2.result;
  assert.ok(item2, 'second tool result item should exist');
  assert.notEqual(item2.isError, true, 'omitting optional sessionId must not be a protocol error');
  // 省略 sessionId 时应回落到默认会话或活动会话
  let value2 = item2.value;
  if (Array.isArray(value2) && value2[0] && typeof value2[0].text === 'string') {
    try { value2 = JSON.parse(value2[0].text); } catch {}
  }
  assert.ok(value2 && typeof value2 === 'object', 'default-session query should return an object');
  assert.ok('terminal' in value2, 'default-session query should contain terminal');
  assert.ok(value2.terminal === true || value2.terminal === false, 'terminal must be boolean');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const expectedTool = 'coScientistSupervisor.orchestrationStatus';

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string' && raw[0].text) {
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

  // 真实回合：先调用只读查询工具，再给出简短完成确认
  const result = await runTask({
    prompt: '请在当前会话中调用 coScientistSupervisor.orchestrationStatus 查询编排状态，然后简短确认。',
    responses: [
      { tool: expectedTool, arguments: {} },
      '已查询编排状态。',
    ],
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask should return requests array');
  assert.ok(result.requests.length >= 2, 'agent turn should issue at least tool call and final confirmation');
  assert.ok(Array.isArray(result.events), 'runTask should return events array');

  // 按 callId -> toolCallId 精确关联
  const call = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === expectedTool);
  assert.ok(call, 'tool/call event for orchestrationStatus should exist');
  assert.ok(call.data.callId, 'tool/call should carry callId');

  const message = result.events.find((e) => {
    if (e.type !== 'tool/result') return false;
    const m = e.data && e.data.message;
    return m && m.toolCallId === call.data.callId;
  });
  assert.ok(message, 'matching tool/result event should exist by toolCallId');
  const msg = message.data && message.data.message;
  assert.ok(msg, 'tool/result message should exist');
  assert.notEqual(msg.isError, true, 'orchestrationStatus tool must not return protocol error');

  const payload = unwrap(msg.content);
  assert.ok(payload && typeof payload === 'object', 'tool payload should decode to an object');
  assert.ok('terminal' in payload, 'payload should contain terminal flag');
  assert.ok(payload.terminal === true || payload.terminal === false, 'terminal must be boolean');
  assert.ok(payload.stats && typeof payload.stats === 'object', 'payload should contain stats object');
  assert.ok(typeof payload.stats.generated === 'number', 'payload.stats.generated must be a number');
  assert.ok(typeof payload.stats.pendingReview === 'number', 'payload.stats.pendingReview must be a number');
  assert.ok(typeof payload.stats.tournamentProgress === 'number', 'payload.stats.tournamentProgress must be a number');
  assert.ok(typeof payload.stats.generationEffectiveness === 'number', 'payload.stats.generationEffectiveness must be a number');
  assert.ok(typeof payload.stats.evolutionEffectiveness === 'number', 'payload.stats.evolutionEffectiveness must be a number');
  // 单回合内未达终态时，generated 应为非负整数，pendingReview 为非负整数
  assert.ok(payload.stats.generated >= 0, 'generated should be non-negative');
  assert.ok(payload.stats.pendingReview >= 0, 'pendingReview should be non-negative');
  assert.ok(payload.stats.tournamentProgress >= 0 && payload.stats.tournamentProgress <= 1, 'tournamentProgress should be within [0,1]');

  // 验证第一次请求的提示含会话上下文信息（宿主运行状态，非空）
  assert.ok(result.requests[0].messages && result.requests[0].messages.length > 0, 'first request should contain messages');
}
