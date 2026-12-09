// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyQuestion,
  scoreStrategy,
  pickBetterStrategy,
  summarizeSteps,
  shouldStop,
  createStepLoop,
  renderLoopContext,
  apply,
  STEP_KIND,
  LOOP_STATUS,
} from './index.mjs';

test('classifyQuestion: explicit kind wins', () => {
  assert.equal(classifyQuestion('anything', { kind: STEP_KIND.EXTERNAL }).kind, STEP_KIND.EXTERNAL);
  assert.equal(classifyQuestion('anything', { kind: STEP_KIND.LLM }).kind, STEP_KIND.LLM);
});

test('classifyQuestion: hint match is case/space insensitive', () => {
  const r = classifyQuestion('Please  ORDER a Blood Test', { externalHints: ['blood test'] });
  assert.equal(r.kind, STEP_KIND.EXTERNAL);
  assert.match(r.reason, /^hint:/);
});

test('classifyQuestion: default is LLM', () => {
  assert.equal(classifyQuestion('what is the mechanism', { externalHints: ['ct scan'] }).kind, STEP_KIND.LLM);
});

test('classifyQuestion: rejects invalid input', () => {
  assert.throws(() => classifyQuestion(''), TypeError);
  assert.throws(() => classifyQuestion(42), TypeError);
  assert.throws(() => classifyQuestion('q', { kind: 'BOGUS' }), TypeError);
  assert.throws(() => classifyQuestion('q', { externalHints: 'not-array' }), TypeError);
});

test('scoreStrategy: correct with zero external requests is 1', () => {
  assert.equal(scoreStrategy({ correct: true, externalRequests: 0 }), 1);
});

test('scoreStrategy: more external requests lower score', () => {
  const a = scoreStrategy({ correct: true, externalRequests: 1 });
  const b = scoreStrategy({ correct: true, externalRequests: 3 });
  assert.ok(a > b);
  assert.equal(scoreStrategy({ correct: false, externalRequests: 0 }), 0);
});

test('scoreStrategy: rejects invalid input', () => {
  assert.throws(() => scoreStrategy({ correct: 'yes', externalRequests: 0 }), TypeError);
  assert.throws(() => scoreStrategy({ correct: true, externalRequests: -1 }), TypeError);
  assert.throws(() => scoreStrategy({ correct: true, externalRequests: 1.5 }), TypeError);
  assert.throws(() => scoreStrategy({ correct: true, externalRequests: 0, gamma: 1 }), TypeError);
});

test('pickBetterStrategy: picks lower external request count', () => {
  assert.equal(pickBetterStrategy({ correct: true, externalRequests: 1 }, { correct: true, externalRequests: 2 }), 0);
  assert.equal(pickBetterStrategy({ correct: true, externalRequests: 2 }, { correct: true, externalRequests: 1 }), 1);
  assert.equal(pickBetterStrategy({ correct: true, externalRequests: 1 }, { correct: true, externalRequests: 1 }), -1);
});

test('summarizeSteps: numbers steps and marks kind', () => {
  const out = summarizeSteps([
    { index: 1, kind: STEP_KIND.LLM, question: 'q1', answer: 'a1' },
    { index: 2, kind: STEP_KIND.EXTERNAL, question: 'q2', answer: 'a2' },
  ]);
  assert.match(out, /\[Step 1\]\[LLM\] Q: q1 \| A: a1/);
  assert.match(out, /\[Step 2\]\[EXTERNAL\] Q: q2 \| A: a2/);
});

test('summarizeSteps: rejects non-array', () => {
  assert.throws(() => summarizeSteps('x'), TypeError);
});

test('shouldStop: max steps and repeated question', () => {
  const base = { status: LOOP_STATUS.RUNNING, steps: [] };
  assert.equal(shouldStop(base, { maxSteps: 2 }).stop, false);
  const full = { status: LOOP_STATUS.RUNNING, steps: [{ question: 'a' }, { question: 'b' }] };
  assert.deepEqual(shouldStop(full, { maxSteps: 2 }), { stop: true, reason: 'max-steps' });
  const rep = { status: LOOP_STATUS.RUNNING, steps: [{ question: 'x' }, { question: 'X' }, { question: ' x ' }] };
  assert.deepEqual(shouldStop(rep, { maxRepeat: 2 }), { stop: true, reason: 'repeated-question' });
});

