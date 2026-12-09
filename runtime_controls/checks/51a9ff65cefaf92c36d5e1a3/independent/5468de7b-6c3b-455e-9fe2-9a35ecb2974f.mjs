// LOCKED: false
/**
 * Independent acceptance for the evaluationFeedback entry.
 *
 * 论文依据（CRISPR-GPT, Nat Biomed Eng 2026）:
 *  - Gene-editing bench 的规划评测：3 个候选计划批次对金标准，用集合指标
 *    accuracy/precision/recall/F1，任务顺序用 normalized Levenshtein distance。
 *  - 递送方式选择：主选权重 2、次选权重 1，按类别累加。
 *  - Q&A：三位专家在盲评下按 accuracy / reasoning and action / completeness /
 *    conciseness 四维 1–5 打分，取均值（论文另报 s.d. 作为离散度）。
 *
 * 声明机制（manifest）:
 *  1) 通过 ctx.on('session/event') 观察真实会话事件；
 *  2) 三个确定性评分器（规划、候选排序加权命中、多专家量表聚合）；
 *  3) 按会话累积评测记录，暴露带唯一前缀的服务供宿主读汇总/回归对比。
 *
 * 本检查只调用当前 Profile 中已安装的真实服务与真实 Session/Agent，不导入旧源码、
 * 不复制插件自测、不构造假 ctx。
 */

const EVAL_SERVICE_NAME = 'crisprgptEvalFeedbackService';
const SERVICE_SHAPE = ['recordPlanning', 'recordRanked', 'recordQa', 'summary'];

function hasServiceShape(value) {
  return Boolean(value)
    && typeof value === 'object'
    && SERVICE_SHAPE.every((method) => typeof value[method] === 'function');
}

/** 读取真实注册服务：优先声明的服务名，其次按真实 Symbol 键值做能力匹配（容忍修复期改名）。 */
function resolveService(ctx, assert, where) {
  let declared;
  try {
    declared = ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get(EVAL_SERVICE_NAME)
      : undefined;
  } catch (_error) {
    declared = undefined;
  }
  if (hasServiceShape(declared)) return declared;

  const store = ctx.reflect && ctx.reflect.store;
  if (store && typeof store === 'object') {
    for (const key of Reflect.ownKeys(store)) {
      const impl = store[key];
      if (hasServiceShape(impl)) return impl;
    }
  }
  assert.fail(where + ': 插件未注册可用的 evaluationFeedback 服务；ctx.reflect.get("' + EVAL_SERVICE_NAME
    + '") 无返回，真实注册表中也没有提供 ' + SERVICE_SHAPE.join('/') + ' 的服务（插件加载失败时同样落在这里）');
  return undefined;
}

/** 只收集单个请求里模型可见的文本块（不递归收集元数据字符串）。 */
function requestTexts(request) {
  const out = [];
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  for (const message of messages) {
    if (!message || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
    }
  }
  return out;
}

