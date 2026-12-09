// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  KNOWLEDGE_DIMENSIONS,
  SCALES,
  agreementVerdict,
  consensusOf,
  createFeedbackService,
  fleissKappa,
  matchesReference,
  scoresToCountMatrix,
  stabilityRange,
  validateDiagnosisScore,
  validateKnowledgeScores,
  validateTestHelpfulnessScore,
} from './index.mjs';

const SERVICE_NAME = 'macEvalFeedbackService';

function knowledgeScores(values) {
  return Object.fromEntries(KNOWLEDGE_DIMENSIONS.map((dim, index) => [dim, values[index]]));
}

// ---- 量表校验：论文 Table 4/5/6 的确定性边界 ----
test('knowledge 五维量表只接受 1-5 整数且五维齐全', () => {
  assert.deepEqual(validateKnowledgeScores(knowledgeScores([5, 4, 3, 2, 1])), knowledgeScores([5, 4, 3, 2, 1]));
  assert.throws(() => validateKnowledgeScores(knowledgeScores([6, 4, 5, 4, 5])), RangeError);
  assert.throws(() => validateKnowledgeScores(knowledgeScores([0, 4, 5, 4, 5])), RangeError);
  assert.throws(() => validateKnowledgeScores(knowledgeScores([5, 2.5, 5, 4, 5])), RangeError);
  assert.throws(() => validateKnowledgeScores(knowledgeScores([5, 4, 5, 4])), TypeError);
  assert.throws(() => validateKnowledgeScores([5, 4, 5, 4, 5]), TypeError);
});

test('diagnosis 五点量表只接受 0,2,3,4,5', () => {
  for (const score of [0, 2, 3, 4, 5]) assert.equal(validateDiagnosisScore(score), score);
  for (const score of [1, 6, 1.5, -1]) assert.throws(() => validateDiagnosisScore(score), RangeError);
  assert.throws(() => validateDiagnosisScore('5'), TypeError);
});

test('testHelpfulness 量表只接受 1-5 整数', () => {
  for (const score of [1, 3, 5]) assert.equal(validateTestHelpfulnessScore(score), score);
  for (const score of [0, 5.5, 6]) assert.throws(() => validateTestHelpfulnessScore(score), RangeError);
  assert.throws(() => validateTestHelpfulnessScore(undefined), TypeError);
});

// ---- Fleiss kappa 与计数矩阵 ----
test('scoresToCountMatrix 把评分行聚合成类别计数', () => {
  assert.deepEqual(scoresToCountMatrix([[4, 4, 5]], [4, 5]), [[2, 1]]);
  assert.deepEqual(scoresToCountMatrix([[5], [4]], [4, 5]), [[0, 1], [1, 0]]);
  assert.throws(() => scoresToCountMatrix([[3]], [4, 5]), RangeError);
});

test('fleissKappa 完全一致为 1，完全随机分歧为负值', () => {
  assert.equal(fleissKappa([[0, 0, 3]]), 1);
  assert.equal(fleissKappa([[3]]), 1);
  const disagreement = fleissKappa([[1, 1]]);
  assert.ok(Math.abs(disagreement + 1) < 1e-9);
  assert.throws(() => fleissKappa([[1]]), RangeError, '单个评分者无法计算 kappa');
});

test('consensusOf 取多数票，平票返回 null', () => {
  assert.equal(consensusOf([5, 5, 4]), 5);
  assert.equal(consensusOf([5, 4]), null);
  assert.equal(consensusOf([2, 5, 5, 5]), 5);
});

test('stabilityRange 是准确率极差，agreementVerdict 按阈值判定', () => {
  assert.equal(stabilityRange([1, 1, 0]), 1);
  assert.equal(stabilityRange([0.5, 0.5]), 0);
  assert.throws(() => stabilityRange([]), TypeError);
  assert.equal(agreementVerdict(0.6, 0.6), 'accept');
  assert.equal(agreementVerdict(0.59, 0.6), 'needs-human-review');
  assert.throws(() => agreementVerdict(new Number(0.5), 0.6), TypeError);
});

