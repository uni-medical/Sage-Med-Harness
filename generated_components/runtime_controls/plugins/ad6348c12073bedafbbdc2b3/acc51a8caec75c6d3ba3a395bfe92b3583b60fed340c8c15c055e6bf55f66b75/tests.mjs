// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTask, computeStep, resolveAnswer, isDecisionRelevant, possibleCategories, buildPromptText } from './index.mjs';

const ROWS = [
  { values: { a: false, b: false, c: false }, category: 'low' },
  { values: { a: false, b: false, c: true }, category: 'low' },
  { values: { a: false, b: true, c: false }, category: 'low' },
  { values: { a: false, b: true, c: true }, category: 'low' },
  { values: { a: true, b: false, c: false }, category: 'mid' },
  { values: { a: true, b: false, c: true }, category: 'mid' },
  { values: { a: true, b: true, c: false }, category: 'high' },
  { values: { a: true, b: true, c: true }, category: 'high' }
];
const INPUTS = [
  { id: 'a', status: 'unknown', domain: [true, false] },
  { id: 'b', status: 'unknown', domain: [true, false] },
  { id: 'c', status: 'unknown', domain: [true, false] }
];

test('positive', () => {
  const task = createTask({ inputs: INPUTS, rows: ROWS });
  const step0 = computeStep(task);
  assert.equal(step0.done, false);
  assert.equal(step0.reason, 'clarify');
  assert.equal(step0.focus, 'a');
  assert.deepEqual(step0.possibleCategories.slice().sort(), ['high', 'low', 'mid']);
  assert.equal(isDecisionRelevant(task, 'a'), true);
  assert.equal(isDecisionRelevant(task, 'b'), true);
  assert.equal(isDecisionRelevant(task, 'c'), false);
  const prompt0 = buildPromptText({ task });
  assert.equal(prompt0, '[selective-clarify] ask only about a.');
  assert.ok(!prompt0.includes('ask only about c'));
  const task1 = resolveAnswer(task, 'a', { status: 'known', value: true });
  const step1 = computeStep(task1);
  assert.equal(step1.done, false);
  assert.equal(step1.focus, 'b');
  assert.deepEqual(step1.possibleCategories.slice().sort(), ['high', 'mid']);
  const prompt1 = buildPromptText({ task: task1 });
  assert.equal(prompt1, '[selective-clarify] ask only about b.');
  assert.ok(!prompt1.includes('ask only about a'));
  const task2 = resolveAnswer(task1, 'b', { status: 'known', value: true });
  const step2 = computeStep(task2);
  assert.equal(step2.done, true);
  assert.equal(step2.reason, 'determined');
  assert.equal(step2.focus, null);
  assert.deepEqual(step2.possibleCategories, ['high']);
  assert.equal(buildPromptText({ task: task2 }), '[selective-clarify] decision determined; no clarifying question.');
});

test('negative', () => {
  assert.equal(buildPromptText(undefined), '');
  assert.equal(buildPromptText(null), '');
  assert.equal(buildPromptText({}), '');
  const task = createTask({
    inputs: [
      { id: 'a', status: 'absent' },
      { id: 'b', status: 'unknown', domain: [true, false] },
      { id: 'c', status: 'unknown', domain: [true, false] }
    ],
    rows: ROWS
  });
  const step = computeStep(task);
  assert.equal(step.done, true);
  assert.equal(step.reason, 'determined');
  assert.equal(step.focus, null);
  assert.deepEqual(step.possibleCategories, ['low']);
  const text = buildPromptText({ task });
  assert.equal(text, '[selective-clarify] decision determined; no clarifying question.');
  assert.ok(!text.includes('ask only about'));
});

test('answers update facts and recompute', () => {
  const task = createTask({ inputs: INPUTS, rows: ROWS });
  const taskFalse = resolveAnswer(task, 'a', { status: 'known', value: false });
  const stepFalse = computeStep(taskFalse);
  assert.equal(stepFalse.done, true);
  assert.equal(stepFalse.focus, null);
  assert.deepEqual(stepFalse.possibleCategories, ['low']);
  assert.deepEqual(possibleCategories(taskFalse), ['low']);
  const task1 = resolveAnswer(task, 'a', { status: 'known', value: true });
  const task2 = resolveAnswer(task1, 'b', { status: 'absent' });
  const step2 = computeStep(task2);
  assert.equal(step2.done, true);
  assert.deepEqual(step2.possibleCategories, ['mid']);
});