test('createStepLoop: full LLM-only flow completes', () => {
  const loop = createStepLoop({ goal: 'diagnose' });
  loop.beginStep({ thinking: 't1', question: 'q1' });
  loop.answerLlm({ answer: 'a1' });
  loop.beginStep({ thinking: 't2', question: 'q2' });
  loop.answerLlm({ answer: 'a2' });
  const done = loop.complete({});
  assert.equal(done.steps, 2);
  assert.match(done.summary, /\[Step 1\]/);
  assert.equal(loop.snapshot().status, LOOP_STATUS.COMPLETED);
});

test('createStepLoop: external step suspends and resumes', () => {
  const loop = createStepLoop({ goal: 'g', externalHints: ['lab'] });
  const step = loop.beginStep({ thinking: 't', question: 'order lab test' });
  assert.equal(step.kind, STEP_KIND.EXTERNAL);
  assert.equal(loop.snapshot().status, LOOP_STATUS.AWAITING_EXTERNAL);
  assert.throws(() => loop.answerLlm({ answer: 'x' }), /awaiting-external/);
  assert.throws(() => loop.complete({}), /awaiting external/);
  const reqId = loop.snapshot().pendingExternal.id;
  loop.resolveExternal({ requestId: reqId, result: 'K+ 4.0' });
  assert.equal(loop.snapshot().status, LOOP_STATUS.RUNNING);
  assert.throws(() => loop.answerLlm({ answer: 'x' }), /not an LLM step/);
  loop.complete({});
  assert.equal(loop.snapshot().status, LOOP_STATUS.COMPLETED);
});

test('createStepLoop: rejects bad input and wrong state', () => {
  assert.throws(() => createStepLoop({ goal: '' }), TypeError);
  const loop = createStepLoop({ goal: 'g' });
  assert.throws(() => loop.beginStep({ thinking: '', question: 'q' }), TypeError);
  assert.throws(() => loop.beginStep({ thinking: 't', question: '' }), TypeError);
  loop.beginStep({ thinking: 't', question: 'q' });
  assert.throws(() => loop.beginStep({ thinking: 't', question: 'q2' }), /should stop|already/);
  loop.answerLlm({ answer: 'a' });
  assert.throws(() => loop.answerLlm({ answer: 'a' }), /no active step|already answered/);
  assert.throws(() => loop.resolveExternal({ result: 'x' }), /not awaiting|is running/);
});

test('createStepLoop: unanswered step blocks a new step', () => {
  const loop = createStepLoop({ goal: 'g' });
  loop.beginStep({ thinking: 't', question: 'q' });
  assert.throws(() => loop.beginStep({ thinking: 't', question: 'q2' }), /already has an unanswered step/);
  assert.equal(loop.snapshot().stepCount, 1);
  loop.answerLlm({ answer: 'a' });
  loop.beginStep({ thinking: 't', question: 'q2' });
  assert.equal(loop.snapshot().stepCount, 2);
});

test('createStepLoop: repeated question rejected before exceeding maxRepeat', () => {
  const loop = createStepLoop({ goal: 'g', maxRepeat: 2 });
  for (let i = 0; i < 2; i += 1) {
    loop.beginStep({ thinking: `t${i}`, question: 'same  question' });
    loop.answerLlm({ answer: `a${i}` });
  }
  assert.throws(
    () => loop.beginStep({ thinking: 't3', question: 'SAME question' }),
    /repeated-question/,
  );
  const snap = loop.snapshot();
  assert.equal(snap.status, LOOP_STATUS.RUNNING);
  assert.equal(snap.stepCount, 2);
  assert.ok(snap.diagnostics.some((d) => d.code === 'stop-before-step' && d.detail === 'repeated-question'));
});

test('createStepLoop: rejects invalid limits', () => {
  assert.throws(() => createStepLoop({ goal: 'g', maxSteps: 0 }), /maxSteps/);
  assert.throws(() => createStepLoop({ goal: 'g', maxRepeat: 1.5 }), /maxRepeat/);
});

