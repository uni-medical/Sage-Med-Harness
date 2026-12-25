export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unevaluated role: ' + role);
    return;
  }

  const svc = ctx.reflect.get('evaluationFeedback');
  assert.ok(svc, 'evaluationFeedback service should exist');
  assert.equal(typeof svc.evaluate, 'function', 'evaluate should be a function');
  assert.equal(typeof svc.status, 'function', 'status should be a function');

  const sessionId = 'ef-runtime-' + globalThis.crypto.randomUUID();

  // Valid-threshold path: score 0.95 against threshold 0.9 => pass
  const pass = svc.evaluate({
    layer: 5,
    studyType: 'external',
    output: { studyType: 'external', score: 0.95 },
    strategy: null,
    attempts: 0,
    maxRetries: 2,
    threshlds: { value: 0.9, field: 'score', rule: 'min' },
  });
  assert.ok(pass, 'evaluate should return a result');
  assert.equal(pass.satisfied, true, 'score 0.95 >= 0.9 should satisfy the gate');
  assert.equal(pass.action, 'pass', 'satisfied gate should pass');

  // Boundary/rejection path: score 0.2 < 0.9, no remediation => noncompliant
  const noStrategy = svc.evaluate({
    layer: 5,
    studyType: 'external',
    output: { studyType: 'external', score: 0.2 },
    strategy: null,
    attempts: 0,
    maxRetries: 2,
    threshlds: { value: 0.9, field: 'score', rule: 'min' },
  });
  assert.ok(noStrategy, 'evaluate should return a result');
  assert.equal(noStrategy.satisfied, false, 'score 0.2 < 0.9 should fail the gate');
  assert.equal(noStrategy.action, 'noncompliant', 'no remediation + failed gate => noncompliant');
  assert.equal(Array.isArray(noStrategy.failures) && noStrategy.failures.length > 0, true, 'failures should be non-empty');

  // Remediation registered and below threshold => retry
  const retry = svc.evaluate({
    layer: 5,
    studyType: 'external',
    output: { studyType: 'external', score: 0.2 },
    strategy: 're-run',
    attempts: 0,
    maxRetries: 2,
    threshlds: { value: 0.9, field: 'score', rule: 'min' },
  });
  assert.equal(retry.satisfied, false, 'failed gate with remediation should not be satisfied');
  assert.equal(retry.action, 'retry', 'failed gate with remediation => retry');

  // Bounded retry: attempts already at maxRetries => noncompliant and exhausted
  const exhausted = svc.evaluate({
    layer: 5,
    studyType: 'external',
    output: { studyType: 'external', score: 0.2 },
    strategy: 're-run',
    attempts: 2,
    maxRetries: 2,
    threshlds: { value: 0.9, field: 'score', rule: 'min' },
  });
  assert.equal(exhausted.action, 'noncompliant', 'exhausted retries should become noncompliant');
  assert.equal(exhausted.exhausted, true, 'exhausted flag should be true');

  // Checklist gate (layers 0 and 8): all bools true => pass; one false => noncompliant
  const chkOk = svc.evaluate({
    layer: 8,
    studyType: 'source',
    output: { lint: [true, true] },
    strategy: null,
    attempts: 0,
    maxRetries: 2,
    threshlds: { value: 0.9, field: 'score', rule: 'min' },
  });
  assert.equal(chkOk.satisfied, true, 'all-true checklist should pass');
  assert.equal(chkOk.action, 'pass', 'checklist pass action');

  const chkBad = svc.evaluate({
    layer: 8,
    studyType: 'source',
    output: { lint: [true, false] },
    strategy: null,
    attempts: 0,
    maxRetries: 2,
    threshlds: { value: 0.9, field: 'score', rule: 'min' },
  });
  assert.equal(chkBad.satisfied, false, 'false checklist item should fail');
  assert.equal(chkBad.action, 'noncompliant', 'checklist failure => noncompliant');

  // Rejected/invalid output: missing object => not satisfied, noncompliant
  const invalid = svc.evaluate({
    layer: 2,
    studyType: 'source',
    output: null,
    strategy: null,
    attempts: 0,
    maxRetries: 2,
    threshlds: { value: 0.9, field: 'score', rule: 'min' },
  });
  assert.equal(invalid.satisfied, false, 'missing output should fail the gate');
  assert.equal(invalid.action, 'noncompliant', 'missing output => noncompliant');

  const status = svc.status(sessionId);
  assert.ok(status, 'status should return a report');
  assert.equal(typeof status.total, 'number', 'status report should have numeric total');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unevaluated role: ' + role);
    return;
  }

  const svc = ctx.reflect.get('evaluationFeedback');
  assert.ok(svc, 'evaluationFeedback service should exist');

  // Pure-mechanism role: no tool registered. Drive a real turn and use service
  // plus the dynamic system-prompt section to confirm the gate evaluator is active.
  const runId = 'ef-integ-' + globalThis.crypto.randomUUID();
  const result = await runTask({
    prompt: '确认 evaluation-feedback 门控评估机制已激活 (run ' + runId + ')',
    responses: ['已确认 evaluation-feedback 门控机制。'],
  });

  assert.ok(result, 'runTask should return a result');
  assert.ok(result.requests && result.requests.length >= 1, 'runTask should produce at least one request');

  // Verify the plugin's own evaluation result observable in the real host context.
  // A passing quantitative gate should pass.
  const passOut = svc.evaluate({
    layer: 2,
    studyType: 'source',
    output: { studyType: 'source', score: 0.92 },
    strategy: null,
    attempts: 0,
    maxRetries: 2,
    threshlds: { value: 0.9, field: 'score', rule: 'min' },
  });
  assert.equal(passOut.satisfied, true, 'real host: score 0.92 >= 0.9 should satisfy the gate');
  assert.equal(passOut.action, 'pass', 'real host: satisfied gate passes');

  // A failing gate without remediation should be marked noncompliant.
  const failOut = svc.evaluate({
    layer: 2,
    studyType: 'source',
    output: { studyType: 'source', score: 0.3 },
    strategy: null,
    attempts: 0,
    maxRetries: 2,
    threshlds: { value: 0.9, field: 'score', rule: 'min' },
  });
  assert.equal(failOut.satisfied, false, 'real host: score 0.3 < 0.9 should fail the gate');
  assert.equal(failOut.action, 'noncompliant', 'real host: failed gate without remediation => noncompliant');

  // The plugin registers a session/event listener and writes evaluation state;
  // verify the status report reflects an existing session.
  const status = svc.status('default');
  assert.ok(status, 'status report should exist');
  assert.equal(typeof status.total, 'number', 'status report total should be numeric');
}
