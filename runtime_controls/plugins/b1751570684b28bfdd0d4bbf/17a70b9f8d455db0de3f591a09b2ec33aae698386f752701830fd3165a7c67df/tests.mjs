// LOCKED: false
// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  apply,
  classifyVerdict,
  classifyVerdicts,
  computeMetrics,
  makeRng,
  stratifiedBootstrap,
  summarizeAblation,
  compareBaselines,
} from './index.mjs';

// ---------- classifyVerdict ----------
test('classifyVerdict: explicit denial is negative', () => {
  assert.equal(classifyVerdict('no evidence of AD risk'), 'negative');
  assert.equal(classifyVerdict('There is no evidence of Alzheimer\'s disease.'), 'negative');
  assert.equal(classifyVerdict('No signs of AD are present.'), 'negative');
});

test('classifyVerdict: unrelated symptoms are negative', () => {
  assert.equal(classifyVerdict('Symptoms are not related to AD.'), 'negative');
  assert.equal(classifyVerdict('The findings are not indicative of Alzheimer\'s disease.'), 'negative');
  assert.equal(classifyVerdict('This patient does not have AD.'), 'negative');
  assert.equal(classifyVerdict('It is unlikely to be AD.'), 'negative');
});

test('classifyVerdict: uncertain / follow-up remains positive', () => {
  assert.equal(classifyVerdict('uncertain, recommend follow-up'), 'positive');
  assert.equal(classifyVerdict('No further testing is needed at this time.'), 'positive');
  assert.equal(classifyVerdict('No.'), 'positive');
  assert.equal(classifyVerdict(''), 'positive');
});

test('classifyVerdict: invalid input throws', () => {
  assert.throws(() => classifyVerdict(null), TypeError);
  assert.throws(() => classifyVerdict(42), TypeError);
});

test('classifyVerdicts: batch counts', () => {
  const r = classifyVerdicts(['no evidence of AD', 'uncertain', '']);
  assert.equal(r.positive, 2);
  assert.equal(r.negative, 1);
  assert.deepEqual(r.labels, ['negative', 'positive', 'positive']);
});

// ---------- computeMetrics ----------
test('computeMetrics: confusion matrix and derived metrics', () => {
  const truth = ['positive', 'positive', 'positive', 'negative', 'negative', 'negative'];
  const pred = ['positive', 'positive', 'negative', 'negative', 'negative', 'positive'];
  const m = computeMetrics(truth, pred);
  assert.equal(m.tp, 2);
  assert.equal(m.fn, 1);
  assert.equal(m.tn, 2);
  assert.equal(m.fp, 1);
  assert.equal(m.n, 6);
  assert.ok(Math.abs(m.accuracy - 4 / 6) < 1e-12);
  assert.ok(Math.abs(m.precision - 2 / 3) < 1e-12);
  assert.ok(Math.abs(m.recall - 2 / 3) < 1e-12);
  assert.ok(Math.abs(m.f1 - 2 / 3) < 1e-12);
});

test('computeMetrics: length mismatch and empty input throw', () => {
  assert.throws(() => computeMetrics(['positive'], []), RangeError);
  assert.throws(() => computeMetrics([], []), RangeError);
});

test('computeMetrics: invalid label throws', () => {
  assert.throws(() => computeMetrics(['positive'], ['maybe']), TypeError);
});

// ---------- stratifiedBootstrap ----------
test('stratifiedBootstrap: perfect predictions collapse CI to 1', () => {
  const truth = ['positive', ...Array(11).fill('negative')];
  const ci = stratifiedBootstrap(truth, truth, { iterations: 300, seed: 1 });
  assert.deepEqual(ci.accuracy, [1, 1]);
  assert.deepEqual(ci.precision, [1, 1]);
});

test('stratifiedBootstrap: deterministic with same seed', () => {
  const truth = ['positive', 'negative', 'positive', 'negative', 'positive'];
  const pred = ['positive', 'positive', 'negative', 'negative', 'positive'];
  const a = stratifiedBootstrap(truth, pred, { iterations: 100, seed: 99 });
  const b = stratifiedBootstrap(truth, pred, { iterations: 100, seed: 99 });
  assert.deepEqual(a, b);
});

test('stratifiedBootstrap: CI brackets point estimate', () => {
  const truth = ['positive', 'positive', 'negative', 'negative', 'positive', 'negative'];
  const pred = ['positive', 'negative', 'positive', 'negative', 'positive', 'negative'];
  const point = computeMetrics(truth, pred);
  const ci = stratifiedBootstrap(truth, pred, { iterations: 500, seed: 3 });
  assert.ok(ci.accuracy[0] <= point.accuracy + 1e-9);
  assert.ok(ci.accuracy[1] >= point.accuracy - 1e-9);
});

test('stratifiedBootstrap: invalid iterations throws', () => {
  assert.throws(() => stratifiedBootstrap(['positive'], ['positive'], { iterations: 0 }), RangeError);
});