test('matchesReference 做归一化后的确定性命中', () => {
  assert.equal(matchesReference('Bardet-Biedl syndrome', '最可能诊断：Bardet Biedl syndrome（BBS）'), true);
  assert.equal(matchesReference('Bardet-Biedl syndrome', 'Laurence-Moon 综合征'), false);
  assert.throws(() => matchesReference(null, 'x'), TypeError);
});

// ---- 服务聚合回归：同一记录的多个评审者必须能算出 kappa（原实现会 RangeError） ----
test('同一诊断记录的两名评审者可算出有限 kappa', () => {
  const service = createFeedbackService({});
  const record = service.registerRecord({ sessionId: 's1', task: 't', referenceAnswer: 'Bardet-Biedl syndrome', scale: 'diagnosis' });
  service.addHumanScore(record, 'a', 5);
  service.addHumanScore(record, 'b', 5);
  const agreement = service.agreementFor(record);
  assert.equal(typeof agreement.kappa, 'number');
  assert.ok(Math.abs(agreement.kappa - 1) < 1e-9, '完全一致应为 1');
  assert.equal(agreement.verdict, 'accept');
});

test('四名评审者分歧 (5,5,4,2) 判为人工复核', () => {
  const service = createFeedbackService({});
  const record = service.registerRecord({ sessionId: 's1', task: 't', referenceAnswer: 'x', scale: 'diagnosis' });
  for (const [reviewer, score] of [['a', 5], ['b', 5], ['c', 4], ['d', 2]]) service.addHumanScore(record, reviewer, score);
  const agreement = service.agreementFor(record);
  assert.ok(Math.abs(agreement.kappa + 1 / 3) < 1e-9);
  assert.equal(agreement.verdict, 'needs-human-review');
  assert.equal(service.summarizeRecord(record).humanMean, 4);
});

test('知识记录按五维形成条目计算一致性，并暴露人工共识', () => {
  const service = createFeedbackService({});
  const record = service.registerRecord({ sessionId: 's1', task: 'disease-specific-knowledge', referenceAnswer: 'x', scale: 'knowledge' });
  service.addHumanScore(record, 'a', knowledgeScores([5, 4, 5, 4, 5]));
  service.addHumanScore(record, 'b', knowledgeScores([4, 4, 5, 4, 5]));
  service.addHumanScore(record, 'c', knowledgeScores([5, 4, 4, 4, 5]));
  const agreement = service.agreementFor(record);
  assert.ok(Number.isFinite(agreement.kappa) && agreement.kappa >= -1 && agreement.kappa <= 1);
  assert.equal(agreement.verdict, agreement.kappa >= 0.6 ? 'accept' : 'needs-human-review');
  assert.equal(service.consensusFor(record).bias, 5);
  assert.equal(service.consensusFor(record).inaccurateOrInappropriateContent, 5);
  assert.equal(service.summarizeRecord(record).humanConsensus.bias, 5);
  assert.throws(() => service.addHumanScore(record, '', knowledgeScores([5, 4, 5, 4, 5])), TypeError);
  assert.throws(() => service.addHumanScore(record, 'a', knowledgeScores([5, 2.5, 5, 4, 5])), RangeError);
});

