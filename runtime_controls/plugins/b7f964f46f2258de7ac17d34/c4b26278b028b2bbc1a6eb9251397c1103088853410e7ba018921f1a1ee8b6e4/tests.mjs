// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  softmax2,
  classifyFinding,
  scoreNegation,
  compareNegationStrategies,
  evaluateReasoning,
  refinePredictions,
  apply,
} from './index.mjs';

test('softmax2 normalizes and is order sensitive', () => {
  const a = softmax2(0.8, 0.2);
  assert.ok(Math.abs(a.positive + a.negative - 1) < 1e-9);
  assert.ok(a.positive > a.negative);
  const b = softmax2(0.2, 0.8);
  assert.ok(b.negative > b.positive);
});

test('softmax2 rejects non-finite input', () => {
  assert.throws(() => softmax2(NaN, 0.1), TypeError);
  assert.throws(() => softmax2('a', 0.1), TypeError);
});

test('classifyFinding applies psi threshold', () => {
  // sigmoid(0.8 - 0.4) = 0.5987 > psi 0.55 -> Positive
  const r = classifyFinding({ positiveDescription: 'enlarged heart', negativeDescription: 'normal heart', posSim: 0.8, negSim: 0.4, psi: 0.55 });
  assert.equal(r.label, 'Positive');
  assert.ok(r.positiveProbability > 0.55);
  assert.ok(Math.abs(r.positiveProbability + r.negativeProbability - 1) < 1e-9);

  // sigmoid(0.52 - 0.48) = 0.51: above 0.5 but below psi -> suppressed over-prediction
  const r2 = classifyFinding({ positiveDescription: 'enlarged heart', negativeDescription: 'normal heart', posSim: 0.52, negSim: 0.48, psi: 0.55 });
  assert.equal(r2.label, 'Negative');
  assert.ok(r2.positiveProbability > 0.5 && r2.positiveProbability < 0.55);
  assert.equal(r2.suppressedByThreshold, true);

  // clearly negative finding is not a suppressed over-prediction
  const r3 = classifyFinding({ positiveDescription: 'enlarged heart', negativeDescription: 'normal heart', posSim: 0.2, negSim: 0.9 });
  assert.equal(r3.label, 'Negative');
  assert.equal(r3.suppressedByThreshold, false);
});

test('classifyFinding rejects bad psi and empty descriptions', () => {
  assert.throws(() => classifyFinding({ positiveDescription: 'x', negativeDescription: 'y', posSim: 0.1, negSim: 0.2, psi: 2 }), RangeError);
  assert.throws(() => classifyFinding({ positiveDescription: '', negativeDescription: 'y', posSim: 0.1, negSim: 0.2 }), TypeError);
});

test('scoreNegation penalizes naive prefix', () => {
  const naive = scoreNegation('increased width of the heart shadow', 'no increased width of the heart shadow');
  const llm = scoreNegation('increased width of the heart shadow', 'the heart shadow has normal width');
  assert.equal(naive.naivePrefix, true);
  assert.equal(llm.naivePrefix, false);
  assert.ok(llm.score > naive.score);
});

test('scoreNegation rejects empty input', () => {
  assert.throws(() => scoreNegation('', 'x'), TypeError);
  assert.throws(() => scoreNegation('x', ''), TypeError);
});

test('compareNegationStrategies aggregates', () => {
  const r = compareNegationStrategies([
    { positiveDescription: 'increased width of the heart shadow', naiveNegative: 'no increased width of the heart shadow', llmNegative: 'the heart shadow has normal width' },
  ]);
  assert.equal(r.count, 1);
  assert.equal(r.llmBetter, true);
});

test('evaluateReasoning detects conclusion and citations', () => {
  const r = evaluateReasoning({
    disease: 'Cardiomegaly',
    reasoning: 'Finding #3 shows increased width. Therefore, my answer is: yes.',
    findings: [{ label: 'Positive', positiveDescription: 'increased width of the heart shadow' }],
  });
  assert.equal(r.hasConclusion, true);
  assert.ok(r.citedFindings >= 1);
  assert.ok(r.score > 0.5);
});

test('evaluateReasoning rejects missing disease', () => {
  assert.throws(() => evaluateReasoning({ reasoning: 'x' }), TypeError);
});

test('refinePredictions drops low-quality and dependency-unsupported positives', () => {
  const r = refinePredictions({
    predictions: [
      { disease: 'Cardiomegaly', prediction: 'yes', reasoning: 'short' },
      { disease: 'Enlarged Cardiomediastinum', prediction: 'yes', reasoning: 'Finding #1 shows increased width of the heart shadow. Therefore, my answer is: yes.' },
    ],
    dependencies: [{ from: 'Cardiomegaly', to: 'Enlarged Cardiomediastinum' }],
    minReasoningScore: 0.5,
  });
  const cm = r.final.find((f) => f.disease === 'Cardiomegaly');
  assert.equal(cm.prediction, 'no');
  const ec = r.final.find((f) => f.disease === 'Enlarged Cardiomediastinum');
  assert.equal(ec.prediction, 'no');
  assert.equal(r.noFinding, true);
});

