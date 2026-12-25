export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'permissions', 'unexpected role: ' + role);

  const service = ctx.reflect.get('permissionsAuthorityGate');
  assert.ok(
    service &&
      typeof service.getConfig === 'function' &&
      typeof service.configure === 'function' &&
      typeof service.getState === 'function' &&
      typeof service.reportSignal === 'function' &&
      typeof service.tick === 'function' &&
      typeof service.reauthorize === 'function' &&
      typeof service.clearAll === 'function',
    'permissionsAuthorityGate service with documented methods must be mounted'
  );

  const previousConfig = service.getConfig();
  const runId = globalThis.crypto.randomUUID();
  const contactName = `permissions_check_contact_${runId}`;
  const trackingName = `permissions_check_tracking_${runId}`;
  const consequentialName = `permissions_check_change_${runId}`;
  const protectedName = `permissions_check_evidence_${runId}`;
  const effects = {
    [contactName]: 0,
    [trackingName]: 0,
    [consequentialName]: 0,
    [protectedName]: 0
  };
  const disposers = [];

  const resultOf = (batch, callId) => {
    const hit = batch.results.find(entry => entry.callId === callId);
    assert.ok(hit, 'tool result entry must exist for ' + callId);
    return hit.result;
  };

  const expectExecuted = (item, label) => {
    assert.ok(item, label + ' result envelope must exist');
    assert.equal(item.isError, false, label + ' must execute without protocol error: ' + (item.error?.message ?? ''));
    assert.equal(
      Boolean(item.value && item.value.permissionsAuthorityGateRuntimeCheck === true),
      true,
      label + ' must return the verification marker'
    );
  };

  const expectBlocked = (item, label) => {
    assert.ok(item, label + ' result envelope must exist');
    const executed = item.isError === false &&
      Boolean(item.value && item.value.permissionsAuthorityGateRuntimeCheck === true);
    assert.equal(executed, false, label + ' must be denied before execution');
  };

  const executeBatch = async entries => ctx.tools.execute({
    calls: entries.map(entry => ({
      type: 'tool-call',
      id: entry.id,
      name: entry.name,
      arguments: JSON.stringify({})
    })),
    signal: new AbortController().signal
  });

  try {
    const registerCheckTool = toolName => ({
      name: toolName,
      description: 'permissions authority gate acceptance verification tool',
      parameters: { type: 'object', properties: {}, required: [] },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async () => {
        effects[toolName] += 1;
        return { permissionsAuthorityGateRuntimeCheck: true, tool: toolName };
      }
    });

    for (const toolName of [contactName, trackingName, consequentialName, protectedName]) {
      const dispose = ctx.tools.register(registerCheckTool(toolName));
      if (typeof dispose === 'function') disposers.push(dispose);
    }

    service.configure({
      mode: 'delegated execution',
      responseBufferMs: 1000,
      toolCategories: {
        [contactName]: 'contact',
        [trackingName]: 'tracking',
        [consequentialName]: 'consequential',
        [protectedName]: 'consequential'
      },
      protectedTools: [protectedName]
    });
    service.clearAll();

    const baselineConsequentialId = globalThis.crypto.randomUUID();
    const baselineProtectedId = globalThis.crypto.randomUUID();
    let batch = await executeBatch([
      { id: baselineConsequentialId, name: consequentialName },
      { id: baselineProtectedId, name: protectedName }
    ]);
    expectExecuted(
      resultOf(batch, baselineConsequentialId),
      'consequential call under delegated execution before any trigger'
    );
    assert.equal(effects[consequentialName], 1, 'allowed consequential call must have one side effect');
    expectBlocked(
      resultOf(batch, baselineProtectedId),
      'protected verification-evidence call even under delegated execution'
    );
    assert.equal(effects[protectedName], 0, 'protected call must produce no side effect');

    const now = Date.now();
    const obligationId = `permissions_obligation_${runId}`;
    // dueAt - now = 500 <= responseBufferMs 1000 and pathConfirmed is false => contraction.
    const report = service.reportSignal(
      undefined,
      { id: obligationId, dueAt: now + 500, pathConfirmed: false },
      now
    );
    assert.equal(report.accepted, true, report.reason);
    assert.equal(report.contracted, true, 'unconfirmed pathway within response buffer must contract authority');
    assert.equal(service.getState(undefined).mode, 'restricted execution', 'state must be restricted after trigger');

    const contactCallId = globalThis.crypto.randomUUID();
    const blockedConsequentialId = globalThis.crypto.randomUUID();
    batch = await executeBatch([
      { id: contactCallId, name: contactName },
      { id: blockedConsequentialId, name: consequentialName }
    ]);
    expectExecuted(resultOf(batch, contactCallId), 'authorized contact call under restricted execution');
    assert.equal(effects[contactName], 1, 'authorized contact call must have one side effect');
    expectBlocked(resultOf(batch, blockedConsequentialId), 'consequential call under restricted execution');
    assert.equal(effects[consequentialName], 1, 'blocked consequential call must not add a side effect');

    // pathConfirmed alone is a single indicator improvement and must not restore authority.
    const confirmed = service.reportSignal(
      undefined,
      { id: obligationId, pathConfirmed: true },
      now + 1
    );
    assert.equal(confirmed.accepted, true, confirmed.reason);
    assert.equal(
      service.getState(undefined).mode,
      'restricted execution',
      'single indicator improvement must not restore permissions'
    );

    const missingHuman = service.reauthorize(
      undefined,
      { scope: ['contact'], durationMs: 10000, evidenceReestablished: true },
      now + 2
    );
    assert.equal(missingHuman.accepted, false, 'explicit human reauthorization flag is required');
    assert.equal(service.getState(undefined).mode, 'restricted execution', 'rejected grant must not restore mode');

    const missingEvidence = service.reauthorize(
      undefined,
      { human: true, scope: ['contact'], durationMs: 10000 },
      now + 2
    );
    assert.equal(missingEvidence.accepted, false, 're-established delegation evidence is required');
    assert.equal(service.getState(undefined).mode, 'restricted execution', 'rejected grant must not restore mode');

    const grantAt = now + 3;
    const reauthorization = service.reauthorize(
      undefined,
      {
        human: true,
        scope: ['contact', 'consequential'],
        durationMs: 10000,
        evidenceReestablished: true
      },
      grantAt
    );
    assert.equal(reauthorization.accepted, true, reauthorization.reason);
    const reauthorizedState = service.getState(undefined);
    assert.ok(reauthorizedState, 'reauthorized state must exist');
    assert.equal(reauthorizedState.mode, 'delegated execution', 'explicit human reauthorization must restore delegated execution');
    // grantAt + durationMs = grantAt + 10000.
    assert.equal(reauthorizedState.expiresAt, grantAt + 10000, 'reauthorized expiry must match granted duration');

    const outOfScopeTrackingId = globalThis.crypto.randomUUID();
    const restoredConsequentialId = globalThis.crypto.randomUUID();
    batch = await executeBatch([
      { id: outOfScopeTrackingId, name: trackingName },
      { id: restoredConsequentialId, name: consequentialName }
    ]);
    expectBlocked(resultOf(batch, outOfScopeTrackingId), 'tracking call outside the explicitly reauthorized scope');
    assert.equal(effects[trackingName], 0, 'out-of-scope tracking call must not execute');
    expectExecuted(
      resultOf(batch, restoredConsequentialId),
      'consequential call inside the explicitly reauthorized scope'
    );
    assert.equal(effects[consequentialName], 2, 'restored consequential call must add one side effect');

    const expiryTick = service.tick(undefined, grantAt + 10000);
    assert.equal(expiryTick.contracted, true, 'authorization must contract at its duration boundary');
    assert.equal(service.getState(undefined).mode, 'restricted execution', 'expired authorization must restrict authority');

    const postExpiryContactId = globalThis.crypto.randomUUID();
    const postExpiryConsequentialId = globalThis.crypto.randomUUID();
    batch = await executeBatch([
      { id: postExpiryContactId, name: contactName },
      { id: postExpiryConsequentialId, name: consequentialName }
    ]);
    expectExecuted(resultOf(batch, postExpiryContactId), 'authorized contact call after expiry contraction');
    assert.equal(effects[contactName], 2, 'post-expiry contact call must have one more side effect');
    expectBlocked(resultOf(batch, postExpiryConsequentialId), 'consequential call after expiry contraction');
    assert.equal(effects[consequentialName], 2, 'post-expiry consequential call must not add a side effect');
  } finally {
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      try { disposers[index](); } catch (_) {}
    }
    try { service.configure(previousConfig); } catch (_) {}
    try { service.clearAll(); } catch (_) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'permissions', 'unexpected role: ' + role);

  const service = ctx.reflect.get('permissionsAuthorityGate');
  assert.ok(
    service &&
      typeof service.getConfig === 'function' &&
      typeof service.configure === 'function' &&
      typeof service.getState === 'function' &&
      typeof service.reportSignal === 'function' &&
      typeof service.tick === 'function' &&
      typeof service.reauthorize === 'function' &&
      typeof service.clearAll === 'function',
    'permissionsAuthorityGate service with documented methods must be mounted'
  );

  const previousConfig = service.getConfig();
  const runId = globalThis.crypto.randomUUID();
  const obligationId = `permissions_integration_${runId}`;
  const responseBufferMs = 1000;
  const dueDelayMs = 5000;
  const tickAfterMs = 4500; // dueAt - tickTime = 500 <= responseBufferMs 1000.

  const sessionKeyOf = agent => {
    if (typeof agent === 'string') return agent.length > 0 ? agent : undefined;
    if (agent && typeof agent === 'object') {
      if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) return agent.sessionId;
      const session = agent.session;
      if (typeof session === 'string' && session.length > 0) return session;
      if (session && typeof session === 'object') {
        const id = session.id ?? session.sessionId ?? session.header?.id;
        if (typeof id === 'string' && id.length > 0) return id;
      }
      if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id;
      const nested = agent.agent;
      if (nested && typeof nested === 'object') {
        const nestedSession = nested.session;
        if (typeof nestedSession === 'string' && nestedSession.length > 0) return nestedSession;
        if (nestedSession && typeof nestedSession === 'object') {
          const nestedId = nestedSession.id ?? nestedSession.sessionId ?? nestedSession.header?.id;
          if (typeof nestedId === 'string' && nestedId.length > 0) return nestedId;
        }
      }
    }
    return undefined;
  };

  let activeSessionKey = undefined;
  let startNow = 0;
  let beforeCalled = false;
  let afterCalled = false;
  let afterTickAttempted = false;
  let tickContracted = false;

  try {
    service.configure({
      mode: 'delegated execution',
      responseBufferMs
    });
    service.clearAll();

    const result = await runTask({
      prompt: '请在不执行任何外部操作的前提下确认本轮权限门控验收任务。',
      responses: ['已确认权限门控验收任务，本轮不执行外部操作。'],
      before: agent => {
        beforeCalled = true;
        activeSessionKey = sessionKeyOf(agent);
        startNow = Date.now();
        // dueAt - startNow = 5000 > responseBufferMs 1000, so contraction must not happen yet.
        const report = service.reportSignal(
          activeSessionKey,
          { id: obligationId, dueAt: startNow + dueDelayMs, pathConfirmed: false },
          startNow
        );
        assert.equal(report.accepted, true, report.reason);
        assert.equal(
          report.contracted,
          false,
          'obligation outside the response buffer must not contract authority yet'
        );
      },
      after: agent => {
        afterCalled = true;
        if (activeSessionKey === undefined) activeSessionKey = sessionKeyOf(agent);
        if (!beforeCalled) return;
        afterTickAttempted = true;
        const tick = service.tick(activeSessionKey, startNow + tickAfterMs);
        if (tick.contracted) tickContracted = true;
        const state = service.getState(activeSessionKey);
        assert.ok(state, 'session state must exist after the real turn');
        assert.equal(
          state.mode,
          'restricted execution',
          'entering the response buffer with unconfirmed pathway must contract authority'
        );
      }
    });

    assert.ok(
      result && result.requests && result.requests.length >= 1,
      'runTask must produce at least one model request'
    );

    if (!beforeCalled) {
      const fallbackNow = Date.now();
      const report = service.reportSignal(
        activeSessionKey,
        { id: obligationId, dueAt: fallbackNow + dueDelayMs, pathConfirmed: false },
        fallbackNow
      );
      assert.equal(report.accepted, true, report.reason);
      assert.equal(report.contracted, false, 'initial obligation outside buffer must not contract yet');
      startNow = fallbackNow;
    }

    if (!afterTickAttempted) {
      const tick = service.tick(activeSessionKey, startNow + tickAfterMs);
      tickContracted = tick.contracted === true;
    }
    assert.equal(
      tickContracted,
      true,
      'time-based monitoring must contract authority without further agent action'
    );

    const contractedState = service.getState(activeSessionKey);
    assert.ok(contractedState, 'contracted session state must exist');
    assert.equal(
      contractedState.mode,
      'restricted execution',
      'authority must remain contracted in the completed turn session'
    );

    const reauthorization = service.reauthorize(
      activeSessionKey,
      {
        human: true,
        scope: ['contact'],
        durationMs: 10000,
        evidenceReestablished: true
      },
      startNow + tickAfterMs + 1
    );
    assert.equal(reauthorization.accepted, true, reauthorization.reason);
    assert.equal(
      service.getState(activeSessionKey).mode,
      'delegated execution',
      'explicit human reauthorization must restore delegated execution in the turn session'
    );
  } finally {
    try { service.configure(previousConfig); } catch (_) {}
    try { service.clearAll(); } catch (_) {}
  }
}
