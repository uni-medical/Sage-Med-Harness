// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mean,
  median,
  sampleStdDev,
  meanConfidenceInterval95,
  fieldLevelAccuracy,
  perArticleAccuracy,
  majorityConsensusAgreement,
  cohenKappa,
  fleissKappa,
  scoreBand,
  summarizeExpertScores,
  pairwiseWinRate,
  averageRanks,
  normalCdf,
  wilcoxonSignedRank,
  friedmanTest,
  chiSquareUpperTail,
  holmCorrection,
  pairwiseWilcoxonHolm,
  apply,
} from './index.mjs';

/* ---------- 基础统计 ---------- */

test('mean: 正常、空、非法', () => {
  assert.equal(mean([1, 2, 3]), 2);
  assert.equal(mean([]), null);
  assert.throws(() => mean([1, 'x']), TypeError);
  assert.throws(() => mean('nope'), TypeError);
});

test('median: 奇偶与空', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
});

test('sampleStdDev: n<2 返回 null', () => {
  assert.equal(sampleStdDev([5]), null);
  assert.ok(Math.abs(sampleStdDev([2, 4, 4, 4, 5, 5, 7, 9]) - 2.138089935299395) < 1e-12);
});

test('meanConfidenceInterval95: 已知样本', () => {
  const ci = meanConfidenceInterval95([1, 2, 3, 4, 5]);
  assert.equal(ci.n, 5);
  assert.equal(ci.mean, 3);
  assert.ok(ci.lower < 3 && ci.upper > 3);
  assert.equal(meanConfidenceInterval95([1]), null);
});

/* ---------- 抽取评价 ---------- */

const sampleJudgments = [
  { articleId: 'A1', field: 'design', annotatorId: 'x', correct: true },
  { articleId: 'A1', field: 'design', annotatorId: 'y', correct: true },
  { articleId: 'A1', field: 'design', annotatorId: 'z', correct: false },
  { articleId: 'A1', field: 'n', annotatorId: 'x', correct: true },
  { articleId: 'A1', field: 'n', annotatorId: 'y', correct: false },
  { articleId: 'A1', field: 'n', annotatorId: 'z', correct: false },
  { articleId: 'A2', field: 'design', annotatorId: 'x', correct: false },
  { articleId: 'A2', field: 'design', annotatorId: 'y', correct: false },
  { articleId: 'A2', field: 'design', annotatorId: 'z', correct: false },
];

test('fieldLevelAccuracy: 计数与比例', () => {
  const r = fieldLevelAccuracy(sampleJudgments);
  assert.equal(r.total, 9);
  // A1/design 2 票正确、A1/n 1 票正确、A2/design 0 票正确。
  assert.equal(r.correct, 3);
  assert.ok(Math.abs(r.accuracy - 3 / 9) < 1e-12);
  assert.equal(fieldLevelAccuracy([]).accuracy, null);
  assert.throws(() => fieldLevelAccuracy([{ articleId: 'A', field: 'f', annotatorId: 'x', correct: 'yes' }]), TypeError);
});

test('perArticleAccuracy: 按文章分组', () => {
  const r = perArticleAccuracy(sampleJudgments);
  assert.equal(r.length, 2);
  assert.equal(r[0].articleId, 'A1');
  assert.equal(r[0].total, 6);
  assert.equal(r[0].correct, 3);
  assert.equal(r[1].articleId, 'A2');
  assert.equal(r[1].accuracy, 0);
});