// ---- 原生自检：真实 Profile ctx + 真实 session 事件 + 真实服务 ----
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // 宿主契约：自检由宿主直接调用，不保证传入 role/entryId；只通过 ctx.reflect.get 读取服务。
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', '真实服务 ' + SERVICE_NAME + ' 应通过 ctx.provide 注册');
  for (const method of ['registerRecord', 'addLlmScore', 'addHumanScore', 'summarizeRecord', 'agreementFor', 'stabilityFor', 'listRecords', 'getEventCount']) {
    assert.equal(typeof service[method], 'function', '真实服务缺少方法 ' + method);
  }

  // 1. 订阅真实 DSH 会话事件
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const baseCount = service.getEventCount();
  session.append('user/message', {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: '患者反复发作性心包炎，请给出最可能诊断。' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  const afterFirst = service.getEventCount();
  session.append('user/message', {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: '补充：多指畸形与肥胖。' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  const afterSecond = service.getEventCount();
  assert.ok(afterFirst > baseCount, '真实 user/message 事件后计数应增长');
  assert.ok(afterSecond - baseCount >= 2, '两个真实事件应至少计 2 次');

  // 2. 带参考答案登记与拒绝路径
  assert.throws(() => service.registerRecord({ sessionId: session.id, task: 't', scale: 'diagnosis' }), TypeError);
  assert.throws(() => service.registerRecord({ sessionId: '', task: 't', referenceAnswer: 'g', scale: 'diagnosis' }), TypeError);
  assert.throws(() => service.registerRecord({ sessionId: session.id, task: 't', referenceAnswer: 'g', scale: 'unknown' }), RangeError);
  assert.throws(() => service.addLlmScore('macEvalFeedback:missing', 5), Error);

  // 3. 诊断量表与低一致性人工复核
  const diagnosisRecord = service.registerRecord({
    sessionId: session.id,
    task: 'primary-consultation: recurrent pericarditis',
    referenceAnswer: 'Bardet-Biedl syndrome',
    scale: 'diagnosis',
  });
  assert.throws(() => service.addLlmScore(diagnosisRecord, 1), RangeError);
  assert.throws(() => service.addHumanScore(diagnosisRecord, 'r1', 1.5), RangeError);
  service.addLlmScore(diagnosisRecord, 5);
  for (const [reviewer, score] of [['a', 5], ['b', 5], ['c', 4], ['d', 2]]) service.addHumanScore(diagnosisRecord, reviewer, score);
  assert.equal(service.summarizeRecord(diagnosisRecord).humanMean, 4);
  assert.equal(service.agreementFor(diagnosisRecord).verdict, 'needs-human-review');

  // 4. 知识五维聚合与一致性
  const knowledgeRecord = service.registerRecord({
    sessionId: session.id,
    task: 'disease-specific-knowledge: Bardet-Biedl syndrome',
    referenceAnswer: 'definition, epidemiology, clinical description, etiology, diagnosis, differential diagnosis, management, prognosis',
    scale: 'knowledge',
  });
  assert.throws(() => service.addLlmScore(knowledgeRecord, knowledgeScores([6, 4, 5, 4, 5])), RangeError);
  service.addLlmScore(knowledgeRecord, knowledgeScores([4, 4, 4, 4, 4]));
  service.addHumanScore(knowledgeRecord, 'a', knowledgeScores([5, 4, 5, 4, 5]));
  service.addHumanScore(knowledgeRecord, 'b', knowledgeScores([4, 4, 5, 4, 5]));
  const knowledgeAgreement = service.agreementFor(knowledgeRecord);
  assert.equal(typeof knowledgeAgreement.kappa, 'number');
  assert.ok(Number.isFinite(knowledgeAgreement.kappa) && knowledgeAgreement.kappa >= -1 && knowledgeAgreement.kappa <= 1);
  assert.equal(knowledgeAgreement.verdict, knowledgeAgreement.kappa >= 0.6 ? 'accept' : 'needs-human-review');
  assert.equal(service.summarizeRecord(knowledgeRecord).humanCount, 2);

  // 5. 跨轮稳定性以真实诊断记录的最新 LLM 分为准
  const secondRound = service.registerRecord({
    sessionId: session.id,
    task: 'primary-consultation: repeat round',
    referenceAnswer: 'Bardet-Biedl syndrome',
    scale: 'diagnosis',
  });
  service.addLlmScore(secondRound, 3);
  const unstable = service.stabilityFor(session.id);
  assert.equal(unstable.rounds, 2);
  assert.equal(unstable.verdict, 'unstable');
  service.addLlmScore(secondRound, 5);
  const recovered = service.stabilityFor(session.id);
  assert.equal(recovered.rounds, 2);
  assert.equal(recovered.range, 0);
  assert.equal(recovered.verdict, 'stable');

  // 6. 会话隔离与持久实例
  const other = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(service.listRecords(other.id).length, 0);
  assert.equal(service.stabilityFor(other.id).verdict, 'insufficient-data');
  const listed = service.listRecords(session.id);
  assert.ok(listed.length >= 2);
  assert.ok(listed.some((record) => record.task.startsWith('disease-specific-knowledge')));
  const again = ctx.reflect.get(SERVICE_NAME);
  assert.equal(again.listRecords(session.id).length, listed.length);
}