test('refinePredictions keeps supported positive and reports No Finding only when all negative', () => {
  const r = refinePredictions({
    predictions: [
      { disease: 'Cardiomegaly', prediction: 'yes', reasoning: 'Finding #1 shows increased width of the heart shadow. Therefore, my answer is: yes.' },
    ],
    dependencies: [],
  });
  assert.equal(r.final[0].prediction, 'yes');
  assert.equal(r.noFinding, false);

  const r2 = refinePredictions({
    predictions: [
      { disease: 'Cardiomegaly', prediction: 'no', reasoning: 'Finding #1 shows a normal heart size. Therefore, my answer is: no.' },
      { disease: 'Enlarged Cardiomediastinum', prediction: 'yes', reasoning: 'Finding #2 shows increased width of the heart shadow. Therefore, my answer is: yes.' },
    ],
    dependencies: [{ from: 'Cardiomegaly', to: 'Enlarged Cardiomediastinum' }],
  });
  assert.equal(r2.final.find((f) => f.disease === 'Enlarged Cardiomediastinum').prediction, 'no');
  assert.equal(r2.noFinding, true);
});

test('apply registers service and records real session/event shapes', () => {
  const provided = {};
  const handlers = {};
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    on: (evt, fn) => { handlers[evt] = fn; },
  };
  const svc = apply(ctx, { psi: 0.6 });
  assert.equal(provided.magdaEval, svc);
  assert.equal(typeof handlers['session/event'], 'function');

  const call = (callId, name, args) =>
    handlers['session/event']({}, { type: 'tool/call', data: { turn: 0, step: 0, callId, name, arguments: args } });
  call('call-1', 'bash', '{"description":"magda probe one","command":"echo magda-probe-1"}');
  call('call-2', 'bash', '{"description":"magda probe one","command":"echo magda-probe-1"}');
  call('call-3', 'bash', '{"description":"magda probe two","command":"echo magda-probe-2"}');
  assert.equal(svc.summary().repeatedToolCalls, 1, '重复调用必须按 name+arguments 身份统计');

  handlers['session/event']({}, {
    type: 'tool/result',
    data: { turn: 0, step: 0, message: { role: 'tool', callId: 'call-4', content: [{ type: 'text', text: 'description is required' }], isError: true }, error: { name: 'ToolError', code: 'invalid-arguments' } },
  });
  handlers['session/event']({}, {
    type: 'tool/result',
    data: { turn: 0, step: 1, message: { role: 'tool', callId: 'call-1', content: [{ type: 'text', text: 'ok' }] } },
  });
  const s = svc.summary();
  assert.equal(s.events, 5);
  assert.equal(s.failures, 1, '只有 isError 的 tool/result 计入 failures');
  assert.equal(s.failuresByCategory['invalid-arguments'], 1);
  assert.equal(typeof s.failures, 'number');
});

test('service exposes negation feedback and accumulates findings/refinements', () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; } };
  const svc = apply(ctx);
  assert.equal(typeof svc.scoreNegation, 'function');
  assert.equal(typeof svc.compareNegationStrategies, 'function');
  const cmp = svc.compareNegationStrategies([
    { positiveDescription: 'increased width of the heart shadow', naiveNegative: 'no increased width of the heart shadow', llmNegative: 'the heart shadow has normal width' },
  ]);
  assert.equal(cmp.llmBetter, true);
  assert.ok(cmp.llmMeanScore > cmp.naiveMeanScore);

  const above = svc.recordFinding({
    positiveDescription: 'increased width of the heart shadow',
    negativeDescription: 'normal width of the heart shadow',
    posSim: 1.5,
    negSim: 0,
  });
  assert.equal(above.label, 'Positive');
  svc.refine({ predictions: [{ disease: 'Cardiomegaly', prediction: 'yes', reasoning: 'short' }] });
  const s = svc.summary();
  assert.equal(s.findings, 1);
  assert.equal(s.refinements, 1);
});

