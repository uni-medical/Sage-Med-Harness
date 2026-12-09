// LOCKED: true
// 独立验收：LARC EVALUATOR 任务级上下文/评分记忆（contextMemory 扩展，不替换原生 Agent）。
// 只调用当前 Profile 中已安装的真实服务与真实宿主 API，不导入插件源码、不构造伪 ctx。
import { randomUUID } from 'node:crypto';

const SECTION = 'larc-evaluator-context-memory';
const SERVICE = 'larcEvaluatorMemory';

function sectionText(assembled, name) {
  const matches = (assembled.sections ?? []).filter((s) => s.name === name);
  return matches.length === 1 ? matches[0].text : undefined;
}

function contextText(assembled, name) {
  const matches = (assembled.contexts ?? []).filter((c) => c.name === name);
  return matches.length === 1 ? matches[0].text : undefined;
}

// 只抽 messages[].content 的文本块，不递归收集整个请求对象。
function textBlocks(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (typeof block === 'string') out.push(block);
    else if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
  }
  return out;
}

function requestMessageTexts(request) {
  return (request.messages ?? []).map((m) => textBlocks(m && m.content).join('\n'));
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

/**
 * 运行时行为：真实 Profile 中解析插件发布的服务，并用真实 systemPrompt.assemble 核对四项机制。
 * 覆盖：评估指令冻结/版本、规范化评分缓存与默认回退、两段式评估上下文、评估预算，以及提示接入。
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory');
  assert.ok(entryId, 'entryId 必须存在');
  assert.ok(ctx && typeof ctx === 'object', 'ctx 必须存在');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 必须可用');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble 必须可用');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `插件必须通过 ctx.provide 发布真实服务 ${SERVICE}`);
  for (const method of ['setEvaluationInstructions', 'getEvaluationInstructions', 'recordScore', 'getScore', 'hasScore', 'routeValue', 'snapshot']) {
    assert.equal(typeof service[method], 'function', `服务必须实现 ${method}()`);
  }
  assert.equal(typeof service.buildEvaluationContext, 'function', '服务必须实现两段式上下文拼装 buildEvaluationContext()');

  const initial = service.snapshot();
  assert.ok(typeof initial.taskId === 'string' && initial.taskId.length >= 8, '每次任务记忆必须有唯一 taskId');
  assert.ok(Number.isInteger(initial.maxEvaluations) && initial.maxEvaluations >= 1, 'maxEvaluations 必须为正整数');
  assert.equal(initial.defaultScore, 5, '未配置时未评估反应默认分必须为 5');
  assert.equal(initial.lambda, 2, '约束权重 lambda 默认必须为 2');

  // —— 真实 prompt 接入：section 与 dynamic context 都必须进入 assemble 结果 ——
  const assembled0 = await ctx.systemPrompt.assemble({});
  assert.ok(typeof sectionText(assembled0, SECTION) === 'string', `真实 systemPrompt 必须包含名为 ${SECTION} 的 section`);
  assert.ok(typeof contextText(assembled0, SECTION) === 'string', `真实 systemPrompt 必须包含名为 ${SECTION} 的 dynamic context`);

  // —— 机制 (1)：评估指令只在上游提供一次，之后冻结并带版本号重复注入 ——
  const tag = randomUUID().slice(0, 8);
  const planA = `LARC-PLAN-A-${tag}: use Carcinogenicity(SMILES); rubric 5=constraint satisfied, 1=violated.`;
  const planB = `LARC-PLAN-B-${tag}: use Pyrophoricity(SMILES); rubric 5=constraint satisfied, 1=violated.`;
  const versionA = service.setEvaluationInstructions(planA);
  assert.equal(versionA, initial.instructionsVersion + 1, '写入评估指令必须推进版本号');
  assert.equal(service.getEvaluationInstructions(), planA);
  const versionB = service.setEvaluationInstructions(planB);
  assert.equal(versionB, versionA + 1, '第二次写入必须再次推进版本号');
  const assembled1 = await ctx.systemPrompt.assemble({});
  const frozenText = sectionText(assembled1, SECTION);
  assert.ok(frozenText.includes(planB), '冻结后的评估指令必须进入真实 prompt section');
  assert.ok(!frozenText.includes(planA), '被替换的旧评估指令不得继续注入');
  assert.ok(frozenText.includes(`version ${versionB}`), 'prompt 必须带出当前冻结版本号');
  const assembled2 = await ctx.systemPrompt.assemble({});
  assert.equal(sectionText(assembled2, SECTION), frozenText, '无状态变化时每次组装必须注入同一份冻结指令文本');

  // —— 反例：非法输入必须在真实服务上被拒绝，且不改变状态 ——
  assert.throws(() => service.setEvaluationInstructions(''), TypeError, '空评估指令必须拒绝');
  assert.throws(() => service.recordScore('no-separator', 3), TypeError, '缺少 >> 的反应必须拒绝');
  assert.throws(() => service.recordScore('A>>B>>C', 3), TypeError, '多个 >> 的反应必须拒绝');
  assert.throws(() => service.getScore(null), TypeError, 'null 反应必须拒绝');
  assert.throws(() => service.recordScore('CCO>>CC=O', 'three'), TypeError, '非数值评分必须拒绝');
  assert.equal(service.getEvaluationInstructions(), planB, '非法写入后冻结指令必须保持不变');

  // —— 机制 (2)：规范化反应键缓存、命中复用、未命中默认分、命中/未命中统计 ——
  const product = 'CC(=O)OCC';
  const scoreReaction = `CC(=O)O.OCC>>${product}`;
  const statsBefore = service.snapshot().stats;
  const sizeBefore = service.snapshot().size;
  const stored = service.recordScore(`OCC.CC(=O)O>>${product}`, 2);
  assert.equal(stored.stored, true, '任务内首次评分必须入库');
  assert.equal(service.snapshot().size, sizeBefore + 1, '入库后缓存条目数必须 +1');
  assert.equal(service.hasScore(scoreReaction), true, '反应物顺序变化必须命中同一规范化键');
  assert.equal(service.getScore(`OCC.CC(=O)O>>${product}`), 2, '命中必须直接复用已记录评分');
  const statsAfterHit = service.snapshot().stats;
  assert.equal(statsAfterHit.hits, statsBefore.hits + 1, '命中计数必须 +1');
  const missReaction = `CCN>>${product}`;
  assert.equal(service.hasScore(missReaction), false, '未评估反应不得被当成命中');
  assert.equal(service.getScore(missReaction), 5, '未评估反应必须回退到默认分 5');
  const statsAfterMiss = service.snapshot().stats;
  assert.equal(statsAfterMiss.misses, statsBefore.misses + 1, '未命中计数必须 +1');
  assert.equal(statsAfterMiss.defaultFallbacks, statsBefore.defaultFallbacks + 1, '默认回退计数必须 +1');
  const assembled3 = await ctx.systemPrompt.assemble({});
  assert.ok(sectionText(assembled3, SECTION).includes(`Cached reaction scores: ${sizeBefore + 1} / ${initial.maxEvaluations}`), 'prompt 必须反映真实缓存条目数');

  // Equation 1：缓存分与默认分按 lambda 汇总。
  assert.equal(service.routeValue(0, [scoreReaction, missReaction]), 2 * (2 + 5), 'routeValue 必须按 lambda=2 汇总缓存分与默认分');

  // —— 机制 (3)：两段式评估上下文：工具调用 + 工具结果拼装为阶段二上下文 ——
  const stage2 = service.buildEvaluationContext(
    [{ tool: 'Carcinogenicity', args: ['CCO', 'CCN'] }],
    [{ tool: 'Carcinogenicity', result: '0.91, 0.02' }],
  );
  assert.ok(stage2.includes('Carcinogenicity(CCO, CCN)'), '阶段二上下文必须包含工具名与参数');
  assert.ok(stage2.includes('Carcinogenicity -> 0.91, 0.02'), '阶段二上下文必须包含工具返回结果');
  assert.ok(stage2.includes('Tool calls:') && stage2.includes('Tool outputs:'), '阶段二上下文必须分工具调用与工具结果两段');
  assert.ok(service.buildEvaluationContext([], []).includes('(none)'), '无工具调用时必须显式标记空');
  assert.throws(() => service.buildEvaluationContext([{}], []), TypeError, '缺少工具名的调用必须拒绝');
  assert.throws(() => service.buildEvaluationContext([], [{ result: 'x' }]), TypeError, '缺少工具名的结果必须拒绝');

  // —— 机制 (4)：达到评估预算后不再新增缓存条目，未命中一律默认分并记录原因 ——
  const budget = service.snapshot();
  for (let i = service.snapshot().size; i < budget.maxEvaluations; i += 1) {
    const recorded = service.recordScore(`R${i}>>P${i}`, 1);
    assert.equal(recorded.stored, true, `预算内第 ${i + 1} 条评分必须入库`);
  }
  assert.equal(service.snapshot().size, budget.maxEvaluations, '缓存条目数必须恰好到达预算上限');
  const overflow = service.recordScore('OVERFLOW>>P', 4);
  assert.equal(overflow.stored, false, '预算耗尽后新增评分必须被拒绝');
  assert.equal(overflow.reason, 'evaluation-budget-exhausted', '预算拒绝必须记录原因');
  assert.equal(service.getScore('OVERFLOW>>P'), 5, '预算耗尽后的未命中必须回退默认分');
  const finalStats = service.snapshot().stats;
  assert.ok(finalStats.budgetExhausted >= 1, '预算耗尽必须计数');
  assert.ok(finalStats.defaultFallbacks >= 1, '预算耗尽后的未命中必须计入默认回退');
  const assembled4 = await ctx.systemPrompt.assemble({});
  assert.ok(sectionText(assembled4, SECTION).includes(`Cached reaction scores: ${budget.maxEvaluations} / ${budget.maxEvaluations}`), 'prompt 必须反映预算已满');
}

/**
 * 集成本行为：在全新真实 Profile 中驱动真实 Agent 回合。
 * 通过真实服务写入任务记忆，断言该状态实际改变了模型可见上下文，并在真实事件中核对输入/回复持久化。
 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 必须可用');
  assert.ok(typeof runTask === 'function', 'runTask 必须可用');
  const profileService = ctx.reflect.get(SERVICE);
  assert.ok(profileService && typeof profileService.setEvaluationInstructions === 'function', `真实 Profile 必须发布 ${SERVICE} 服务`);

  const assembled0 = await ctx.systemPrompt.assemble({});
  assert.ok(typeof sectionText(assembled0, SECTION) === 'string', `真实 Profile 的 prompt 组装必须包含 ${SECTION} section`);

  const tag = randomUUID().slice(0, 8);
  const planA = `LARC-INTEG-A-${tag}: use Carcinogenicity(SMILES); rubric 5=constraint satisfied, 1=violated.`;
  const planB = `LARC-INTEG-B-${tag}: use Pyrophoricity(SMILES); rubric 5=constraint satisfied, 1=violated.`;
  const promptA = '请评估反应 OCC.CC(=O)O>>CC(=O)OCC 是否满足“避免致癌物”约束，并按冻结的评估指令给出 1-5 分。';
  const answerA = '已按冻结的评估指令完成评价：该反应得分 2。';
  const promptB = '请按“避免自燃物”约束复评同一反应，并说明评分记忆的命中情况。';
  const answerB = '已按更新后的评估指令完成复评：该反应得分 3。';

  function resolveService(agent, label) {
    assert.ok(agent && typeof agent === 'object', `${label}: before/after 必须收到真实 Agent`);
    assert.ok(typeof agent.id === 'string' && agent.session, `${label}: 必须是完整真实 Agent（含 id 与真实 session）`);
    const agentCtx = agent.ctx;
    assert.ok(agentCtx && agentCtx.reflect && typeof agentCtx.reflect.get === 'function', `${label}: 真实 Agent 必须提供 agent 作用域 ctx`);
    const service = agentCtx.reflect.get(SERVICE);
    assert.ok(service && typeof service.recordScore === 'function', `${label}: 必须在真实 Agent 作用域解析到 ${SERVICE}`);
    return service;
  }

  let serviceA;
  const resultA = await runTask({
    prompt: promptA,
    responses: [answerA],
    before: (agent) => {
      serviceA = resolveService(agent, 'turn-1 before');
      assert.equal(serviceA.setEvaluationInstructions(planA), serviceA.snapshot().instructionsVersion, '写入后版本号必须立即生效');
      const stored = serviceA.recordScore('CC(=O)O.OCC>>CC(=O)OCC', 2);
      assert.equal(stored.stored, true, 'turn-1: 首次评分必须写入真实任务记忆');
    },
    after: (agent, { requests, events }) => {
      assert.ok(requests.length >= 1, 'turn-1: 真实回合必须产生模型请求');
      const texts = requestMessageTexts(requests[0]);
      const joined = texts.join('\n');
      assert.ok(joined.includes(promptA), 'turn-1: 真实用户输入必须进入模型请求正文');
      assert.ok(joined.includes(planA), 'turn-1: 冻结的评估指令必须进入真实模型请求');
      assert.ok(!joined.includes(planB), 'turn-1: 未写入的指令版本不得出现');
      const perMessage = texts.map((t) => countOccurrences(t, planA));
      assert.equal(Math.max(...perMessage), 1, 'turn-1: 单个消息内评估指令不得重复注入');
      const total = perMessage.reduce((sum, n) => sum + n, 0);
      assert.ok(total >= 1 && total <= 2, 'turn-1: 评估指令只应由 section 与 runtime context 两个渠道各出现一次');

      const userEvents = events.filter((e) => e.type === 'user/message' && e.data && e.data.source && e.data.source.kind === 'user');
      const matchingUsers = userEvents.filter((e) => textBlocks(e.data.content).join('\n').includes(promptA));
      assert.equal(matchingUsers.length, 1, 'turn-1: 真实用户输入必须持久化为唯一 surface-eligible user/message 事件');
      assert.ok(events.some((e) => e.type === 'assistant/message' && textBlocks(e.data.message && e.data.message.content).join('\n').includes(answerA)), 'turn-1: 确定性模型回复必须持久化在 assistant/message 事件中');

      // 独立核对真实机制状态，而不只依赖请求文本。
      const snap = serviceA.snapshot();
      assert.equal(snap.instructions, planA, 'turn-1: 服务内冻结指令必须与注入文本一致');
      assert.ok(snap.size >= 1, 'turn-1: 任务记忆必须留有评分条目');
    },
  });
  assert.ok(resultA.requests.length >= 1, 'turn-1: runTask 必须返回真实请求');

  let serviceB;
  const resultB = await runTask({
    prompt: promptB,
    responses: [answerB],
    before: (agent) => {
      serviceB = resolveService(agent, 'turn-2 before');
      serviceB.setEvaluationInstructions(planB);
      const stored = serviceB.recordScore('CCN>>CC=O', 3);
      assert.equal(stored.stored, true, 'turn-2: 新评分必须写入真实任务记忆');
    },
    after: (agent, { requests, events }) => {
      assert.ok(requests.length >= 1, 'turn-2: 真实回合必须产生模型请求');
      const joined = requestMessageTexts(requests[0]).join('\n');
      assert.ok(joined.includes(promptB), 'turn-2: 真实用户输入必须进入模型请求正文');
      assert.ok(joined.includes(planB), 'turn-2: 更新后的评估指令必须进入真实模型请求');
      assert.ok(!joined.includes(planA), 'turn-2: 旧评估指令不得继续注入');
      assert.match(joined, /Cached reaction scores: \d+ \/ \d+/, 'turn-2: 模型请求必须反映真实评分缓存规模');
      assert.ok(events.some((e) => e.type === 'assistant/message' && textBlocks(e.data.message && e.data.message.content).join('\n').includes(answerB)), 'turn-2: 确定性模型回复必须持久化在 assistant/message 事件中');
      assert.equal(serviceB.getEvaluationInstructions(), planB, 'turn-2: 服务内冻结指令必须已更新');
    },
  });
  assert.ok(resultB.requests.length >= 1, 'turn-2: runTask 必须返回真实请求');
  assert.ok(serviceB.snapshot().size >= 1, 'turn-2: 任务记忆必须至少保留一条评分');
}