test('majorityConsensusAgreement: 平票排除，按判定票数归一', () => {
  const r = majorityConsensusAgreement(sampleJudgments);
  assert.equal(r.items, 3);
  assert.equal(r.decided, 3);
  // A1/design: 多数 true，2/3 一致；A1/n: 多数 false，2/3 一致；A2/design: 3/3 一致
  assert.ok(Math.abs(r.agreement - (2 + 2 + 3) / 9) < 1e-12);
  assert.ok(r.agreement >= 0 && r.agreement <= 1, '一致率必须落在 [0,1]');

  const withVotes = [
    { articleId: 'A1', field: 'design', annotatorId: 'x', correct: true },
    { articleId: 'A1', field: 'design', annotatorId: 'y', correct: true },
    { articleId: 'A1', field: 'design', annotatorId: 'z', correct: false },
    { articleId: 'A1', field: 'n', annotatorId: 'x', correct: true },
    { articleId: 'A1', field: 'n', annotatorId: 'y', correct: false },
    { articleId: 'A1', field: 'n', annotatorId: 'z', correct: false },
    { articleId: 'A2', field: 'design', annotatorId: 'x', correct: false },
    { articleId: 'A2', field: 'design', annotatorId: 'y', correct: false },
  ];
  // 三项均有多数（票数 3/3/2），一致票 2/2/2，总票数 8 -> 6/8。
  // 若误按条目数归一（agree/decided）会得到 6/3，超出 [0,1]。
  const v = majorityConsensusAgreement(withVotes);
  assert.equal(v.items, 3);
  assert.equal(v.decided, 3);
  assert.ok(Math.abs(v.agreement - 6 / 8) < 1e-12);
  assert.ok(v.agreement >= 0 && v.agreement <= 1);

  const single = [
    { articleId: 'A1', field: 'design', annotatorId: 'x', correct: true },
    { articleId: 'A1', field: 'design', annotatorId: 'y', correct: false },
  ];
  const tied = majorityConsensusAgreement(single);
  assert.equal(tied.items, 1);
  assert.equal(tied.decided, 0);
  assert.equal(tied.agreement, null, '无多数时一致率为 null 而不是 NaN');
  assert.equal(majorityConsensusAgreement([]).agreement, null);
});

test('cohenKappa: 完全一致与已知不一致', () => {
  const perfect = [
    { articleId: 'A', field: 'f1', annotatorId: 'x', correct: true },
    { articleId: 'A', field: 'f1', annotatorId: 'y', correct: true },
    { articleId: 'A', field: 'f2', annotatorId: 'x', correct: false },
    { articleId: 'A', field: 'f2', annotatorId: 'y', correct: false },
  ];
  assert.equal(cohenKappa(perfect, 'x', 'y').kappa, 1);
  const r = cohenKappa(sampleJudgments, 'x', 'y');
  assert.equal(r.n, 3);
  assert.ok(r.kappa !== null);
  assert.throws(() => cohenKappa(sampleJudgments, 'x', 'x'), Error);
});

test('fleissKappa: 完全一致为 1，退化与单标注者返回 null', () => {
  const perfect = [
    { articleId: 'A', field: 'f1', annotatorId: 'x', correct: true },
    { articleId: 'A', field: 'f1', annotatorId: 'y', correct: true },
    { articleId: 'A', field: 'f1', annotatorId: 'z', correct: true },
    { articleId: 'A', field: 'f2', annotatorId: 'x', correct: false },
    { articleId: 'A', field: 'f2', annotatorId: 'y', correct: false },
    { articleId: 'A', field: 'f2', annotatorId: 'z', correct: false },
  ];
  assert.equal(fleissKappa(perfect).kappa, 1);
  const single = [{ articleId: 'A', field: 'f1', annotatorId: 'x', correct: true }];
  assert.equal(fleissKappa(single).kappa, null);
  // 全部标注者都判同一标签时期望一致率 pe=1，kappa 无定义（0/0），返回 null 而非 NaN。
  const degenerate = perfect.slice(0, 3);
  assert.ok(Number.isNaN(fleissKappa(degenerate).kappa) === false);
  assert.equal(fleissKappa(degenerate).kappa, null);
});

/* ---------- 推荐评价 ---------- */

test('scoreBand: 分段边界', () => {
  assert.equal(scoreBand(0), 'incorrect-or-misleading');
  assert.equal(scoreBand(3), 'incorrect-or-misleading');
  assert.equal(scoreBand(4), 'partially-aligned');
  assert.equal(scoreBand(6), 'partially-aligned');
  assert.equal(scoreBand(7), 'guideline-concordant-minor-omissions');
  assert.equal(scoreBand(8), 'guideline-concordant-minor-omissions');
  assert.equal(scoreBand(9), 'indistinguishable-from-reference');
  assert.equal(scoreBand(10), 'indistinguishable-from-reference');
  assert.throws(() => scoreBand(11), RangeError);
  assert.throws(() => scoreBand(-1), RangeError);
});

test('summarizeExpertScores: 均值/中位数/分段', () => {
  const r = summarizeExpertScores([9, 9, 8, 5, 2]);
  assert.equal(r.n, 5);
  assert.equal(r.mean, 6.6);
  assert.equal(r.median, 8);
  assert.equal(r.bands['indistinguishable-from-reference'], 2);
  assert.equal(r.bands['partially-aligned'], 1);
  assert.equal(r.bands['incorrect-or-misleading'], 1);
  assert.equal(r.bands['guideline-concordant-minor-omissions'], 1);
});