test('makeRng: deterministic and in [0,1)', () => {
  const a = makeRng(7);
  const b = makeRng(7);
  for (let i = 0; i < 20; i += 1) {
    const x = a();
    assert.equal(x, b());
    assert.ok(x >= 0 && x < 1);
  }
});

// ---------- summarizeAblation ----------
test('summarizeAblation: deltas relative to full', () => {
  const r = summarizeAblation([
    { name: 'full', accuracy: 0.53 },
    { name: 'no-neurologist', accuracy: 0.5 },
  ]);
  assert.equal(r[0].delta, 0);
  assert.ok(Math.abs(r[1].delta - -0.03) < 1e-9);
});

test('summarizeAblation: empty throws', () => {
  assert.throws(() => summarizeAblation([]), TypeError);
});

// ---------- compareBaselines ----------
test('compareBaselines: groups by llmCalls and picks best', () => {
  const r = compareBaselines([
    { name: 'zero-shot', llmCalls: 1, accuracy: 0.26 },
    { name: 'cot', llmCalls: 1, accuracy: 0.35 },
    { name: 'care-ad', llmCalls: 6, accuracy: 0.53 },
  ]);
  assert.equal(r.length, 2);
  assert.equal(r[0].llmCalls, 1);
  assert.equal(r[0].best, 'cot');
  assert.equal(r[1].best, 'care-ad');
});

test('compareBaselines: invalid entry throws', () => {
  assert.throws(() => compareBaselines([{ name: 'x' }]), TypeError);
});

// ---------- apply (unit test with a stub ctx, NOT the runtime check) ----------
function stubCtx() {
  const provided = {};
  const handlers = [];
  return {
    provided,
    handlers,
    provide(key, value) { provided[key] = value; },
    on(evt, fn) { handlers.push({ evt, fn }); },
  };
}

function assistantEvent(sessionId, turn, step, text, id = `m-${turn}-${step}`) {
  return {
    type: 'assistant/message',
    data: {
      turn,
      step,
      message: {
        id,
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'stub', model: 'stub' },
      },
      stream: [],
    },
  };
}

test('apply: provides service and records verdicts', () => {
  const ctx = stubCtx();
  const svc = apply(ctx, { iterations: 50, seed: 1 });
  assert.ok(ctx.provided.careAdEvalFeedback);
  svc.recordVerdict({ caseId: 'c1', text: 'no evidence of AD risk', truth: 'negative' });
  svc.recordVerdict({ caseId: 'c2', text: 'uncertain', truth: 'positive' });
  const ev = svc.evaluate();
  assert.equal(ev.n, 2);
  assert.equal(ev.metrics.accuracy, 1);
  assert.equal(ctx.handlers.length, 1);
  assert.equal(ctx.handlers[0].evt, 'session/event');
});

test('apply: observes real assistant/message text once, ignores step payload fields', () => {
  const ctx = stubCtx();
  const svc = apply(ctx, { iterations: 50, seed: 1 });
  const handler = ctx.handlers[0].fn;
  const session = { id: 'stub-session' };

  handler(session, assistantEvent('stub-session', 0, 0, 'There is no evidence of Alzheimer\'s disease.'));
  assert.equal(svc.getRecords().length, 1);
  assert.equal(svc.getRecords()[0].label, 'negative');
  assert.equal(svc.getRecords()[0].truth, null);

  // 同一条真实消息重复投递 -> 只记录一次
  handler(session, assistantEvent('stub-session', 0, 0, 'There is no evidence of Alzheimer\'s disease.'));
  assert.equal(svc.getRecords().length, 1);

  // 旧实现依赖的 step/end 自定义字段不再被观察
  handler(session, {
    type: 'step/end',
    data: { turn: 0, step: 0, caseId: 'x', verdictText: 'no evidence of AD', truth: 'negative' },
  });
  assert.equal(svc.getRecords().length, 1);

  // 非文本消息不构成判定观测
  handler(session, {
    type: 'assistant/message',
    data: { turn: 0, step: 1, message: { id: 'm2', role: 'assistant', content: [] }, stream: [] },
  });
  assert.equal(svc.getRecords().length, 1);
});

test('apply: evaluate with no labeled records throws', () => {
  const ctx = stubCtx();
  const svc = apply(ctx, {});
  assert.throws(() => svc.evaluate(), RangeError);
});

// ---------- runtimeCheck (real DSH host context) ----------
// 与论文评测一致的 6 条真实判定文本（含 1 个漏判与 1 个误判的边界）
const RUNTIME_SEEDS = [
  ['Yes, consistent with early-stage AD.', 'positive'],
  ['There is no evidence of Alzheimer\'s disease.', 'positive'],
  ['There is no evidence of AD risk in this patient.', 'negative'],
  ['Symptoms are not related to Alzheimer\'s disease.', 'negative'],
  ['Uncertain; recommend further cognitive evaluation.', 'positive'],
  ['Cannot determine; suggest follow-up testing.', 'negative'],
];

