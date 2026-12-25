function expectThrow(assert, fn, pattern, label) {
  let error = null;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  assert.ok(error, label + ': expected an error');
  const text = String(error && error.message ? error.message : error);
  assert.ok(pattern.test(text), label + ': unexpected error message: ' + text);
}

function sessionIdFromAgent(agent, fallback) {
  if (agent && typeof agent.sessionId === 'string' && agent.sessionId.length > 0) {
    return agent.sessionId;
  }
  if (agent && agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) {
    return agent.session.id;
  }
  if (agent && typeof agent.id === 'string' && agent.id.length > 0) {
    return agent.id;
  }
  return fallback;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('criticFeedbackRoundLimit');
  assert.ok(service, 'criticFeedbackRoundLimit service is not registered');
  assert.equal(typeof service.configure, 'function');
  assert.equal(typeof service.recordAgentResponse, 'function');
  assert.equal(typeof service.recordCriticFeedback, 'function');
  assert.equal(typeof service.getDecision, 'function');
  assert.equal(typeof service.clear, 'function');

  const rid = globalThis.crypto.randomUUID();
  const sidOn = 'critic-limit-rt-on-' + rid;
  const sidOff = 'critic-limit-rt-off-' + rid;
  const sidApp = 'critic-limit-rt-app-' + rid;
  const sidCustom = 'critic-limit-rt-custom-' + rid;
  const sidBad = 'critic-limit-rt-bad-' + rid;
  const sidDefault = 'critic-limit-rt-default-' + rid;

  try {
    const def = service.getDecision(sidDefault);
    assert.equal(def.round, 0);
    assert.equal(def.limit, 5);
    assert.equal(def.enabled, true);
    assert.equal(def.accepted, false);
    assert.equal(def.ended, false);
    assert.equal(def.action, 'revise');
    assert.equal(def.shouldRevise, true);
    assert.equal(def.shouldSubmitToCritic, true);

    const defCfg = service.configure(sidDefault, {});
    assert.equal(defCfg.limit, 5);
    assert.equal(defCfg.enabled, true);
    assert.equal(defCfg.round, 0);

    const cfgOn = service.configure(sidOn, { limit: 5, enabled: true });
    assert.equal(cfgOn.limit, 5);
    assert.equal(cfgOn.enabled, true);
    assert.equal(cfgOn.round, 0);

    const respOn = { text: 'synthetic-draft-on', runId: rid };
    let d = service.recordAgentResponse(sidOn, respOn);
    assert.equal(d.round, 0);
    assert.equal(d.accepted, false);
    assert.equal(d.acceptedResponse, null);

    for (let i = 1; i <= 4; i += 1) {
      d = service.recordCriticFeedback(sidOn, { approved: false });
      assert.equal(d.round, i);
      assert.equal(d.approved, false);
      assert.equal(d.forcedAccept, false);
      assert.equal(d.ended, false);
      assert.equal(d.accepted, false);
      assert.equal(d.action, 'revise');
      assert.equal(d.shouldRevise, true);
      assert.equal(d.shouldSubmitToCritic, true);
      assert.equal(d.acceptedResponse, null);
    }

    d = service.recordCriticFeedback(sidOn, { approved: false });
    assert.equal(d.round, 5);
    assert.equal(d.approved, false);
    assert.equal(d.forcedAccept, true);
    assert.equal(d.ended, true);
    assert.equal(d.accepted, true);
    assert.equal(d.action, 'force-accept');
    assert.equal(d.shouldRevise, false);
    assert.equal(d.shouldSubmitToCritic, false);
    assert.deepEqual(d.acceptedResponse, respOn);

    const afterEnd = service.recordCriticFeedback(sidOn, { approved: false });
    assert.equal(afterEnd.round, 5);
    assert.equal(afterEnd.forcedAccept, true);
    assert.equal(afterEnd.ended, true);
    assert.equal(afterEnd.action, 'force-accept');

    const frozen = service.recordAgentResponse(sidOn, { text: 'should-not-replace', runId: rid });
    assert.equal(frozen.round, 5);
    assert.equal(frozen.forcedAccept, true);
    assert.deepEqual(frozen.acceptedResponse, respOn);

    const cfgOff = service.configure(sidOff, { limit: 5, enabled: false });
    assert.equal(cfgOff.limit, 5);
    assert.equal(cfgOff.enabled, false);
    const respOff = { text: 'synthetic-draft-off', runId: rid };
    service.recordAgentResponse(sidOff, respOff);
    let off = null;
    for (let i = 1; i <= 5; i += 1) {
      off = service.recordCriticFeedback(sidOff, { approved: false });
      assert.equal(off.round, i);
      assert.equal(off.approved, false);
      assert.equal(off.forcedAccept, false);
      assert.equal(off.ended, false);
      assert.equal(off.accepted, false);
      assert.equal(off.action, 'revise');
      assert.equal(off.shouldRevise, true);
      assert.equal(off.shouldSubmitToCritic, true);
      assert.equal(off.acceptedResponse, null);
    }

    const onRead = service.getDecision(sidOn);
    assert.equal(onRead.round, 5);
    assert.equal(onRead.forcedAccept, true);
    assert.equal(onRead.ended, true);
    const offRead = service.getDecision(sidOff);
    assert.equal(offRead.round, 5);
    assert.equal(offRead.forcedAccept, false);
    assert.equal(offRead.ended, false);

    service.configure(sidApp, { limit: 5, enabled: true });
    const respApp = { text: 'synthetic-draft-app', runId: rid };
    service.recordAgentResponse(sidApp, respApp);
    service.recordCriticFeedback(sidApp, { approved: false });
    service.recordCriticFeedback(sidApp, { approved: false });
    const app = service.recordCriticFeedback(sidApp, { approved: true });
    assert.equal(app.round, 3);
    assert.equal(app.approved, true);
    assert.equal(app.forcedAccept, false);
    assert.equal(app.ended, true);
    assert.equal(app.accepted, true);
    assert.equal(app.action, 'accept');
    assert.equal(app.shouldRevise, false);
    assert.equal(app.shouldSubmitToCritic, false);
    assert.deepEqual(app.acceptedResponse, respApp);
    const appAfter = service.recordCriticFeedback(sidApp, { approved: false });
    assert.equal(appAfter.round, 3);
    assert.equal(appAfter.approved, true);
    assert.equal(appAfter.ended, true);

    service.configure(sidCustom, { limit: 2, enabled: true });
    service.recordAgentResponse(sidCustom, { text: 'synthetic-custom', runId: rid });
    const custom1 = service.recordCriticFeedback(sidCustom, { approved: false });
    assert.equal(custom1.round, 1);
    assert.equal(custom1.forcedAccept, false);
    assert.equal(custom1.ended, false);
    assert.equal(custom1.shouldRevise, true);
    const custom2 = service.recordCriticFeedback(sidCustom, { approved: false });
    assert.equal(custom2.round, 2);
    assert.equal(custom2.forcedAccept, true);
    assert.equal(custom2.ended, true);
    assert.equal(custom2.accepted, true);
    assert.equal(custom2.action, 'force-accept');

    expectThrow(assert, () => service.configure(sidBad, { limit: 0 }), /limit/, 'configure rejects zero limit');
    expectThrow(assert, () => service.configure(sidBad, { limit: 2.5 }), /limit/, 'configure rejects fractional limit');
    expectThrow(assert, () => service.configure(sidBad, { limit: '5' }), /limit/, 'configure rejects string limit');
    expectThrow(assert, () => service.configure(sidBad, { enabled: 'yes' }), /enabled/, 'configure rejects non-boolean enabled');
    expectThrow(assert, () => service.configure('', { limit: 5 }), /sessionId/, 'configure rejects empty sessionId');
    expectThrow(assert, () => service.recordCriticFeedback(sidBad, { approved: 'yes' }), /approved/, 'feedback rejects non-boolean approved');
    expectThrow(assert, () => service.recordCriticFeedback(sidBad, null), /approved/, 'feedback rejects null');
    expectThrow(assert, () => service.clear(''), /sessionId/, 'clear rejects empty sessionId');

    service.clear(sidOn);
    const reset = service.getDecision(sidOn);
    assert.equal(reset.round, 0);
    assert.equal(reset.forcedAccept, false);
    assert.equal(reset.ended, false);
    assert.equal(reset.accepted, false);
  } finally {
    service.clear(sidOn);
    service.clear(sidOff);
    service.clear(sidApp);
    service.clear(sidCustom);
    service.clear(sidBad);
    service.clear(sidDefault);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('criticFeedbackRoundLimit');
  assert.ok(service, 'criticFeedbackRoundLimit service is not registered');
  assert.equal(typeof service.configure, 'function');
  assert.equal(typeof service.recordAgentResponse, 'function');
  assert.equal(typeof service.recordCriticFeedback, 'function');
  assert.equal(typeof service.getDecision, 'function');
  assert.equal(typeof service.clear, 'function');

  const rid = globalThis.crypto.randomUUID();
  const expectedOn = { text: 'accepted-during-integration', runId: rid };
  const expectedOff = { text: 'not-forced-during-integration', runId: rid };

  let sidOn = null;
  let sidOff = null;
  let snap0On = null;
  let snap0Off = null;
  let snap4On = null;
  let snap4Off = null;
  let snapBeforeFinalOn = null;
  let snapBeforeFinalOff = null;
  let snap5On = null;
  let snap5Off = null;
  let snapAfterEnd = null;
  let snapReadOn = null;
  let hookError = null;

  const before = (agent) => {
    try {
      const base = sessionIdFromAgent(agent, 'critic-limit-int-' + rid);
      sidOn = base;
      sidOff = base + ':disabled:' + rid;
      snap0On = service.configure(sidOn, { limit: 5, enabled: true });
      snap0Off = service.configure(sidOff, { limit: 5, enabled: false });
      service.recordAgentResponse(sidOn, { text: 'seed-on', runId: rid });
      service.recordAgentResponse(sidOff, { text: 'seed-off', runId: rid });
      for (let i = 1; i <= 4; i += 1) {
        snap4On = service.recordCriticFeedback(sidOn, { approved: false });
        snap4Off = service.recordCriticFeedback(sidOff, { approved: false });
      }
    } catch (error) {
      hookError = error;
    }
  };

  const after = (agent, taskResult) => {
    try {
      snapBeforeFinalOn = service.getDecision(sidOn);
      snapBeforeFinalOff = service.getDecision(sidOff);
      service.recordAgentResponse(sidOn, expectedOn);
      service.recordAgentResponse(sidOff, expectedOff);
      snap5On = service.recordCriticFeedback(sidOn, { approved: false });
      snapAfterEnd = service.recordCriticFeedback(sidOn, { approved: false });
      snapReadOn = service.getDecision(sidOn);
      snap5Off = service.recordCriticFeedback(sidOff, { approved: false });
    } catch (error) {
      hookError = error;
    }
  };

  try {
    const result = await runTask({
      prompt: '请输出一个简短的完成确认。',
      responses: ['完成确认：已处理该合成任务。'],
      before,
      after
    });

    assert.ok(!hookError, hookError ? String(hookError.message || hookError) : 'no hook error');
    assert.ok(result && result.requests && result.requests.length >= 1, 'runTask must issue at least one request');
    assert.ok(sidOn, 'before hook must have prepared a session id');
    assert.ok(sidOff, 'before hook must have prepared a separate disabled session id');

    assert.ok(snap0On, 'enabled configuration decision must be available');
    assert.equal(snap0On.round, 0);
    assert.equal(snap0On.limit, 5);
    assert.equal(snap0On.enabled, true);
    assert.equal(snap0On.ended, false);
    assert.ok(snap0Off, 'disabled configuration decision must be available');
    assert.equal(snap0Off.round, 0);
    assert.equal(snap0Off.limit, 5);
    assert.equal(snap0Off.enabled, false);
    assert.equal(snap0Off.ended, false);

    assert.ok(snap4On, 'enabled scenario must record four feedback rounds');
    assert.equal(snap4On.round, 4);
    assert.equal(snap4On.forcedAccept, false);
    assert.equal(snap4On.ended, false);
    assert.equal(snap4On.shouldRevise, true);
    assert.ok(snap4Off, 'disabled scenario must record four feedback rounds');
    assert.equal(snap4Off.round, 4);
    assert.equal(snap4Off.forcedAccept, false);
    assert.equal(snap4Off.ended, false);
    assert.equal(snap4Off.shouldRevise, true);

    assert.ok(snapBeforeFinalOn, 'enabled decision must remain readable during the real turn');
    assert.equal(snapBeforeFinalOn.round, 4);
    assert.equal(snapBeforeFinalOn.forcedAccept, false);
    assert.equal(snapBeforeFinalOn.ended, false);
    assert.equal(snapBeforeFinalOn.accepted, false);
    assert.ok(snapBeforeFinalOff, 'disabled decision must remain readable during the real turn');
    assert.equal(snapBeforeFinalOff.round, 4);
    assert.equal(snapBeforeFinalOff.forcedAccept, false);
    assert.equal(snapBeforeFinalOff.ended, false);

    assert.ok(snap5On, 'fifth feedback decision must be available');
    assert.equal(snap5On.round, 5);
    assert.equal(snap5On.approved, false);
    assert.equal(snap5On.forcedAccept, true);
    assert.equal(snap5On.ended, true);
    assert.equal(snap5On.accepted, true);
    assert.equal(snap5On.action, 'force-accept');
    assert.equal(snap5On.shouldRevise, false);
    assert.equal(snap5On.shouldSubmitToCritic, false);
    assert.deepEqual(snap5On.acceptedResponse, expectedOn);

    assert.ok(snapAfterEnd, 'post-end feedback decision must be available');
    assert.equal(snapAfterEnd.round, 5);
    assert.equal(snapAfterEnd.forcedAccept, true);
    assert.equal(snapAfterEnd.ended, true);

    assert.ok(snapReadOn, 'getDecision must be readable during the real turn');
    assert.equal(snapReadOn.round, 5);
    assert.equal(snapReadOn.forcedAccept, true);
    assert.equal(snapReadOn.accepted, true);
    assert.deepEqual(snapReadOn.acceptedResponse, expectedOn);

    assert.ok(snap5Off, 'disabled fifth feedback decision must be available');
    assert.equal(snap5Off.round, 5);
    assert.equal(snap5Off.forcedAccept, false);
    assert.equal(snap5Off.ended, false);
    assert.equal(snap5Off.accepted, false);
    assert.equal(snap5Off.action, 'revise');
    assert.equal(snap5Off.shouldRevise, true);
    assert.equal(snap5Off.shouldSubmitToCritic, true);
    assert.equal(snap5Off.acceptedResponse, null);
  } finally {
    if (sidOn) {
      service.clear(sidOn);
    }
    if (sidOff) {
      service.clear(sidOff);
    }
  }
}
