// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TOOL_NAME,
  WINDOW_SIZE,
  validatePair,
  appendPair,
  createWindowState,
  renderWindowContext,
  sessionKeyFromAssemble,
  sessionKeyFromExec
} from './index.mjs';

const pairOf = (user, assistant) => ({ user, assistant });

function throwsError(fn) {
  try {
    fn();
    return false;
  } catch (error) {
    return error instanceof Error;
  }
}

test('positive', () => {
  assert.equal(WINDOW_SIZE, 2);
  const state = createWindowState();
  assert.equal(state.record('session-positive', pairOf('old-user-marker', 'old-assistant-marker')), 1);
  assert.equal(state.record('session-positive', pairOf('middle-user-marker', 'middle-assistant-marker')), 2);
  assert.equal(state.record('session-positive', pairOf('new-user-marker', 'new-assistant-marker')), 2);
  assert.deepEqual(state.get('session-positive'), [
    pairOf('middle-user-marker', 'middle-assistant-marker'),
    pairOf('new-user-marker', 'new-assistant-marker')
  ]);
  const injected = renderWindowContext(state.get('session-positive'));
  assert.ok(injected.includes('middle-user-marker'));
  assert.ok(injected.includes('middle-assistant-marker'));
  assert.ok(injected.includes('new-user-marker'));
  assert.ok(injected.includes('new-assistant-marker'));
  assert.ok(!injected.includes('old-user-marker'));
  assert.ok(!injected.includes('old-assistant-marker'));
});

test('negative', () => {
  const state = createWindowState();
  assert.equal(state.get('session-negative').length, 0);
  assert.equal(renderWindowContext(state.get('session-negative')), '');

  state.record('session-other', pairOf('other-old-user', 'other-old-assistant'));
  state.record('session-other', pairOf('other-middle-user', 'other-middle-assistant'));
  state.record('session-other', pairOf('other-new-user', 'other-new-assistant'));
  assert.equal(state.get('session-negative').length, 0);
  assert.equal(renderWindowContext(state.get('session-negative')), '');

  const nativeHostHistory = [
    pairOf('native-one-user', 'native-one-assistant'),
    pairOf('native-two-user', 'native-two-assistant'),
    pairOf('native-three-user', 'native-three-assistant')
  ];
  assert.equal(nativeHostHistory.length, 3);
  assert.ok(nativeHostHistory.some((pair) => pair.user === 'native-one-user'));
});

test('two-pair boundary', () => {
  const state = createWindowState();
  assert.equal(state.record('session-boundary', pairOf('first-u', 'first-a')), 1);
  assert.deepEqual(state.get('session-boundary'), [pairOf('first-u', 'first-a')]);
  assert.equal(state.record('session-boundary', pairOf('second-u', 'second-a')), 2);
  assert.deepEqual(state.get('session-boundary'), [
    pairOf('first-u', 'first-a'),
    pairOf('second-u', 'second-a')
  ]);
  assert.deepEqual(appendPair([], pairOf('only-u', 'only-a')), [pairOf('only-u', 'only-a')]);
  assert.deepEqual(appendPair([pairOf('one-u', 'one-a'), pairOf('two-u', 'two-a')], pairOf('three-u', 'three-a')), [
    pairOf('two-u', 'two-a'),
    pairOf('three-u', 'three-a')
  ]);
});

test('invalid input', () => {
  assert.equal(throwsError(() => validatePair(null)), true);
  assert.equal(throwsError(() => validatePair({ user: 'no-assistant' })), true);
  assert.equal(throwsError(() => validatePair({ user: 7, assistant: 'typed' })), true);
  assert.equal(throwsError(() => validatePair({ user: 'typed', assistant: 7 })), true);

  const state = createWindowState();
  state.record('session-invalid', pairOf('existing-user', 'existing-assistant'));
  assert.equal(throwsError(() => state.record('session-invalid', { user: 'broken' })), true);
  assert.deepEqual(state.get('session-invalid'), [pairOf('existing-user', 'existing-assistant')]);
  assert.equal(throwsError(() => state.record('', pairOf('u', 'a'))), true);
  assert.deepEqual(state.get('session-invalid'), [pairOf('existing-user', 'existing-assistant')]);
});

