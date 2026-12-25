export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration', 'unexpected role: ' + role);
  const service = ctx.reflect.get('medGeoRecoveryOrchestration');
  assert.ok(service && typeof service === 'object', 'orchestration service must be registered');
  assert.ok(typeof service.handleStep === 'function', 'handleStep must be a function');
  assert.ok(typeof service.getState === 'function', 'getState must be a function');
  assert.ok(typeof service.reset === 'function', 'reset must be a function');
  assert.ok(typeof service.evaluate === 'function', 'evaluate must be a function');

  const token = globalThis.crypto.randomUUID();
  const sessionId = 'geo-recovery-runtime-' + token;
  const missingSessionId = 'geo-recovery-runtime-missing-' + token;
  try {
    assert.equal(service.getState(sessionId), null, 'fresh session must have no state');

    const nonEmptyDecision = service.handleStep(sessionId, [
      { callId: 'runtime-nonempty-' + token, name: 'esearch', query: 'p53', empty: false },
    ]);
    assert.equal(nonEmptyDecision.action, 'none');
    assert.equal(nonEmptyDecision.reason, 'non-empty-results');
    assert.equal(nonEmptyDecision.query, 'p53');
    assert.equal(nonEmptyDecision.instruction, null);
    assert.equal(nonEmptyDecision.state.lastEmpty, false);
    assert.equal(nonEmptyDecision.state.lastQuery, 'p53');
    assert.equal(nonEmptyDecision.state.autoRecoveries, 0);

    const emptyDecision = service.handleStep(sessionId, [
      { callId: 'runtime-empty-' + token, name: 'esearch', query: 'p53 methylation', empty: true },
    ]);
    assert.equal(emptyDecision.action, 'continue');
    assert.equal(emptyDecision.reason, 'empty-results');
    assert.equal(emptyDecision.query, 'p53 methylation');
    assert.ok(
      typeof emptyDecision.instruction === 'string' &&
        emptyDecision.instruction.includes('p53 methylation'),
      'continuation instruction must retain original query',
    );
    const lowerInstruction = String(emptyDecision.instruction).toLowerCase();
    assert.ok(lowerInstruction.includes('reformulate'), 'instruction must request query reformulation');
    assert.ok(lowerInstruction.includes('continue'), 'instruction must request continuing search');
    assert.equal(emptyDecision.state.lastEmpty, true);
    assert.equal(emptyDecision.state.lastQuery, 'p53 methylation');
    assert.equal(emptyDecision.state.autoRecoveries, 1);
    assert.equal(service.getState(sessionId).lastEmpty, true);

    const cappedDecision = service.handleStep(sessionId, [
      { callId: 'runtime-empty-cap-' + token, name: 'esearch', query: 'p53 methylation', empty: true },
    ]);
    assert.equal(cappedDecision.action, 'none');
    assert.equal(cappedDecision.reason, 'auto-recovery-cap');
    assert.equal(cappedDecision.instruction, null);
    assert.equal(cappedDecision.state.lastEmpty, true);
    assert.equal(cappedDecision.state.autoRecoveries, 1);

    service.reset(sessionId);
    assert.equal(service.getState(sessionId), null, 'reset must clear session state');

    const resetTrigger = service.handleStep(sessionId, [
      { callId: 'runtime-reset-empty-' + token, name: 'esearch', query: 'gds aging', empty: true },
    ]);
    assert.equal(resetTrigger.action, 'continue');
    assert.equal(resetTrigger.state.autoRecoveries, 1);
    const recoveredDecision = service.handleStep(sessionId, [
      { callId: 'runtime-reset-ok-' + token, name: 'esearch', query: 'gds aging', empty: false },
    ]);
    assert.equal(recoveredDecision.action, 'none');
    assert.equal(recoveredDecision.reason, 'non-empty-results');
    assert.equal(recoveredDecision.state.lastEmpty, false);
    assert.equal(recoveredDecision.state.autoRecoveries, 0);

    const missingQueryDecision = service.handleStep(missingSessionId, [
      { callId: 'runtime-missing-' + token, name: 'esearch', query: '', empty: true },
    ]);
    assert.equal(missingQueryDecision.action, 'none');
    assert.equal(missingQueryDecision.reason, 'missing-query');
    assert.equal(missingQueryDecision.instruction, null);
    assert.equal(missingQueryDecision.state.lastEmpty, true);
    assert.equal(missingQueryDecision.state.autoRecoveries, 0);

    const invalidDecision = service.handleStep('', [
      { callId: 'runtime-invalid-' + token, name: 'esearch', query: 'p53', empty: true },
    ]);
    assert.equal(invalidDecision.action, 'none');
    assert.equal(invalidDecision.reason, 'invalid-session');
    assert.equal(invalidDecision.state, null);

    const disabledDecision = service.evaluate(
      [{ callId: 'runtime-disabled-' + token, name: 'esearch', query: 'p53', empty: true }],
      null,
      { active: false },
    );
    assert.equal(disabledDecision.action, 'none');
    assert.equal(disabledDecision.reason, 'disabled');
    assert.equal(disabledDecision.state.lastEmpty, false);
    assert.equal(disabledDecision.state.autoRecoveries, 0);
  } finally {
    service.reset(sessionId);
    service.reset(missingSessionId);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration', 'unexpected role: ' + role);
  const service = ctx.reflect.get('medGeoRecoveryOrchestration');
  assert.ok(service && typeof service === 'object', 'orchestration service must be registered');
  assert.ok(typeof service.handleStep === 'function', 'handleStep must be a function');
  assert.ok(typeof service.getState === 'function', 'getState must be a function');
  assert.ok(typeof service.reset === 'function', 'reset must be a function');

  const token = globalThis.crypto.randomUUID();
  const fallbackSessionId = 'geo-recovery-integration-' + token;
  let liveSessionId = '';
  let triggerDecision = null;
  let stateAfterTurn = null;

  try {
    const result = await runTask({
      prompt: 'Run a GEO search step and report completion.',
      responses: ['Completed the requested step.'],
      before(agent) {
        if (triggerDecision !== null) return;
        const id =
          agent && typeof agent.id === 'string' && agent.id !== '' ? agent.id : fallbackSessionId;
        liveSessionId = id;
        triggerDecision = service.handleStep(id, [
          {
            callId: 'integration-empty-' + token,
            name: 'esearch',
            query: 'p53 methylation',
            empty: true,
          },
        ]);
      },
      after(agent) {
        const id =
          liveSessionId ||
          (agent && typeof agent.id === 'string' ? agent.id : fallbackSessionId);
        stateAfterTurn = service.getState(id);
      },
    });

    assert.ok(
      result && Array.isArray(result.requests) && result.requests.length >= 1,
      'real agent turn must produce at least one request',
    );
    assert.ok(triggerDecision, 'orchestration service must be invoked during the real turn');
    assert.equal(triggerDecision.action, 'continue');
    assert.equal(triggerDecision.reason, 'empty-results');
    assert.equal(triggerDecision.query, 'p53 methylation');
    assert.ok(
      typeof triggerDecision.instruction === 'string' &&
        triggerDecision.instruction.includes('p53 methylation'),
      'continuation instruction must retain original query',
    );
    const lowerInstruction = String(triggerDecision.instruction).toLowerCase();
    assert.ok(lowerInstruction.includes('reformulate'), 'instruction must request query reformulation');
    assert.ok(lowerInstruction.includes('continue'), 'instruction must request continuing search');

    assert.ok(stateAfterTurn, 'orchestration state must persist after the real turn');
    assert.equal(stateAfterTurn.lastEmpty, true);
    assert.equal(stateAfterTurn.lastQuery, 'p53 methylation');
    assert.equal(stateAfterTurn.autoRecoveries, 1);

    const normalDecision = service.handleStep(liveSessionId || fallbackSessionId, [
      {
        callId: 'integration-nonempty-' + token,
        name: 'esearch',
        query: 'p53 methylation',
        empty: false,
      },
    ]);
    assert.equal(normalDecision.action, 'none');
    assert.equal(normalDecision.reason, 'non-empty-results');
    assert.equal(normalDecision.state.lastEmpty, false);
    assert.equal(normalDecision.state.autoRecoveries, 0);
  } finally {
    service.reset(liveSessionId || fallbackSessionId);
    service.reset(fallbackSessionId);
  }
}
