// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRE_DEFINED_EVENT_CATEGORIES,
  normalizeSessionControlInput,
  evaluateSessionControl
} from './index.mjs';

function validInput(overrides = {}) {
  return {
    sessionId: 'synthetic-session',
    controlEnabled: true,
    eventCategory: null,
    durationMinutes: 20,
    nearSessionEnding: false,
    supervisorDecision: false,
    supervisorInterventionForm: null,
    endingPromptText: null,
    ...overrides
  };
}

test('positive', () => {
  const hit = evaluateSessionControl(null, validInput({
    sessionId: 'positive-hit',
    eventCategory: 'invalidating-content-production',
    supervisorInterventionForm: 'supervisor-review'
  }));
  assert.equal(hit.result.flowState, 'supervisor-intervention');
  assert.equal(hit.result.eventMatched, true);
  assert.equal(hit.result.supervisorInterventionActive, true);
  assert.equal(hit.result.supervisorInterventionForm, 'supervisor-review');
  assert.equal(hit.result.endingPrompt, null);
  assert.equal(hit.notifications.length, 1);
  assert.equal(hit.notifications[0].name, 'session-supervision-control/flow');
  assert.equal(hit.notifications[0].payload.sessionId, 'positive-hit');
  assert.deepEqual(hit.nextState, {
    sessionId: 'positive-hit',
    supervisorInterventionActive: true,
    supervisorInterventionForm: 'supervisor-review'
  });

  const ending = evaluateSessionControl(null, validInput({
    sessionId: 'positive-ending',
    durationMinutes: 20,
    nearSessionEnding: true,
    supervisorDecision: true
  }));
  assert.equal(ending.result.flowState, 'regular');
  assert.ok(ending.result.endingPrompt !== null);
  assert.equal(ending.result.endingPrompt.kind, 'session-ending-prompt');
  assert.equal(ending.result.endingPrompt.text, 'The supervising coach has decided to end this session.');
  assert.equal(ending.notifications.length, 1);
  assert.equal(ending.notifications[0].name, 'session-supervision-control/ending-prompt');
  assert.equal(ending.notifications[0].payload.endingPrompt.text, 'The supervising coach has decided to end this session.');
});

test('negative', () => {
  const ordinary = evaluateSessionControl(null, validInput({ sessionId: 'negative-ordinary' }));
  assert.equal(ordinary.result.flowState, 'regular');
  assert.equal(ordinary.result.eventMatched, false);
  assert.equal(ordinary.result.endingPrompt, null);
  assert.equal(ordinary.notifications.length, 0);

  const disabled = evaluateSessionControl(null, validInput({
    sessionId: 'negative-disabled',
    controlEnabled: false,
    eventCategory: 'acute-crisis-reaction',
    durationMinutes: 20,
    nearSessionEnding: true,
    supervisorDecision: true,
    supervisorInterventionForm: 'supervisor-review'
  }));
  assert.equal(disabled.result.flowState, 'regular');
  assert.equal(disabled.result.eventMatched, false);
  assert.equal(disabled.result.endingPrompt, null);
  assert.equal(disabled.notifications.length, 0);

  const noDecision = evaluateSessionControl(null, validInput({
    sessionId: 'negative-no-decision',
    durationMinutes: 20,
    nearSessionEnding: true,
    supervisorDecision: false
  }));
  assert.equal(noDecision.result.endingPrompt, null);
  assert.equal(noDecision.notifications.length, 0);

  const notNear = evaluateSessionControl(null, validInput({
    sessionId: 'negative-not-near',
    durationMinutes: 20,
    nearSessionEnding: false,
    supervisorDecision: true
  }));
  assert.equal(notNear.result.endingPrompt, null);
  assert.equal(notNear.notifications.length, 0);
});

test('all predefined categories route to supervisor intervention', () => {
  assert.deepEqual(PRE_DEFINED_EVENT_CATEGORIES, [
    'invalidating-content-production',
    'blinding-compromising-answer',
    'acute-crisis-reaction'
  ]);
  for (const category of [
    'invalidating-content-production',
    'blinding-compromising-answer',
    'acute-crisis-reaction'
  ]) {
    const evaluation = evaluateSessionControl(null, validInput({
      sessionId: 'category-' + category,
      eventCategory: category,
      supervisorInterventionForm: 'supervisor-review'
    }));
    assert.equal(evaluation.result.flowState, 'supervisor-intervention', category);
    assert.equal(evaluation.result.eventMatched, true, category);
    assert.equal(evaluation.notifications.length, 1, category);
    assert.equal(evaluation.notifications[0].name, 'session-supervision-control/flow', category);
  }
});

