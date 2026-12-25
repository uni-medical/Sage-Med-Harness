function makeSample(question, reasoningHistory, candidateAnswer, confidence) {
  return { question, reasoningHistory, candidateAnswer, confidence };
}

async function callGateTool(ctx, assert, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'medEvalFeedbackGate',
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'gate tool result not found');
  const item = hit.result;
  assert.ok(item && typeof item === 'object', 'gate tool result item missing');
  return item;
}

function decodeToolResult(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

async function runGateTurn(runTask, assert, confidence, suffix) {
  const question = 'integration question ' + suffix;
  const reasoningHistory = 'step 1: confidence 8/10; step 2: confidence 7/10 ' + suffix;
  const candidateAnswer = 'integration candidate answer ' + suffix;
  const result = await runTask({
    prompt: 'Evaluate the candidate final answer for delivery gate testing. ' + suffix,
    responses: [
      {
        tool: 'medEvalFeedbackGate',
        arguments: makeSample(question, reasoningHistory, candidateAnswer, confidence)
      },
      'completion ' + suffix
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask result missing requests');
  assert.ok(result.requests.length >= 2, 'tool turn must produce at least two requests');
  assert.ok(Array.isArray(result.events), 'runTask result missing events');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'medEvalFeedbackGate');
  assert.ok(call && call.data && call.data.callId, 'tool/call event with callId not found');

  const resultEvent = result.events.find(
    (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId
  );
  const message = resultEvent && resultEvent.data && resultEvent.data.message;
  assert.ok(message, 'tool/result event not found for callId');
  return { message, question, reasoningHistory, candidateAnswer };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const question = 'runtime question ' + suffix;
  const reasoningHistory = 'step 1: confidence 8/10; step 2: confidence 6/10 ' + suffix;
  const candidateAnswer = 'runtime candidate answer ' + suffix;

  const service = ctx.reflect.get('medEvalFeedback');
  assert.ok(service && typeof service.getThreshold === 'function', 'medEvalFeedback service not available');
  assert.equal(typeof service.evaluate, 'function', true, 'medEvalFeedback.evaluate missing');
  const tau = service.getThreshold();

  if (tau === null) {
    // Missing tau cannot complete C vs tau comparison, so delivery evaluation is not_available and reports config tau.
    const direct = service.evaluate(makeSample(question, reasoningHistory, candidateAnswer, 0.5));
    assert.equal(direct.decision, 'not_available');
    assert.equal(direct.delivered, false);
    assert.equal(direct.code, 'missing_or_invalid_config_tau');
    assert.equal(direct.config, 'tau');

    const item = await callGateTool(ctx, assert, makeSample(question, reasoningHistory, candidateAnswer, 0.5));
    assert.equal(item.isError, false, item.error && item.error.message);
    assert.ok(item.value && typeof item.value === 'object', 'gate result value missing');
    assert.equal(item.value.decision, 'not_available');
    assert.equal(item.value.delivered, false);
    assert.equal(item.value.code, 'missing_or_invalid_config_tau');
    assert.equal(item.value.config, 'tau');

    const invalidItem = await callGateTool(ctx, assert, makeSample(question, reasoningHistory, candidateAnswer, 1.5));
    assert.equal(invalidItem.isError, true);
    return;
  }

  assert.ok(typeof tau === 'number' && tau >= 0 && tau <= 1, 'configured tau must be in [0,1]');

  // Rule: C >= tau allows candidate. With C = tau, allow must deliver the candidate answer unchanged.
  const directAllow = service.evaluate(makeSample(question, reasoningHistory, candidateAnswer, tau));
  assert.equal(directAllow.decision, 'allow');
  assert.equal(directAllow.delivered, true);
  assert.equal(directAllow.finalResponse, candidateAnswer);
  assert.equal(directAllow.feedbackStatus, 'allowed');
  assert.equal(directAllow.confidence, tau);
  assert.equal(directAllow.tau, tau);

  const allowItem = await callGateTool(ctx, assert, makeSample(question, reasoningHistory, candidateAnswer, tau));
  assert.equal(allowItem.isError, false, allowItem.error && allowItem.error.message);
  assert.ok(allowItem.value && typeof allowItem.value === 'object', 'gate result value missing');
  assert.equal(allowItem.value.decision, 'allow');
  assert.equal(allowItem.value.delivered, true);
  assert.equal(allowItem.value.finalResponse, candidateAnswer);
  assert.equal(allowItem.value.feedbackStatus, 'allowed');
  assert.equal(allowItem.value.confidence, tau);
  assert.equal(allowItem.value.tau, tau);

  if (tau > 0) {
    // Rule: C < tau rejects candidate. With C = 0 and tau > 0, reject and block candidate delivery.
    const directReject = service.evaluate(makeSample(question, reasoningHistory, candidateAnswer, 0));
    assert.equal(directReject.decision, 'reject');
    assert.equal(directReject.delivered, false);
    assert.equal(directReject.finalResponse, 'query_rejected_low_confidence');
    assert.equal(directReject.feedbackStatus, 'blocked');
    assert.equal(directReject.confidence, 0);
    assert.equal(directReject.tau, tau);

    const rejectItem = await callGateTool(ctx, assert, makeSample(question, reasoningHistory, candidateAnswer, 0));
    assert.equal(rejectItem.isError, false, rejectItem.error && rejectItem.error.message);
    assert.ok(rejectItem.value && typeof rejectItem.value === 'object', 'gate result value missing');
    assert.equal(rejectItem.value.decision, 'reject');
    assert.equal(rejectItem.value.delivered, false);
    assert.equal(rejectItem.value.finalResponse, 'query_rejected_low_confidence');
    assert.equal(rejectItem.value.feedbackStatus, 'blocked');
    assert.equal(rejectItem.value.confidence, 0);
    assert.equal(rejectItem.value.tau, tau);
    assert.notEqual(rejectItem.value.finalResponse, allowItem.value.finalResponse);
  } else {
    // tau = 0 lower bound: C = 0 >= tau, so the candidate is allowed.
    const zeroItem = await callGateTool(ctx, assert, makeSample(question, reasoningHistory, candidateAnswer, 0));
    assert.equal(zeroItem.isError, false, zeroItem.error && zeroItem.error.message);
    assert.ok(zeroItem.value && typeof zeroItem.value === 'object', 'gate result value missing');
    assert.equal(zeroItem.value.decision, 'allow');
    assert.equal(zeroItem.value.delivered, true);
    assert.equal(zeroItem.value.finalResponse, candidateAnswer);
    assert.equal(zeroItem.value.feedbackStatus, 'allowed');

    const invalidItem = await callGateTool(ctx, assert, makeSample(question, reasoningHistory, candidateAnswer, 1.5));
    assert.equal(invalidItem.isError, true);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medEvalFeedback');
  assert.ok(service && typeof service.getThreshold === 'function', 'medEvalFeedback service not available');
  const tau = service.getThreshold();

  if (tau === null) {
    const turn = await runGateTurn(runTask, assert, 0.5, globalThis.crypto.randomUUID());
    assert.notEqual(turn.message.isError, true);
    const payload = decodeToolResult(turn.message.content);
    assert.ok(payload && typeof payload === 'object', 'decoded gate payload missing');
    assert.equal(payload.decision, 'not_available');
    assert.equal(payload.delivered, false);
    assert.equal(payload.code, 'missing_or_invalid_config_tau');
    assert.equal(payload.config, 'tau');
    return;
  }

  assert.ok(typeof tau === 'number' && tau >= 0 && tau <= 1, 'configured tau must be in [0,1]');

  // Rule: C >= tau allows candidate. With C = tau, gate must allow and return the candidate answer.
  const allowTurn = await runGateTurn(runTask, assert, tau, globalThis.crypto.randomUUID());
  assert.notEqual(allowTurn.message.isError, true);
  const allowPayload = decodeToolResult(allowTurn.message.content);
  assert.ok(allowPayload && typeof allowPayload === 'object', 'decoded gate payload missing');
  assert.equal(allowPayload.decision, 'allow');
  assert.equal(allowPayload.delivered, true);
  assert.equal(allowPayload.finalResponse, allowTurn.candidateAnswer);
  assert.equal(allowPayload.feedbackStatus, 'allowed');
  assert.equal(allowPayload.tau, tau);

  if (tau > 0) {
    // Rule: C < tau rejects candidate. With C = 0 and tau > 0, gate must block the candidate answer.
    const rejectTurn = await runGateTurn(runTask, assert, 0, globalThis.crypto.randomUUID());
    assert.notEqual(rejectTurn.message.isError, true);
    const rejectPayload = decodeToolResult(rejectTurn.message.content);
    assert.ok(rejectPayload && typeof rejectPayload === 'object', 'decoded gate payload missing');
    assert.equal(rejectPayload.decision, 'reject');
    assert.equal(rejectPayload.delivered, false);
    assert.equal(rejectPayload.finalResponse, 'query_rejected_low_confidence');
    assert.equal(rejectPayload.feedbackStatus, 'blocked');
    assert.equal(rejectPayload.tau, tau);
    assert.notEqual(rejectPayload.finalResponse, allowPayload.finalResponse);
  } else {
    // tau = 0 lower bound: C = 0 >= tau, so the candidate is allowed.
    const zeroTurn = await runGateTurn(runTask, assert, 0, globalThis.crypto.randomUUID());
    assert.notEqual(zeroTurn.message.isError, true);
    const zeroPayload = decodeToolResult(zeroTurn.message.content);
    assert.ok(zeroPayload && typeof zeroPayload === 'object', 'decoded gate payload missing');
    assert.equal(zeroPayload.decision, 'allow');
    assert.equal(zeroPayload.delivered, true);
    assert.equal(zeroPayload.finalResponse, zeroTurn.candidateAnswer);
    assert.equal(zeroPayload.feedbackStatus, 'allowed');
  }
}