test('session key resolution and isolation', () => {
  assert.equal(TOOL_NAME, 'history_window_two_pairs_record');
  assert.equal(sessionKeyFromAssemble({ sessionId: 'from-arg' }), 'from-arg');
  assert.equal(sessionKeyFromAssemble({ session: { id: 'from-session' } }), 'from-session');
  assert.equal(sessionKeyFromAssemble({ agent: { session: { id: 'from-agent' } } }), 'from-agent');
  assert.equal(sessionKeyFromAssemble({}), 'default');
  assert.equal(sessionKeyFromExec({ agent: { session: { id: 'agent-session' } } }, 'explicit'), 'agent-session');
  assert.equal(sessionKeyFromExec({}, 'explicit'), 'explicit');
  assert.equal(sessionKeyFromExec({}, ''), 'default');

  const state = createWindowState();
  state.record('session-a', pairOf('a-old-u', 'a-old-a'));
  state.record('session-a', pairOf('a-mid-u', 'a-mid-a'));
  state.record('session-a', pairOf('a-new-u', 'a-new-a'));
  state.record('session-b', pairOf('b-one-u', 'b-one-a'));
  assert.deepEqual(state.get('session-a'), [
    pairOf('a-mid-u', 'a-mid-a'),
    pairOf('a-new-u', 'a-new-a')
  ]);
  assert.deepEqual(state.get('session-b'), [pairOf('b-one-u', 'b-one-a')]);
  state.clear();
  assert.deepEqual(state.get('session-a'), []);
});

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const oldUser = `old-user-${uid}`;
  const oldAssistant = `old-assistant-${uid}`;
  const middleUser = `middle-user-${uid}`;
  const middleAssistant = `middle-assistant-${uid}`;
  const newUser = `new-user-${uid}`;
  const newAssistant = `new-assistant-${uid}`;

  const beforeText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(!beforeText.includes(oldUser), 'before: synthetic old marker unexpectedly present');

  const recordPair = async (pair) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ pair })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'missing tool result');
    const result = hit.result;
    assert.equal(result.isError, false, result.error?.message);
    return result.value;
  };

  const first = await recordPair({ user: oldUser, assistant: oldAssistant });
  assert.equal(first.recorded, true);
  const second = await recordPair({ user: middleUser, assistant: middleAssistant });
  assert.equal(second.recorded, true);
  const third = await recordPair({ user: newUser, assistant: newAssistant });
  assert.equal(third.recorded, true);
  assert.equal(third.windowSize, 2);

  const afterText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterText !== beforeText, 'system prompt did not change after recording pairs');
  assert.ok(afterText.includes(middleUser), 'window should inject the middle pair user text');
  assert.ok(afterText.includes(middleAssistant), 'window should inject the middle pair assistant text');
  assert.ok(afterText.includes(newUser), 'window should inject the newest pair user text');
  assert.ok(afterText.includes(newAssistant), 'window should inject the newest pair assistant text');
  assert.ok(!afterText.includes(oldUser), 'window should exclude the evicted oldest pair user text');
  assert.ok(!afterText.includes(oldAssistant), 'window should exclude the evicted oldest pair assistant text');

  const badCallId = globalThis.crypto.randomUUID();
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badCallId,
      name: TOOL_NAME,
      arguments: JSON.stringify({ pair: { user: 7, assistant: 'invalid-type' } })
    }],
    signal: new AbortController().signal
  });
  const badHit = badBatch.results.find((item) => item.callId === badCallId);
  assert.ok(badHit, 'missing invalid-input tool result');
  assert.equal(badHit.result.isError, true);
  assert.ok(badHit.result.error, 'invalid pair should report an error');
}
