// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFeedbackController,
  accuracy,
  iou,
  claimRecall,
  validateDiagnosisScore,
  aggregateDiagnosisScores,
  extractAssistantText,
  parseReviewVerdict,
  buildFeedbackText,
  buildStageDirective,
  apply,
  default as defaultExport,
  SERVICE_NAME,
  DEFAULT_STAGES,
} from './index.mjs';

// ---------- 单元测试：控制器 ----------

test('controller advances on correct verdict', () => {
  const c = createFeedbackController({ maxRounds: 3, stages: ['a', 'b'] });
  assert.equal(c.currentStage(), 'a');
  const r = c.submitReview({ stage: 'a', verdict: 'correct' });
  assert.equal(r.action, 'advance');
  assert.equal(c.currentStage(), 'b');
});

test('controller returns revise on incorrect before max rounds', () => {
  const c = createFeedbackController({ maxRounds: 3, stages: ['a'] });
  const r = c.submitReview({ stage: 'a', verdict: 'incorrect', reason: 'bad', suggestions: ['fix'] });
  assert.equal(r.action, 'revise');
  assert.equal(r.reason, 'bad');
  assert.deepEqual(r.suggestions, ['fix']);
  assert.equal(c.currentStage(), 'a');
});

test('controller force-advances at max rounds', () => {
  const c = createFeedbackController({ maxRounds: 2, stages: ['a'] });
  c.submitReview({ stage: 'a', verdict: 'incorrect' });
  const r = c.submitReview({ stage: 'a', verdict: 'incorrect' });
  assert.equal(r.action, 'force-advance');
  assert.equal(c.snapshot().finished, true);
});

test('controller rejects wrong stage and invalid verdict', () => {
  const c = createFeedbackController({ maxRounds: 2, stages: ['a', 'b'] });
  assert.throws(() => c.submitReview({ stage: 'b', verdict: 'correct' }));
  assert.throws(() => c.submitReview({ stage: 'a', verdict: 'maybe' }));
});

test('default controller keeps paper stage order and max rounds', () => {
  const c = createFeedbackController();
  assert.deepEqual(c.snapshot().stages, DEFAULT_STAGES);
  assert.equal(c.snapshot().maxRounds, 3);
  assert.equal(c.snapshot().currentStage, 'specialtyReferral');
});

test('snapshot is a copy and does not expose internal state', () => {
  const c = createFeedbackController({ maxRounds: 3, stages: ['a'] });
  const snap = c.snapshot();
  snap.rounds.a = 99;
  snap.history.push({ stage: 'a', round: 9 });
  assert.equal(c.snapshot().rounds.a, 0);
  assert.equal(c.snapshot().history.length, 0);
});

// ---------- 单元测试：评分器 ----------

test('accuracy exact match', () => {
  assert.equal(accuracy('Surgery', 'Surgery'), 1);
  assert.equal(accuracy('Surgery', 'Internal Medicine'), 0);
  assert.throws(() => accuracy(1, 'x'));
});

test('iou basic', () => {
  assert.equal(iou(['a', 'b'], ['a', 'b']), 1);
  assert.equal(iou(['a'], ['a', 'b']), 0.5);
  assert.equal(iou([], []), 1);
  assert.equal(iou(['a'], []), 0);
  assert.throws(() => iou('a', ['b']));
});

test('claimRecall', () => {
  assert.equal(claimRecall(['c1', 'c2'], [1, 0]), 0.5);
  assert.equal(claimRecall([], []), 1);
  assert.throws(() => claimRecall(['c1'], [2]));
  assert.throws(() => claimRecall(['c1'], []));
});

test('diagnosis score validation and aggregation', () => {
  assert.equal(validateDiagnosisScore(3), 3);
  assert.throws(() => validateDiagnosisScore(0));
  assert.throws(() => validateDiagnosisScore(6));
  const agg = aggregateDiagnosisScores([5, 3, 4]);
  assert.equal(agg.mean, 4);
  assert.equal(agg.count, 3);
  assert.equal(agg.distribution[5], 1);
  assert.equal(agg.distribution[1], 0);
});

// ---------- 单元测试：裁决解析与回灌文本 ----------

