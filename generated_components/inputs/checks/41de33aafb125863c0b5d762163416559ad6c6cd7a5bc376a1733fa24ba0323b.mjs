export async function runtimeCheck(ctx, assert, { role }) {
  // 单角色：request.expectedRoles === ["contextMemory"]
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const api = ctx.reflect.get('med-context-memory');
  assert.ok(api, 'med-context-memory service registered');

  const suffix = globalThis.crypto.randomUUID();
  const sessionId = 'ctxmem-rt-' + suffix;

  // 1) 正常路径：大历史应触发摘要，摘要/近期保留与提示片段注入应变化。
  const big = [];
  for (let i = 1; i <= 6; i++) {
    big.push({ id: 'turn-' + i, text: 'x'.repeat(120000) }); // 每轮 ~30000 tokens
  }
  // 独立推导：/ 4 = 30000，6 轮 = 180000 > 65536 * 0.95 * 0.8 = 49807.36
  const plan = api.update(sessionId, big);
  assert.equal(plan.shouldSummarize, true, 'summarization should trigger above 80% of post-reserve budget');
  assert.ok(plan.summarize.length > 0, 'older turns schduled for summarization');
  assert.ok(plan.summarize.includes('turn-1'), 'oldest turn summarized');
  assert.ok(plan.keepRecent.length > 0, 'recent window retained');
  assert.ok(plan.overBudget, 'total 180000 exceeds 65536 input budget');

  const st = api.stateFor(sessionId);
  assert.equal(st.tokens, 180000, 'estimated token count matches 6*120000/4');
  assert.ok(st.summaries.length > 0, 'summaries stored in state');
  assert.ok(st.recent.length > 0, 'recent ids stored in state');

  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && typeof assembled === 'object', 'assemble returns object');
  const ctxText = JSON.stringify(assembled);
  assert.ok(ctxText.includes('med-context-memory'), 'assembled prompt contains plugin context');

  // 2) 边界/拒绝路径：低于阈值的历史不应触发摘要。
  const smallId = 'ctxmem-rt-small-' + suffix;
  const small = [
    { id: 's1', text: 'a'.repeat(4000) }, // 1000 tokens
    { id: 's2', text: 'b'.repeat(4000) }  // 1000 tokens
  ];
  const smallPlan = api.update(smallId, small);
  assert.equal(smallPlan.shouldSummarize, false, '2000 tokens is below 49807.36 threshold');
  assert.equal(smallPlan.summarize.length, 0, 'nothing scheduled below threshold');
  assert.ok(smallPlan.keepRecent.includes('s1') && smallPlan.keepRecent.includes('s2'), 'all turns kept raw below threshold');

  // 3) 工具输出截断：超过 24000 字符应截断并标注，短文本保持原样。
  const longOut = api.truncToolOutput('y'.repeat(25000));
  assert.equal(longOut.truncated, true, '25000-char output truncated at 24000 cap');
  assert.ok(longOut.text.startsWith('y'.repeat(1000)), 'truncated output keeps prefix');
  assert.ok(longOut.text.includes('truncated'), 'truncation marker present');
  assert.ok(longOut.text.length > 24000, 'marker appended after cap');

  const shortOut = api.truncToolOutput('hello');
  assert.equal(shortOut.truncated, false, 'short output not truncated');
  assert.equal(shortOut.text, 'hello', 'short output unchanged');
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
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  // 纯机制角色：无工具注册，使用单条响应驱动回合。
  // 通过真实会话状态与组装提示验证动态注入生效。
  const api = ctx.reflect.get('med-context-memory');
  assert.ok(api, 'med-context-memory service registered');

  const sessionId = 'ctxmem-it-' + globalThis.crypto.randomUUID();
  const created = await ctx.agents.create({ sessionId });
  assert.ok(created?.agent, 'agent created for integration session');

  // 预置跨轮状态：构造接近/超过阈值的历史，确保摘要机制在回合前已激活。
  const bigHistory = [];
  for (let i = 1; i <= 6; i++) {
    bigHistory.push({ id: 'it-turn-' + i, text: 'z'.repeat(120000) });
  }
  // 独立推导：6 * 30000 = 180000 > 65536 * 0.95 * 0.8 = 49807.36，应触发摘要。
  const prePlan = api.update(sessionId, bigHistory);
  assert.equal(prePlan.shouldSummarize, true, 'pre-seeded large history triggers summarization');

  const result = await runTask({
    prompt: '确认当前上下文管理状态并报告完成。',
    responses: ['已完成。']
  });
  assert.ok(Array.isArray(result?.requests) && result.requests.length >= 1, 'at least one model request issued');

  // 校验真实回合的请求中带有本插件注入的上下文片段。
  const firstReqMessages = JSON.stringify(result.requests[0]?.messages ?? []);
  assert.ok(
    firstReqMessages.includes('med-context-memory'),
    'real turn request carries med-context-memory injected context'
  );

  // 校验同一会话停留在运行时后，状态仍然被读取为已摘要。
  const stAfter = api.stateFor(sessionId);
  assert.ok(stAfter.summaries.length > 0, 'summaries retained for the session');
  assert.ok(stAfter.recent.length > 0, 'recent interactions retained');
}