test('pairwiseWinRate: 平局剔除分母', () => {
  const r = pairwiseWinRate([
    { winner: 'A' }, { winner: 'A' }, { winner: 'B' }, { winner: 'tie' }, { winner: 'neither' },
  ]);
  assert.equal(r.wins, 2);
  assert.equal(r.losses, 1);
  assert.equal(r.ties, 1);
  assert.equal(r.neither, 1);
  assert.equal(r.decisive, 3);
  assert.ok(Math.abs(r.winRate - 2 / 3) < 1e-12);
  assert.equal(pairwiseWinRate([{ winner: 'tie' }]).winRate, null);
  assert.throws(() => pairwiseWinRate([{ winner: 'X' }]), TypeError);
});

/* ---------- 秩与检验 ---------- */

test('averageRanks: 并列取平均秩', () => {
  const r = averageRanks([10, 20, 20, 30]);
  assert.deepEqual(r.ranks, [1, 2.5, 2.5, 4]);
  assert.equal(r.ties, 1);
});

test('normalCdf: 已知值', () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-9);
  assert.ok(Math.abs(normalCdf(1.96) - 0.975) < 1e-3);
  assert.ok(Math.abs(normalCdf(-1.96) - 0.025) < 1e-3);
});

test('wilcoxonSignedRank: 全正差与零差', () => {
  const r = wilcoxonSignedRank([1, 2, 3, 4, 5]);
  assert.equal(r.n, 5);
  assert.equal(r.statistic, 0);
  assert.ok(r.pValue < 0.1);
  const z = wilcoxonSignedRank([0, 0, 0]);
  assert.equal(z.n, 0);
  assert.equal(z.pValue, null);
});

test('friedmanTest: 完全分离时统计量显著', () => {
  const r = friedmanTest([
    [1, 1, 1, 1],
    [2, 2, 2, 2],
    [3, 3, 3, 3],
  ]);
  assert.equal(r.k, 3);
  assert.equal(r.n, 4);
  assert.equal(r.df, 2);
  assert.ok(r.statistic > 0);
  assert.ok(r.pValue < 0.05);
  assert.throws(() => friedmanTest([[1, 2], [1]]), Error);
});

test('chiSquareUpperTail: 边界', () => {
  assert.equal(chiSquareUpperTail(0, 2), 1);
  assert.ok(chiSquareUpperTail(5.991, 2) < 0.06);
  assert.throws(() => chiSquareUpperTail(1, 0), RangeError);
});

test('holmCorrection: 单调且不超过 1', () => {
  const adj = holmCorrection([0.01, 0.04, 0.03]);
  assert.equal(adj.length, 3);
  assert.ok(adj[0] <= adj[1] && adj[0] <= adj[2]);
  for (const p of adj) assert.ok(p >= 0 && p <= 1);
  assert.deepEqual(holmCorrection([]), []);
  assert.throws(() => holmCorrection([1.5]), RangeError);
});

test('pairwiseWilcoxonHolm: 两模型结构', () => {
  const r = pairwiseWilcoxonHolm({ m1: [9, 9, 8, 9], m2: [5, 6, 5, 6] });
  assert.equal(r.pairs.length, 1);
  assert.equal(r.pairs[0].a, 'm1');
  assert.equal(r.pairs[0].b, 'm2');
  assert.ok(r.pairs[0].adjustedPValue >= r.pairs[0].pValue);
  assert.equal(r.friedman.k, 2);
  assert.throws(() => pairwiseWilcoxonHolm({ m1: [1] }), Error);
});

/* ---------- 插件装配（单元级） ---------- */

test('apply: 提供带前缀服务并记录事件', () => {
  const provided = {};
  const handlers = {};
  const fakeCtx = {
    provide(n, s) { provided[n] = s; },
    on(evt, fn) { handlers[evt] = fn; },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided.pgxaiEval);
  assert.equal(typeof svc.evaluateExtraction, 'function');
  handlers['session/event']({}, { type: 'step/start' });
  assert.equal(svc.snapshot().sessionEvents, 1);
  assert.equal(svc.snapshot().lastEventType, 'step/start');
});