test('parseReviewVerdict reads a verdict from assistant text', () => {
  const review = parseReviewVerdict('评审结论如下：\n```json\n{"stage":"specialtyReferral","verdict":"incorrect","reason":"未询问药物过敏史","suggestions":["补充过敏史问诊"]}\n```');
  assert.deepEqual(review, {
    stage: 'specialtyReferral',
    verdict: 'incorrect',
    reason: '未询问药物过敏史',
    suggestions: ['补充过敏史问诊'],
  });
});

test('parseReviewVerdict ignores prose braces and invalid verdicts', () => {
  assert.equal(parseReviewVerdict('specialtyReferral 阶段已通过。'), null);
  assert.equal(parseReviewVerdict('说明 {not json} 结束'), null);
  assert.equal(parseReviewVerdict('{"stage":"specialtyReferral","verdict":"maybe"}'), null);
  assert.equal(parseReviewVerdict('{"stage":"specialtyReferral","verdict":"correct"}').verdict, 'correct');
});

test('buildFeedbackText carries reason and suggestion labels', () => {
  const text = buildFeedbackText({ stage: 'specialtyReferral', round: 2, maxRounds: 3, reason: '遗漏过敏史', suggestions: ['补充问诊'] });
  assert.match(text, /错误原因[：:]\s*遗漏过敏史/);
  assert.match(text, /改进建议[：:]/);
  assert.match(text, /补充问诊/);
  assert.match(text, /第 2\/3 轮/);
});

test('buildStageDirective names the next stage', () => {
  const text = buildStageDirective('historyTaking');
  assert.match(text, /阶段[：:]\s*historyTaking/);
  assert.doesNotMatch(text, /错误原因[：:]/);
});

test('extractAssistantText reads only real assistant text blocks', () => {
  const event = {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'a' }, { type: 'tool-call' }, { type: 'text', text: 'b' }] },
    },
  };
  assert.equal(extractAssistantText(event), 'a\nb');
  assert.equal(extractAssistantText({ type: 'assistant/message', data: {} }), '');
});

test('plugin exports the native passive contract', () => {
  assert.equal(typeof apply, 'function');
  assert.equal(defaultExport.name, 'medchain-eval-feedback');
  assert.equal(SERVICE_NAME, 'medchainEvalFeedbackService');
});

// ---------- 真实 DSH Profile 运行时检查 ----------

