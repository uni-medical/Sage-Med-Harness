export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  // 1) 请求中给出过公开服务：ctx.provide('orchestration/decide', {...})
  const svc = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('orchestration/decide') : undefined;
  assert.ok(svc, 'expected plugin service orchestration/decide to be provided');
  assert.equal(typeof svc.decide, 'function');
  assert.equal(typeof svc.record, 'function');
  assert.equal(typeof svc.state, 'function');

  // 2) 正常路径：评价器返回 needs_retry 且尝试未耗尽 => retry，尝试序号自增
  //    依据 Algorithm 1 (L12-16) 与参考配置 Nmax=3
  const sidA = 'orch-rt-' + Date.now() + '-' + Math.floor(Math.random() * 1e9);
  const dA = svc.decide({
    sessionId: sidA,
    usedAttempts: 1,
    verdict: { success: false, needsRetry: true, suggestStop: false },
  });
  assert.equal(dA.decision, 'retry');
  assert.equal(dA.usedAttempts, 2);
  assert.equal(dA.reason, 'recoverable');

  // 3) 边界路径（预算耗尽）：已用 3 次且 Nmax=3 时不得再重试
  //    预期由 Algorithm 1 的 break 条件独立手算：attempts < nMax 为假 => 终局失败
  const sidB = 'orch-rt-' + Date.now() + '-' + Math.floor(Math.random() * 1e9);
  const dB = svc.decide({
    sessionId: sidB,
    usedAttempts: 3,
    verdict: { success: false, needsRetry: true, suggestStop: false },
  });
  assert.equal(dB.decision, 'terminate');
  assert.equal(dB.reason, 'budget_exhausted');
  assert.equal(dB.usedAttempts, 3);

  // 4) 正常路径（成功）：成功裁决立即终止，不进入重试
  const sidC = 'orch-rt-' + Date.now() + '-' + Math.floor(Math.random() * 1e9);
  const dC = svc.decide({
    sessionId: sidC,
    usedAttempts: 1,
    verdict: { success: true },
  });
  assert.equal(dC.decision, 'terminate');
  assert.equal(dC.reason, 'sucess');
  assert.equal(dC.usedAttempts, 1);

  // 5) 边界路径（建议停止）：即使 needsRetry 为真也以建议停止终止
  const sidD = 'orch-rt-' + Date.now() + '-' + Math.floor(Math.random() * 1e9);
  const dD = svc.decide({
    sessionId: sidD,
    usedAttempts: 1,
    verdict: { success: false, needsRetry: true, suggestStop: true },
  });
  assert.equal(dD.decision, 'terminate');
  assert.equal(dD.reason, 'no_further_retry_recommended');

  // 6) 服务 record 记录裁决并返回结构化状态；状态按 session 隔离
  const sidE = 'orch-rt-' + Date.now() + '-' + Math.floor(Math.random() * 1e9);
  const r1 = svc.record({ sessionId: sidE, verdict: { success: false, needsRetry: true }, feedback: 'fix-leakage' });
  assert.equal(r1.decision, 'retry');
  const stE = svc.state(sidE);
  assert.ok(stE);
  assert.equal(stE.attempts, 2);
  assert.equal(stE.lastFeedback, 'fix-leakage');
  const stF = svc.state('orch-rt-unknown-' + Date.now());
  assert.equal(stF.attempts, 0);
  assert.notEqual(stE.attempts, stF.attempts);

  // 7) 工具列表仍可由宿主读取；本机制不接管原生工具
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs));

  // 清理（防止残留）
  if (ctx.agents && typeof ctx.agents.list === 'function') {
    try {
      const list = await ctx.agents.list();
      if (Array.isArray(list)) {
        for (const a of list) {
          if (a && a.id && String(a.id).startsWith('orch-rt-')) {
            try { await ctx.agents.destroy(a.id); } catch {}
          }
        }
      }
    } catch {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  // 纯机制角色：未注册可调用工具，通过真实回合 + runTask(before/after 钩子) 观察是否
  // 对本会话产生托管登记；并读取插件服务完成记录-决策闭环。
  const suff = 'itg-' + Date.now() + '-' + Math.floor(Math.random() * 1e9);
  let observed = null;
  const result = await runTask({
    prompt: '请完成本任务并确认结果。',
    responses: ['已完成本轮任务。'],
    before: (agent) => {
      observed = agent;
    },
    after: (_agent) => {},
  });
  assert.ok(result);
  assert.ok(Array.isArray(result.requests));
  assert.ok(Array.isArray(result.events));
  assert.ok(result.requests.length >= 1);

  // 由插件服务观测同一会话的裁决记录与预算终止
  const svc = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('orchestration/decide') : undefined;
  assert.ok(svc && typeof svc.record === 'function');

  // 记录 needs_retry 一次：首轮应可重试（attempts 1 < 3）
  const r1 = svc.record({
    sessionId: suff,
    verdict: { success: false, needsRetry: true, suggestStop: false },
    feedback: 'rebuild-split-safe-pipeline',
  });
  assert.equal(r1.decision, 'retry');
  assert.equal(r1.usedAttempts, 2);
  // 记录到预算耗尽：终止且标记终局失败
  const r2 = svc.record({
    sessionId: suff,
    verdict: { success: false, needsRetry: true, suggestStop: false },
    feedback: 'still-failing',
  });
  assert.equal(r2.decision, 'terminate');
  assert.equal(r2.reason, 'budget_exhausted');
  // 成功裁决终止
  const r3 = svc.record({ sessionId: suff, verdict: { success: true } });
  assert.equal(r3.decision, 'terminate');
  assert.equal(r3.reason, 'sucess');

  // 通过插件服务观察会话任务链的实际最大尝试数（参考配置 3）
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    const inspect = ctx.reflect.get('orchestration/decide');
    if (inspect && typeof inspect.state === 'function') {
      const st = inspect.state(suff);
      assert.ok(st);
      assert.ok(st.attempts >= 1);
    }
  }

  // 办理清理：释放本回合建立的 Agent 资源
  if (observed && observed.id && ctx.agents && typeof ctx.agents.destroy === 'function') {
    try { await ctx.agents.destroy(observed.id); } catch {}
  }
}
