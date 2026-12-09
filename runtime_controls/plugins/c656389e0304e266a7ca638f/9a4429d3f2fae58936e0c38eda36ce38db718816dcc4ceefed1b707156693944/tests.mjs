// LOCKED: false
// 安装自测：纯函数 + 真实宿主运行时检查（runtimeCheck 由宿主在已安装 Profile 中调用）。
// 不导入 'dsh'/'@deepseek-ai/*' 包（Profile 内不可解析）；宿主 SDK 只在 runtimeCheck 内
// 通过 ctx.loader.import 取用。

import test from 'node:test';
import assert from 'node:assert/strict';

import plugin, {
  name,
  inject,
  extractLetterAnswer,
  gradeAnswer,
  aggregateRuns,
  summarizeRepeatedRuns,
  parseLikert,
  likertLabels,
  confusionAtThreshold,
  rocCurve,
  trapezoidAuc,
  selectThreshold,
  cohenKappa,
  binaryF1,
  createScoringService,
  apply,
} from './index.mjs';

const SERVICE = 'evalfeedbackPaperqa2Scoring';

const near = (a, b, eps = 1e-9) => typeof a === 'number' && Math.abs(a - b) <= eps;

// 夹具：与独立验收同源的多选题记录（期望值由论文规则独立推导）。
const ANSWERS = [
  { questionId: 'q1', output: 'Single Letter Answer: B', goldLetter: 'B' }, // correct
  { questionId: 'q2', output: 'Insufficient information to answer this question.', goldLetter: 'A' }, // unsure
  { questionId: 'q3', output: 'A and B are both plausible', goldLetter: 'A' }, // ambiguous
  { questionId: 'q4', output: 'Insufficient information to answer this question.', goldLetter: null }, // correct
  { questionId: 'q5', output: '(C)', goldLetter: 'C' }, // correct
  { questionId: 'q6', output: 'Single Letter Answer: D', goldLetter: 'A' }, // incorrect
];

const LIKERT = [
  { claimId: 'c1', text: '8', positive: true, score: 8 },
  { claimId: 'c2', text: '9', positive: false, score: 9 },
  { claimId: 'c3', text: 'Contradiction', positive: true, score: 8 },
  { claimId: 'c4', text: 'Possibly a Contradiction', positive: false, score: 6 },
  { claimId: 'c5', text: 'Nuanced Contradiction', positive: true, score: 7 },
  { claimId: 'c6', text: 'Lack of Evidence', positive: false, score: 5 },
  { claimId: 'c7', text: 'Possibly a Contradiction', positive: true, score: 6 },
  { claimId: 'c8', text: '4', positive: false, score: 4 },
  { claimId: 'c9', text: 'Agreement', positive: false, score: 3 },
  { claimId: 'c10', text: '3', positive: false, score: 3 },
  { claimId: 'c11', text: 'Strong Agreement', positive: false, score: 2 },
  { claimId: 'c12', text: '2', positive: false, score: 2 },
  { claimId: 'c13', text: '9', positive: true, score: 9 },
  { claimId: 'c14', text: '1', positive: false, score: 1 },
  { claimId: 'c15', text: '0', positive: false, score: 0 },
];

const HUMAN_PAIRS = [
  { claimId: 'h1', model: true, human: true },
  { claimId: 'h2', model: true, human: true },
  { claimId: 'h3', model: true, human: false },
  { claimId: 'h4', model: false, human: true },
  { claimId: 'h5', model: false, human: false },
  { claimId: 'h6', model: true, human: true },
  { claimId: 'h7', model: false, human: false },
  { claimId: 'h8', model: false, human: true },
];

// ---------- 纯逻辑：单字母答案抽取与判分 ----------

test('插件导出符合 Cordis 契约（不依赖 dsh 包的 definePlugin）', () => {
  assert.equal(name, 'evalfeedback-paperqa2-scoring');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
  assert.equal(plugin.name, name);
  assert.equal(plugin.apply, apply);
  assert.deepEqual(plugin.inject, []);
});

