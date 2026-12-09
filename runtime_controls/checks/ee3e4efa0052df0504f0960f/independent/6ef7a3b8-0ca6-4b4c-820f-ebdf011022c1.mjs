// LOCKED: false
/**
 * 独立验收检查：MedChain 跨阶段反馈评审机制（evaluationFeedback）。
 *
 * 论文依据（controlFlow / requirements 同步记录于 review.json）：
 *  1. 五个临床阶段按固定顺序推进：科室推荐 → 病史采集 → 检查 → 诊断 → 治疗；
 *  2. 每个阶段产出后由评审给出 Correct / Incorrect 裁决；
 *  3. Incorrect 时把「错误原因 + 改进建议」回送给**当前阶段**重新审议，循环直至一致；
 *  4. 达到最大轮次（默认 3）后强制推进到下一阶段，不得再占用下一轮修改；
 *  5. 评分：科室准确率、IoU（科室/检查项/治疗项）、Claim Recall、诊断 1–5 分校验与聚合；
 *  6. 统计来自真实 session/event，且观测不得改变控制流状态。
 *
 * 本文件不导入插件源码、不使用 fakeCtx、不复制插件自测；所有状态都通过真实宿主服务读取：
 *  - 服务名 medchainEvalFeedbackService，经 ctx.reflect.get 解析；
 *  - 会话经 ctx.sessions.create 创建（真实 cwd）；
 *  - 集成阶段用宿主提供的 runTask 驱动真实 Agent 回合（真实 session/event/模型请求）。
 * 之前的独立检查在集成阶段完全没有调用真实 ctx 服务（hostCalls 为空），因此本轮两个阶段
 * 都直接调用宿主服务，并对同一会话的插件状态与真实事件流做交叉核对。
 */

const SERVICE_NAME = 'medchainEvalFeedbackService';
const STAGES = ['specialtyReferral', 'historyTaking', 'examination', 'diagnosis', 'treatment'];
const DEFAULT_MAX_ROUNDS = 3;

function requireService(ctx, assert) {
  let svc;
  try {
    svc = ctx.reflect.get(SERVICE_NAME);
  } catch (error) {
    assert.fail(`无法从真实宿主解析服务 ${SERVICE_NAME}：${error && error.message}`);
  }
  assert.ok(svc && typeof svc === 'object', `${SERVICE_NAME} 必须由真实宿主提供`);
  for (const method of ['startSession', 'submitReview', 'snapshot', 'recordScore', 'scores', 'aggregateDiagnosis', 'stats']) {
    assert.equal(typeof svc[method], 'function', `服务缺少必需方法 ${method}`);
  }
  return svc;
}

/** 只读消息正文，避免把请求元数据里的字符串当成回灌内容。 */
function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function requestText(request) {
  return (request && Array.isArray(request.messages) ? request.messages : []).map(messageText).join('\n');
}

function userRequestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.filter((message) => message && message.role === 'user').map(messageText).join('\n');
}

