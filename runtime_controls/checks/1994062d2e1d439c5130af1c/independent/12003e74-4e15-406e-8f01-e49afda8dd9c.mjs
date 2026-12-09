// LOCKED: false
/**
 * 独立验收：MedAgents 协作会诊闭环（evaluationFeedback 机制扩展）。
 *
 * 论文依据（MedAgents, ACL 2024 Findings, Algorithm 1 Collaborative Consultation）：
 * 对当前报告 R_cur 让 n 位领域专家逐一作二值投票；每个 NO 收集结构化修改建议；
 * 合并全部建议后触发一次报告重写 R_cur <- M(R_cur, Mods, prev)；
 * 终止条件为“全体 YES”或轮次达到上限 t；最后返回最终报告并保留轮次/票型/终止原因。
 *
 * 本文件不导入原插件自测或旧源码纯函数，只通过当前已安装的真实服务、
 * 真实 Session 事件和真实 Agent 回合验证行为。集成检查要求共识决策实际
 * 驱动 DSH 执行：存在分歧时，合并后的修改建议必须进入真实模型请求；
 * 全体 YES 终止后不得再注入重写要求。
 */

import { randomUUID } from 'node:crypto';

const SERVICE_NAME = 'medagentsConsensusFeedback';
const DISSENT_ADVICE = '删除 Propranolol 并说明 SSRI 单药依据';
const EXPECTED_EXPERTS = ['cardiology', 'psychiatry', 'pulmonology', 'endocrinology', 'neurology'];

function textBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** 只读取模型请求 messages[].content 中的文本块，不递归收集元数据。 */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages.map((message) => textBlocks(message && message.content)).join('\n');
}

/** 真实事件结构：user/message 的正文在 data.content；assistant/message 在 data.message.content。 */
function eventText(event) {
  if (!event) return '';
  const data = event.data || {};
  if (event.type === 'user/message') return textBlocks(data.content);
  if (event.type === 'assistant/message') return textBlocks(data.message && data.message.content);
  return '';
}

function requireService(ctx, assert) {
  let service;
  try {
    service = ctx.reflect.get(SERVICE_NAME);
  } catch (error) {
    assert.fail(`ctx.reflect.get("${SERVICE_NAME}") 读取已注册服务失败：${String(error)}`);
  }
  assert.ok(service && typeof service === 'object', `插件必须通过 ctx.provide("${SERVICE_NAME}") 暴露带插件前缀的共识评价服务`);
  for (const method of ['begin', 'vote', 'revise', 'snapshot', 'summary', 'observedEvents']) {
    assert.equal(typeof service[method], 'function', `共识评价服务必须提供 ${method}()`);
  }
  return service;
}

