// LOCKED: false
/**
 * 独立验收：evaluationFeedback 角色（离线两阶段 PGx 评价协议服务）。
 *
 * 论文依据（npj Digit Med 2026;9:541）：
 * - Annotation validation / Fig.2：三位标注者对 22 篇文献的 35 个二值字段逐字段判定，
 *   指标 = 字段级准确率（正确判定票数/总判定票数）与文章级准确率；"agreement with
 *   majority expert consensus" 为对多数专家标签的符合率（描述性，不做机会校正）；
 *   inter-rater reliability 用两两 Cohen's κ 与 Fleiss' κ（含 0.19/0.23/0.52、0.26 等值）。
 * - Recommendation quality assessment / Fig.3：盲法专家 0–10 分（0–3 错误/误导，4–6
 *   部分符合，7–8 符合指南有小遗漏，9–10 与 CPIC 参考不可区分），24 条推荐/模型的
 *   均值与 95% CI；成对 CPIC 一致性比较用"wins/(wins+losses)，平局剔除分母"的胜率；
 *   总体差异 Friedman χ²=46.71, p<0.001；两两 Wilcoxon + Holm 校正。
 *
 * 控制流程（先定流程再定接入方式）：论文的 perceive–reason–act 控制器（Methods:
 * Agentic orchestration）负责决定下一次检索/标注/FDA/汇总/推荐调用；但本 Entry 的
 * 声明角色是 evaluationFeedback，即"评价协议汇总"，不决定模型/工具调用、不重试、
 * 不终止。因此正确的接入方式是"扩展"而非外层编排或 ReAct 替换：
 *   - 以唯一前缀服务 pgxaiEval 暴露确定性统计（真实宿主注册表可读）；
 *   - 通过 ctx.on('session/event') 观察真实会话事件（反馈通道的真实驱动入口）。
 * 验收只断言这两条真实机制，不要求也不声称本 Entry 驱动编排。
 *
 * 本文件不导入插件源码、不依赖旧 Entry ID/hash、不扫描库存目录；期望值全部由本文件的
 * 夹具按论文定义独立推导（见 preflight.mjs 的实际运行记录）。
 */

const JUDGMENTS = [
  { articleId: 'A1', field: 'design', annotatorId: 'x', correct: true },
  { articleId: 'A1', field: 'design', annotatorId: 'y', correct: true },
  { articleId: 'A1', field: 'design', annotatorId: 'z', correct: false },
  { articleId: 'A1', field: 'n', annotatorId: 'x', correct: true },
  { articleId: 'A1', field: 'n', annotatorId: 'y', correct: false },
  { articleId: 'A1', field: 'n', annotatorId: 'z', correct: false },
  { articleId: 'A2', field: 'design', annotatorId: 'x', correct: true },
  { articleId: 'A2', field: 'design', annotatorId: 'y', correct: false },
  { articleId: 'A2', field: 'n', annotatorId: 'x', correct: true },
  { articleId: 'A2', field: 'n', annotatorId: 'y', correct: true },
  { articleId: 'A2', field: 'n', annotatorId: 'z', correct: true },
];
// 独立推导（11 条判定）：
//  - 字段级：total=11，correct=7 -> 7/11。
//  - 文章级：A1 6 条 3 对（0.5）；A2 5 条 4 对（0.8）。
//  - 多数共识：4 个 (article,field) 条目；A2/design 2 人恰好平票（无多数，排除）；
//    decided=3，条目内一致票 2+2+3=7，判定票 3+3+3=9 -> 7/9（按票数归一，落在 [0,1]）。
//  - Cohen：x-y 覆盖 4 个共同条目，observed=3/4，pA=3/4，pB=2/4，pe=5/8 -> κ=0；
//    x-z 覆盖 3 个，observed=2/3，pA=2/3，pB=1/3，pe=5/9 -> κ=0；
//    y-z 覆盖 3 个，observed=2/3，pA=2/3，pB=1/3，pe=5/9 -> κ=0.4。
//  - Fleiss：4 个条目（A2/design 仅 2 票，因 n≥2 仍计入），总票 11，
//    pYes=7/11, pNo=4/11 -> pe=65/121；pObs=(1/3+1/3+0+1)/4=5/12 -> κ=-175/672。