/* ---------- 真实 DSH Profile 运行时检查 ---------- */

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx, 'ctx is required');
  // 宿主原生自检只传 (ctx, assert)，独立检查才带 role；两者都必须可运行。
  assert.ok(
    role === undefined || role === 'evaluationFeedback',
    `unexpected harness role: ${String(role)}`,
  );
  assert.ok(entryId === undefined || typeof entryId === 'string');

  // 1) 服务必须已由 apply 注册到真实宿主注册表
  const svc = ctx.reflect.get('pgxaiEval');
  assert.ok(svc, 'pgxaiEval service must be provided');
  assert.equal(typeof svc.evaluateExtraction, 'function');
  assert.equal(typeof svc.evaluateRecommendations, 'function');
  assert.equal(typeof svc.snapshot, 'function');

  // 2) 创建真实 session 并发布真实事件，验证插件观察到 session/event
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const before = svc.snapshot().sessionEvents;
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  const after = svc.snapshot().sessionEvents;
  assert.equal(after - before, 3, 'plugin must observe each real session event');
  assert.equal(svc.snapshot().lastEventType, 'step/end');

  // 3) 真实服务调用：抽取评价产生与默认不同的实际结果
  const judgments = [
    { articleId: 'A1', field: 'design', annotatorId: 'x', correct: true },
    { articleId: 'A1', field: 'design', annotatorId: 'y', correct: true },
    { articleId: 'A1', field: 'design', annotatorId: 'z', correct: false },
    { articleId: 'A1', field: 'n', annotatorId: 'x', correct: true },
    { articleId: 'A1', field: 'n', annotatorId: 'y', correct: false },
    { articleId: 'A1', field: 'n', annotatorId: 'z', correct: false },
  ];
  const ext = svc.evaluateExtraction(judgments);
  assert.equal(ext.field.total, 6);
  assert.equal(ext.field.correct, 3);
  assert.ok(Math.abs(ext.field.accuracy - 0.5) < 1e-12);
  assert.equal(ext.perArticle.length, 1);
  assert.equal(ext.perArticle[0].total, 6);
  assert.equal(ext.consensus.items, 2);
  assert.equal(ext.consensus.decided, 2);
  // A1/design 一致 2 票、A1/n 一致 2 票，共 6 票判定 -> 4/6。
  assert.ok(Math.abs(ext.consensus.agreement - 4 / 6) < 1e-12);
  assert.ok(ext.consensus.agreement >= 0 && ext.consensus.agreement <= 1);
  assert.equal(ext.pairwise.length, 3);
  assert.ok(ext.fleiss.kappa !== null);

  // 4) 推荐评价：胜率与显著性
  const rec = svc.evaluateRecommendations({
    scoresByModel: { m1: [9, 9, 8, 9], m2: [5, 6, 5, 6] },
    comparisonsByModel: { m1: [{ winner: 'A' }, { winner: 'A' }, { winner: 'tie' }] },
  });
  assert.equal(rec.summaries.m1.n, 4);
  assert.equal(rec.summaries.m1.mean, 8.75);
  assert.ok(Math.abs(rec.winRates.m1.winRate - 1) < 1e-12);
  assert.equal(rec.significance.pairs.length, 1);
  assert.ok(rec.significance.pairs[0].adjustedPValue >= rec.significance.pairs[0].pValue);

  // 5) 拒绝/缺失输入路径
  const runsBeforeInvalid = svc.snapshot();
  assert.throws(() => svc.evaluateExtraction([{ articleId: 'A', field: 'f', annotatorId: 'x', correct: 'yes' }]), TypeError);
  assert.equal(svc.evaluateRecommendations({ scoresByModel: { only: [1, 2] } }).significance, null);
  assert.throws(() => svc.evaluateRecommendations({ scoresByModel: { a: [1, 2], b: [1] } }), Error);
  assert.throws(() => svc.evaluateRecommendations({ scoresByModel: { a: [1, 11] } }), RangeError);
  const runsAfterInvalid = svc.snapshot();
  assert.equal(runsAfterInvalid.extractionRuns, runsBeforeInvalid.extractionRuns);
  assert.ok(runsAfterInvalid.recommendationRuns > runsBeforeInvalid.recommendationRuns);

  // 6) 状态快照反映真实调用次数
  const snap = svc.snapshot();
  assert.ok(snap.extractionRuns >= 1);
  assert.ok(snap.recommendationRuns >= 1);
}