async function expectRejected(assert, fn, pattern, label) {
  let error = null;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `${label}：应被拒绝，但调用成功`);
  assert.match(String(error && error.message), pattern, `${label}：拒绝原因不符`);
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', '该 Entry 的角色必须是 evaluationFeedback');
  assert.ok(entryId, 'entryId 必须存在');
  const service = requireService(ctx, assert);

  assert.equal(service.config && service.config.experts, 5, '论文默认 5 位会诊专家（m=5）');
  assert.equal(service.config && service.config.maxRounds, 5, '论文最大协商轮次 t=5');
  const expertCount = service.config.experts;
  const maxRounds = service.config.maxRounds;
  const experts = EXPECTED_EXPERTS.slice(0, expertCount);

  // 1) 真实 Session 事件观察：服务必须通过 ctx.on('session/event') 计数真实事件。
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const beforeEvents = service.observedEvents(session.id);
  for (const [index, text] of ['第一轮会诊输入', '第二轮会诊输入'].entries()) {
    session.append(
      'user/message',
      { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
      { surfaceOp: 'append' },
    );
  }
  await waitFor(() => service.observedEvents(session.id) - beforeEvents >= 2);
  const observedDelta = service.observedEvents(session.id) - beforeEvents;
  assert.ok(observedDelta >= 2, `真实会话事件必须被服务观察：期望至少 +2，实际 +${observedDelta}`);

  // 2) 分歧轮：计票、dissenters、合并建议与重写请求。
  const report0 = '报告v0：建议联用 Citalopram 与 Propranolol。';
  await service.begin(session.id, report0);
  const votesRound1 = experts.map((expert, index) => {
    if (index === 1) return { expert, vote: 'NO', advice: DISSENT_ADVICE };
    if (index === 3) return { expert, vote: 'no', advice: '补充 Citalopram 的长期证据' };
    return { expert, vote: 'YES' };
  });
  const round1 = await service.vote(session.id, votesRound1);
  assert.equal(round1.round, 1, '首个分歧轮必须记为第 1 轮');
  assert.equal(round1.continue, true, '仍有 NO 时必须决定继续协商');
  assert.equal(round1.yes, 3, 'YES 票数必须逐票统计（3）');
  assert.equal(round1.no, 2, 'NO 票数必须逐票统计（2）');
  assert.equal(round1.dissenters.length, 2, 'dissenters 必须只含两位投 NO 的专家');
  assert.ok(round1.dissenters.includes('psychiatry') && round1.dissenters.includes('endocrinology'), 'dissenters 必须包含两位投 NO 的专家');
  assert.ok(round1.revision, '分歧轮必须产出报告重写请求');
  assert.equal(round1.revision.round, 1, '重写请求必须标注轮次');
  assert.equal(round1.revision.report, report0, '重写请求必须携带当前报告');
  assert.ok(round1.revision.adviceBlock.includes(DISSENT_ADVICE), '合并建议必须包含第一位 NO 专家的结构化建议');
  assert.ok(round1.revision.adviceBlock.includes('补充 Citalopram 的长期证据'), '合并建议必须包含第二位 NO 专家的结构化建议');

  // 3) 全体 YES 终止。
  const revised = '报告v1：长期治疗仅使用 Citalopram，并说明单药依据。';
  await service.revise(session.id, revised);
  const round2 = await service.vote(session.id, experts.map((expert) => ({ expert, vote: 'YES' })));
  assert.equal(round2.round, 2, '收敛轮必须记为第 2 轮');
  assert.equal(round2.continue, false, '全体 YES 必须终止协商');
  assert.equal(round2.reason, 'unanimous', '终止原因必须为 unanimous');

  const snapshot = await service.snapshot(session.id);
  assert.equal(snapshot.finished, true, '收敛后 finished 必须为 true');
  assert.equal(snapshot.report, revised, '最终报告必须是最后一次重写结果');
  assert.equal(snapshot.rounds.length, 2, '必须记录 2 轮协商');

  const summary = await service.summary(session.id);
  assert.equal(summary.rounds, 2, '诊断摘要必须记录 2 轮');
  assert.equal(summary.totalVotes, 10, '诊断摘要必须记录 10 票');
  assert.equal(summary.totalNo, 2, '诊断摘要必须记录 2 张 NO');
  assert.equal(summary.dissentRate, 0.2, '异议率必须是 2/10=0.2');
  assert.equal(summary.finished, true, '诊断摘要必须标记完成');
  assert.equal(summary.stopReason, 'unanimous', '诊断摘要必须记录终止原因');

  // 4) 轮次预算边界：持续分歧时在 t 轮停止，且第 t-1 轮仍继续。
  const budgetSession = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  await service.begin(budgetSession.id, '预算测试报告 v0');
  for (let round = 1; round <= maxRounds; round += 1) {
    const result = await service.vote(
      budgetSession.id,
      experts.map((expert, index) =>
        index === 2 ? { expert, vote: 'NO', advice: `第 ${round} 轮仍需修改` } : { expert, vote: 'YES' },
      ),
    );
    assert.equal(result.round, round, `轮次必须单调递增到 ${round}`);
    if (round < maxRounds) {
      assert.equal(result.continue, true, `第 ${round} 轮未达上限且仍有分歧时必须继续`);
      assert.equal(result.reason, 'dissent', `第 ${round} 轮继续原因必须是 dissent`);
      await service.revise(budgetSession.id, `预算测试报告 v${round}`);
    } else {
      assert.equal(result.continue, false, `第 ${maxRounds} 轮达到上限必须停止`);
      assert.equal(result.reason, 'max-rounds', '达到上限的终止原因必须是 max-rounds');
    }
  }
  const budgetSnapshot = await service.snapshot(budgetSession.id);
  assert.equal(budgetSnapshot.rounds.length, maxRounds, `必须恰好记录 t=${maxRounds} 轮`);
  assert.equal(budgetSnapshot.finished, true, '达到轮次上限后必须 finished');
  const budgetSummary = await service.summary(budgetSession.id);
  assert.equal(budgetSummary.stopReason, 'max-rounds', '诊断摘要必须记录 max-rounds');
  assert.deepEqual(budgetSummary.persistentDissenters, ['pulmonology'], '持续异议者必须按出现次数≥2 统计');

  // 5) 反例与生命周期边界。
  await expectRejected(
    assert,
    () => service.vote('no-such-session', experts.map((expert) => ({ expert, vote: 'YES' }))),
    /no active consultation/,
    '未知会话投票',
  );
  await expectRejected(
    assert,
    () => service.vote(session.id, experts.map((expert) => ({ expert, vote: 'YES' }))),
    /already finished/,
    '终止后重复投票',
  );

  const boundarySession = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  await service.begin(boundarySession.id, '边界测试报告');
  await expectRejected(
    assert,
    () => service.vote(boundarySession.id, experts.slice(0, expertCount - 1).map((expert) => ({ expert, vote: 'YES' }))),
    new RegExp(`expected ${expertCount} votes`),
    '票数不足',
  );
  await expectRejected(
    assert,
    () => service.vote(boundarySession.id, experts.map((expert, index) => ({ expert, vote: index === 0 ? 'maybe' : 'YES' }))),
    /YES\/NO/,
    '模糊投票不得被当作同意',
  );
  assert.equal(await service.snapshot('no-such-session'), null, '未知会话快照必须为空');
  assert.equal(service.observedEvents('no-such-session'), 0, '未知会话事件数必须为 0');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', '该 Entry 的角色必须是 evaluationFeedback');
  assert.ok(entryId, 'entryId 必须存在');
  assert.equal(typeof runTask, 'function', '集成检查需要 runTask');
  const service = requireService(ctx, assert);

  const expertCount = (service.config && service.config.experts) || 5;
  const experts = EXPECTED_EXPERTS.slice(0, expertCount);
  const votesDissent = experts.map((expert, index) =>
    index === 0 ? { expert, vote: 'NO', advice: DISSENT_ADVICE } : { expert, vote: 'YES' },
  );
  const votesAllYes = experts.map((expert) => ({ expert, vote: 'YES' }));

  // 阶段 1：分歧决策必须把合并建议注入真实模型请求，并在真实会话中产出重写。
  let dissentDecision;
  await runTask({
    prompt: '请审阅当前会诊报告并给出最终结论。',
    responses: [
      '修订报告：长期治疗仅使用 Citalopram，并说明单药依据。',
      '专家复核完成：报告已按分歧意见修订。',
      '最终答案：A',
    ],
    before: async (agent) => {
      await service.begin(agent.id, '初始报告：建议联用 Citalopram 与 Propranolol。');
      dissentDecision = await service.vote(agent.id, votesDissent);
    },
    after: async (agent, { requests, events }) => {
      assert.equal(dissentDecision && dissentDecision.continue, true, '存在 NO 时必须决定继续并触发一次报告重写');
      assert.ok(requests.length >= 1, '真实 Agent 回合必须产生模型请求');
      const requestTexts = requests.map(requestText);
      assert.ok(
        requestTexts.some((text) => text.includes(DISSENT_ADVICE)),
        '合并后的分歧建议必须实际进入真实模型请求，而不是只作为服务返回值存在',
      );
      const hosted = events.filter((event) => event.type === 'user/message' && eventText(event).includes(DISSENT_ADVICE));
      assert.ok(hosted.length > 0, '报告重写要求必须以真实用户消息进入会话（而不是伪造 ctx/event）');
      const assistantText = events
        .filter((event) => event.type === 'assistant/message')
        .map((event) => eventText(event))
        .join('\n');
      assert.ok(assistantText.includes('Citalopram'), '真实会话中必须出现重写后的助手报告');

      const observed = service.observedEvents(agent.id);
      assert.ok(observed > 0, `共识服务必须通过 session/event 观察真实 Agent 会话事件，实际 ${observed}`);
      const snapshot = await service.snapshot(agent.id);
      const firstRound = snapshot && Array.isArray(snapshot.rounds) ? snapshot.rounds.find((round) => round.round === 1) : null;
      assert.ok(firstRound, '服务状态必须记录真实回合中的第 1 轮协商');
      assert.equal(firstRound.no, 1, '第 1 轮必须记录 1 张 NO');
      assert.ok(firstRound.dissenters.includes('cardiology'), '第 1 轮必须记录投 NO 的专家');
      assert.equal(snapshot.finished, false, '尚未全体 YES 时不得标记协商完成');
    },
  });

  // 阶段 2：全体 YES 决策必须立即终止，且不得再向模型注入重写要求。
  let unanimousDecision;
  await runTask({
    prompt: '请给出最终结论。',
    responses: ['最终答案：B'],
    before: async (agent) => {
      await service.begin(agent.id, '报告：仅使用 Citalopram。');
      unanimousDecision = await service.vote(agent.id, votesAllYes);
    },
    after: async (agent, { requests, events }) => {
      assert.equal(unanimousDecision && unanimousDecision.continue, false, '全体 YES 必须终止协商');
      assert.equal(unanimousDecision && unanimousDecision.reason, 'unanimous', '终止原因必须是 unanimous');
      const requestTexts = requests.map(requestText);
      assert.ok(
        requestTexts.every((text) => !text.includes(DISSENT_ADVICE)),
        '全体 YES 终止后不得再把分歧建议注入模型请求',
      );
      const summary = await service.summary(agent.id);
      assert.equal(summary && summary.finished, true, '全体 YES 后诊断摘要必须为完成');
      assert.equal(summary && summary.stopReason, 'unanimous', '诊断摘要必须记录 unanimous');
      assert.ok(service.observedEvents(agent.id) > 0, '全部 YES 的回合也必须被服务真实观察');
      assert.ok(
        events.some((event) => event.type === 'turn/end'),
        '全体 YES 回合必须是完整真实 Agent 回合',
      );
    },
  });
}