const SCORES = {
  pgxai: [9, 9, 9, 8, 9, 10, 9, 8],
  gpt5: [5, 6, 5, 6, 7, 5, 6, 5],
  claude: [7, 7, 8, 7, 6, 7, 7, 6],
};
// Friedman（8 案例 × 3 模型，行=模型）逐例秩，见 preflight.mjs 实算：
//   c0 9/5/7 -> 3,1,2   c1 9/6/7 -> 3,1,2   c2 9/5/8 -> 3,1,2   c3 8/6/7 -> 3,1,2
//   c4 9/7/6 -> 3,2,1   c5 10/5/7 -> 3,1,2  c6 9/6/7 -> 3,1,2   c7 8/5/6 -> 3,1,2
// 秩和 = 24 / 9 / 15（无并列，tie correction = 0）；
// Q = 12/(8*3*4)*(24²+9²+15²) - 3*8*4 = 0.125*882 - 96 = 14.25，df = 2。
// 注意：旧检查期望 16 是把"每例 gpt5 秩 1、claude 秩 2"当作恒成立，但 c4 中 gpt5=7 > claude=6，
// 二者秩互换（gpt5 2、claude 1）；故 16 与该夹具自相矛盾，正确独立值为 14.25。
// 精确卡方上尾（df=2）= exp(-14.25/2) = 8.05e-4；实现用 Wilson–Hilferty 近似，落在 (4e-4, 2e-3)。

const SCORES_WITH_TIE = {
  pgxai: [9, 9, 8, 8, 9, 10, 9, 8],
  gpt5: [5, 6, 5, 6, 7, 5, 6, 5],
  claude: [7, 7, 8, 7, 6, 7, 7, 6],
};
// 并列校正夹具：c2 为 8/5/8 -> pgxai 与 claude 并列取平均秩 2.5，gpt5 得 1。
// 秩和 = 23.5 / 9 / 15.5；未校正 Q = 0.125*873.5 - 96 = 13.1875；
// 一组并列 t=2 -> Σ(t³-t)=6，分母 = 1 - 6/(8*(27-3)) = 0.96875；
// Q_corrected = 13.1875/0.96875 = 422/31 ≈ 13.612903；df=2，精确 p = e^(-6.80645) ≈ 1.107e-3。

/** 只读取所选请求 messages[].content 中的文本块（不递归收集元数据）。 */
function visibleText(request) {
  const parts = [];
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  for (const m of messages) {
    const content = m && m.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    }
  }
  return parts.join('\n');
}

function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function hostContext(event) {
  const source = event && event.data && event.data.source;
  return Boolean(source && source.kind === 'runtime-context');
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let at = text.indexOf(needle);
  while (at !== -1) {
    count += 1;
    at = text.indexOf(needle, at + needle.length);
  }
  return count;
}

