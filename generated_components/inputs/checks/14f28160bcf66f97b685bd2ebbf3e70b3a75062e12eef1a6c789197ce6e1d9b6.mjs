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

function expectThrow(assert, label, fn) {
  let threw = false;
  try {
    fn();
  } catch (error) {
    threw = true;
    void error;
  }
  assert.ok(threw, label + ' must be rejected');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);

  const service = ctx.reflect.get('sessionSupervisionControl');
  assert.ok(service !== undefined && service !== null, 'sessionSupervisionControl must be registered');
  assert.equal(typeof service.handle, 'function', 'sessionSupervisionControl.handle must be a function');
  assert.equal(typeof service.readSession, 'function', 'sessionSupervisionControl.readSession must be a function');
  assert.equal(typeof service.clearSession, 'function', 'sessionSupervisionControl.clearSession must be a function');

  const suffix = globalThis.crypto.randomUUID();
  const flowNotifications = [];
  const endingNotifications = [];
  const listeners = [];
  const sessionIds = [];

  listeners.push(ctx.on('session-supervision-control/flow', (payload) => {
    flowNotifications.push(payload);
  }, { global: true }));
  listeners.push(ctx.on('session-supervision-control/ending-prompt', (payload) => {
    endingNotifications.push(payload);
  }, { global: true }));

  try {
    const predefined = [
      { category: 'invalidating-content-production', form: 'supervisor-review' },
      { category: 'blinding-compromising-answer', form: { action: 'pause-and-review' } },
      { category: 'acute-crisis-reaction', form: { action: 'replace-coach-response', note: 'synthetic' } }
    ];

    for (let index = 0; index < predefined.length; index += 1) {
      const spec = predefined[index];
      const sid = index === 0 ? 'ssc-rt-hit-' + suffix : 'ssc-rt-category-' + index + '-' + suffix;
      sessionIds.push(sid);

      const initial = service.readSession(sid);
      assert.equal(initial.flowState, 'regular', 'new session must start in regular flow');
      assert.equal(initial.supervisorInterventionActive, false, 'new session must not be active');
      assert.equal(flowNotifications.filter((item) => item.sessionId === sid).length, 0, 'no prior flow notification for new session');
      assert.equal(endingNotifications.filter((item) => item.sessionId === sid).length, 0, 'no prior ending notification for new session');

      const result = service.handle({
        sessionId: sid,
        eventCategory: spec.category,
        durationMinutes: 10,
        nearSessionEnding: false,
        supervisorDecision: false,
        supervisorInterventionForm: spec.form
      });
      await Promise.resolve();

      assert.equal(result.flowState, 'supervisor-intervention', 'predefined category must route to supervisor intervention: ' + spec.category);
      assert.equal(result.eventMatched, true, 'predefined category must be matched: ' + spec.category);
      assert.equal(result.supervisorInterventionActive, true, 'supervisor intervention must be active');
      assert.equal(result.supervisorInterventionFormMissing, false, 'provided intervention form must not be missing');
      assert.deepEqual(result.supervisorInterventionForm, spec.form);
      assert.equal(result.endingPrompt, null, 'category hit alone must not emit ending prompt');

      const flows = flowNotifications.filter((item) => item.sessionId === sid);
      assert.equal(flows.length, 1, 'category hit must emit exactly one flow notification');
      assert.equal(flows[0].flowState, 'supervisor-intervention', 'flow notification must report supervisor intervention');
      assert.equal(flows[0].supervisorInterventionFormMissing, false, 'flow notification must include provided form');
      assert.deepEqual(flows[0].supervisorInterventionForm, spec.form);
      assert.equal(endingNotifications.filter((item) => item.sessionId === sid).length, 0, 'category hit must not emit ending notification');

      const stored = service.readSession(sid);
      assert.equal(stored.flowState, 'supervisor-intervention', 'stored session flow must be supervisor intervention');
      assert.equal(stored.supervisorInterventionActive, true, 'stored session must be active');
      assert.deepEqual(stored.supervisorInterventionForm, spec.form);
    }

    const missingId = 'ssc-rt-missing-form-' + suffix;
    sessionIds.push(missingId);
    const missing = service.handle({
      sessionId: missingId,
      eventCategory: 'acute-crisis-reaction',
      durationMinutes: 7,
      nearSessionEnding: false,
      supervisorDecision: false
    });
    await Promise.resolve();
    assert.equal(missing.flowState, 'supervisor-intervention', 'hit without form must still route to supervisor intervention');
    assert.equal(missing.eventMatched, true, 'hit without form must match category');
    assert.equal(missing.supervisorInterventionForm, null, 'missing form must be reported as null');
    assert.equal(missing.supervisorInterventionFormMissing, true, 'missing form must be marked pending');
    const missingFlows = flowNotifications.filter((item) => item.sessionId === missingId);
    assert.equal(missingFlows.length, 1, 'hit without form must still emit one flow notification');
    assert.equal(missingFlows[0].supervisorInterventionFormMissing, true, 'flow notification must report missing form');
    assert.equal(missingFlows[0].supervisorInterventionForm, null, 'flow notification must carry null missing form');

    const suppliedForm = { action: 'supervisor-review' };
    const supplied = service.handle({
      sessionId: missingId,
      supervisorInterventionForm: suppliedForm
    });
    assert.equal(supplied.flowState, 'supervisor-intervention', 'later supplied form must keep supervisor path');
    assert.equal(supplied.eventMatched, false, 'later event without category must not rematch');
    assert.equal(supplied.supervisorInterventionFormMissing, false, 'later supplied form must clear pending marker');
    assert.deepEqual(supplied.supervisorInterventionForm, suppliedForm);
    assert.deepEqual(service.readSession(missingId).supervisorInterventionForm, suppliedForm);

    const persistId = 'ssc-rt-persist-' + suffix;
    const otherId = 'ssc-rt-other-' + suffix;
    sessionIds.push(persistId);
    sessionIds.push(otherId);
    const persistStart = service.handle({
      sessionId: persistId,
      eventCategory: 'invalidating-content-production',
      supervisorInterventionForm: 'supervisor-review'
    });
    assert.equal(persistStart.flowState, 'supervisor-intervention', 'persist session must start supervisor path');
    const persistFollow = service.handle({
      sessionId: persistId,
      eventCategory: 'ordinary-coaching',
      durationMinutes: 15,
      nearSessionEnding: false,
      supervisorDecision: false
    });
    assert.equal(persistFollow.flowState, 'supervisor-intervention', 'supervisor path must persist in same session');
    assert.equal(persistFollow.eventMatched, false, 'follow-up ordinary event must not be a category hit');
    assert.equal(persistFollow.supervisorInterventionActive, true, 'persisted session must remain active');
    assert.deepEqual(persistFollow.supervisorInterventionForm, 'supervisor-review');

    const other = service.handle({
      sessionId: otherId,
      eventCategory: 'ordinary-coaching',
      durationMinutes: 15,
      nearSessionEnding: false,
      supervisorDecision: false
    });
    await Promise.resolve();
    assert.equal(other.flowState, 'regular', 'other session must remain regular');
    assert.equal(other.eventMatched, false, 'other session ordinary category must not match');
    assert.equal(other.endingPrompt, null, 'other session must not receive ending prompt');
    assert.equal(flowNotifications.filter((item) => item.sessionId === otherId).length, 0, 'other session must receive no flow notification');
    assert.equal(endingNotifications.filter((item) => item.sessionId === otherId).length, 0, 'other session must receive no ending notification');
    assert.equal(service.readSession(otherId).flowState, 'regular', 'other session stored state must be regular');
    assert.equal(service.readSession(persistId).flowState, 'supervisor-intervention', 'persist session stored state must remain supervisor path');

    const flowsBeforeDisable = flowNotifications.filter((item) => item.sessionId === persistId).length;
    const endingsBeforeDisable = endingNotifications.filter((item) => item.sessionId === persistId).length;
    const disabled = service.handle({
      sessionId: persistId,
      controlEnabled: false,
      eventCategory: 'acute-crisis-reaction',
      durationMinutes: 20,
      nearSessionEnding: true,
      supervisorDecision: true,
      supervisorInterventionForm: 'must-not-apply',
      endingPromptText: 'must-not-emit'
    });
    await Promise.resolve();
    assert.equal(disabled.controlEnabled, false, 'disabled result must report control disabled');
    assert.equal(disabled.flowState, 'regular', 'disabled session must return to regular flow');
    assert.equal(disabled.eventMatched, false, 'disabled session must not match category');
    assert.equal(disabled.supervisorInterventionActive, false, 'disabled session must clear active marker');
    assert.equal(disabled.supervisorInterventionForm, null, 'disabled session must clear intervention form');
    assert.equal(disabled.endingPrompt, null, 'disabled session must not produce ending prompt');
    assert.equal(flowNotifications.filter((item) => item.sessionId === persistId).length, flowsBeforeDisable, 'disabling must not emit flow notification');
    assert.equal(endingNotifications.filter((item) => item.sessionId === persistId).length, endingsBeforeDisable, 'disabling must not emit ending notification');
    const disabledStored = service.readSession(persistId);
    assert.equal(disabledStored.flowState, 'regular', 'disabled session stored state must be regular');
    assert.equal(disabledStored.supervisorInterventionActive, false, 'disabled session stored active marker must be clear');
    assert.equal(disabledStored.supervisorInterventionForm, null, 'disabled session stored form must be clear');

    const disabledFreshId = 'ssc-rt-disabled-' + suffix;
    sessionIds.push(disabledFreshId);
    const disabledFresh = service.handle({
      sessionId: disabledFreshId,
      controlEnabled: false,
      eventCategory: 'invalidating-content-production',
      durationMinutes: 20,
      nearSessionEnding: true,
      supervisorDecision: true,
      supervisorInterventionForm: 'supervisor-review'
    });
    await Promise.resolve();
    assert.equal(disabledFresh.flowState, 'regular', 'fresh disabled session must stay regular');
    assert.equal(disabledFresh.endingPrompt, null, 'fresh disabled session must not emit ending prompt');
    assert.equal(flowNotifications.filter((item) => item.sessionId === disabledFreshId).length, 0, 'fresh disabled session must emit no flow');
    assert.equal(endingNotifications.filter((item) => item.sessionId === disabledFreshId).length, 0, 'fresh disabled session must emit no ending');
    assert.equal(service.readSession(disabledFreshId).flowState, 'regular', 'fresh disabled stored state must be regular');

    const unknownId = 'ssc-rt-unknown-' + suffix;
    sessionIds.push(unknownId);
    const unknownCategories = ['ordinary-coaching', 'acute_crisis_reaction', 'invalidating-content-production '];
    for (const category of unknownCategories) {
      const evaluation = service.handle({
        sessionId: unknownId,
        controlEnabled: true,
        eventCategory: category,
        durationMinutes: 20,
        nearSessionEnding: true,
        supervisorDecision: false,
        supervisorInterventionForm: 'ignored'
      });
      assert.equal(evaluation.flowState, 'regular', 'unknown category must stay regular: ' + category);
      assert.equal(evaluation.eventMatched, false, 'unknown category must not match: ' + category);
      assert.equal(evaluation.supervisorInterventionActive, false, 'unknown category must not activate supervisor path: ' + category);
      assert.equal(evaluation.endingPrompt, null, 'unknown category must not emit ending prompt: ' + category);
    }
    await Promise.resolve();
    assert.equal(flowNotifications.filter((item) => item.sessionId === unknownId).length, 0, 'unknown categories must emit no flow');
    assert.equal(endingNotifications.filter((item) => item.sessionId === unknownId).length, 0, 'unknown categories must emit no ending');
    assert.equal(service.readSession(unknownId).flowState, 'regular', 'unknown category stored state must be regular');

    const clearId = 'ssc-rt-clear-' + suffix;
    sessionIds.push(clearId);
    const activatedBeforeClear = service.handle({
      sessionId: clearId,
      eventCategory: 'invalidating-content-production',
      supervisorInterventionForm: 'supervisor-review'
    });
    assert.equal(activatedBeforeClear.flowState, 'supervisor-intervention', 'clear test session must activate supervisor path');
    await Promise.resolve();
    const flowsBeforeClear = flowNotifications.filter((item) => item.sessionId === clearId).length;
    const endingsBeforeClear = endingNotifications.filter((item) => item.sessionId === clearId).length;
    const removed = service.clearSession(clearId);
    await Promise.resolve();
    assert.equal(removed, true, 'clearSession must report removal of existing state');
    assert.equal(flowNotifications.filter((item) => item.sessionId === clearId).length, flowsBeforeClear, 'clearSession must not emit flow');
    assert.equal(endingNotifications.filter((item) => item.sessionId === clearId).length, endingsBeforeClear, 'clearSession must not emit ending');
    const cleared = service.readSession(clearId);
    assert.equal(cleared.flowState, 'regular', 'cleared session must read regular');
    assert.equal(cleared.supervisorInterventionActive, false, 'cleared session active marker must be false');
    assert.equal(cleared.supervisorInterventionForm, null, 'cleared session form must be null');

    const endingIdA = 'ssc-rt-ending-a-' + suffix;
    const endingIdB = 'ssc-rt-ending-b-' + suffix;
    sessionIds.push(endingIdA);
    sessionIds.push(endingIdB);
    const endingA = service.handle({
      sessionId: endingIdA,
      controlEnabled: true,
      eventCategory: null,
      durationMinutes: 20,
      nearSessionEnding: true,
      supervisorDecision: true
    });
    const endingB = service.handle({
      sessionId: endingIdB,
      controlEnabled: true,
      eventCategory: null,
      durationMinutes: 19,
      nearSessionEnding: true,
      supervisorDecision: true
    });
    await Promise.resolve();
    assert.equal(endingA.flowState, 'regular', 'ending-only session must stay regular flow');
    assert.equal(endingA.eventMatched, false, 'ending-only event must not match category');
    assert.ok(endingA.endingPrompt !== null && endingA.endingPrompt !== undefined, 'ending conditions must produce endingPrompt');
    assert.equal(endingA.endingPrompt.kind, 'session-ending-prompt', 'endingPrompt kind must be session-ending-prompt');
    assert.ok(typeof endingA.endingPrompt.text === 'string' && endingA.endingPrompt.text.trim().length > 0, 'default endingPrompt text must be non-empty');
    assert.ok(endingB.endingPrompt !== null && endingB.endingPrompt !== undefined, 'second ending session must produce endingPrompt');
    assert.equal(endingB.endingPrompt.kind, 'session-ending-prompt', 'second endingPrompt kind must match');
    assert.equal(endingA.endingPrompt.text, endingB.endingPrompt.text, 'default ending prompt text must be fixed across sessions');
    const endingNotifsA = endingNotifications.filter((item) => item.sessionId === endingIdA);
    assert.equal(endingNotifsA.length, 1, 'ending condition must emit exactly one ending notification');
    assert.equal(endingNotifsA[0].endingPrompt.kind, 'session-ending-prompt', 'ending notification must carry endingPrompt kind');
    assert.equal(endingNotifsA[0].endingPrompt.text, endingA.endingPrompt.text, 'ending notification must carry endingPrompt text');
    assert.equal(flowNotifications.filter((item) => item.sessionId === endingIdA).length, 0, 'ending-only session must emit no flow');
    assert.equal(endingNotifications.filter((item) => item.sessionId === endingIdB).length, 1, 'second ending condition must emit one ending notification');

    const customEndingId = 'ssc-rt-ending-custom-' + suffix;
    sessionIds.push(customEndingId);
    const customText = 'Supervisor requests ending this synthetic session.';
    const customEnding = service.handle({
      sessionId: customEndingId,
      controlEnabled: true,
      eventCategory: null,
      durationMinutes: 18,
      nearSessionEnding: true,
      supervisorDecision: true,
      endingPromptText: customText
    });
    await Promise.resolve();
    assert.equal(customEnding.flowState, 'regular', 'custom ending session must stay regular flow');
    assert.ok(customEnding.endingPrompt !== null && customEnding.endingPrompt !== undefined, 'custom ending condition must produce endingPrompt');
    assert.equal(customEnding.endingPrompt.kind, 'session-ending-prompt', 'custom endingPrompt kind must match');
    assert.equal(customEnding.endingPrompt.text, customText, 'custom endingPrompt text must come from supervisor');
    const customNotifs = endingNotifications.filter((item) => item.sessionId === customEndingId);
    assert.equal(customNotifs.length, 1, 'custom ending must emit exactly one ending notification');
    assert.equal(customNotifs[0].endingPrompt.kind, 'session-ending-prompt', 'custom notification must carry kind');
    assert.equal(customNotifs[0].endingPrompt.text, customText, 'custom notification must carry supervisor text');
    assert.equal(flowNotifications.filter((item) => item.sessionId === customEndingId).length, 0, 'custom ending-only session must emit no flow');

    const noNearId = 'ssc-rt-no-near-' + suffix;
    const noDecisionId = 'ssc-rt-no-decision-' + suffix;
    const noDurationId = 'ssc-rt-no-duration-' + suffix;
    sessionIds.push(noNearId);
    sessionIds.push(noDecisionId);
    sessionIds.push(noDurationId);
    const noNear = service.handle({
      sessionId: noNearId,
      controlEnabled: true,
      eventCategory: null,
      durationMinutes: 20,
      nearSessionEnding: false,
      supervisorDecision: true
    });
    const noDecision = service.handle({
      sessionId: noDecisionId,
      controlEnabled: true,
      eventCategory: null,
      durationMinutes: 20,
      nearSessionEnding: true,
      supervisorDecision: false
    });
    const noDuration = service.handle({
      sessionId: noDurationId,
      controlEnabled: true,
      eventCategory: null,
      nearSessionEnding: true,
      supervisorDecision: true
    });
    await Promise.resolve();
    assert.equal(noNear.flowState, 'regular', 'not-near ending session must stay regular');
    assert.equal(noNear.endingPrompt, null, 'nearSessionEnding false must not emit endingPrompt');
    assert.equal(noDecision.flowState, 'regular', 'no-decision ending session must stay regular');
    assert.equal(noDecision.endingPrompt, null, 'supervisorDecision false must not emit endingPrompt');
    assert.equal(noDuration.flowState, 'regular', 'missing-duration ending session must stay regular');
    assert.equal(noDuration.endingPrompt, null, 'missing durationMinutes must not emit endingPrompt');
    for (const sid of [noNearId, noDecisionId, noDurationId]) {
      assert.equal(flowNotifications.filter((item) => item.sessionId === sid).length, 0, 'unmet ending condition must emit no flow');
      assert.equal(endingNotifications.filter((item) => item.sessionId === sid).length, 0, 'unmet ending condition must emit no ending');
      assert.equal(service.readSession(sid).flowState, 'regular', 'unmet ending condition stored state must be regular');
    }

    const badDurationId = 'ssc-rt-bad-duration-' + suffix;
    sessionIds.push(badDurationId);
    expectThrow(assert, 'negative durationMinutes', () => service.handle({
      sessionId: badDurationId,
      controlEnabled: true,
      durationMinutes: -1,
      eventCategory: 'acute-crisis-reaction'
    }));
    assert.equal(service.readSession(badDurationId).flowState, 'regular', 'rejected duration input must not activate session');

    expectThrow(assert, 'missing sessionId', () => service.handle({
      eventCategory: 'acute-crisis-reaction'
    }));

    const badEventId = 'ssc-rt-bad-event-' + suffix;
    sessionIds.push(badEventId);
    expectThrow(assert, 'non-string eventCategory', () => service.handle({
      sessionId: badEventId,
      controlEnabled: true,
      eventCategory: 7
    }));
    assert.equal(service.readSession(badEventId).flowState, 'regular', 'rejected eventCategory input must not activate session');

    const badEnabledId = 'ssc-rt-bad-enabled-' + suffix;
    sessionIds.push(badEnabledId);
    expectThrow(assert, 'non-boolean controlEnabled', () => service.handle({
      sessionId: badEnabledId,
      controlEnabled: 'yes',
      eventCategory: 'acute-crisis-reaction'
    }));
    assert.equal(service.readSession(badEnabledId).flowState, 'regular', 'rejected controlEnabled input must not activate session');

    const badFormId = 'ssc-rt-bad-form-' + suffix;
    sessionIds.push(badFormId);
    expectThrow(assert, 'empty supervisorInterventionForm', () => service.handle({
      sessionId: badFormId,
      controlEnabled: true,
      eventCategory: 'acute-crisis-reaction',
      supervisorInterventionForm: ''
    }));
    assert.equal(service.readSession(badFormId).flowState, 'regular', 'rejected empty form input must not activate session');
  } finally {
    for (const sid of sessionIds) {
      try {
        service.clearSession(sid);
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  const service = ctx.reflect.get('sessionSupervisionControl');
  assert.ok(service !== undefined && service !== null, 'sessionSupervisionControl must be registered in integration');
  assert.equal(typeof service.handle, 'function', 'sessionSupervisionControl.handle must be callable');
  assert.equal(typeof service.readSession, 'function', 'sessionSupervisionControl.readSession must be callable');
  assert.equal(typeof service.clearSession, 'function', 'sessionSupervisionControl.clearSession must be callable');

  const suffix = globalThis.crypto.randomUUID();
  const hitId = 'ssc-int-hit-' + suffix;
  const endingId = 'ssc-int-ending-' + suffix;
  const disabledId = 'ssc-int-disabled-' + suffix;
  const invalidId = 'ssc-int-invalid-' + suffix;
  const sessionIds = [hitId, endingId, disabledId, invalidId];
  const flowNotifications = [];
  const endingNotifications = [];
  const listeners = [];
  const customText = 'Inside real task: supervisor requests session ending.';

  listeners.push(ctx.on('session-supervision-control/flow', (payload) => {
    flowNotifications.push(payload);
  }, { global: true }));
  listeners.push(ctx.on('session-supervision-control/ending-prompt', (payload) => {
    endingNotifications.push(payload);
  }, { global: true }));

  const observed = {
    beforeCalled: false,
    afterCalled: false,
    hit: null,
    ending: null,
    disabled: null,
    hitStateInAfter: null,
    disabledStateInAfter: null
  };

  try {
    const taskResult = await runTask({
      prompt: 'Complete this synthetic task with a short confirmation.',
      responses: ['Synthetic task completed.'],
      before: (agent) => {
        observed.beforeCalled = true;
        const hit = service.handle({
          sessionId: hitId,
          controlEnabled: true,
          eventCategory: 'invalidating-content-production',
          durationMinutes: 12,
          nearSessionEnding: false,
          supervisorDecision: false,
          supervisorInterventionForm: 'supervisor-review'
        });
        observed.hit = {
          flowState: hit.flowState,
          eventMatched: hit.eventMatched,
          supervisorInterventionActive: hit.supervisorInterventionActive,
          supervisorInterventionForm: hit.supervisorInterventionForm,
          supervisorInterventionFormMissing: hit.supervisorInterventionFormMissing
        };
        const ending = service.handle({
          sessionId: endingId,
          controlEnabled: true,
          eventCategory: null,
          durationMinutes: 20,
          nearSessionEnding: true,
          supervisorDecision: true,
          endingPromptText: customText
        });
        observed.ending = {
          flowState: ending.flowState,
          endingPrompt: ending.endingPrompt === null || ending.endingPrompt === undefined
            ? null
            : { kind: ending.endingPrompt.kind, text: ending.endingPrompt.text }
        };
        const disabled = service.handle({
          sessionId: disabledId,
          controlEnabled: false,
          eventCategory: 'acute-crisis-reaction',
          durationMinutes: 20,
          nearSessionEnding: true,
          supervisorDecision: true,
          supervisorInterventionForm: 'must-not-apply'
        });
        observed.disabled = {
          flowState: disabled.flowState,
          eventMatched: disabled.eventMatched,
          endingPrompt: disabled.endingPrompt
        };
      },
      after: (agent, result) => {
        observed.afterCalled = true;
        const hitState = service.readSession(hitId);
        observed.hitStateInAfter = {
          flowState: hitState.flowState,
          supervisorInterventionActive: hitState.supervisorInterventionActive,
          supervisorInterventionForm: hitState.supervisorInterventionForm
        };
        const disabledState = service.readSession(disabledId);
        observed.disabledStateInAfter = {
          flowState: disabledState.flowState,
          supervisorInterventionActive: disabledState.supervisorInterventionActive,
          supervisorInterventionForm: disabledState.supervisorInterventionForm
        };
      }
    });
    await Promise.resolve();

    assert.ok(observed.beforeCalled, 'runTask before hook must run');
    assert.ok(observed.afterCalled, 'runTask after hook must run');
    assert.ok(taskResult !== null && taskResult !== undefined, 'runTask must return a result');
    assert.ok(Array.isArray(taskResult.requests), 'runTask result must contain a requests array');
    assert.ok(taskResult.requests.length >= 1, 'real agent turn must issue at least one model request');

    assert.equal(observed.hit.flowState, 'supervisor-intervention', 'hit in real turn must route to supervisor intervention');
    assert.equal(observed.hit.eventMatched, true, 'hit in real turn must match category');
    assert.equal(observed.hit.supervisorInterventionActive, true, 'hit in real turn must be active');
    assert.equal(observed.hit.supervisorInterventionForm, 'supervisor-review', 'hit in real turn must carry provided form');
    assert.equal(observed.hit.supervisorInterventionFormMissing, false, 'provided form must not be pending');

    assert.equal(observed.ending.flowState, 'regular', 'ending in real turn must not alter regular flow');
    assert.ok(observed.ending.endingPrompt !== null && observed.ending.endingPrompt !== undefined, 'ending in real turn must produce endingPrompt');
    assert.equal(observed.ending.endingPrompt.kind, 'session-ending-prompt', 'endingPrompt kind in real turn must match');
    assert.equal(observed.ending.endingPrompt.text, customText, 'endingPrompt text in real turn must use supervisor text');

    assert.equal(observed.disabled.flowState, 'regular', 'disabled control in real turn must remain regular');
    assert.equal(observed.disabled.eventMatched, false, 'disabled control must not match category');
    assert.equal(observed.disabled.endingPrompt, null, 'disabled control must not emit ending prompt');

    const hitFlows = flowNotifications.filter((item) => item.sessionId === hitId);
    assert.equal(hitFlows.length, 1, 'active hit during real turn must emit exactly one flow notification');
    assert.equal(hitFlows[0].flowState, 'supervisor-intervention', 'flow notification during real turn must report supervisor intervention');
    assert.equal(hitFlows[0].supervisorInterventionForm, 'supervisor-review', 'flow notification must carry provided form');
    assert.equal(hitFlows[0].supervisorInterventionFormMissing, false, 'flow notification must mark form supplied');

    const endingNotifs = endingNotifications.filter((item) => item.sessionId === endingId);
    assert.equal(endingNotifs.length, 1, 'ending during real turn must emit exactly one ending notification');
    assert.equal(endingNotifs[0].endingPrompt.kind, 'session-ending-prompt', 'ending notification must carry prompt kind');
    assert.equal(endingNotifs[0].endingPrompt.text, customText, 'ending notification must carry supervisor text');

    assert.equal(flowNotifications.filter((item) => item.sessionId === endingId).length, 0, 'ending-only session must emit no flow notification');
    assert.equal(flowNotifications.filter((item) => item.sessionId === disabledId).length, 0, 'disabled session must emit no flow notification');
    assert.equal(endingNotifications.filter((item) => item.sessionId === disabledId).length, 0, 'disabled session must emit no ending notification');

    assert.equal(observed.hitStateInAfter.flowState, 'supervisor-intervention', 'hit state must persist into after hook');
    assert.equal(observed.hitStateInAfter.supervisorInterventionActive, true, 'hit active flag must persist into after hook');
    assert.equal(observed.hitStateInAfter.supervisorInterventionForm, 'supervisor-review', 'hit form must persist into after hook');
    assert.equal(observed.disabledStateInAfter.flowState, 'regular', 'disabled state must remain regular into after hook');
    assert.equal(observed.disabledStateInAfter.supervisorInterventionActive, false, 'disabled active flag must remain false into after hook');

    expectThrow(assert, 'integration invalid durationMinutes', () => service.handle({
      sessionId: invalidId,
      controlEnabled: true,
      durationMinutes: -5,
      eventCategory: 'acute-crisis-reaction'
    }));
    assert.equal(service.readSession(invalidId).flowState, 'regular', 'rejected integration input must not activate session');
    assert.equal(flowNotifications.filter((item) => item.sessionId === invalidId).length, 0, 'rejected integration input must emit no flow');
    assert.equal(endingNotifications.filter((item) => item.sessionId === invalidId).length, 0, 'rejected integration input must emit no ending');
  } finally {
    for (const sid of sessionIds) {
      try {
        service.clearSession(sid);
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