function closeEnough(actual, expected) {
  return typeof actual === 'number' && Math.abs(actual - expected) < 1e-9;
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'evaluationFeedback', '该 Entry 的角色应为 evaluationFeedback');
  assert.ok(ctx && ctx.sessions && typeof ctx.sessions.create === 'function',
    '真实宿主应提供 ctx.sessions.create，用于观察真实会话事件');

  // ---- 机制 3：唯一前缀服务可由宿主读取 ----
  const svc = resolveService(ctx, assert, 'runtimeCheck');

  // ---- 机制 1：真实会话事件被观察记录下来 ----
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function' && typeof session.id === 'string',
    '应能创建真实 Session');
  const sid = session.id;

  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('step/start', { turn: 0, step: 1 });
  session.append('step/end', { turn: 0, step: 1 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });

  const observed = svc.events().filter((entry) => entry && entry.sessionId === sid);
  assert.equal(observed.filter((entry) => entry.type === 'turn/start').length, 1,
    '插件事件视图应记录本次真实会话的 1 个 turn/start');
  assert.equal(observed.filter((entry) => entry.type === 'step/start').length, 2,
    '插件事件视图应记录本次真实会话的 2 个 step/start');
  assert.equal(observed.filter((entry) => entry.type === 'turn/end').length, 1,
    '插件事件视图应记录本次真实会话的 1 个 turn/end');

  // ---- 机制 2a：规划评分（集合指标 + 归一化 Levenshtein）----
  const goldPlan = ['Cas 系统选择', '递送方式选择', 'sgRNA 设计'];
  const exactPlan = svc.recordPlanning(sid, goldPlan, goldPlan);
  assert.equal(exactPlan.precision, 1, '完全一致时 precision=1');
  assert.equal(exactPlan.recall, 1, '完全一致时 recall=1');
  assert.equal(exactPlan.f1, 1, '完全一致时 f1=1');
  assert.equal(exactPlan.accuracy, 1, '完全一致时集合 accuracy=1');
  assert.equal(exactPlan.normalizedLevenshteinDistance, 0, '完全一致时序列距离=0');

  // 独立验算：预测含额外任务 → tp=2，|P|=3，|G|=2，并集=3
  const superset = svc.recordPlanning(sid, ['Cas 系统选择', '递送方式选择', '额外任务'], ['Cas 系统选择', '递送方式选择']);
  assert.ok(closeEnough(superset.precision, 2 / 3), '多预测 1 项时 precision=2/3');
  assert.equal(superset.recall, 1, '覆盖全部金标准时 recall=1');
  assert.ok(closeEnough(superset.f1, 0.8), 'precision=2/3, recall=1 时 f1=0.8');
  assert.ok(closeEnough(superset.accuracy, 2 / 3), '集合 accuracy=交集/并集=2/3');

  // 反例：集合相同但顺序不同 → 集合指标仍为 1，序列距离必须 > 0（两指标不可互相替代）
  const reordered = svc.recordPlanning(sid, ['递送方式选择', 'Cas 系统选择'], ['Cas 系统选择', '递送方式选择']);
  assert.equal(reordered.f1, 1, '同集合换序时集合 f1 仍为 1');
  assert.ok(reordered.normalizedLevenshteinDistance > 0 && reordered.normalizedLevenshteinDistance <= 1,
    '同集合换序时归一化 Levenshtein 距离应 > 0 且 <= 1，实际=' + reordered.normalizedLevenshteinDistance);

  // 反例：完全不相交 → 全 0
  const disjoint = svc.recordPlanning(sid, ['无关任务'], ['Cas 系统选择']);
  assert.equal(disjoint.f1, 0, '不相交时 f1=0');
  assert.equal(disjoint.accuracy, 0, '不相交时 accuracy=0');

  // ---- 机制 2b：候选排序加权命中（论文：主选 2、次选 1）----
  const bothHit = svc.recordRanked(sid, ['RNP 电转', '慢病毒'], ['RNP 电转', '慢病毒']);
  assert.equal(bothHit.score, 3, '主选命中 2 + 次选命中 1 = 3');
  assert.equal(bothHit.maxScore, 3, '两个金标准候选时 maxScore=3');
  assert.equal(bothHit.normalized, 1, '全命中归一化=1');

  const primaryOnly = svc.recordRanked(sid, ['RNP 电转'], ['RNP 电转', '慢病毒']);
  assert.equal(primaryOnly.score, 2, '仅主选命中=2');
  assert.equal(primaryOnly.maxScore, 3, '仅预测主选不降低 maxScore');

  const secondaryOnly = svc.recordRanked(sid, ['其他方式', '慢病毒'], ['RNP 电转', '慢病毒']);
  assert.equal(secondaryOnly.score, 1, '仅次选命中=1');

  const swapped = svc.recordRanked(sid, ['慢病毒', 'RNP 电转'], ['RNP 电转', '慢病毒']);
  assert.equal(swapped.score, 0, '两项互换位置后不应得分（排序机制按名次而非集合计分）');

  // ---- 机制 2c：多专家盲评四维聚合（均值 + 离散度）----
  const agg = svc.recordQa(sid, [
    { accuracy: 5, reasoningAndAction: 4, completeness: 4, conciseness: 3 },
    { accuracy: 3, reasoningAndAction: 4, completeness: 5, conciseness: 4 },
  ]);
  assert.equal(agg.expertCount, 2, '两位专家应被分别计入');
  assert.ok(closeEnough(agg.dimensions.accuracy.mean, 4), '[5,3] 的 accuracy 均值=4');
  assert.ok(closeEnough(agg.dimensions.accuracy.sd, Math.SQRT2), '[5,3] 的样本标准差=√2（离散度非 0）');
  assert.equal(agg.dimensions.reasoningAndAction.sd, 0, '[4,4] 的离散度=0');
  assert.ok(closeEnough(agg.dimensions.completeness.mean, 4.5), '[4,5] 的 completeness 均值=4.5');
  assert.ok(closeEnough(agg.dimensions.conciseness.mean, 3.5), '[3,4] 的 conciseness 均值=3.5');
  assert.ok(closeEnough(agg.overallMean, (4 + 4 + 4.5 + 3.5) / 4), 'overallMean 为四维均值的平均=4');

  // ---- 反例：越界/缺维评分必须被拒绝且不得污染累积 ----
  const qaCountBefore = svc.summary(sid).counts.qa;
  let rangeRejected = false;
  try {
    svc.recordQa(sid, [{ accuracy: 6, reasoningAndAction: 1, completeness: 1, conciseness: 1 }]);
  } catch (_error) {
    rangeRejected = true;
  }
  assert.ok(rangeRejected, '超出 1–5 量表的评分应被拒绝');
  let missingDimRejected = false;
  try {
    svc.recordQa(sid, [{ accuracy: 4 }]);
  } catch (_error) {
    missingDimRejected = true;
  }
  assert.ok(missingDimRejected, '缺少四维中任一维的评分应被拒绝');
  assert.equal(svc.summary(sid).counts.qa, qaCountBefore, '被拒绝的评分不得进入该会话的累积记录');

  let badSessionRejected = false;
  try {
    svc.recordPlanning('', goldPlan, goldPlan);
  } catch (_error) {
    badSessionRejected = true;
  }
  assert.ok(badSessionRejected, '空 sessionId 的评测提交应被拒绝');

  // ---- 机制 3：按会话累积、可读汇总（回归对比的数据基础）----
  const summary = svc.summary(sid);
  assert.equal(summary.counts.planning, 4, '规划记录应为 4 条（exact/superset/reordered/disjoint）');
  assert.equal(summary.counts.ranked, 4, '排序记录应为 4 条');
  assert.equal(summary.counts.qa, 1, '问答记录应为 1 条');
  assert.equal(summary.planning[0].f1, 1, '汇总保留首次满分规划，可与回归结果对比');
  assert.ok(closeEnough(summary.planning[1].f1, 0.8), '汇总保留第二批次 f1=0.8');
  assert.equal(summary.ranked[0].score, 3, '汇总保留排序满分 3');
  assert.ok(Array.isArray(summary.qa) && summary.qa[0].dimensions, '汇总返回四维聚合结果');

  const other = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(svc.summary(other.id).counts.planning, 0, '不同会话的评测记录必须隔离');
  assert.ok(svc.sessions().includes(sid), '累积记录应按会话 id 可枚举');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', '该 Entry 的角色应为 evaluationFeedback');
  assert.equal(typeof runTask, 'function', '集成检查需要真实 runTask');

  const svc = resolveService(ctx, assert, 'integrationCheck');

  const goldPlan = ['Cas 系统选择', '递送方式选择', 'sgRNA 设计'];
  const prompt = '评测规划：候选任务序列为 ' + goldPlan.join(' → ') + '，请给出下一步。';

  let beforeCounts;
  const result = await runTask({
    prompt,
    responses: ['下一步：sgRNA 设计。'],
    before: (agent) => {
      assert.ok(agent && typeof agent.id === 'string', 'before 应收到真实 Agent 实例');
      // 真实服务写入：满分计划、缺项计划、满分排序、两位专家评分
      const perfect = svc.recordPlanning(agent.id, goldPlan, goldPlan);
      assert.equal(perfect.f1, 1, '真实服务对完全一致计划给出 f1=1');
      const partial = svc.recordPlanning(agent.id, ['Cas 系统选择', 'sgRNA 设计'], goldPlan);
      assert.ok(partial.f1 < 1 && partial.recall < 1, '真实服务对缺项计划给出 f1<1 且 recall<1');
      const ranked = svc.recordRanked(agent.id, ['RNP 电转', '慢病毒'], ['RNP 电转', '慢病毒']);
      assert.equal(ranked.score, 3, '真实服务对主次选全中的排序给出 3 分');
      const qa = svc.recordQa(agent.id, [
        { accuracy: 5, reasoningAndAction: 4, completeness: 4, conciseness: 3 },
        { accuracy: 3, reasoningAndAction: 4, completeness: 5, conciseness: 4 },
      ]);
      assert.equal(qa.expertCount, 2, '真实服务聚合两位专家');

      let rejected = false;
      try {
        svc.recordQa(agent.id, [{ accuracy: 9, reasoningAndAction: 1, completeness: 1, conciseness: 1 }]);
      } catch (_error) {
        rejected = true;
      }
      assert.ok(rejected, '真实服务应拒绝越界评分');
      beforeCounts = svc.summary(agent.id).counts;
      assert.equal(beforeCounts.planning, 2, '回合开始前该会话应有 2 条规划记录');
      assert.equal(beforeCounts.ranked, 1, '回合开始前该会话应有 1 条排序记录');
      assert.equal(beforeCounts.qa, 1, '回合开始前该会话应有 1 条问答记录（越界提交未计入）');
    },
    after: (agent, payload) => {
      const requests = (payload && payload.requests) || [];
      const events = (payload && payload.events) || [];

      // 真实模型可见文本确实携带着本轮评测任务
      assert.ok(requests.length >= 1, '真实 Agent 回合应至少发出一次模型请求');
      const texts = requestTexts(requests[0]);
      assert.ok(texts.some((text) => text.includes('候选任务序列')),
        '模型请求正文应包含本轮评测任务提示，实际文本片段=' + JSON.stringify(texts.map((t) => t.slice(0, 60))));

      // 观察机制：插件的真实事件视图必须与宿主真实会话事件一致（数量 + seq + 类型）
      const observed = svc.events().filter((entry) => entry && entry.sessionId === agent.id);
      const realTurnStarts = events.filter((event) => event && event.type === 'turn/start');
      const realStepStarts = events.filter((event) => event && event.type === 'step/start');
      assert.ok(realTurnStarts.length >= 1, '真实回合应至少有 1 个 turn/start 事件');
      assert.equal(observed.filter((entry) => entry.type === 'turn/start').length, realTurnStarts.length,
        '插件记录的 turn/start 数量应等于真实会话中的数量');
      assert.equal(observed.filter((entry) => entry.type === 'step/start').length, realStepStarts.length,
        '插件记录的 step/start 数量应等于真实会话中的数量');
      const realTypes = new Map(events.map((event) => [event.seq, event.type]));
      for (const entry of observed) {
        assert.equal(realTypes.get(entry.seq), entry.type,
          '插件记录的事件 seq/type 必须对应真实会话事件，seq=' + entry.seq);
      }

      // 回合结束后评测累积仍在，且服务仍可写入
      const counts = svc.summary(agent.id).counts;
      assert.equal(counts.planning, 2, '真实回合结束后规划累积应保持 2 条');
      assert.equal(counts.ranked, 1, '真实回合结束后排序累积应保持 1 条');
      assert.equal(counts.qa, 1, '真实回合结束后问答累积应保持 1 条');
      svc.recordPlanning(agent.id, ['递送方式选择'], ['递送方式选择']);
      assert.equal(svc.summary(agent.id).counts.planning, 3, '回合结束后服务仍应接受新的评测记录');
    },
  });

  assert.ok(result.requests.length >= 1, 'runTask 应返回真实模型请求');
  assert.ok(result.events.some((event) => event.type === 'turn/end'), 'runTask 应返回完整回合事件');
}