test('extractLetterAnswer 只接受真实单字母答案，歧义不猜测', () => {
  assert.deepEqual(extractLetterAnswer('Single Letter Answer: B'), { status: 'ok', letter: 'B' });
  assert.deepEqual(extractLetterAnswer('single letter answer: d'), { status: 'ok', letter: 'D' });
  assert.deepEqual(extractLetterAnswer('(C)'), { status: 'ok', letter: 'C' });
  assert.deepEqual(extractLetterAnswer('A.'), { status: 'ok', letter: 'A' });
  assert.deepEqual(extractLetterAnswer('B'), { status: 'ok', letter: 'B' });

  const ambiguous = extractLetterAnswer('A and B are both plausible');
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.letter, null);
  assert.deepEqual(ambiguous.candidates, ['A', 'B']);

  assert.equal(extractLetterAnswer('Insufficient information to answer this question.').status, 'insufficient');
  assert.equal(extractLetterAnswer('   ').status, 'empty');
  assert.equal(extractLetterAnswer(42).status, 'invalid');
  assert.equal(extractLetterAnswer('none of these').status, 'no-letter');
});

test('gradeAnswer 按论文规则判分（含 gold=null 的 insufficient）', () => {
  assert.equal(gradeAnswer({ status: 'ok', letter: 'B' }, 'B'), 'correct');
  // 字母归一化由抽取阶段完成（真实链路），判分只比对已归一化字母。
  assert.equal(gradeAnswer(extractLetterAnswer('single letter answer: b'), 'B'), 'correct');
  assert.equal(gradeAnswer({ status: 'ok', letter: 'D' }, 'A'), 'incorrect');
  assert.equal(gradeAnswer({ status: 'ok', letter: 'A' }, null), 'incorrect');
  assert.equal(gradeAnswer({ status: 'insufficient', letter: null }, 'A'), 'unsure');
  assert.equal(gradeAnswer({ status: 'insufficient', letter: null }, null), 'correct');
  assert.equal(gradeAnswer({ status: 'ambiguous', letter: null }, 'A'), 'unscored');
  assert.equal(gradeAnswer({ status: 'no-letter', letter: null }, null), 'unscored');
  assert.throws(() => gradeAnswer(null, 'A'), TypeError);
});