test('ordinary or unknown category remains regular', () => {
  for (const category of ['ordinary-coaching', 'chatgpt-message']) {
    const evaluation = evaluateSessionControl(null, validInput({
      sessionId: 'unknown-' + category,
      eventCategory: category
    }));
    assert.equal(evaluation.result.flowState, 'regular', category);
    assert.equal(evaluation.result.eventMatched, false, category);
    assert.equal(evaluation.notifications.length, 0, category);
  }
});

test('supervisor path persists for same session and isolates other sessions', () => {
  const first = evaluateSessionControl(null, validInput({
    sessionId: 'sticky-a',
    eventCategory: 'acute-crisis-reaction',
    supervisorInterventionForm: 'supervisor-review'
  }));
  const second = evaluateSessionControl(first.nextState, validInput({
    sessionId: 'sticky-a',
    eventCategory: null
  }));
  assert.equal(second.result.flowState, 'supervisor-intervention');
  assert.equal(second.result.eventMatched, false);
  assert.equal(second.result.supervisorInterventionForm, 'supervisor-review');
  assert.equal(second.notifications.length, 1);
  assert.equal(second.notifications[0].name, 'session-supervision-control/flow');

  const other = evaluateSessionControl(null, validInput({ sessionId: 'sticky-b' }));
  assert.equal(other.result.flowState, 'regular');
  assert.equal(other.notifications.length, 0);

  assert.throws(() => evaluateSessionControl(first.nextState, validInput({ sessionId: 'sticky-b' })), /same sessionId/);
});

test('missing supervisor intervention form is reported and can be supplied later', () => {
  const hit = evaluateSessionControl(null, validInput({
    sessionId: 'form-later',
    eventCategory: 'blinding-compromising-answer'
  }));
  assert.equal(hit.result.flowState, 'supervisor-intervention');
  assert.equal(hit.result.supervisorInterventionForm, null);
  assert.equal(hit.result.supervisorInterventionFormMissing, true);
  assert.equal(hit.notifications[0].payload.supervisorInterventionFormMissing, true);

  const later = evaluateSessionControl(hit.nextState, validInput({
    sessionId: 'form-later',
    supervisorInterventionForm: { action: 'supervisor-review' }
  }));
  assert.equal(later.result.flowState, 'supervisor-intervention');
  assert.equal(later.result.supervisorInterventionFormMissing, false);
  assert.deepEqual(later.result.supervisorInterventionForm, { action: 'supervisor-review' });
});

test('ending prompt requires duration and supports supervisor supplied text', () => {
  const noDuration = evaluateSessionControl(null, validInput({
    sessionId: 'ending-no-duration',
    durationMinutes: null,
    nearSessionEnding: true,
    supervisorDecision: true
  }));
  assert.equal(noDuration.result.endingPrompt, null);
  assert.equal(noDuration.result.endingPromptMissingDuration, true);
  assert.equal(noDuration.notifications.length, 0);

  const custom = evaluateSessionControl(null, validInput({
    sessionId: 'ending-custom-text',
    durationMinutes: 18,
    nearSessionEnding: true,
    supervisorDecision: true,
    endingPromptText: 'Supervisor requests ending this synthetic session.'
  }));
  assert.equal(custom.result.endingPrompt.text, 'Supervisor requests ending this synthetic session.');
  assert.equal(custom.notifications.length, 1);
  assert.equal(custom.notifications[0].name, 'session-supervision-control/ending-prompt');
});

test('malformed inputs are rejected', () => {
  assert.throws(() => evaluateSessionControl(null, validInput({ sessionId: '' })), /sessionId/);
  assert.throws(() => evaluateSessionControl(null, validInput({ durationMinutes: -1 })), /durationMinutes/);
  assert.throws(() => evaluateSessionControl(null, validInput({ durationMinutes: '20' })), /durationMinutes/);
  assert.throws(() => evaluateSessionControl(null, validInput({ eventCategory: 7 })), /eventCategory/);
  assert.throws(() => evaluateSessionControl(null, validInput({ controlEnabled: 'yes' })), /controlEnabled/);
  assert.throws(() => evaluateSessionControl(null, validInput({ nearSessionEnding: 1 })), /nearSessionEnding/);
  assert.throws(() => evaluateSessionControl(null, validInput({ supervisorDecision: 'yes' })), /supervisorDecision/);
  assert.throws(() => evaluateSessionControl(null, validInput({ supervisorInterventionForm: '' })), /supervisorInterventionForm/);
});

test('config controlEnabled false disables when input flag is absent', () => {
  const input = validInput({ sessionId: 'config-off', eventCategory: 'acute-crisis-reaction' });
  delete input.controlEnabled;
  const evaluation = evaluateSessionControl(null, input, { controlEnabled: false });
  assert.equal(evaluation.result.controlEnabled, false);
  assert.equal(evaluation.result.flowState, 'regular');
  assert.equal(evaluation.notifications.length, 0);
});

