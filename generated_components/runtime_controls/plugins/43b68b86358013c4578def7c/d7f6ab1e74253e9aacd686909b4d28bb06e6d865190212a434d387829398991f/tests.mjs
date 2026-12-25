// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, createMonitorState, stepMonitor, normalizeAnswer, extractAnswer, snapshotOf } from './index.mjs';

function deepEq(actual, expected, msg) {
  assert.deepEqual(JSON.stringify(actual), JSON.stringify(expected), msg);
}

test('positive', () => {
  const st = createMonitorState(1);
  stepMonitor(st, 'Answer: 42');
  assert.equal(st.cachedAnswer, 'Answer: 42');
  assert.equal(st.unupdatedTurns, 0);
  assert.equal(st.terminated, false);
  stepMonitor(st, 'Answer: 42');
  assert.equal(st.unupdatedTurns, 1);
  assert.equal(st.terminated, false);
  stepMonitor(st, 'Answer: 42');
  assert.equal(st.unupdatedTurns, 2);
  assert.equal(st.terminated, true, 'exceeded maxStalled should terminate');
  assert.equal(st.finalAnswer, 'Answer: 42');
  assert.equal(snapshotOf(st).terminated, true);
});

test('negative', () => {
  const st = createMonitorState(1);
  stepMonitor(st, 'Answer: 420');
  stepMonitor(st, 'Answer: 43');
  assert.equal(st.cachedAnswer, 'Answer: 43');
  assert.equal(st.unupdatedTurns, 0);
  assert.equal(st.terminated, false);
  stepMonitor(st, 'Answer: 44');
  assert.equal(st.cachedAnswer, 'Answer: 44');
  assert.equal(st.unupdatedTurns, 0);
  assert.equal(st.terminated, false, 'cache updated each step -> no termination');
  assert.equal(st.finalAnswer, null);
});

test('boundary maximum equal maxStalled does not terminate', () => {
  const st = createMonitorState(2);
  stepMonitor(st, 'final');
  stepMonitor(st, 'final');
  stepMonitor(st, 'final');
  assert.equal(st.unupdatedTurns, 2);
  assert.equal(st.terminated, false);
  stepMonitor(st, 'final');
  assert.equal(st.unupdatedTurns, 3);
  assert.equal(st.terminated, true);
});

test('normalization ignores whitespace and trailing punctuation', () => {
  assert.equal(normalizeAnswer('  Hello  World. '), 'Hello World');
  assert.equal(normalizeAnswer(''), '');
  assert.equal(normalizeAnswer(null), '');
  const st = createMonitorState(3);
  stepMonitor(st, 'WRONG  Answer is  A ');
  stepMonitor(st, 'WRONG Answer is A');
  assert.equal(st.cachedAnswer, 'WRONG Answer is A');
  assert.equal(st.unupdatedTurns, 1);
});

test('extractAnswer picks last non-empty line', () => {
  assert.equal(extractAnswer('one\t\n two \n'), 'two');
  assert.equal(extractAnswer(''), null);
  assert.equal(extractAnswer('   '), null);
});

test('session isolation and terminate idempotent', () => {
  const a = createMonitorState(1);
  stepMonitor(a, 'x');
  stepMonitor(a, 'x');
  stepMonitor(a, 'x');
  assert.equal(a.terminated, true);
  stepMonitor(a, 'y');
  assert.equal(a.cachedAnswer, 'x');
  assert.equal(a.finalAnswer, 'x');
  const b = createMonitorState(1);
  stepMonitor(b, 'z');
  assert.equal(b.terminated, false);
  assert.notEqual(JSON.stringify(snapshotOf(a)), JSON.stringify(snapshotOf(b)));
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx.tools?.execute === 'function', 'ctx.tools.execute must exist');
  const uniqueId = 'oe-monitor-' + String(Date?.now?.() ?? Math.floor(Math.random() * 1e9));
  const exec = async (input) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: uniqueId + '-' + Math.floor(Math.random() * 1e6), name: 'over-evidence-monitor', arguments: JSON.stringify(input) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId && r.callId.startsWith(uniqueId + '-'));
    assert.ok(hit, 'tool result must exist');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const sessionId = 'runtime-' + uniqueId;
  const first = await exec({ sessionId, responseText: 'The answer is 42' });
  assert.equal(first.cachedAnswer, 'The answer is 42');
  assert.equal(first.unupdatedTurns, 0);
  assert.equal(first.terminated, false);
  const second = await exec({ sessionId, responseText: 'The answer is 42' });
  assert.equal(second.unupdatedTurns, 1);
  assert.equal(second.cachedAnswer, 'The answer is 42');
  const third = await exec({ sessionId, responseText: 'The answer is 42' });
  assert.equal(third.unupdatedTurns, 2);
  const fourth = await exec({ sessionId, responseText: 'The answer is 42' });
  assert.equal(fourth.unupdatedTurns, 3);
  assert.equal(fourth.terminated, false, 'equal to preset turns does not terminate');
  const fifth = await exec({ sessionId, responseText: 'The answer is 42' });
  assert.equal(fifth.unupdatedTurns, 4);
  assert.equal(fifth.terminated, true, 'termination must trigger after exceeding preset turns');
  assert.equal(fifth.finalAnswer, 'The answer is 42');
  const another = await exec({ sessionId: sessionId + '-other', responseText: 'Different' });
  assert.equal(another.terminated, false);
  assert.equal(another.cachedAnswer, 'Different');
}