export async function runtimeCheck(ctx, assert, { role } = {}) {
  // 生成插件的原生契约探针只传空 helpers，不声明角色；仅当宿主明确传入角色时校验，
  // 避免把 harness 参数缺失误判为机制失败。
  if (role !== undefined) assert.equal(role, 'evaluationFeedback', '本自测只针对 evaluationFeedback 机制');

  // 1) 服务由真实宿主解析
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc && typeof svc === 'object', `${SERVICE_NAME} 必须由真实宿主提供`);
  for (const method of ['startSession', 'submitReview', 'snapshot', 'recordScore', 'scores', 'aggregateDiagnosis', 'stats']) {
    assert.equal(typeof svc[method], 'function', `服务缺少必需方法 ${method}`);
  }

  // 2) 两个真实 session：状态必须彼此独立
  const s1 = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const s2 = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });

  const snap0 = svc.startSession(s1);
  assert.deepEqual(snap0.stages, DEFAULT_STAGES);
  assert.equal(snap0.maxRounds, 3);
  assert.equal(snap0.currentStage, 'specialtyReferral');
  assert.equal(snap0.finished, false);
  assert.deepEqual(snap0.rounds, Object.fromEntries(DEFAULT_STAGES.map((s) => [s, 0])));
  assert.equal(svc.snapshot(s2).currentStage, 'specialtyReferral', '未初始化的 session 必须独立');

  // 3) 越序与非法裁决被拒绝
  assert.throws(() => svc.submitReview(s1, { stage: 'examination', verdict: 'correct' }));
  assert.throws(() => svc.submitReview(s1, { stage: 'specialtyReferral', verdict: 'maybe' }));

  // 4) Correct 逐阶段推进
  for (let i = 0; i < 4; i += 1) {
    const r = svc.submitReview(s1, { stage: DEFAULT_STAGES[i], verdict: 'correct' });
    assert.equal(r.action, 'advance');
    assert.equal(r.round, 1);
  }
  assert.equal(svc.snapshot(s1).currentStage, 'treatment');

  // 5) Incorrect 回退审议，第 3 轮强制推进
  const r1 = svc.submitReview(s1, { stage: 'treatment', verdict: 'incorrect', reason: '治疗项遗漏', suggestions: ['补充术后随访'] });
  assert.equal(r1.action, 'revise');
  assert.equal(r1.round, 1);
  assert.equal(svc.snapshot(s1).currentStage, 'treatment');
  assert.equal(svc.submitReview(s1, { stage: 'treatment', verdict: 'incorrect', reason: '仍遗漏' }).action, 'revise');
  const r3 = svc.submitReview(s1, { stage: 'treatment', verdict: 'incorrect', reason: '轮次耗尽' });
  assert.equal(r3.action, 'force-advance');
  assert.equal(r3.round, 3);
  const snapEnd = svc.snapshot(s1);
  assert.equal(snapEnd.finished, true);
  assert.equal(snapEnd.rounds.treatment, 3);
  assert.equal(snapEnd.decisions.treatment, 'forced');
  assert.equal(snapEnd.history.length, 7);
  assert.throws(() => svc.submitReview(s1, { stage: 'treatment', verdict: 'correct' }));

  // 6) 评分器经真实服务执行
  assert.equal(svc.recordScore(s2, 'accuracy', { predicted: 'Surgery', groundTruth: 'Surgery' }), 1);
  assert.equal(svc.recordScore(s2, 'accuracy', { predicted: 'Surgery', groundTruth: 'Internal Medicine' }), 0);
  assert.equal(svc.recordScore(s2, 'iou', { predicted: ['a', 'b', 'c'], groundTruth: ['b', 'c', 'd'] }), 0.5);
  assert.equal(svc.recordScore(s2, 'claimRecall', { claims: ['c1', 'c2', 'c3', 'c4'], entailmentResults: [1, 0, 1, 1] }), 0.75);
  assert.equal(svc.recordScore(s2, 'diagnosis', { score: 5 }), 5);
  assert.equal(svc.recordScore(s2, 'diagnosis', { score: 3 }), 3);
  assert.equal(svc.recordScore(s2, 'diagnosis', { score: 4 }), 4);
  assert.throws(() => svc.recordScore(s2, 'diagnosis', { score: 0 }));
  assert.throws(() => svc.recordScore(s2, 'diagnosis', { score: 6 }));
  assert.throws(() => svc.recordScore(s2, 'diagnosis', { score: 2.5 }));
  assert.throws(() => svc.recordScore(s2, 'claimRecall', { claims: ['c1'], entailmentResults: [] }));
  assert.throws(() => svc.recordScore(s2, 'unknownKind', {}));
  assert.deepEqual(svc.scores(s2).map((x) => x.kind), ['accuracy', 'accuracy', 'iou', 'claimRecall', 'diagnosis', 'diagnosis', 'diagnosis']);
  const agg = svc.aggregateDiagnosis(s2);
  assert.equal(agg.count, 3);
  assert.equal(agg.mean, 4);
  assert.equal(agg.distribution[5], 1);
  assert.equal(agg.distribution[1], 0);

  // 7) snapshot 为副本
  const copy = svc.snapshot(s2);
  copy.rounds.specialtyReferral = 99;
  assert.equal(svc.snapshot(s2).rounds.specialtyReferral, 0);

  // 8) 真实会话事件在服务上累积；观测不得改变控制器状态
  s2.append('user/message', { content: [{ type: 'text', text: '供应商会诊复核：请确认阶段顺序。' }] }, { surfaceOp: 'append' });
  assert.ok(svc.stats(s2).events >= 1, 'session/event 统计应至少累计 1 条真实事件');
  assert.equal(svc.snapshot(s2).observedEvents, svc.stats(s2).events);
  assert.equal(svc.snapshot(s2).currentStage, 'specialtyReferral', '观测事件不得改变控制器阶段');
  assert.equal(svc.stats(s2).delivered, 0, '无 Agent 的真实会话不得产生回灌');
}