async function waitFor(fn, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return fn();
}

export async function runtimeCheck(ctx, assert) {
  // 1. 服务已注册在真实 ctx facade 上
  const svc = ctx.careAdEvalFeedback ?? ctx.reflect.get('careAdEvalFeedback');
  assert.ok(svc, 'careAdEvalFeedback service must be provided');
  assert.equal(typeof svc.recordVerdict, 'function');
  assert.equal(typeof svc.evaluate, 'function');

  // 2. 纯逻辑在真实宿主中可用（含论文规则的后处理边界）
  assert.equal(svc.classifyVerdict('no evidence of AD risk'), 'negative');
  assert.equal(svc.classifyVerdict('There is no evidence of Alzheimer\'s disease.'), 'negative');
  assert.equal(svc.classifyVerdict('uncertain, recommend follow-up'), 'positive');
  assert.equal(svc.classifyVerdict(''), 'positive');

  // 3. 拒绝路径：非法输入
  let threw = false;
  try {
    svc.recordVerdict({ caseId: '', text: 'x' });
  } catch (e) {
    threw = e instanceof TypeError;
  }
  assert.ok(threw, 'empty caseId must be rejected');

  // 4. 带真值的记录可计分
  for (const [text, truth] of RUNTIME_SEEDS) {
    svc.recordVerdict({ caseId: `seed-${text.slice(0, 12)}`, text, truth });
  }
  const ev = svc.evaluate();
  assert.equal(ev.n, 6);
  assert.equal(ev.metrics.accuracy, 4 / 6, '4/6 seeded verdicts match the paper labeling');
  assert.ok(ev.ci.accuracy[0] <= 4 / 6 && ev.ci.accuracy[1] >= 4 / 6);

  // 5. 真实会话：仅 step 事件不应产生判定记录
  const bare = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(bare && typeof bare.id === 'string', 'session must be live');
  bare.append('step/start', { turn: 0, step: 0 });
  bare.append('step/end', { turn: 0, step: 0 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(svc.getRecords().length, 6, 'bare step events must not be recorded');

  // 6. 真实 assistant/message 事件必须被观察一次，且不改变带标签的计分集合
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string', 'session must be live');
  session.append('step/start', { turn: 0, step: 0 });
  session.append('assistant/message', {
    turn: 0,
    step: 0,
    message: {
      id: 'runtime-assistant-1',
      role: 'assistant',
      content: [{ type: 'text', text: 'There is no evidence of Alzheimer\'s disease.' }],
      source: { kind: 'model', provider: 'runtime-check', model: 'runtime-check' },
    },
    stream: [],
  }, { surfaceOp: 'append' });
  const observedOk = await waitFor(() => svc.getRecords().length === 7);
  assert.ok(observedOk, 'real assistant/message must be observed and recorded');
  const observed = svc.getRecords()[6];
  assert.equal(observed.truth, null);
  assert.equal(observed.label, 'negative');
  assert.match(observed.caseId, /^careAdEvalFeedback:assistant:/);
  assert.equal(svc.evaluate().n, 6, 'unlabeled observations must not enter evaluate()');

  // 7. 同一条真实助手消息的重复投递只记录一次
  session.append('assistant/message', {
    turn: 0,
    step: 0,
    message: {
      id: 'runtime-assistant-1b',
      role: 'assistant',
      content: [{ type: 'text', text: 'There is no evidence of Alzheimer\'s disease.' }],
      source: { kind: 'model', provider: 'runtime-check', model: 'runtime-check' },
    },
    stream: [],
  }, { surfaceOp: 'append' });
  session.append('step/end', { turn: 0, step: 0 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(svc.getRecords().length, 7, 'duplicate observation must be deduped');

  // 8. 下一条不同消息仍会被观察
  session.append('step/start', { turn: 1, step: 0 });
  session.append('assistant/message', {
    turn: 1,
    step: 0,
    message: {
      id: 'runtime-assistant-2',
      role: 'assistant',
      content: [{ type: 'text', text: 'Uncertain; recommend further cognitive evaluation.' }],
      source: { kind: 'model', provider: 'runtime-check', model: 'runtime-check' },
    },
    stream: [],
  }, { surfaceOp: 'append' });
  session.append('step/end', { turn: 1, step: 0 });
  const secondOk = await waitFor(() => svc.getRecords().length === 8);
  assert.ok(secondOk, 'a distinct real assistant message must be observed');
  assert.equal(svc.getRecords()[7].label, 'positive');

  // 9. reset 清理真实观测状态
  svc.reset();
  assert.equal(svc.getRecords().length, 0);
  assert.throws(() => svc.evaluate(), RangeError);
}