function service(ctx) {
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    const svc = ctx.reflect.get('magdaEval');
    if (svc) return svc;
  }
  return ctx && ctx.magdaEval;
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx required');
  const svc = service(ctx);
  assert.ok(svc && typeof svc === 'object', 'magdaEval service must be registered by the installed plugin');
  for (const method of ['recordEvent', 'recordFinding', 'recordPrediction', 'refine', 'summary']) {
    assert.equal(typeof svc[method], 'function', `magdaEval.${method} must exist`);
  }
  assert.equal(typeof svc.scoreNegation, 'function');
  assert.equal(typeof svc.compareNegationStrategies, 'function');
  assert.ok(svc.psi > 0.5 && svc.psi < 1, `psi must be a calibrated threshold above 0.5, got ${svc.psi}`);

  // 机制1：softmax + psi，被抑制的过预测单独记录
  const baseline = svc.summary();
  const finding = svc.recordFinding({ positiveDescription: 'enlarged heart', negativeDescription: 'normal heart', posSim: 0.52, negSim: 0.48 });
  assert.equal(finding.label, 'Negative');
  assert.equal(finding.suppressedByThreshold, true);
  const above = svc.recordFinding({ positiveDescription: 'enlarged heart', negativeDescription: 'normal heart', posSim: 1.5, negSim: 0 });
  assert.equal(above.label, 'Positive');
  assert.ok(above.positiveProbability > svc.psi);
  assert.ok(Math.abs(above.positiveProbability + above.negativeProbability - 1) < 1e-9);
  assert.equal(svc.summary().findings - baseline.findings, 2);

  // 机制2：否定描述质量反馈必须能从真实服务读取
  const cmp = svc.compareNegationStrategies([
    { positiveDescription: 'increased width of the heart shadow', naiveNegative: 'no increased width of the heart shadow', llmNegative: 'the heart shadow has normal width' },
  ]);
  assert.equal(cmp.count, 1);
  assert.ok(cmp.llmMeanScore > cmp.naiveMeanScore);
  assert.equal(cmp.llmBetter, true);

  // 机制3：推理质量 + 疾病依赖自精炼
  const refined = svc.refine({
    predictions: [
      { disease: 'Cardiomegaly', prediction: 'yes', reasoning: 'Finding #3 shows increased width of the heart shadow. Therefore, my answer is: yes.' },
      { disease: 'Pneumonia', prediction: 'yes', reasoning: 'short' },
    ],
    dependencies: [],
  });
  assert.equal(refined.final.find((f) => f.disease === 'Cardiomegaly').prediction, 'yes');
  assert.equal(refined.final.find((f) => f.disease === 'Pneumonia').prediction, 'no');
  const dep = svc.refine({
    predictions: [
      { disease: 'Cardiomegaly', prediction: 'no', reasoning: 'Finding #1 shows a normal heart size. Therefore, my answer is: no.' },
      { disease: 'Enlarged Cardiomediastinum', prediction: 'yes', reasoning: 'Finding #2 shows increased width of the heart shadow. Therefore, my answer is: yes.' },
    ],
    dependencies: [{ from: 'Cardiomegaly', to: 'Enlarged Cardiomediastinum' }],
  });
  assert.equal(dep.final.find((f) => f.disease === 'Enlarged Cardiomediastinum').prediction, 'no');
  assert.equal(dep.noFinding, true);
  assert.equal(svc.summary().refinements - baseline.refinements, 2);

  // 机制4：真实会话逐事件计数一次
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create required');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'real session must support append');
  const beforeEvents = svc.summary().events;
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('step/start', { turn: 0, step: 1 });
  session.append('step/end', { turn: 0, step: 1 });
  await new Promise((r) => setTimeout(r, 50));
  const observed = svc.summary().events - beforeEvents;
  assert.equal(observed, 5, `service must count each real session event once, observed ${observed}`);

  // 真实事件形状：tool/call 身份与 isError tool/result 失败分类
  const failuresBefore = svc.summary().failures;
  svc.recordEvent({ type: 'tool/call', data: { turn: 0, step: 0, callId: 'c1', name: 'bash', arguments: '{"command":"echo a"}' } });
  svc.recordEvent({ type: 'tool/call', data: { turn: 0, step: 0, callId: 'c2', name: 'bash', arguments: '{"command":"echo a"}' } });
  assert.equal(svc.summary().repeatedToolCalls, 1, '同一 name+arguments 的两次真实调用只应计 1 次重复');
  svc.recordEvent({
    type: 'tool/result',
    data: { turn: 0, step: 0, message: { role: 'tool', callId: 'c3', content: [{ type: 'text', text: 'invalid' }], isError: true } },
  });
  assert.equal(svc.summary().failures - failuresBefore, 1, 'isError 的 tool/result 必须计入 failures');
  const summaryKeys = ['events', 'repeatedToolCalls', 'failures', 'findings', 'positiveFindings', 'suppressedByThreshold'];
  for (const key of summaryKeys) assert.equal(typeof svc.summary()[key], 'number', `summary.${key} must be numeric`);
}