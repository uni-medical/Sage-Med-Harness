// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseWakeword,
  evaluateVoiceInput,
  parseHostVoiceEvent,
  isSessionEndEvent
} from './index.mjs';

test('positive', () => {
  const result = evaluateVoiceInput('standby', 'Pal, where are my keys?');
  assert.deepEqual(result, {
    wakeword: true,
    query: 'where are my keys',
    fromState: 'standby',
    toState: 'active',
    activated: true,
    routed: true
  });
});

test('negative', () => {
  const result = evaluateVoiceInput('standby', 'where are my keys?');
  assert.deepEqual(result, {
    wakeword: false,
    query: '',
    fromState: 'standby',
    toState: 'standby',
    activated: false,
    routed: false
  });
});

test('wakeword at the end', () => {
  assert.deepEqual(parseWakeword('I can’t find my keys, Pal.'), {
    wakeword: true,
    query: 'I can’t find my keys'
  });
});

test('edge cases and invalid input', () => {
  assert.equal(parseWakeword('palace where are my keys').wakeword, false);
  assert.equal(parseWakeword('Pal’s keys').wakeword, false);
  assert.equal(parseWakeword('PAL!').wakeword, true);
  assert.equal(parseWakeword('PAL!').query, '');
  const onlyWake = evaluateVoiceInput('standby', 'Pal!');
  assert.equal(onlyWake.toState, 'active');
  assert.equal(onlyWake.activated, true);
  assert.equal(onlyWake.routed, false);
  const activeNoWake = evaluateVoiceInput('active', 'where are my keys?');
  assert.equal(activeNoWake.toState, 'active');
  assert.equal(activeNoWake.activated, false);
  assert.equal(activeNoWake.routed, false);
  assert.throws(() => parseWakeword(null));
  assert.throws(() => evaluateVoiceInput('done', 'Pal, keys?'));
});

test('voice event adapter and session end signal', () => {
  const direct = parseHostVoiceEvent({ type: 'voice/input', data: { text: 'Pal, where are my glasses?' } });
  assert.equal(direct && direct.text, 'Pal, where are my glasses?');
  const typed = parseHostVoiceEvent({ type: 'user/message', data: { content: [{ type: 'text', text: 'Pal, where are my keys?' }] } });
  assert.equal(typed, null);
  const voiceMessage = parseHostVoiceEvent({ type: 'user/message', data: { source: { kind: 'voice' }, content: [{ type: 'text', text: 'Pal, where are my keys?' }] } });
  assert.equal(voiceMessage && voiceMessage.text, 'Pal, where are my keys?');
  assert.equal(parseHostVoiceEvent({ type: 'voice/input', data: { text: '   ' } }), null);
  assert.equal(parseHostVoiceEvent(null), null);
  assert.equal(isSessionEndEvent({ type: 'session/end' }), true);
  assert.equal(isSessionEndEvent({ type: 'voice/input' }), false);
});

export async function runtimeCheck(ctx, assert) {
  const control = ctx.reflect.get('medWkActivationControl');
  assert.ok(control && typeof control.handleVoiceInput === 'function', 'medWkActivationControl service is not registered');
  const positiveId = `medWk-${globalThis.crypto.randomUUID()}`;
  const negativeId = `medWk-${globalThis.crypto.randomUUID()}`;
  const seen = [];
  const off = ctx.on('medWkActivation/object-query', (payload) => {
    if (payload && (payload.sessionId === positiveId || payload.sessionId === negativeId)) {
      seen.push(payload);
    }
  }, { global: true });
  try {
    assert.equal(control.getState(positiveId), 'standby');
    const positive = control.handleVoiceInput(positiveId, 'Pal, where are my keys?', { source: 'runtimeCheck' });
    assert.equal(positive.wakeword, true);
    assert.equal(positive.activated, true);
    assert.equal(positive.routed, true);
    assert.equal(positive.query, 'where are my keys');
    assert.equal(positive.state, 'active');
    assert.equal(control.getState(positiveId), 'active');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].sessionId, positiveId);
    assert.equal(seen[0].query, 'where are my keys');
    assert.equal(seen[0].source, 'runtimeCheck');
    assert.equal(control.getState(negativeId), 'standby');
    const negative = control.handleVoiceInput(negativeId, 'where are my keys?', { source: 'runtimeCheck' });
    assert.equal(negative.wakeword, false);
    assert.equal(negative.activated, false);
    assert.equal(negative.routed, false);
    assert.equal(negative.query, '');
    assert.equal(negative.state, 'standby');
    assert.equal(control.getState(negativeId), 'standby');
    assert.equal(seen.length, 1);
  } finally {
    if (typeof off === 'function') {
      off();
    }
    control.clearSession(positiveId);
    control.clearSession(negativeId);
  }
}