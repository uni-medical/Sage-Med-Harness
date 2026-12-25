export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'evaluationFeedback') {
    const service = ctx.reflect.get('evaluationFeedback');
    assert.ok(service, 'evaluation-feedback service should be exposed via ctx.provide');
    assert.equal(typeof service.getReviewState, 'function');
    assert.equal(typeof service.consumeCritique, 'function');
    assert.ok(Number.isFinite(Number(service.interval)) && Number(service.interval) > 0);

    // 正常路径：初始状态为空，消费批评返回 null
    const sid0 = 'ef-runtime-' + Date.now() + '-' + Math.random();
    const empty = service.getReviewState(sid0);
    assert.equal(empty, null, 'unknown session should have no state');
    assert.equal(service.consumeCritique(sid0), null, 'no pending critique before review');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'evaluationFeedback') {
    const service = ctx.reflect.get('evaluationFeedback');
    assert.ok(service, 'evaluationFeedback service must be available in integration');

    const result = await runTask({
      prompt: 'Run a short research planning step and report the current direction.',
      responses: ['Completed the short research planning step.'],
    });
    assert.ok(result.requests.length >= 1, 'at least one request should be issued');
    const request = result.requests[0];
    assert.ok(request.messages && request.messages.length >= 1, 'request should contain messages');

    const sid = result.sessionId ?? result.session?.id ?? request.sessionId;
    if (sid != null) {
      const st = service.getReviewState(sid);
      assert.ok(st === null || typeof st === 'object', 'review state accessor must stay consistent');
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