function countOf(text, needle) {
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

function assistantEventText(events) {
  const parts = [];
  for (const event of events) {
    if (!event || event.type !== 'assistant/message') continue;
    const message = event.data && event.data.message;
    const text = messageText(message);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

function reviewJson(stage, verdict, reason, suggestions) {
  const payload = { stage, verdict };
  if (reason !== undefined) payload.reason = reason;
  if (suggestions !== undefined) payload.suggestions = suggestions;
  return JSON.stringify(payload);
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback', '本检查只针对 evaluationFeedback 机制');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定真实 Entry');
  const svc = requireService(ctx, assert);

  const s1 = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const s2 = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const s3 = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  for (const session of [s1, s2, s3]) {
    assert.ok(session && typeof session.id === 'string' && session.id.length > 0, '真实会话必须带 id');
  }

  // ---- 1) 默认控制流：论文阶段顺序与默认最大轮次 ----
  const snap0 = svc.startSession(s1);
  assert.deepEqual(snap0.stages, STAGES, '阶段顺序必须是 科室推荐→病史→检查→诊断→治疗');
  assert.equal(snap0.maxRounds, DEFAULT_MAX_ROUNDS, '默认最大轮次必须是论文默认值 3');
  assert.equal(snap0.currentStage, STAGES[0], '初始阶段必须是 specialtyReferral');
  assert.equal(snap0.finished, false);
  assert.deepEqual(snap0.rounds, Object.fromEntries(STAGES.map((stage) => [stage, 0])));
  assert.deepEqual(snap0.decisions, {}, '初始不得有已裁决阶段');

  // ---- 2) 反例：越序裁决与非法裁决必须被拒绝且不改变状态 ----
  assert.throws(() => svc.submitReview(s1, { stage: 'examination', verdict: 'correct' }), '越序裁决必须被拒绝');
  assert.throws(() => svc.submitReview(s1, { stage: STAGES[0], verdict: 'maybe' }), '非法裁决必须被拒绝');
  assert.equal(svc.snapshot(s1).currentStage, STAGES[0], '被拒绝的裁决不得推进阶段');
  assert.deepEqual(svc.snapshot(s1).rounds, Object.fromEntries(STAGES.map((stage) => [stage, 0])), '被拒绝的裁决不得计入轮次');

  // ---- 3) Correct 逐阶段推进且只推进一级 ----
  for (let index = 0; index < STAGES.length; index += 1) {
    const result = svc.submitReview(s1, { stage: STAGES[index], verdict: 'correct' });
    assert.equal(result.action, 'advance', `${STAGES[index]} 一致后必须推进`);
    assert.equal(result.round, 1, `${STAGES[index]} 首次评审轮次应为 1`);
    const expected = index + 1 < STAGES.length ? STAGES[index + 1] : null;
    assert.equal(svc.snapshot(s1).currentStage, expected, `推进后当前阶段必须是 ${expected}`);
  }
  const snap1 = svc.snapshot(s1);
  assert.equal(snap1.finished, true, '末阶段一致后控制流必须结束');
  for (const stage of STAGES) {
    assert.equal(snap1.rounds[stage], 1, `${stage} 轮次应为 1`);
    assert.equal(snap1.decisions[stage], 'correct', `${stage} 裁决应为 correct`);
  }
  assert.equal(snap1.history.length, STAGES.length, '每阶段各留下一条评审历史');

  // ---- 4) 配置输入改变控制流：自定义轮次上限与阶段表 ----
  const snapCfg = svc.startSession(s2, { maxRounds: 2, stages: ['intake', 'plan'] });
  assert.equal(snapCfg.maxRounds, 2, 'startSession 的 maxRounds 必须生效');
  assert.deepEqual(snapCfg.stages, ['intake', 'plan'], 'startSession 的 stages 必须生效');
  assert.equal(snapCfg.currentStage, 'intake');
  assert.deepEqual(snapCfg.rounds, { intake: 0, plan: 0 });

  const firstIncorrect = svc.submitReview(s2, {
    stage: 'intake', verdict: 'incorrect', reason: '病史不完整', suggestions: ['补充既往史', '记录过敏史'],
  });
  assert.equal(firstIncorrect.action, 'revise', '未到轮次上限的 Incorrect 必须退回当前阶段');
  assert.equal(firstIncorrect.round, 1);
  assert.equal(firstIncorrect.reason, '病史不完整', '错误原因必须随结果返回');
  assert.deepEqual(firstIncorrect.suggestions, ['补充既往史', '记录过敏史'], '改进建议必须随结果返回');
  assert.equal(svc.snapshot(s2).currentStage, 'intake', '退回修改不得推进阶段');

  const secondIncorrect = svc.submitReview(s2, {
    stage: 'intake', verdict: 'incorrect', reason: '仍未完整', suggestions: ['再次补充'],
  });
  assert.equal(secondIncorrect.action, 'force-advance', '达到 maxRounds 必须强制推进');
  const snapForced = svc.snapshot(s2);
  assert.equal(snapForced.decisions.intake, 'forced', '轮次耗尽的裁决必须记录为 forced');
  assert.equal(snapForced.currentStage, 'plan', '强制推进必须进入下一阶段');
  assert.equal(snapForced.finished, false, '非末阶段强制推进后不得结束');
  assert.equal(snapForced.history.length, 2, '两次评审都必须进入历史');
  assert.equal(svc.submitReview(s2, { stage: 'plan', verdict: 'correct' }).action, 'advance');
  assert.equal(svc.snapshot(s2).finished, true);
  assert.throws(() => svc.submitReview(s2, { stage: 'plan', verdict: 'correct' }), '已结束会话不得接受新评审');

  // ---- 5) 会话级评分：准确率 / IoU / Claim Recall / 诊断分校验与聚合 ----
  assert.equal(svc.scores(s1).length, 0, '评分不得跨会话混用');
  assert.equal(svc.recordScore(s2, 'accuracy', { predicted: 'Surgery', groundTruth: 'Surgery' }), 1, '命中科室准确率为 1');
  assert.equal(svc.recordScore(s2, 'accuracy', { predicted: 'Surgery', groundTruth: 'Internal Medicine' }), 0, '未命中科室准确率为 0');
  assert.equal(svc.recordScore(s2, 'iou', { predicted: ['a', 'b'], groundTruth: ['a', 'b'] }), 1, '完全一致 IoU 为 1');
  const halfIou = svc.recordScore(s2, 'iou', { predicted: ['a'], groundTruth: ['a', 'b'] });
  assert.ok(Math.abs(halfIou - 0.5) < 1e-9, `部分重合 IoU 应为 0.5，实际 ${halfIou}`);
  assert.equal(svc.recordScore(s2, 'claimRecall', { claims: ['c1', 'c2'], entailmentResults: [1, 0] }), 0.5, 'Claim Recall 应为 1/2');
  for (const score of [5, 3, 4]) {
    assert.equal(svc.recordScore(s2, 'diagnosis', { score }), score, `诊断分 ${score} 必须被接受`);
  }
  assert.throws(() => svc.recordScore(s2, 'diagnosis', { score: 0 }), '诊断分 0 必须被拒绝');
  assert.throws(() => svc.recordScore(s2, 'diagnosis', { score: 6 }), '诊断分 6 必须被拒绝');
  assert.throws(() => svc.recordScore(s2, 'accuracy', { predicted: 1, groundTruth: 'x' }), '非字符串输入必须被拒绝');
  assert.throws(() => svc.recordScore(s2, 'claimRecall', { claims: ['c1'], entailmentResults: [2] }), '非法蕴含值必须被拒绝');
  assert.throws(() => svc.recordScore(s2, 'unknown', {}), '未知评分类型必须被拒绝');

  const scores = svc.scores(s2);
  assert.deepEqual(scores.map((entry) => entry.kind), ['accuracy', 'accuracy', 'iou', 'iou', 'claimRecall', 'diagnosis', 'diagnosis', 'diagnosis'], '被拒绝的评分不得写入会话');
  const aggregate = svc.aggregateDiagnosis(s2);
  assert.equal(aggregate.count, 3, '诊断聚合计数应为 3');
  assert.equal(aggregate.mean, 4, '诊断聚合均值应为 (5+3+4)/3=4');
  assert.deepEqual(aggregate.distribution, { 1: 0, 2: 0, 3: 1, 4: 1, 5: 1 }, '诊断分布必须逐分档统计');
  assert.equal(svc.aggregateDiagnosis(s1).count, 0, '诊断聚合不得跨会话混用');

  // ---- 6) snapshot 必须是副本，不得暴露或改写内部状态 ----
  const mutable = svc.snapshot(s2);
  mutable.rounds.intake = 99;
  mutable.history.push({ stage: 'intake', round: 9 });
  assert.equal(svc.snapshot(s2).rounds.intake, 2, '外部修改 snapshot 不得影响控制器轮次');
  assert.equal(svc.snapshot(s2).history.length, 3, '外部修改 snapshot 不得影响评审历史（intake 两轮 + plan 一轮）');

  // ---- 7) 真实 session/event 统计，且观测不得改变控制流 ----
  svc.startSession(s3);
  let observed = 0;
  const stop = ctx.on('session/event', (session, event) => {
    if (session && session.id === s3.id) observed += 1;
    return event;
  }, { global: true });
  const beforeEvents = svc.stats(s3).events;
  const appended = s3.append('user/message', {
    content: [{ type: 'text', text: '供应商复核：请确认阶段顺序。' }],
  }, { surfaceOp: 'append' });
  if (appended && typeof appended.then === 'function') await appended;
  const afterEvents = svc.stats(s3).events;
  stop?.();
  assert.ok(observed >= 1, '真实 append 必须发布 session/event');
  assert.equal(afterEvents - beforeEvents, observed, `插件事件增量(${afterEvents - beforeEvents})必须等于同一窗口的 ${observed} 条真实事件`);
  const stats3 = svc.stats(s3);
  assert.ok(stats3.events >= 1, 'stats.events 必须统计真实会话事件');
  assert.equal(svc.snapshot(s3).observedEvents, stats3.events, 'snapshot.observedEvents 必须与 stats.events 一致');
  assert.equal(stats3.delivered, 0, '没有真实 Agent 时不得产生回灌');
  assert.equal(stats3.reviews, 0, '普通用户消息不得被当作评审裁决');
  assert.equal(svc.snapshot(s3).currentStage, STAGES[0], '观测事件不得改变控制器阶段');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', '本检查只针对 evaluationFeedback 机制');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定真实 Entry');
  assert.equal(typeof runTask, 'function', '集成检查必须由宿主提供真实 runTask');
  const svc = requireService(ctx, assert);

  const PROMPT = '开始 MedChain 阶段 1：请给出科室推荐。';

  // ---- 场景 A：真实 assistant 裁决 → 反馈回灌当前阶段 → 轮次耗尽强制推进 ----
  const aBox = { id: null, pre: null, post: null, stats: null };
  const a = await runTask({
    prompt: PROMPT,
    responses: [
      reviewJson('specialtyReferral', 'incorrect', '原因甲_漏问过敏史', ['补问药物过敏史']),
      reviewJson('specialtyReferral', 'incorrect', '原因乙_未记录既往史', ['补充既往史']),
      reviewJson('specialtyReferral', 'incorrect', '原因丙_缺少转诊指征', ['补充转诊指征']),
      '已按提示完善病史采集。',
    ],
    before: (agent) => {
      assert.equal(typeof agent.followup, 'function', '集成任务必须提供真实 Agent');
      aBox.id = agent.id;
      aBox.pre = svc.snapshot(agent.id);
    },
    after: (agent) => {
      aBox.post = svc.snapshot(agent.id);
      aBox.stats = svc.stats(agent.id);
    },
  });
  assert.equal(aBox.pre.currentStage, 'specialtyReferral', '任务开始时真实会话处于第一阶段');
  assert.equal(aBox.pre.rounds.specialtyReferral, 0);
  assert.equal(a.requests.length, 4, `3 轮 Incorrect 后必须强制推进并驱动下一阶段（共 4 次真实请求），实际 ${a.requests.length} 次`);
  assert.ok(a.events.some((event) => event.type === 'assistant/message'), '真实 Agent 回合必须发布 assistant 消息事件');

  const aText = a.requests.map(requestText);
  const aUser = a.requests.map(userRequestText);
  assert.ok(aUser[1].includes('错误原因：原因甲_漏问过敏史'), '第 1 轮 Incorrect 必须把错误原因回灌给当前阶段');
  assert.ok(aUser[1].includes('改进建议：'), '第 1 轮 Incorrect 必须把改进建议回灌给当前阶段');
  assert.ok(aUser[1].includes('- 补问药物过敏史'), '改进建议条目必须出现在回灌文本中');
  assert.ok(aUser[1].includes('specialtyReferral'), '回灌必须指向当前阶段而不是后续阶段');
  assert.ok(aUser[1].includes('第 1/3 轮'), '回灌必须体现轮次与上限');
  assert.equal(countOf(aText[1], '错误原因：原因甲_漏问过敏史'), 1, '同一次请求中反馈不得重复注入');
  assert.equal(countOf(aText[1], '阶段：historyTaking'), 0, '第 1 轮未通过时不得推进阶段');
  assert.ok(aUser[2].includes('错误原因：原因乙_未记录既往史'), '第 2 轮必须回灌新的错误原因');
  assert.ok(aUser[2].includes('第 2/3 轮'), '第 2 轮回灌轮次应为 2/3');
  assert.ok(aText[2].includes('错误原因：原因甲_漏问过敏史'), '已回灌的反馈必须保留在真实会话历史中');
  assert.equal(countOf(aText[2], '错误原因：原因乙_未记录既往史'), 1, '第 2 轮反馈不得重复注入');
  assert.ok(aUser[3].includes('阶段：historyTaking'), '第 3 轮耗尽必须强制推进到 historyTaking 并驱动执行');
  assert.equal(countOf(aText[3], '错误原因：原因丙_缺少转诊指征'), 0, '轮次耗尽不得再占用下一轮修改');
  assert.equal(countOf(aText[3], '阶段：historyTaking'), 1, '推进指令不得重复注入');
  assert.equal(countOf(aText[3], '阶段：examination'), 0, '强制推进不得越过下一阶段');

  assert.equal(aBox.post.currentStage, 'historyTaking', '插件对该真实会话的控制流必须推进到 historyTaking');
  assert.equal(aBox.post.rounds.specialtyReferral, 3, '该阶段必须累计 3 轮真实评审');
  assert.equal(aBox.post.decisions.specialtyReferral, 'forced', '轮次耗尽的裁决必须是 forced');
  assert.equal(aBox.post.history.length, 3, '3 轮评审都必须进入历史');
  assert.equal(aBox.stats.reviews, 3, '真实评审计数必须与 3 轮一致');
  assert.ok(aBox.stats.events > 0, '插件必须观测到真实会话事件');
  assert.equal(aBox.post.observedEvents, aBox.stats.events, 'snapshot.observedEvents 必须与 stats.events 一致');
  assert.equal(aBox.stats.delivered, 3, '两次反馈加一次推进都必须经真实 Agent followup 送达');

  // ---- 场景 B：Correct 只推进一级并驱动下一阶段，不注入退回反馈 ----
  const bBox = { id: null, snap: null, stats: null };
  const b = await runTask({
    prompt: PROMPT,
    responses: [reviewJson('specialtyReferral', 'correct'), '已进入病史采集。'],
    before: (agent) => { bBox.id = agent.id; },
    after: (agent) => {
      bBox.snap = svc.snapshot(agent.id);
      bBox.stats = svc.stats(agent.id);
    },
  });
  assert.equal(b.requests.length, 2, `Correct 只应推进一次（共 2 次真实请求），实际 ${b.requests.length} 次`);
  const bText = requestText(b.requests[1]);
  const bUser = userRequestText(b.requests[1]);
  assert.ok(bUser.includes('阶段：historyTaking'), 'Correct 必须驱动下一阶段 historyTaking');
  assert.equal(countOf(bText, '阶段：historyTaking'), 1, '阶段指令不得重复注入');
  assert.equal(countOf(bText, '错误原因：'), 0, 'Correct 不得注入退回修改反馈');
  assert.equal(countOf(bText, '阶段：examination'), 0, 'Correct 不得越过下一阶段');
  assert.equal(bBox.snap.rounds.specialtyReferral, 1, '该真实会话只应产生 1 轮评审');
  assert.equal(bBox.snap.decisions.specialtyReferral, 'correct');
  assert.equal(bBox.snap.currentStage, 'historyTaking');
  assert.equal(bBox.stats.reviews, 1, '会话级评审计数必须独立于场景 A');
  assert.equal(bBox.stats.delivered, 1, '场景 B 只应送达一次阶段指令');

  // ---- 场景 C：反例——非法裁决与越序裁决都不得改变状态或驱动新请求 ----
  const cBox = { id: null, pre: null, snap: null, stats: null };
  const c = await runTask({
    prompt: PROMPT,
    responses: [
      '评审结论：{"stage":"specialtyReferral","verdict":"maybe","reason":"不确定"} 另附 {"stage":"historyTaking","verdict":"correct"}',
      '会话结束。',
    ],
    before: (agent) => {
      cBox.id = agent.id;
      cBox.pre = svc.stats(agent.id);
    },
    after: (agent) => {
      cBox.snap = svc.snapshot(agent.id);
      cBox.stats = svc.stats(agent.id);
    },
  });
  assert.ok(assistantEventText(c.events).includes('"verdict":"maybe"'), '真实 assistant 消息事件必须包含该非法裁决文本');
  assert.equal(c.requests.length, 1, `非法/越序裁决不得驱动新的模型调用，实际 ${c.requests.length} 次请求`);
  assert.equal(cBox.snap.currentStage, 'specialtyReferral', '越序裁决不得推进阶段');
  assert.equal(cBox.snap.rounds.specialtyReferral, 0, '非法裁决不得计入轮次');
  assert.equal(cBox.snap.history.length, 0, '非法裁决不得写入评审历史');
  assert.equal(cBox.stats.reviews, 0);
  assert.equal(cBox.stats.delivered, 0, '非法裁决不得产生回灌');
  assert.ok(cBox.stats.events > cBox.pre.events, '集成任务必须产生可观测的真实会话事件');
}