test('createStepLoop: abort records diagnostic', () => {
  const loop = createStepLoop({ goal: 'g' });
  loop.abort({ reason: 'risk' });
  const snap = loop.snapshot();
  assert.equal(snap.status, LOOP_STATUS.ABORTED);
  assert.equal(snap.diagnostics[0].code, 'aborted');
});

test('renderLoopContext: includes goal, status, pending request', () => {
  const loop = createStepLoop({ goal: 'g', externalHints: ['x'] });
  loop.beginStep({ thinking: 't', question: 'need x' });
  const text = renderLoopContext(loop.snapshot());
  assert.match(text, /Goal: g/);
  assert.match(text, /Status: awaiting-external/);
  assert.match(text, /Pending external request: need x/);
});

test('apply: registers service and prompt section', () => {
  const provided = {};
  const sections = [];
  const ctx = {
    provide(k, v) { provided[k] = v; },
    systemPrompt: { section(s) { sections.push(s); } },
  };
  const svc = apply(ctx, { externalHints: ['ct'] });
  assert.equal(provided.dxdStepLoop, svc);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'dxd-step-loop');
  const loop = svc.create({ goal: 'g' });
  loop.beginStep({ thinking: 't', question: 'get ct scan' });
  const text = sections[0].text();
  assert.match(text, /active loops/);
  assert.match(text, /get ct scan/);
});

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx, 'ctx required');
  // 原生契约可能只传 (ctx, assert)；只有显式传入 role 时才校验，避免替代契约误判。
  if (role !== undefined) assert.equal(role, 'orchestration');
  const reflect = ctx.reflect;
  const svc = reflect && typeof reflect.get === 'function'
    ? reflect.get('dxdStepLoop')
    : ctx.dxdStepLoop;
  assert.ok(svc, 'dxdStepLoop service must be provided by the plugin');
  assert.ok(
    (entryId === undefined || typeof entryId === 'string'),
    'entryId must be a string when provided',
  );

  // 真实宿主 prompt 组装：section 文本必须进入 assemble 结果。
  const loop = svc.create({ goal: 'runtime-check-goal' });
  const probeStep = loop.beginStep({
    thinking: 'need external data',
    question: 'request lab panel',
    kind: 'EXTERNAL',
  });
  assert.equal(probeStep.kind, 'EXTERNAL');
  const assembled = await ctx.systemPrompt.assemble({});
  const allText = [
    ...(assembled.sections || []).map((s) => (typeof s.text === 'string' ? s.text : '')),
    ...(assembled.contexts || []).map((c) => (typeof c.text === 'string' ? c.text : '')),
  ].join('\n');
  assert.match(allText, /runtime-check-goal/, 'active loop goal must appear in assembled prompt');
  assert.match(allText, /request lab panel/, 'pending external request must appear in assembled prompt');
  assert.match(allText, /Status: awaiting-external/, 'suspended status must appear in assembled prompt');

  // 与默认行为不同的实际结果：外部请求挂起，未解决前不能完成。
  assert.equal(loop.snapshot().status, 'awaiting-external');
  let threw = false;
  try {
    loop.complete({});
  } catch {
    threw = true;
  }
  assert.equal(threw, true, 'complete must be rejected while awaiting external result');

  // 拒绝路径：非法输入。
  let rejected = false;
  try {
    svc.classify('', {});
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true, 'classify must reject empty question');

  // 解决外部请求后状态恢复，且 prompt 反映更新。
  const reqId = loop.snapshot().pendingExternal.id;
  loop.resolveExternal({ requestId: reqId, result: 'lab normal' });
  assert.equal(loop.snapshot().status, 'running');
  const assembled2 = await ctx.systemPrompt.assemble({});
  const allText2 = [
    ...(assembled2.sections || []).map((s) => (typeof s.text === 'string' ? s.text : '')),
    ...(assembled2.contexts || []).map((c) => (typeof c.text === 'string' ? c.text : '')),
  ].join('\n');
  assert.doesNotMatch(allText2, /Pending external request: request lab panel/);

  loop.complete({});
  assert.equal(loop.snapshot().status, 'completed');
}