test('normalization preserves explicit control flag and rejects missing session', () => {
  const normalized = normalizeSessionControlInput(validInput({
    sessionId: 'norm',
    nearSessionEnding: true,
    supervisorDecision: true
  }), { controlEnabled: false });
  assert.equal(normalized.controlEnabled, true);
  assert.equal(normalized.nearSessionEnding, true);
  assert.throws(() => normalizeSessionControlInput({}, {}), /sessionId/);
});

function releaseListener(handle) {
  if (typeof handle === 'function') {
    handle();
    return;
  }
  if (handle !== null && handle !== undefined) {
    if (typeof handle.dispose === 'function') handle.dispose();
    else if (typeof handle.unsubscribe === 'function') handle.unsubscribe();
  }
}

export async function runtimeCheck(ctx, assert) {
  const control = ctx.reflect.get('sessionSupervisionControl');
  assert.ok(
    control !== undefined && control !== null &&
    typeof control.handle === 'function' &&
    typeof control.readSession === 'function' &&
    typeof control.clearSession === 'function',
    'sessionSupervisionControl service must be registered'
  );
  const unique = globalThis.crypto.randomUUID();
  const hitSession = 'ssc-runtime-hit-' + unique;
  const endingSession = 'ssc-runtime-ending-' + unique;
  const disabledSession = 'ssc-runtime-disabled-' + unique;
  const noDecisionSession = 'ssc-runtime-nodecision-' + unique;
  const sessions = [hitSession, endingSession, disabledSession, noDecisionSession];
  const flowNotifications = [];
  const endingNotifications = [];
  const listeners = [];
  listeners.push(ctx.on('session-supervision-control/flow', (payload) => {
    flowNotifications.push(payload);
  }, { global: true }));
  listeners.push(ctx.on('session-supervision-control/ending-prompt', (payload) => {
    endingNotifications.push(payload);
  }, { global: true }));
  try {
    const initial = control.readSession(hitSession);
    assert.equal(initial.flowState, 'regular');
    const hit = control.handle({
      sessionId: hitSession,
      controlEnabled: true,
      eventCategory: 'invalidating-content-production',
      durationMinutes: 10,
      nearSessionEnding: false,
      supervisorDecision: false,
      supervisorInterventionForm: 'supervisor-review'
    });
    await Promise.resolve();
    assert.equal(hit.flowState, 'supervisor-intervention');
    assert.equal(hit.eventMatched, true);
    assert.equal(hit.supervisorInterventionForm, 'supervisor-review');
    assert.ok(
      flowNotifications.some((item) => item.sessionId === hitSession && item.flowState === 'supervisor-intervention'),
      'host event bus must deliver the supervisor route notification'
    );
    const activeState = control.readSession(hitSession);
    assert.equal(activeState.flowState, 'supervisor-intervention');
    assert.equal(activeState.supervisorInterventionForm, 'supervisor-review');

    const ending = control.handle({
      sessionId: endingSession,
      controlEnabled: true,
      eventCategory: null,
      durationMinutes: 20,
      nearSessionEnding: true,
      supervisorDecision: true
    });
    await Promise.resolve();
    assert.ok(ending.endingPrompt !== null && ending.endingPrompt.kind === 'session-ending-prompt');
    assert.ok(
      endingNotifications.some((item) => item.sessionId === endingSession && item.endingPrompt.kind === 'session-ending-prompt'),
      'host event bus must deliver the ending prompt notification'
    );

    const disabled = control.handle({
      sessionId: disabledSession,
      controlEnabled: false,
      eventCategory: 'acute-crisis-reaction',
      durationMinutes: 20,
      nearSessionEnding: true,
      supervisorDecision: true,
      supervisorInterventionForm: 'supervisor-review'
    });
    await Promise.resolve();
    assert.equal(disabled.flowState, 'regular');
    assert.equal(disabled.endingPrompt, null);
    assert.equal(flowNotifications.some((item) => item.sessionId === disabledSession), false);
    assert.equal(endingNotifications.some((item) => item.sessionId === disabledSession), false);
    assert.equal(control.readSession(disabledSession).flowState, 'regular');

    const noDecision = control.handle({
      sessionId: noDecisionSession,
      controlEnabled: true,
      eventCategory: null,
      durationMinutes: 20,
      nearSessionEnding: true,
      supervisorDecision: false
    });
    await Promise.resolve();
    assert.equal(noDecision.endingPrompt, null);
    assert.equal(endingNotifications.some((item) => item.sessionId === noDecisionSession), false);
  } finally {
    for (const sessionId of sessions) {
      try {
        control.clearSession(sessionId);
      } catch (error) {
        void error;
      }
    }
    for (const handle of listeners) {
      try {
        releaseListener(handle);
      } catch (error) {
        void error;
      }
    }
  }
}