test('rejects invalid specs and answers', () => {
  assert.throws(() => createTask({
    inputs: [{ id: 'a', status: 'unknown' }],
    rows: ROWS
  }));
  assert.throws(() => createTask({
    inputs: [
      { id: 'a', status: 'unknown', domain: [true, false] },
      { id: 'a', status: 'unknown', domain: [true, false] }
    ],
    rows: ROWS
  }));
  assert.throws(() => createTask({ inputs: INPUTS, rows: ROWS.slice(0, 7) }));
  const task = createTask({ inputs: INPUTS, rows: ROWS });
  assert.throws(() => resolveAnswer(task, 'a', { status: 'unknown' }));
  assert.throws(() => resolveAnswer(task, 'a', { status: 'known', value: 1 }));
  const task1 = resolveAnswer(task, 'a', { status: 'known', value: true });
  assert.throws(() => resolveAnswer(task1, 'a', { status: 'known', value: false }));
});

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const a = 'a_' + uid;
  const b = 'b_' + uid;
  const c = 'c_' + uid;
  const low = 'low_' + uid;
  const mid = 'mid_' + uid;
  const high = 'high_' + uid;
  const rows = [
    { values: { [a]: false, [b]: false, [c]: false }, category: low },
    { values: { [a]: false, [b]: false, [c]: true }, category: low },
    { values: { [a]: false, [b]: true, [c]: false }, category: low },
    { values: { [a]: false, [b]: true, [c]: true }, category: low },
    { values: { [a]: true, [b]: false, [c]: false }, category: mid },
    { values: { [a]: true, [b]: false, [c]: true }, category: mid },
    { values: { [a]: true, [b]: true, [c]: false }, category: high },
    { values: { [a]: true, [b]: true, [c]: true }, category: high }
  ];
  const call = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'selectiveClarify', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'missing tool result');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const collect = (value, out) => {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) {
      for (const item of value) collect(item, out);
    } else if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) collect(value[key], out);
    }
    return out;
  };
  const readPrompt = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    return collect(assembled, []).join(String.fromCharCode(10));
  };
  try {
    await call({ action: 'clear' });
    const before = await readPrompt();
    assert.ok(!before.includes('[selective-clarify]'), 'inactive plugin must not inject this section');
    const setValue = await call({
      action: 'set',
      task: {
        inputs: [
          { id: a, status: 'unknown', domain: [true, false] },
          { id: b, status: 'unknown', domain: [true, false] },
          { id: c, status: 'unknown', domain: [true, false] }
        ],
        rows
      }
    });
    assert.equal(setValue.active, true);
    assert.equal(setValue.done, false);
    assert.equal(setValue.focus, a);
    assert.deepEqual(setValue.possibleCategories.slice().sort(), [high, low, mid].sort());
    const text1 = await readPrompt();
    assert.ok(text1.includes('[selective-clarify] ask only about ' + a + '.'), 'expected focus a in prompt');
    assert.ok(!text1.includes('[selective-clarify] ask only about ' + c + '.'), 'irrelevant c must not be asked');
    const answerA = await call({ action: 'answer', inputId: a, answer: { status: 'known', value: true } });
    assert.equal(answerA.done, false);
    assert.equal(answerA.focus, b);
    const text2 = await readPrompt();
    assert.ok(text2.includes('[selective-clarify] ask only about ' + b + '.'), 'expected focus b after answer');
    assert.ok(!text2.includes('[selective-clarify] ask only about ' + a + '.'), 'old focus must disappear');
    const answerB = await call({ action: 'answer', inputId: b, answer: { status: 'known', value: true } });
    assert.equal(answerB.done, true);
    assert.equal(answerB.reason, 'determined');
    assert.equal(answerB.focus, null);
    const text3 = await readPrompt();
    assert.ok(text3.includes('[selective-clarify] decision determined; no clarifying question.'), 'expected determined signal');
    assert.ok(!text3.includes('[selective-clarify] ask only about'), 'no question after determination');
  } finally {
    try {
      await call({ action: 'clear' });
    } catch (error) {}
  }
}