function near(assert, actual, expected, tol, label) {
  assert.equal(typeof actual, 'number', `${label} 必须是数字，实际 ${String(actual)}`);
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label} 期望 ${expected}（±${tol}），实际 ${actual}`,
  );
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(
    role === undefined || role === 'evaluationFeedback',
    `unexpected harness role: ${String(role)}`,
  );
  assert.ok(entryId === undefined || typeof entryId === 'string');

  // ---- 1) 服务由真实宿主注册表以声明前缀暴露 ----
  const svc = ctx.reflect.get('pgxaiEval');
  assert.ok(svc && typeof svc === 'object', 'pgxaiEval 服务必须由真实宿主注册');
  for (const method of ['evaluateExtraction', 'evaluateRecommendations', 'snapshot']) {
    assert.equal(typeof svc[method], 'function', `pgxaiEval.${method} 必须是函数`);
  }

  // ---- 2) 真实 Session 事件被插件观察并累计（反馈通道真实驱动） ----
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', '真实 session 必须可追加事件');
  const eventsBefore = svc.snapshot().sessionEvents;
  assert.equal(typeof eventsBefore, 'number', 'snapshot().sessionEvents 必须是数字');
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  assert.equal(
    svc.snapshot().sessionEvents - eventsBefore,
    3,
    '插件必须恰好观察三条真实会话事件',
  );
  assert.equal(svc.snapshot().lastEventType, 'step/end', '最后事件类型必须来自真实事件');

  // ---- 3) 抽取评价：逐项机制与独立手算一致 ----
  const ext = svc.evaluateExtraction(JUDGMENTS);
  assert.equal(ext.field.total, 11, '字段级分母应为判定票数');
  assert.equal(ext.field.correct, 7);
  near(assert, ext.field.accuracy, 7 / 11, 1e-12, '字段级准确率');
  assert.deepEqual(
    ext.perArticle.map((a) => [a.articleId, a.total, a.correct]),
    [['A1', 6, 3], ['A2', 5, 4]],
    '文章级分组必须按 articleId 排序并给出计数',
  );
  near(assert, ext.perArticle[0].accuracy, 0.5, 1e-12, 'A1 文章级准确率');
  near(assert, ext.perArticle[1].accuracy, 0.8, 1e-12, 'A2 文章级准确率');
  assert.equal(ext.consensus.items, 4, '四个 (article,field) 条目');
  assert.equal(ext.consensus.decided, 3, '平票条目无多数，必须排除');
  near(assert, ext.consensus.agreement, 7 / 9, 1e-12, '票数加权的多数共识一致率');
  assert.ok(
    ext.consensus.agreement >= 0 && ext.consensus.agreement <= 1,
    '共识一致率必须落在 [0,1]',
  );
  assert.equal(ext.pairwise.length, 3, '3 名标注者必须产生 3 个两两 κ');
  const byPair = new Map(ext.pairwise.map((p) => [`${p.a}-${p.b}`, p]));
  assert.ok(byPair.has('x-y') && byPair.has('x-z') && byPair.has('y-z'));
  assert.equal(byPair.get('x-y').n, 4, 'κ 只使用两人都判定过的条目');
  near(assert, byPair.get('x-y').kappa, 0, 1e-12, 'Cohen κ(x,y)');
  assert.equal(byPair.get('x-z').n, 3);
  near(assert, byPair.get('x-z').kappa, 0, 1e-12, 'Cohen κ(x,z)');
  assert.equal(byPair.get('y-z').n, 3);
  near(assert, byPair.get('y-z').kappa, 0.4, 1e-12, 'Cohen κ(y,z)');
  assert.equal(ext.fleiss.items, 4);
  assert.equal(ext.fleiss.raters, 3);
  near(assert, ext.fleiss.kappa, -175 / 672, 1e-12, 'Fleiss κ');

  // 退化输入：空判定必须返回 null 而不是 NaN。
  const empty = svc.evaluateExtraction([]);
  assert.equal(empty.field.total, 0);
  assert.equal(empty.field.accuracy, null, '空输入字段级准确率必须为 null');
  assert.deepEqual(empty.perArticle, []);
  assert.equal(empty.consensus.decided, 0);
  assert.equal(empty.consensus.agreement, null, '无多数时一致率必须为 null');
  assert.deepEqual(empty.pairwise, []);
  assert.equal(empty.fleiss.kappa, null);
  // 退化输入：全部标注者同标签 -> pe=1，Fleiss κ 无定义（0/0），必须 null 而非 NaN。
  const degenerate = svc.evaluateExtraction([
    { articleId: 'A', field: 'f', annotatorId: 'x', correct: true },
    { articleId: 'A', field: 'f', annotatorId: 'y', correct: true },
  ]);
  assert.equal(degenerate.consensus.decided, 1);
  assert.equal(degenerate.consensus.agreement, 1);
  assert.equal(degenerate.fleiss.kappa, null, 'pe=1 时 Fleiss κ 必须为 null（不得为 NaN）');

  // 非法输入必须拒绝，且失败调用不得计入成功次数。
  const runsBeforeInvalid = svc.snapshot();
  assert.throws(
    () => svc.evaluateExtraction([{ articleId: 'A', field: 'f', annotatorId: 'x', correct: 'yes' }]),
    TypeError,
    'correct 非布尔必须拒绝',
  );
  assert.throws(
    () => svc.evaluateExtraction([{ articleId: '', field: 'f', annotatorId: 'x', correct: true }]),
    TypeError,
    '空 articleId 必须拒绝',
  );
  assert.throws(
    () => svc.evaluateRecommendations({ scoresByModel: { a: [1, 2, 3], b: [1] } }),
    Error,
    '模型评分数组不等长必须拒绝',
  );
  assert.throws(
    () => svc.evaluateRecommendations({ scoresByModel: { a: [1, 11] } }),
    RangeError,
    '超出 0–10 量表的评分必须拒绝',
  );
  assert.throws(
    () => svc.evaluateRecommendations({ comparisonsByModel: { a: [{ winner: 'maybe' }] } }),
    TypeError,
    '非法成对比较结论必须拒绝',
  );
  const runsAfterInvalid = svc.snapshot();
  assert.equal(
    runsAfterInvalid.extractionRuns,
    runsBeforeInvalid.extractionRuns,
    '失败调用不得计入抽取评价次数',
  );
  assert.equal(
    runsAfterInvalid.recommendationRuns,
    runsBeforeInvalid.recommendationRuns,
    '失败调用不得计入推荐评价次数',
  );

  // ---- 4) 推荐质量：0–10 汇总、CI、分段、胜率分母 ----
  const rec = svc.evaluateRecommendations({
    scoresByModel: SCORES,
    comparisonsByModel: {
      pgxai: [
        { winner: 'A' }, { winner: 'A' }, { winner: 'B' },
        { winner: 'tie' }, { winner: 'neither' },
      ],
    },
  });
  assert.equal(rec.summaries.pgxai.n, 8);
  near(assert, rec.summaries.pgxai.mean, 8.875, 1e-12, '专家评分均值');
  assert.equal(rec.summaries.pgxai.median, 9, '中位数');
  const ci = rec.summaries.pgxai.ci95;
  assert.equal(ci.n, 8);
  // sd = sqrt(2.875/7) = 0.640870，se = sd/sqrt(8)，1.96*se = 0.444100。
  near(assert, ci.lower, 8.430900, 1e-5, '95% CI 下限');
  near(assert, ci.upper, 9.319100, 1e-5, '95% CI 上限');
  assert.ok(ci.lower < 8.875 && ci.upper > 8.875, 'CI 必须包含均值');
  // 论文分段：9–10 为与参考不可区分（6 例），7–8 为符合指南有小遗漏（2 例）。
  assert.deepEqual(rec.summaries.pgxai.bands, {
    'incorrect-or-misleading': 0,
    'partially-aligned': 0,
    'guideline-concordant-minor-omissions': 2,
    'indistinguishable-from-reference': 6,
  });
  assert.equal(rec.winRates.pgxai.wins, 2);
  assert.equal(rec.winRates.pgxai.losses, 1);
  assert.equal(rec.winRates.pgxai.ties, 1);
  assert.equal(rec.winRates.pgxai.neither, 1);
  assert.equal(rec.winRates.pgxai.decisive, 3, '平局与 neither 必须从胜率分母剔除');
  near(assert, rec.winRates.pgxai.winRate, 2 / 3, 1e-12, '成对胜率');

  // Friedman：14.25 / df=2（独立推导见文件头注释与 preflight.mjs）。
  assert.ok(rec.significance, '3 个模型必须给出显著性结果');
  assert.equal(rec.significance.pairs.length, 3, '3 个模型应产生 3 个两两比较');
  const fried = rec.significance.friedman;
  assert.equal(fried.k, 3);
  assert.equal(fried.n, 8);
  assert.equal(fried.df, 2);
  near(assert, fried.statistic, 14.25, 1e-9, 'Friedman 统计量（秩和 24/9/15）');
  assert.ok(
    fried.pValue > 4e-4 && fried.pValue < 2e-3,
    `Friedman p 应接近精确值 8.05e-4（卡方 df=2），实际 ${fried.pValue}`,
  );
  assert.ok(fried.pValue < 0.005, '完全有序的 8 例 3 模型数据必须显著');

  // 两两 Wilcoxon + Holm：pgxai vs gpt5 差为全正 [4,3,4,2,2,5,3,3]，
  // 平均秩后 W+=36、W-=0、statistic=0、z=-2.5205、p=0.011719；Holm(3)=0.035156。
  const pairPG = rec.significance.pairs.find((p) => p.a === 'pgxai' && p.b === 'gpt5');
  assert.ok(pairPG, '必须包含 pgxai-gpt5 两两比较');
  assert.equal(pairPG.statistic, 0, '全正差值时 Wilcoxon 统计量应为 0');
  near(assert, pairPG.pValue, 0.011719, 1e-4, 'Wilcoxon p 值（正态近似，含并列秩）');
  near(assert, pairPG.adjustedPValue, 0.035156, 2e-3, 'Holm 校正后 p 值');
  assert.ok(pairPG.pValue < 0.05 && pairPG.adjustedPValue < 0.05, 'Holm 校正后仍应显著');
  for (const p of rec.significance.pairs) {
    assert.ok(
      p.adjustedPValue >= p.pValue - 1e-12,
      `Holm 校正后 p（${p.adjustedPValue}）不得小于原始 p（${p.pValue}）`,
    );
    assert.ok(p.adjustedPValue <= 1 + 1e-12, 'Holm 校正后 p 不得超过 1');
  }

  // ---- 5) 并列校正：存在并列时 Q 必须按 Σ(t³-t)/(n(k³-k)) 校正 ----
  const tieRec = svc.evaluateRecommendations({ scoresByModel: SCORES_WITH_TIE });
  const tieFried = tieRec.significance.friedman;
  assert.equal(tieFried.k, 3);
  assert.equal(tieFried.n, 8);
  near(assert, tieFried.statistic, 422 / 31, 1e-9, '并列校正后的 Friedman 统计量');
  assert.ok(
    tieFried.statistic > 13.1875 + 1e-9,
    '并列校正必须抬高统计量（未校正值 13.1875）',
  );
  assert.ok(
    tieFried.pValue > 6e-4 && tieFried.pValue < 2e-3,
    `并列校正后 p 应接近精确值 1.107e-3，实际 ${tieFried.pValue}`,
  );

  // ---- 6) 边界：单模型无显著性、全平局胜率为 null ----
  const single = svc.evaluateRecommendations({ scoresByModel: { only: [5, 6, 7] } });
  assert.equal(single.significance, null, '单一模型不得给出显著性检验');
  const onlyTies = svc.evaluateRecommendations({
    comparisonsByModel: { a: [{ winner: 'tie' }, { winner: 'tie' }] },
  });
  assert.equal(onlyTies.winRates.a.decisive, 0);
  assert.equal(onlyTies.winRates.a.winRate, null, '全平局时胜率必须为 null 而非 NaN');
  assert.equal(onlyTies.significance, null);

  // ---- 7) 状态计数随真实成功调用逐个增长（失败调用已在上方证明不计数） ----
  const singleJudgment = svc.evaluateExtraction([JUDGMENTS[0]]);
  assert.equal(singleJudgment.field.total, 1);
  near(assert, singleJudgment.field.accuracy, 1, 1e-12, '单条判定准确率');
  assert.equal(singleJudgment.consensus.decided, 1);
  const finalSnap = svc.snapshot();
  assert.equal(
    finalSnap.extractionRuns - runsAfterInvalid.extractionRuns,
    1,
    '一次成功抽取评价必须恰好计数一次',
  );
  assert.equal(
    finalSnap.recommendationRuns - runsAfterInvalid.recommendationRuns,
    4,
    '四次成功推荐评价必须各计数一次',
  );
  assert.equal(
    finalSnap.sessionEvents,
    eventsBefore + 3,
    '除真实追加的三条事件外不得虚增事件计数',
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(
    role === undefined || role === 'evaluationFeedback',
    `unexpected harness role: ${String(role)}`,
  );
  assert.ok(entryId === undefined || typeof entryId === 'string');
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask');

  // 全新 Profile 中同样必须由真实注册表暴露同一服务。
  const svc = ctx.reflect.get('pgxaiEval');
  assert.ok(svc && typeof svc.evaluateExtraction === 'function', '全新 Profile 必须可读取 pgxaiEval');

  const TOKEN = 'PGx 评价台账';
  const PROMPT = `${TOKEN}：请复述本轮字段级准确率、多数共识一致率与成对胜率，并给出反馈结论。`;
  const RESPONSE = '反馈结论：字段级准确率 7/11，多数共识一致率 7/9，成对胜率 2/3。';
  const marks = { before: false, after: false };
  const state = {};

  const result = await runTask({
    prompt: PROMPT,
    responses: [RESPONSE],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before 必须收到真实 Agent');
      assert.ok(
        agent.session && typeof agent.session.seq === 'number',
        '真实 Agent 必须持有真实 Session（含 seq）',
      );
      const snap = svc.snapshot();
      state.seq = agent.session.seq;
      state.events = snap.sessionEvents;
      state.extractionRuns = snap.extractionRuns;
      state.recommendationRuns = snap.recommendationRuns;

      // 真实服务调用：任务的评价输入由任务阶段写入协议服务。
      const ext = svc.evaluateExtraction(JUDGMENTS);
      assert.equal(ext.field.total, 11);
      near(assert, ext.field.accuracy, 7 / 11, 1e-12, '回合内字段级准确率');
      assert.equal(ext.consensus.decided, 3, '回合内平票条目必须排除');
      near(assert, ext.consensus.agreement, 7 / 9, 1e-12, '回合内共识一致率');
      const rec = svc.evaluateRecommendations({
        comparisonsByModel: {
          pgxai: [{ winner: 'A' }, { winner: 'A' }, { winner: 'B' }, { winner: 'tie' }],
        },
      });
      near(assert, rec.winRates.pgxai.winRate, 2 / 3, 1e-12, '回合内成对胜率');
      marks.before = true;
    },
    after(agent, taskResult) {
      assert.ok(agent && agent.session && typeof agent.session.seq === 'number', 'after 必须收到真实 Agent');
      assert.ok(
        taskResult && Array.isArray(taskResult.requests) && Array.isArray(taskResult.events),
        'runTask 必须返回真实 requests 与 events',
      );
      const events = taskResult.events;
      assert.ok(events.length >= 3, `真实回合必须产生多条会话事件，实际 ${events.length}`);

      // (a) 事件观察由真实回合驱动：计数增量覆盖回合事件，且最后类型来自本回合。
      const delta = svc.snapshot().sessionEvents - state.events;
      assert.ok(
        delta >= events.length,
        `插件事件计数增量 ${delta} 必须覆盖本回合真实事件 ${events.length}`,
      );
      assert.ok(delta > 0, '真实回合必须被插件观察到');
      assert.ok(agent.session.seq > state.seq, '真实回合必须推进 session seq');
      const turnTypes = new Set(events.map((e) => e && e.type).filter((t) => typeof t === 'string'));
      assert.ok(turnTypes.has('user/message'), '真实回合必须包含 user/message 事件');
      assert.ok(turnTypes.has('assistant/message'), '真实回合必须包含 assistant/message 事件');
      assert.ok(
        turnTypes.has(svc.snapshot().lastEventType),
        `lastEventType（${svc.snapshot().lastEventType}）必须来自本回合真实事件类型`,
      );

      // (b) 真实用户输入（区分宿主注入的 runtime-context），正文在 event.data.content。
      const userEvents = events.filter((e) => e && e.type === 'user/message' && !hostContext(e));
      assert.ok(userEvents.length >= 1, '必须存在真实用户输入事件，而不是只有宿主上下文');
      const userText = userEvents.map((e) => blocksText(e.data && e.data.content)).join('\n');
      assert.ok(userText.includes(TOKEN), '真实用户消息正文必须包含任务提示');
      const userTextCount = userEvents.reduce(
        (acc, e) => acc + countOccurrences(blocksText(e.data && e.data.content), TOKEN),
        0,
      );
      assert.equal(userTextCount, 1, '真实用户输入中任务提示只能出现一次（不得重复注入）');

      // (c) 模型可见上下文来自真实请求，且只有提示正文、混入元数据不重复计数。
      assert.ok(taskResult.requests.length >= 1, '必须有真实模型请求');
      const visible = visibleText(taskResult.requests[0]);
      assert.ok(visible.includes(TOKEN), '模型可见正文必须包含任务提示');
      assert.ok(
        countOccurrences(visible, TOKEN) <= 2,
        '单个请求正文中任务提示不得重复注入超过宿主上下文允许的次数',
      );
      assert.ok(!visible.includes('export async function runtimeCheck'), '模型正文不得混入验收源码');
      assert.ok(!visible.includes('LOCKED: false'), '模型正文不得混入插件/验收标记');

      // (d) 真实 assistant 事件正文来自确定性模型响应（assistant 正文在 data.message.content）。
      const assistantTexts = events
        .filter((e) => e && e.type === 'assistant/message')
        .map((e) => {
          const data = e.data || {};
          const body = data.message ? blocksText(data.message.content) : blocksText(data.content);
          return body;
        });
      assert.ok(
        assistantTexts.some((t) => t.includes('字段级准确率 7/11')),
        '真实 assistant 事件必须包含确定性模型响应正文',
      );

      // (e) 回合末再次真实调用：输入变化必须改变可观测输出（反馈可用），并计数。
      const extended = JUDGMENTS.concat([
        { articleId: 'A2', field: 'design', annotatorId: 'z', correct: true },
      ]);
      const ext2 = svc.evaluateExtraction(extended);
      assert.equal(ext2.field.total, 12);
      near(assert, ext2.field.accuracy, 8 / 12, 1e-12, '补充判定后的字段级准确率');
      assert.equal(ext2.consensus.decided, 4, '补全平票后该条目重新计入多数共识');
      near(assert, ext2.consensus.agreement, 9 / 12, 1e-12, '补充判定后的共识一致率');
      const snapAfter = svc.snapshot();
      assert.equal(
        snapAfter.extractionRuns - state.extractionRuns,
        2,
        '回合内两次成功抽取评价必须各自计数（失败调用不计数）',
      );
      assert.ok(
        snapAfter.recommendationRuns > state.recommendationRuns,
        '回合内成功推荐评价必须计数',
      );
      marks.after = true;
    },
  });

  assert.ok(marks.before && marks.after, 'before 与 after 阶段都必须完成真实服务调用与断言');
  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events));
}