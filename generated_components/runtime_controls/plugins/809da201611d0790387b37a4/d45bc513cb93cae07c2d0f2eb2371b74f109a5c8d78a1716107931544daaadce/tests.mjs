// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validNonEmptyString,
  createPhotoContextState,
  recordPhotoContext,
  getPhotoContext,
  clearPhotoContext,
  buildVisualContextInjection,
  resolvePromptSessionId,
  resolveToolSessionId
} from './index.mjs';

function doesThrow(fn) {
  try {
    fn();
    return false;
  } catch (error) {
    return true;
  }
}

test('positive', () => {
  const state = createPhotoContextState();
  const sessionId = 'synthetic-session-positive';
  recordPhotoContext(state, {
    sessionId: sessionId,
    photoEventId: 'photo-positive-event',
    visualContext: 'synthetic visual token: a blue square on a white grid'
  });
  const first = buildVisualContextInjection(state, sessionId);
  assert.ok(first.includes('a blue square on a white grid'));
  assert.ok(first.includes('photo-positive-event'));
  const second = buildVisualContextInjection(state, sessionId);
  assert.equal(second, first);
});

test('negative', () => {
  const state = createPhotoContextState();
  const sessionId = 'synthetic-session-negative';
  assert.equal(buildVisualContextInjection(state, sessionId), '');
});

test('new capture replaces the retained context for the session', () => {
  const state = createPhotoContextState();
  const sessionId = 'synthetic-session-replace';
  recordPhotoContext(state, { sessionId: sessionId, photoEventId: 'photo-a', visualContext: 'first token' });
  recordPhotoContext(state, { sessionId: sessionId, photoEventId: 'photo-b', visualContext: 'second token' });
  const text = buildVisualContextInjection(state, sessionId);
  assert.ok(text.includes('second token'));
  assert.equal(text.includes('first token'), false);
});

test('contexts do not cross session boundaries', () => {
  const state = createPhotoContextState();
  recordPhotoContext(state, { sessionId: 'session-a', photoEventId: 'a', visualContext: 'token-a' });
  recordPhotoContext(state, { sessionId: 'session-b', photoEventId: 'b', visualContext: 'token-b' });
  const a = buildVisualContextInjection(state, 'session-a');
  const b = buildVisualContextInjection(state, 'session-b');
  assert.ok(a.includes('token-a'));
  assert.equal(a.includes('token-b'), false);
  assert.ok(b.includes('token-b'));
  assert.equal(b.includes('token-a'), false);
  assert.equal(buildVisualContextInjection(state, 'session-c'), '');
});

test('disable and clear remove injection', () => {
  const state = createPhotoContextState();
  const sessionId = 'synthetic-session-clear';
  recordPhotoContext(state, { sessionId: sessionId, photoEventId: 'photo-clear', visualContext: 'clear-token' });
  assert.ok(buildVisualContextInjection(state, sessionId).includes('clear-token'));
  assert.equal(buildVisualContextInjection(state, sessionId, false), '');
  const removed = clearPhotoContext(state, sessionId);
  assert.equal(removed.ok, true);
  assert.equal(removed.deleted, true);
  assert.equal(buildVisualContextInjection(state, sessionId), '');
  assert.equal(getPhotoContext(state, sessionId), null);
  assert.equal(clearPhotoContext(state, sessionId).deleted, false);
});

test('invalid inputs are rejected and session identifiers resolve', () => {
  const state = createPhotoContextState();
  assert.equal(doesThrow(() => recordPhotoContext(null, { sessionId: 's', photoEventId: 'p', visualContext: 'v' })), true);
  assert.equal(doesThrow(() => recordPhotoContext(state, null)), true);
  assert.equal(doesThrow(() => recordPhotoContext(state, { sessionId: '', photoEventId: 'p', visualContext: 'v' })), true);
  assert.equal(doesThrow(() => recordPhotoContext(state, { sessionId: 's', photoEventId: ' ', visualContext: 'v' })), true);
  assert.equal(doesThrow(() => recordPhotoContext(state, { sessionId: 's', photoEventId: 'p', visualContext: '' })), true);
  assert.equal(doesThrow(() => clearPhotoContext(state, '')), true);
  assert.equal(getPhotoContext(state, ''), null);
  assert.equal(buildVisualContextInjection(state, ''), '');
  assert.equal(validNonEmptyString('ok'), true);
  assert.equal(validNonEmptyString('   '), false);
  assert.equal(validNonEmptyString(3), false);
  assert.equal(resolvePromptSessionId({ sessionId: 's-prompt-1' }), 's-prompt-1');
  assert.equal(resolvePromptSessionId({ session: { id: 's-prompt-2' } }), 's-prompt-2');
  assert.equal(resolvePromptSessionId({ agent: { session: { id: 's-prompt-3' } } }), 's-prompt-3');
  assert.equal(resolvePromptSessionId({}), null);
  assert.equal(resolveToolSessionId({ sessionId: 's-tool-1' }, null), 's-tool-1');
  assert.equal(resolveToolSessionId({ sessionId: 's-tool-2' }, { agent: { session: { id: 's-tool-3' } } }), 's-tool-3');
  assert.equal(resolveToolSessionId({}, { agent: { session: { id: 's-tool-2' } } }), 's-tool-2');
  assert.equal(resolveToolSessionId({}, undefined), null);
});

export async function runtimeCheck(ctx, assert) {
  const runTag = Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000000000).toString(36);
  const sessionId = 'synthetic-session-' + runTag;
  const photoEventId = 'synthetic-photo-' + runTag;
  const visualContext = 'abstract synthetic visual context token: ' + runTag;

  const collectStrings = (value, out, seen) => {
    if (typeof value === 'string') {
      out.push(value);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) collectStrings(value[i], out, seen);
      return;
    }
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) collectStrings(value[keys[i]], out, seen);
  };

  const assembleForSession = async () => {
    const assembled = await ctx.systemPrompt.assemble({ sessionId: sessionId, session: { id: sessionId } });
    const strings = [];
    collectStrings(assembled, strings, new Set());
    return strings.join('\n');
  };

  const callTool = async (name, input, tag) => {
    const callId = 'call-' + runTag + '-' + tag;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: name, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool batch must contain the requested call result');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  try {
    const before = await assembleForSession();
    assert.equal(before.includes(visualContext), false, 'no visual context injection before a photo capture');

    const recordResult = await callTool('pfcr_record_photo_context', {
      sessionId: sessionId,
      photoEventId: photoEventId,
      visualContext: visualContext
    }, 'record');
    assert.equal(recordResult.ok, true, 'record tool must accept synthetic photo context');

    const after = await assembleForSession();
    assert.equal(after.includes(visualContext), true, 'retained visual context must be injected after a photo capture');
    const followup = await assembleForSession();
    assert.equal(followup.includes(visualContext), true, 'retained visual context must remain available for the next follow-up');

    const clearResult = await callTool('pfcr_clear_photo_context', { sessionId: sessionId }, 'clear');
    assert.equal(clearResult.ok, true, 'clear tool must accept the session');
    const afterClear = await assembleForSession();
    assert.equal(afterClear.includes(visualContext), false, 'deleted visual context must not be injected');
  } finally {
    try {
      await callTool('pfcr_clear_photo_context', { sessionId: sessionId }, 'cleanup');
    } catch (error) {
      void error;
    }
  }
}
