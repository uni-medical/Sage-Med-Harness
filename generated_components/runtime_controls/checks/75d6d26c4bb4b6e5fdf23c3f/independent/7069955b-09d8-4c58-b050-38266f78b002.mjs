const RETRY_WINDOW_MS = 100000;

function uniqueSessionId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const api = ctx.reflect.get('selfCorrectionTimeoutRuntime');
    assert.ok(api && typeof api.receiveEvent === 'function', 'self-correction runtime service is mounted');
    if (!api) return;

    assert.equal(typeof api.snapshot, 'function');
    assert.equal(typeof api.clearSession, 'function');
    assert.equal(typeof api.windowMs, 'function');
    assert.equal(api.windowMs(), RETRY_WINDOW_MS);

    const base = Date.now();
    const sidPositive = uniqueSessionId('sct-positive');
    const sidNonTarget = uniqueSessionId('sct-nontarget');
    const sidResponse = uniqueSessionId('sct-response');
    const sidBefore = uniqueSessionId('sct-before-boundary');
    const sidExact = uniqueSessionId('sct-exact-boundary');
    const sidMissing = uniqueSessionId('sct-missing-start');
    const sidTurn = uniqueSessionId('sct-turn-timer');
    const sessionIds = [
      sidPositive,
      sidNonTarget,
      sidResponse,
      sidBefore,
      sidExact,
      sidMissing,
      sidTurn
    ];

    try {
      let out = api.receiveEvent({ sessionId: sidPositive, type: 'run/start', at: base });
      assert.equal(out.action, 'start-run');
      let snapshot = api.snapshot(sidPositive);
      assert.ok(snapshot && snapshot.startedAt === base);
      assert.ok(snapshot.retryCount === 0 && snapshot.retryActive === false);
      assert.ok(snapshot.finalSubmitted === false && snapshot.timeout === false);

      out = api.receiveEvent({
        sessionId: sidPositive,
        type: 'tool/result',
        isError: true,
        toolName: 'code-interpreter',
        error: { name: 'SyntaxError' },
        at: base + 1000
      });
      assert.equal(out.action, 'allow-retry');
      assert.equal(out.kind, 'script-execution-error');
      assert.equal(out.retryCount, 1);
      assert.equal(out.limitAt, base + RETRY_WINDOW_MS);
      assert.ok(typeof out.nudge === 'string' && out.nudge.toLowerCase().includes('script'));
      assert.ok(out.nudge.toLowerCase().includes('calculation'));
      snapshot = api.snapshot(sidPositive);
      assert.ok(snapshot && snapshot.retryActive === true && snapshot.retryCount === 1);
      assert.equal(snapshot.lastErrorKind, 'script-execution-error');

      out = api.receiveEvent({
        sessionId: sidPositive,
        type: 'tool/error',
        errorKind: 'input-validation-error',
        at: base + 2000
      });
      assert.equal(out.action, 'allow-retry');
      assert.equal(out.kind, 'input-validation-error');
      assert.equal(out.retryCount, 2);
      assert.ok(typeof out.nudge === 'string' && out.nudge.toLowerCase().includes('input'));
      snapshot = api.snapshot(sidPositive);
      assert.ok(snapshot && snapshot.retryActive === true && snapshot.retryCount === 2);
      assert.equal(snapshot.lastErrorKind, 'input-validation-error');

      for (let index = 3; index <= 25; index += 1) {
        const kind = index % 2 === 0 ? 'input-validation-error' : 'script-execution-error';
        out = api.receiveEvent({
          sessionId: sidPositive,
          type: 'tool/error',
          errorKind: kind,
          at: base + index * 1000
        });
        assert.equal(out.action, 'allow-retry');
        assert.equal(out.retryCount, index);
      }

      snapshot = api.snapshot(sidPositive);
      assert.ok(snapshot && snapshot.retryCount === 25 && snapshot.retryActive === true);
      assert.ok(snapshot.finalSubmitted === false && snapshot.timeout === false);

      out = api.receiveEvent({
        sessionId: sidPositive,
        type: 'final-answer/submitted',
        at: base + 26000
      });
      assert.equal(out.action, 'stop-retry');
      assert.equal(out.reason, 'final-answer-submitted');
      snapshot = api.snapshot(sidPositive);
      assert.ok(snapshot && snapshot.finalSubmitted === true && snapshot.retryActive === false);
      assert.equal(snapshot.retryCount, 25);

      out = api.receiveEvent({
        sessionId: sidPositive,
        type: 'tool/error',
        errorKind: 'script-execution-error',
        at: base + 27000
      });
      assert.equal(out.action, 'none');
      assert.equal(out.reason, 'final-answer-submitted');
      snapshot = api.snapshot(sidPositive);
      assert.ok(snapshot && snapshot.retryCount === 25 && snapshot.retryActive === false);

      out = api.receiveEvent({ sessionId: sidNonTarget, type: 'run/start', at: base });
      assert.equal(out.action, 'start-run');
      out = api.receiveEvent({
        sessionId: sidNonTarget,
        type: 'tool/result',
        isError: true,
        toolName: 'code-interpreter',
        error: { name: 'NetworkError' },
        at: base + 500
      });
      assert.equal(out.action, 'none');
      assert.equal(out.reason, 'no-match');
      snapshot = api.snapshot(sidNonTarget);
      assert.ok(snapshot && snapshot.retryCount === 0 && snapshot.retryActive === false);

      out = api.receiveEvent({
        sessionId: sidNonTarget,
        type: 'final-answer/submitted',
        at: base + 600
      });
      assert.equal(out.action, 'stop-retry');
      assert.equal(out.reason, 'final-answer-submitted');
      snapshot = api.snapshot(sidNonTarget);
      assert.ok(snapshot && snapshot.finalSubmitted === true);

      out = api.receiveEvent({
        sessionId: sidNonTarget,
        type: 'tool/error',
        errorKind: 'input-validation-error',
        at: base + 700
      });
      assert.equal(out.action, 'none');
      assert.equal(out.reason, 'final-answer-submitted');

      api.clearSession(sidNonTarget);
      assert.equal(api.snapshot(sidNonTarget), null);

      out = api.receiveEvent({ sessionId: sidResponse, type: 'run/start', at: base });
      assert.equal(out.action, 'start-run');
      out = api.receiveEvent({
        sessionId: sidResponse,
        type: 'tool/error',
        errorKind: 'input-validation-error',
        at: base + 1000
      });
      assert.equal(out.action, 'allow-retry');
      assert.equal(out.retryCount, 1);
      out = api.receiveEvent({
        sessionId: sidResponse,
        type: 'tool/result',
        toolName: 'response',
        isError: false,
        at: base + 2000
      });
      assert.equal(out.action, 'stop-retry');
      assert.equal(out.reason, 'final-answer-submitted');
      snapshot = api.snapshot(sidResponse);
      assert.ok(snapshot && snapshot.finalSubmitted === true && snapshot.retryActive === false);
      assert.equal(snapshot.retryCount, 1);

      out = api.receiveEvent({ sessionId: sidBefore, type: 'run/start', at: base });
      assert.equal(out.action, 'start-run');
      out = api.receiveEvent({
        sessionId: sidBefore,
        type: 'tool/error',
        errorKind: 'script-execution-error',
        at: base + RETRY_WINDOW_MS - 1
      });
      assert.equal(out.action, 'allow-retry');
      assert.equal(out.retryCount, 1);
      assert.equal(out.limitAt, base + RETRY_WINDOW_MS);
      snapshot = api.snapshot(sidBefore);
      assert.ok(snapshot && snapshot.retryActive === true && snapshot.timeout === false);

      out = api.receiveEvent({ sessionId: sidExact, type: 'run/start', at: base });
      assert.equal(out.action, 'start-run');
      out = api.receiveEvent({
        sessionId: sidExact,
        type: 'tool/error',
        errorKind: 'input-validation-error',
        at: base + RETRY_WINDOW_MS
      });
      assert.equal(out.action, 'stop-retry');
      assert.equal(out.reason, 'timeout');
      snapshot = api.snapshot(sidExact);
      assert.ok(snapshot && snapshot.timeout === true && snapshot.retryActive === false);
      assert.equal(snapshot.retryCount, 0);

      out = api.receiveEvent({
        sessionId: sidExact,
        type: 'tool/error',
        errorKind: 'script-execution-error',
        at: base + RETRY_WINDOW_MS + 50
      });
      assert.equal(out.action, 'stop-retry');
      assert.equal(out.reason, 'timeout');
      snapshot = api.snapshot(sidExact);
      assert.ok(snapshot && snapshot.retryCount === 0 && snapshot.retryActive === false);

      out = api.receiveEvent({
        sessionId: sidMissing,
        type: 'tool/error',
        errorKind: 'script-execution-error',
        at: base
      });
      assert.equal(out.action, 'none');
      assert.equal(out.reason, 'missing-timer-start');
      assert.equal(api.snapshot(sidMissing), null);

      out = api.receiveEvent({ sessionId: sidTurn, type: 'run/start', at: base });
      assert.equal(out.action, 'start-run');
      out = api.receiveEvent({
        sessionId: sidTurn,
        type: 'tool/error',
        errorKind: 'script-execution-error',
        at: base + 1000
      });
      assert.equal(out.action, 'allow-retry');
      assert.equal(out.retryCount, 1);

      out = api.receiveEvent({
        sessionId: sidTurn,
        type: 'turn/start',
        at: base + 50000
      });
      assert.equal(out.action, 'none');
      assert.equal(out.reason, 'run-active');
      snapshot = api.snapshot(sidTurn);
      assert.ok(snapshot && snapshot.startedAt === base);

      out = api.receiveEvent({
        sessionId: sidTurn,
        type: 'tool/error',
        errorKind: 'script-execution-error',
        at: base + RETRY_WINDOW_MS
      });
      assert.equal(out.action, 'stop-retry');
      assert.equal(out.reason, 'timeout');
      snapshot = api.snapshot(sidTurn);
      assert.ok(snapshot && snapshot.timeout === true && snapshot.retryActive === false);
    } finally {
      for (const sessionId of sessionIds) {
        api.clearSession(sessionId);
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const api = ctx.reflect.get('selfCorrectionTimeoutRuntime');
    assert.ok(api && typeof api.receiveEvent === 'function' && typeof api.snapshot === 'function');

    const promptText = 'self-correction-timeout mechanism turn check ' + globalThis.crypto.randomUUID();
    const result = await runTask({
      prompt: promptText,
      responses: ['已完成本次核对。']
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask returns requests');
    assert.ok(result.requests.length >= 1, 'at least one request');
    assert.ok(Array.isArray(result.events), 'runTask returns events');

    const firstRequest = result.requests[0];
    assert.ok(firstRequest && Array.isArray(firstRequest.messages), 'first request carries messages');
    const firstMessagesJson = JSON.stringify(firstRequest.messages);
    assert.ok(firstMessagesJson.includes(promptText), 'task prompt delivered to agent');

    const allRequestsJson = JSON.stringify(result.requests);
    assert.ok(!allRequestsJson.includes('re-attempt the same calculation'), 'no correction nudge without tool error');
    assert.ok(!allRequestsJson.includes('Correct the script'), 'no script correction nudge without tool error');
    assert.ok(!allRequestsJson.includes('Correct the input'), 'no input correction nudge without tool error');

    const base = Date.now();
    const sid = uniqueSessionId('sct-integration');
    const sidTimeout = uniqueSessionId('sct-integration-timeout');
    let positiveSessionId = null;

    try {
      let out = api.receiveEvent({ sessionId: sid, type: 'run/start', at: base });
      assert.equal(out.action, 'start-run');

      const posPrompt = 'sct-followup ' + globalThis.crypto.randomUUID();
      let posInjected = null;
      let posSnap = null;
      const posResult = await runTask({
        prompt: posPrompt,
        responses: ['已重试。', '已完成本次核对。'],
        before(agent) {
          if (!posInjected && agent && typeof agent.id === 'string' && agent.id.length > 0) {
            positiveSessionId = agent.id;
            const t = Date.now();
            posInjected = api.receiveEvent({
              sessionId: positiveSessionId,
              type: 'tool/error',
              errorKind: 'input-validation-error',
              startedAt: t,
              at: t + 1000
            });
            posSnap = api.snapshot(positiveSessionId);
          }
        }
      });

      out = api.receiveEvent({
        sessionId: sid,
        type: 'tool/error',
        errorKind: 'input-validation-error',
        at: base + 1000
      });
      assert.equal(out.action, 'allow-retry');
      assert.equal(out.retryCount, 1);
      assert.equal(out.kind, 'input-validation-error');
      assert.ok(typeof out.nudge === 'string' && out.nudge.toLowerCase().includes('input'));
      let snapshot = api.snapshot(sid);
      assert.ok(snapshot && snapshot.retryActive === true && snapshot.retryCount === 1);

      assert.ok(posInjected, 'tool error handled inside a real agent turn');
      assert.equal(posInjected.action, 'allow-retry');
      assert.equal(posInjected.followupSent, true);
      assert.ok(posSnap && posSnap.retryActive === true && posSnap.retryCount === 1, 'real session retry state updated');
      assert.ok(posResult && Array.isArray(posResult.requests) && posResult.requests.length >= 1, 'positive turn returns requests');
      const posJson = JSON.stringify(posResult.requests).toLowerCase();
      assert.ok(posJson.includes('correct the input'), 'agent receives input correction nudge');
      assert.ok(posJson.includes('re-attempt the same calculation'), 'agent asked to re-attempt same calculation');

      out = api.receiveEvent({
        sessionId: sid,
        type: 'final-answer/submitted',
        at: base + 2000
      });
      assert.equal(out.action, 'stop-retry');
      assert.equal(out.reason, 'final-answer-submitted');
      snapshot = api.snapshot(sid);
      assert.ok(snapshot && snapshot.finalSubmitted === true && snapshot.retryActive === false);

      out = api.receiveEvent({
        sessionId: sid,
        type: 'tool/error',
        errorKind: 'script-execution-error',
        at: base + 3000
      });
      assert.equal(out.action, 'none');
      assert.equal(out.reason, 'final-answer-submitted');

      out = api.receiveEvent({ sessionId: sidTimeout, type: 'run/start', at: base });
      assert.equal(out.action, 'start-run');
      out = api.receiveEvent({
        sessionId: sidTimeout,
        type: 'tool/error',
        errorKind: 'script-execution-error',
        at: base + RETRY_WINDOW_MS
      });
      assert.equal(out.action, 'stop-retry');
      assert.equal(out.reason, 'timeout');
      snapshot = api.snapshot(sidTimeout);
      assert.ok(snapshot && snapshot.timeout === true && snapshot.retryActive === false);
      assert.equal(snapshot.retryCount, 0);
    } finally {
      api.clearSession(sid);
      api.clearSession(sidTimeout);
      if (positiveSessionId) api.clearSession(positiveSessionId);
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
