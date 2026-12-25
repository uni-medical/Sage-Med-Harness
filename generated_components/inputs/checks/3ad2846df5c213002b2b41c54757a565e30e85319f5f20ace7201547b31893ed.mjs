function unwrap(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }
  const uid = globalThis.crypto.randomUUID();
  const scopePositive = 'eval-pos-' + uid;
  const scopeNegative = 'eval-neg-' + uid;
  const scopeInvalid = 'eval-invalid-' + uid;
  const candidate = 'formatted-candidate-' + uid;
  const candidateNegative = 'formatted-candidate-neg-' + uid;

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(definitions.some(def => def && def.name === 'medEvalFeedbackReview'), 'medEvalFeedbackReview must be registered');
  assert.ok(definitions.some(def => def && def.name === 'medEvalFeedbackFinalize'), 'medEvalFeedbackFinalize must be registered');

  async function invoke(toolName, args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'batch results must be an array');
    const hit = batch.results.find(entry => entry && entry.callId === callId);
    assert.ok(hit, 'missing tool result for ' + toolName);
    return hit.result;
  }

  function valueOf(item, label) {
    assert.ok(item && typeof item === 'object', 'missing tool result envelope: ' + label);
    assert.equal(item.isError, false, (item.error && item.error.message) ? item.error.message : ('tool error: ' + label));
    assert.ok(item.value !== undefined && item.value !== null, 'missing tool result value: ' + label);
    return item.value;
  }

  const before = valueOf(await invoke('medEvalFeedbackFinalize', {
    sessionId: scopePositive,
    candidateOutput: candidate
  }), 'finalize before review');
  assert.equal(before.allowed, true);
  assert.equal(before.output, candidate);
  assert.equal(before.reFormatted, false);

  const modifiedReview = valueOf(await invoke('medEvalFeedbackReview', {
    sessionId: scopePositive,
    candidateOutput: candidate,
    reviewAction: 'MODIFIED',
    verificationMode: 'Advisory',
    verificationState: 'MODIFIED'
  }), 'modified review');
  assert.equal(modifiedReview.ok, true);
  assert.ok(modifiedReview.state && typeof modifiedReview.state === 'object', 'modified review must carry feedback state');
  assert.equal(modifiedReview.state.reviewAction, 'MODIFIED');
  assert.equal(modifiedReview.state.verificationMode, 'Advisory');

  const afterModifiedGate = valueOf(await invoke('medEvalFeedbackFinalize', {
    sessionId: scopePositive,
    candidateOutput: candidate
  }), 'finalize after modified review');

  if (modifiedReview.finalizationAllowed === true) {
    assert.equal(modifiedReview.actionTaken, 're-format');
    assert.equal(modifiedReview.reFormatted, true);
    assert.equal(modifiedReview.state.status, 'ready');
    assert.equal(modifiedReview.state.reFormatCount, 1);
    assert.ok(modifiedReview.state.finalOutput !== null && modifiedReview.state.finalOutput !== undefined, 'ready state must hold re-formatted output');
    assert.equal(afterModifiedGate.allowed, true);
    assert.equal(afterModifiedGate.reFormatted, true);
    assert.equal(afterModifiedGate.output, modifiedReview.state.finalOutput);
  } else {
    assert.equal(modifiedReview.finalizationAllowed, false);
    assert.equal(modifiedReview.actionTaken, 'deferred');
    assert.equal(modifiedReview.reFormatted, false);
    assert.equal(modifiedReview.state.status, 'deferred');
    assert.equal(modifiedReview.state.finalOutput, null);
    assert.equal(modifiedReview.state.reFormatCount, 0);
    assert.equal(typeof modifiedReview.state.reason, 'string');
    assert.ok(modifiedReview.state.reason.length > 0, 'deferred state must expose a reason');
    assert.equal(afterModifiedGate.allowed, false);
    assert.equal(afterModifiedGate.output, null);
    assert.equal(typeof afterModifiedGate.reason, 'string');
    assert.ok(afterModifiedGate.reason.length > 0, 'blocked gate must expose a reason');
  }

  const unchangedReview = valueOf(await invoke('medEvalFeedbackReview', {
    sessionId: scopeNegative,
    candidateOutput: candidateNegative,
    reviewAction: 'UNMODIFIED',
    verificationMode: 'Advisory',
    verificationState: 'NOCHANGE'
  }), 'unchanged review');
  assert.equal(unchangedReview.ok, true);
  assert.ok(unchangedReview.state && typeof unchangedReview.state === 'object', 'unchanged review must carry feedback state');
  assert.equal(unchangedReview.actionTaken, 'pass-through');
  assert.equal(unchangedReview.finalizationAllowed, true);
  assert.equal(unchangedReview.reFormatted, false);
  assert.equal(unchangedReview.state.status, 'confirmed');
  assert.equal(unchangedReview.state.finalOutput, candidateNegative);
  assert.equal(unchangedReview.state.reFormatCount, 0);
  assert.equal(unchangedReview.state.verificationMode, 'Advisory');

  const unchangedGate = valueOf(await invoke('medEvalFeedbackFinalize', {
    sessionId: scopeNegative,
    candidateOutput: candidateNegative
  }), 'finalize after unchanging review');
  assert.equal(unchangedGate.allowed, true);
  assert.equal(unchangedGate.output, candidateNegative);
  assert.equal(unchangedGate.reFormatted, false);

  const invalidItem = await invoke('medEvalFeedbackReview', {
    sessionId: scopeInvalid,
    candidateOutput: candidate,
    verificationMode: 'Advisory'
  });
  if (invalidItem && invalidItem.isError === true) {
    assert.ok(invalidItem.error, 'schema rejection must include error');
    assert.ok(typeof invalidItem.error.message === 'string' && invalidItem.error.message.length > 0, 'schema rejection must include message');
  } else {
    assert.ok(invalidItem && invalidItem.isError === false, 'invalid review must not be an execution error');
    assert.ok(invalidItem.value && invalidItem.value.ok === false, 'invalid review must be rejected');
    assert.equal(invalidItem.value.reason, 'missing-review-action');
  }

  const invalidGate = valueOf(await invoke('medEvalFeedbackFinalize', {
    sessionId: scopeInvalid,
    candidateOutput: candidate
  }), 'finalize after invalid review');
  assert.equal(invalidGate.allowed, true);
  assert.equal(invalidGate.output, candidate);
  assert.equal(invalidGate.reFormatted, false);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }
  const uid = globalThis.crypto.randomUUID();
  const candidate = 'integration-candidate-' + uid;
  const candidateNegative = 'integration-candidate-neg-' + uid;

  function getPayload(run, expectedTool) {
    assert.ok(run && Array.isArray(run.events), 'run result must expose events');
    const call = run.events.find(e => e.type === 'tool/call' && e.data && e.data.name === expectedTool);
    assert.ok(call && call.data && call.data.callId, 'missing tool/call for ' + expectedTool);
    const messageEvent = run.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId);
    assert.ok(messageEvent, 'missing tool/result for ' + expectedTool);
    const message = messageEvent.data.message;
    assert.notEqual(message.isError, true);
    return unwrap(message.content);
  }

  const positive = await runTask({
    prompt: 'Process the prepared candidate through human review feedback and then the finalization gate for evaluation ' + uid + '.',
    responses: [
      {
        tool: 'medEvalFeedbackReview',
        arguments: {
          candidateOutput: candidate,
          reviewAction: 'MODIFIED',
          verificationMode: 'Advisory',
          verificationState: 'MODIFIED'
        }
      },
      {
        tool: 'medEvalFeedbackFinalize',
        arguments: {
          candidateOutput: candidate
        }
      },
      'Evaluation feedback flow complete.'
    ]
  });
  assert.ok(positive && Array.isArray(positive.requests), 'run result must expose requests');
  assert.ok(positive.requests.length >= 2, 'positive run must include multiple requests');

  const positiveReview = getPayload(positive, 'medEvalFeedbackReview');
  assert.ok(positiveReview && typeof positiveReview === 'object', 'positive review payload must be an object');
  assert.equal(positiveReview.ok, true);
  assert.ok(positiveReview.state && typeof positiveReview.state === 'object', 'positive review must carry feedback state');
  assert.equal(positiveReview.state.reviewAction, 'MODIFIED');
  assert.equal(positiveReview.state.verificationMode, 'Advisory');

  const positiveGate = getPayload(positive, 'medEvalFeedbackFinalize');
  assert.ok(positiveGate && typeof positiveGate === 'object', 'positive finalize payload must be an object');

  if (positiveReview.finalizationAllowed === true) {
    assert.equal(positiveReview.actionTaken, 're-format');
    assert.equal(positiveReview.reFormatted, true);
    assert.equal(positiveReview.state.status, 'ready');
    assert.equal(positiveReview.state.reFormatCount, 1);
    assert.ok(positiveReview.state.finalOutput !== null && positiveReview.state.finalOutput !== undefined, 'ready state must hold re-formatted output');
    assert.equal(positiveGate.allowed, true);
    assert.equal(positiveGate.reFormatted, true);
    assert.equal(positiveGate.output, positiveReview.state.finalOutput);
  } else {
    assert.equal(positiveReview.finalizationAllowed, false);
    assert.equal(positiveReview.actionTaken, 'deferred');
    assert.equal(positiveReview.reFormatted, false);
    assert.equal(positiveReview.state.status, 'deferred');
    assert.equal(positiveReview.state.finalOutput, null);
    assert.equal(positiveReview.state.reFormatCount, 0);
    assert.equal(typeof positiveReview.state.reason, 'string');
    assert.ok(positiveReview.state.reason.length > 0, 'deferred state must expose a reason');
    assert.equal(positiveGate.allowed, false);
    assert.equal(positiveGate.output, null);
    assert.equal(typeof positiveGate.reason, 'string');
    assert.ok(positiveGate.reason.length > 0, 'blocked gate must expose a reason');
  }

  const negative = await runTask({
    prompt: 'Process the prepared candidate through an unchanging human review and the finalization gate for evaluation ' + uid + '.',
    responses: [
      {
        tool: 'medEvalFeedbackReview',
        arguments: {
          candidateOutput: candidateNegative,
          reviewAction: 'UNMODIFIED',
          verificationMode: 'Advisory',
          verificationState: 'NOCHANGE'
        }
      },
      {
        tool: 'medEvalFeedbackFinalize',
        arguments: {
          candidateOutput: candidateNegative
        }
      },
      'Unchanged review finalized.'
    ]
  });
  assert.ok(negative && Array.isArray(negative.requests), 'negative run result must expose requests');
  assert.ok(negative.requests.length >= 2, 'negative run must include multiple requests');

  const negativeReview = getPayload(negative, 'medEvalFeedbackReview');
  assert.ok(negativeReview && typeof negativeReview === 'object', 'negative review payload must be an object');
  assert.equal(negativeReview.ok, true);
  assert.ok(negativeReview.state && typeof negativeReview.state === 'object', 'negative review must carry feedback state');
  assert.equal(negativeReview.actionTaken, 'pass-through');
  assert.equal(negativeReview.finalizationAllowed, true);
  assert.equal(negativeReview.reFormatted, false);
  assert.equal(negativeReview.state.status, 'confirmed');
  assert.equal(negativeReview.state.finalOutput, candidateNegative);
  assert.equal(negativeReview.state.reFormatCount, 0);
  assert.equal(negativeReview.state.verificationMode, 'Advisory');

  const negativeGate = getPayload(negative, 'medEvalFeedbackFinalize');
  assert.ok(negativeGate && typeof negativeGate === 'object', 'negative finalize payload must be an object');
  assert.equal(negativeGate.allowed, true);
  assert.equal(negativeGate.output, candidateNegative);
  assert.equal(negativeGate.reFormatted, false);
}
