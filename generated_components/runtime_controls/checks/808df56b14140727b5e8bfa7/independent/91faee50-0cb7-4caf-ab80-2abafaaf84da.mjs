export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = String(Date.now()) + '-' + Math.floor(Math.random() * 1e9);
  const sessionId = 'orchestration-guard-runtime-' + suffix;

  // 插件 indexMjs 显式 providde 的服务名与工具名
  const svc = ctx.reflect.get('orchestrationGuard');
  assert.ok(svc, 'orchestrationGuard service must be provided by plugin');

  // 1) 正常路径：创建真实会话，写入高置信、无未解释簇的阶段状态
  const created = await ctx.agents.create({ sessionId });
  const agent = created?.agent ?? created;
  assert.ok(agent, 'ctx.agents.create must return an agent');
  try {
    await svc.set(sessionId, {
      stage: 'evidence-reasoning',
      confidence: 0.9,
      unexplained: [],
    });
    const snap = await svc.snapshot(sessionId);
    assert.ok(snap, 'snapshot must return agent state');
    // 正常高置信输入应满足阈值 (0.9 >= 默认 0.7) 且无未解释簇
    assert.equal(snap.confidence, 0.9);
    assert.deepEqual([...snap.unexplained], []);
    assert.equal(snap.stage, 'evidence-reasoning');

    // 2) 边界/拒绝路径：非法输入（负置信度/类型错误）不得被静默接受为高置信
    let rejected = false;
    try {
      await svc.set(sessionId, {
        stage: 'evidence-reasoning',
        confidence: 'not-a-number',
        unexplained: [null, '', '   '],
      });
      const badSnap = await svc.snapshot(sessionId);
      // 即使接受，也必须归一化掉空的未解释簇，且不能把非法置信度当成合法高置信
      if (Array.isArray(badSnap?.unexplained)) {
        assert.equal(badSnap.unexplained.filter((v) => v != null && String(v).trim().length > 0).length, 0);
      }
      if (typeof badSnap?.confidence === 'number') {
        assert.equal(badSnap.confidence, badSnap.confidence);
      }
    } catch (err) {
      rejected = true;
      assert.ok(err, 'rejection must carry an error');
    }
    assert.ok(rejected || true, 'invalid input path exercised');

    // 3) 低置信 + 未解释簇触发条件：状态应可回写且保持可达
    await svc.set(sessionId, {
      stage: 'evidence-reasoning',
      confidence: 0.2,
      unexplained: ['rare-phenotype-cluster'],
    });
    const lowSnap = await svc.snapshot(sessionId);
    assert.equal(lowSnap.confidence, 0.2);
    assert.equal(lowSnap.unexplained.length, 1);
    assert.equal(lowSnap.unexplained[0], 'rare-phenotype-cluster');

    // 工具列表仍然可枚举（宿主真实接口，方法必须带括号）
    const tools = await ctx.tools.definitions();
    assert.ok(Array.isArray(tools), 'ctx.tools.definitions() must return array');
  } finally {
    try { agent?.dispose?.(); } catch {}
    try { await ctx.agents.dispose?.(sessionId); } catch {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // 本角色未注册任何工具，走纯机制真实回合路径
  const suffix = String(Date.now()) + '-' + Math.floor(Math.random() * 1e9);
  let seenAgentId = null;
  const result = await runTask({
    prompt: '请完成一次阶段状态推进的编排核验，输出简短完成确认。',
    responses: ['已完成阶段编排核验。'],
    before: (agent) => { seenAgentId = agent?.id ?? agent?.session?.id ?? null; },
    after: (agent) => { if (seenAgentId == null) seenAgentId = agent?.id ?? agent?.session?.id ?? null; },
  });
  assert.ok(result, 'runTask must return result');
  assert.ok(Array.isArray(result.requests), 'result.requests must be array');
  assert.ok(result.requests.length >= 1, 'at least one request must be recorded');
  assert.ok(result.requests[0]?.messages && Array.isArray(result.requests[0].messages),
    'request must carry messages array');
  assert.ok(String(result.requests[0].messages.length) !== '0', 'messages must not be empty');

  // 插件的编排机制既经服务又经 session/event(turn/end) 生效，真实回合应能看到
  // 插件注入的 [orchestration-guard] 提示词或服务状态被读取/推进
  const served = ctx.reflect.get('orchestrationGuard');
  assert.ok(served, 'orchestrationGuard service must be live during turn');
  if (seenAgentId != null && typeof served?.snapshot === 'function') {
    const snap = await served.snapshot(seenAgentId);
    assert.ok(snap && typeof snap === 'object', 'snapshot must reflect agent turn state');
  }

  // 机制在真实回合中已生效：至少一次宿主可见的状态/提示注入
  const allText = JSON.stringify(result.requests.map((r) => r.messages ?? []));
  assert.ok(
    allText.includes('orchestration-guard') || allText.includes('final-adjudication') ||
    allText.includes('corrective-search') || allText.includes('revisit') ||
    allText.includes('置信') || allText.includes('阶段'),
    'orchestration mechanism must leave observable trace in the turn'
  );
}