test('aggregateRuns 汇总 total/accuracy/precision 且拒绝未知等级', () => {
  const stats = aggregateRuns(['correct', 'correct', 'correct', 'incorrect', 'unsure', 'unscored']);
  assert.equal(stats.total, 6);
  assert.equal(stats.correct, 3);
  assert.equal(stats.incorrect, 1);
  assert.equal(stats.unsure, 1);
  assert.equal(stats.unscored, 1);
  assert.ok(near(stats.accuracy, 0.5));
  assert.ok(near(stats.precision, 0.75));

  const empty = aggregateRuns([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.accuracy, null);
  assert.equal(empty.precision, null);
  assert.throws(() => aggregateRuns(['correct', 'bogus']), RangeError);
});

test('summarizeRepeatedRuns 给出跨运行均值与样本标准差', () => {
  const summary = summarizeRepeatedRuns([
    ['correct', 'incorrect'],
    ['correct', 'correct', 'correct', 'correct'],
  ]);
  assert.equal(summary.runs, 2);
  assert.ok(near(summary.accuracyMean, 0.75));
  assert.ok(near(summary.accuracySd, Math.sqrt(0.125)));
  assert.ok(near(summary.precisionMean, 0.75));
  assert.ok(near(summary.precisionSd, Math.sqrt(0.125)));
  assert.throws(() => summarizeRepeatedRuns([]), TypeError);
});

// ---------- 纯逻辑：Likert 映射 ----------

test('parseLikert 最长标签优先，Contradiction=8 且不被更长的矛盾标签吞掉', () => {
  assert.equal(parseLikert('Explicit Agreement'), 1);
  assert.equal(parseLikert('Strong Agreement'), 2);
  assert.equal(parseLikert('Agreement'), 3);
  assert.equal(parseLikert('Possibly an Agreement'), 4);
  assert.equal(parseLikert('Lack of Evidence'), 5);
  assert.equal(parseLikert('Possibly a Contradiction'), 6);
  assert.equal(parseLikert('Nuanced Contradiction'), 7);
  // 论文 §8.4：标签 'Contradiction' 映射为 8。
  assert.equal(parseLikert('Contradiction'), 8);
  assert.equal(parseLikert('Strong Contradiction'), 9);
  assert.equal(parseLikert('Explicit Contradiction'), 10);
  assert.equal(likertLabels.length, 10);
});

test('parseLikert 接受整数、容忍大小写与多余空白，拒绝不可解析文本', () => {
  assert.equal(parseLikert('0'), 0);
  assert.equal(parseLikert('7'), 7);
  assert.equal(parseLikert('10'), 10);
  assert.equal(parseLikert('9/10'), 9);
  assert.equal(parseLikert('  strong   contradiction '), 9);
  assert.equal(parseLikert('NOT A SCORE'), null);
  assert.equal(parseLikert('11'), null);
  assert.equal(parseLikert(''), null);
  assert.equal(parseLikert(undefined), null);
});

// ---------- 纯逻辑：混淆矩阵 / ROC / AUC / 阈值选择 ----------

test('rocCurve 与 trapezoidAuc 复现独立推导的 AUC=0.9', () => {
  const points = rocCurve(LIKERT);
  assert.equal(points.length, 11);
  const auc = trapezoidAuc(points);
  assert.ok(near(auc, 0.9), `AUC 实际 ${auc}`);
});

test('selectThreshold 在 FPR<=0.1 约束下取 TPR 最高的阈值 7', () => {
  const selected = selectThreshold(LIKERT, 0.1);
  assert.equal(selected.threshold, 7);
  assert.equal(selected.tp, 4);
  assert.equal(selected.fp, 1);
  assert.equal(selected.tn, 9);
  assert.equal(selected.fn, 1);
  assert.ok(near(selected.tpr, 0.8));
  assert.ok(near(selected.fpr, 0.1));
  assert.ok(near(selected.accuracy, 13 / 15));

  // 阈值 6 的 FPR 为 0.2，超出约束，不得被选。
  const atSix = confusionAtThreshold(LIKERT, 6);
  assert.ok(near(atSix.fpr, 0.2));

  // 约束收紧到 0 时只剩全阴性/全阳性两个端点，选择最高 TPR 的可行点。
  const strict = selectThreshold(LIKERT, 0);
  assert.ok(strict.fpr <= 0);
});

test('confusionAtThreshold 校验输入边界', () => {
  assert.throws(() => confusionAtThreshold(LIKERT, 11), RangeError);
  assert.throws(() => confusionAtThreshold(LIKERT, 1.5), RangeError);
  assert.throws(() => confusionAtThreshold([{ score: 11, positive: true }], 5), RangeError);
  assert.throws(() => confusionAtThreshold([{ score: 5, positive: 'yes' }], 5), TypeError);
  assert.deepEqual(confusionAtThreshold([], 5), {
    threshold: 5,
    tp: 0,
    fp: 0,
    tn: 0,
    fn: 0,
    tpr: null,
    fpr: null,
    precision: null,
    accuracy: null,
  });
  assert.throws(() => selectThreshold(LIKERT, 1.5), RangeError);
  assert.throws(() => rocCurve([]), TypeError);
  assert.throws(() => trapezoidAuc([]), TypeError);
});

// ---------- 纯逻辑：人工一致性 ----------

test('cohenKappa 与 binaryF1 复现独立推导值', () => {
  const pairs = HUMAN_PAIRS.map((p) => ({ a: p.model, b: p.human }));
  const kappa = cohenKappa(pairs);
  assert.equal(kappa.n, 8);
  assert.ok(near(kappa.observedAgreement, 0.625));
  assert.ok(near(kappa.expectedAgreement, 0.5));
  assert.ok(near(kappa.kappa, 0.25));

  const f1 = binaryF1(pairs);
  assert.equal(f1.tp, 3);
  assert.equal(f1.fp, 1);
  assert.equal(f1.fn, 2);
  assert.ok(near(f1.precision, 0.75));
  assert.ok(near(f1.recall, 0.6));
  assert.ok(near(f1.f1, 2 / 3));

  assert.throws(() => cohenKappa([{ a: 'yes', b: true }]), TypeError);
  assert.throws(() => binaryF1([{ a: true }]), TypeError);
});

// ---------- 服务层：直接归约（不经过事件） ----------

test('服务把记录归约为 report() 三段聚合，并拒绝非法输入', () => {
  const service = createScoringService();
  assert.deepEqual(service.recordTypes, {
    answer: 'plugin:evalfeedback-paperqa2/answer',
    likert: 'plugin:evalfeedback-paperqa2/likert',
    'human-pair': 'plugin:evalfeedback-paperqa2/human-pair',
  });
  assert.equal(service.report().answerStats, null);
  assert.equal(service.report().calibration, null);
  assert.equal(service.report().human, null);

  for (const a of ANSWERS) service.recordAnswer(a);
  const stats = service.report().answerStats;
  assert.equal(stats.total, 6);
  assert.ok(near(stats.accuracy, 0.5));
  assert.ok(near(stats.precision, 0.75));

  for (const l of LIKERT) assert.equal(service.recordLikert(l).ok, true);
  assert.deepEqual(service.recordLikert({ text: 'not a score', positive: true }), {
    ok: false,
    reason: 'unparsed-likert',
  });
  const cal = service.report().calibration;
  assert.equal(cal.n, 15);
  assert.ok(near(cal.auc, 0.9));
  assert.equal(cal.selected.threshold, 7);

  for (const p of HUMAN_PAIRS) assert.equal(service.recordHumanPair(p).ok, true);
  assert.deepEqual(service.recordHumanPair({ model: 'yes', human: true }), {
    ok: false,
    reason: 'non-boolean',
  });
  const human = service.report().human;
  assert.ok(near(human.kappa.kappa, 0.25));
  assert.ok(near(human.f1.f1, 2 / 3));

  const snap = service.snapshot();
  assert.equal(snap.records.length, 6);
  assert.equal(snap.likertSamples.length, 15);
  assert.equal(snap.humanPairs.length, 8);
  assert.equal(snap.rejected.length, 2);
});

test('真实 assistant/message 正文可被抽取为记录，且不改变 answerStats', () => {
  const service = createScoringService();
  const rec = service.recordAssistantMessage({ sessionId: 's1', text: 'Single Letter Answer: B' });
  assert.ok(rec);
  assert.equal(rec.extracted.status, 'ok');
  assert.equal(rec.extracted.letter, 'B');
  assert.equal(rec.source, 'assistant/message');
  assert.equal(rec.grade, undefined);
  assert.equal(service.report().answerStats, null);

  assert.equal(service.recordAssistantMessage({ sessionId: 's1', text: '   ' }), null);
  assert.equal(service.recordAssistantMessage({ sessionId: 's1', text: 'no option letters' }), null);
  assert.equal(service.snapshot().records.length, 1);
});

// ---------- 真实宿主运行时检查（宿主调用；node --test 下不执行） ----------

/**
 * 真实已安装 Profile 内的行为断言：不创建假 ctx，全部通过宿主 SDK 写入真实会话日志，
 * 再由插件在 ctx.on('session/event') 中归约。
 */
export async function runtimeCheck(ctx, hostAssert = assert, { role } = {}) {
  const a = hostAssert || assert;
  if (role !== undefined) a.equal(role, 'evaluationFeedback', '角色必须为 evaluationFeedback');
  a.ok(ctx && typeof ctx.on === 'function', '必须传入真实宿主 ctx');
  a.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 必须可用');

  const service = ctx.reflect.get(SERVICE);
  a.ok(service, `真实宿主必须注册评价服务 ctx.reflect.get('${SERVICE}')`);
  a.equal(typeof service.report, 'function', '服务必须暴露 report()');
  a.equal(typeof service.snapshot, 'function', '服务必须暴露 snapshot()');

  a.equal(typeof ctx.loader?.import, 'function', '宿主必须提供 ctx.loader.import');
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  a.equal(typeof sdk.appendPluginRecord, 'function', '宿主 SDK 必须提供 appendPluginRecord');
  a.equal(typeof sdk.pluginRecordOf, 'function', '宿主 SDK 必须提供 pluginRecordOf');

  const typeOf = (kind) => {
    const declared = service.recordTypes && service.recordTypes[kind];
    return typeof declared === 'string' && declared.length > 0 ? declared : `plugin:evalfeedback-paperqa2/${kind}`;
  };

  // 观察真实提交的会话事件（读日志用宿主事件流，不调用已弃用同步快照接口）。
  const observed = [];
  const off = ctx.on('session/event', (session, event) => {
    if (event && typeof event.type === 'string') observed.push(event);
  });
  a.equal(typeof off, 'function', "ctx.on('session/event') 必须返回可释放的 disposer");

  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  };

  try {
    const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
    a.ok(session && typeof session.id === 'string' && session.id.length > 0, '必须能创建真实会话');

    const base = service.report();
    a.ok(base.answerStats === null || base.answerStats.total === 0, '检查起点不应已有评分记录');
    a.equal(base.calibration, null);
    a.equal(base.human, null);

    for (const answer of ANSWERS) {
      sdk.appendPluginRecord(session, typeOf('answer'), {
        questionId: answer.questionId,
        output: answer.output,
        goldLetter: answer.goldLetter,
      });
    }
    await settle();

    const stats = service.report().answerStats;
    a.ok(stats, '插件必须把可重放记录归约为 answerStats');
    a.equal(stats.total, ANSWERS.length);
    a.equal(stats.correct, 3);
    a.equal(stats.incorrect, 1);
    a.equal(stats.unsure, 1);
    a.equal(stats.unscored, 1);
    a.ok(near(stats.accuracy, 0.5));
    a.ok(near(stats.precision, 0.75));

    const q3 = service.snapshot().records.find((r) => r && r.questionId === 'q3');
    a.ok(q3 && q3.extracted, '必须保留逐条抽取结果供审计');
    a.equal(q3.extracted.status, 'ambiguous');
    a.equal(q3.extracted.letter, null);

    // 输入边界：不可解析 Likert 与非布尔配对必须被拒绝且不污染样本。
    sdk.appendPluginRecord(session, typeOf('likert'), { claimId: 'c-bad', text: 'not a score', positive: true });
    sdk.appendPluginRecord(session, typeOf('human-pair'), { claimId: 'h-bad', model: 'yes', human: true });
    await settle();
    a.equal(service.report().calibration, null, '不可解析 Likert 不得进入校准样本');
    a.equal(service.report().human, null, '非布尔配对不得进入一致性样本');

    // 记录必须真实留在会话日志中：ignorable + plugin: 命名空间 + SDK 可读回。
    const recordEvents = observed.filter((ev) => typeof ev.type === 'string' && ev.type.startsWith('plugin:'));
    a.ok(recordEvents.length >= ANSWERS.length + 2, '评价记录必须真实提交到会话事件流');
    for (const ev of recordEvents) {
      a.equal(ev.ignorable, true, `扩展记录 ${ev.type} 必须由 SDK 标记 ignorable`);
      const record = sdk.pluginRecordOf(ev);
      a.ok(record && record.type === ev.type, `扩展记录 ${ev.type} 必须可按 SDK 契约读回`);
    }

    a.equal(typeof apply, 'function');
  } finally {
    off();
  }

  // 真实 Agent 回合（宿主传入 runTask 时才验证机制 1 的真实接入）。
  if (typeof ctx.runTask !== 'function') return;
  const before = service.snapshot().records.length;
  await ctx.runTask({
    prompt: '回答多选题：某基因在肝细胞中的定位是什么？A 细胞核；B 细胞质；C 线粒体；D 内质网。请以“Single Letter Answer: <字母>”的形式给出最终答案。',
    responses: ['Single Letter Answer: B'],
    async after(agent, { events }) {
      a.ok(Array.isArray(events), '真实回合必须产生会话事件');
      await settle();
      const recs = service.snapshot().records;
      a.ok(recs.length > before, '真实 assistant/message 必须产生新的评分记录');
      const lastOk = [...recs].reverse().find((r) => r.extracted && r.extracted.status === 'ok');
      a.ok(lastOk, '必须记录从模型输出抽取的单字母答案');
      a.equal(lastOk.extracted.letter, 'B');
    },
  });
}

export default plugin;