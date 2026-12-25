const TOOL_NAME = 'evaluation-feedback-submit';

function makeUniqueSuffix(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

function unwrop(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (_error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (_error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (_error) {
      return raw;
    }
  }
  return raw;
}

function containsText(value, needle, seen) {
  if (typeof value === 'string') return value.includes(needle);
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsText(item, needle, seen)) return true;
    }
    return false;
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (containsText(value[key], needle, seen)) return true;
  }
  return false;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.ok(ctx && ctx.tools && typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions must be available');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  const hasTool = definitions.some((definition) => {
    if (!definition) return false;
    if (definition.name === TOOL_NAME) return true;
    if (definition.tool && definition.tool.name === TOOL_NAME) return true;
    return false;
  });
  assert.ok(hasTool, 'evaluation-feedback-submit tool must be registered');

  const probeId = makeUniqueSuffix('evaluation-feedback-runtime');
  const candidateId = 'candidate-' + probeId;

  const executeTool = async (suffix, args) => {
    const callId = probeId + '-call-' + suffix;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain a results array');
    const hit = batch.results.find((entry) => entry && entry.callId === callId);
    assert.ok(hit, 'tool batch result must exist for ' + callId);
    return hit.result;
  };

  const failureDetail = 'missing required detail ' + probeId;
  const failed = await executeTool('fail', {
    evaluation: { candidateId, passed: false, feedback: failureDetail }
  });
  assert.equal(failed.isError, false, failed.error?.message);
  const failedValue = failed.value;
  assert.ok(failedValue && typeof failedValue === 'object', 'failure must return a result object');
  assert.equal(failedValue.candidateId, candidateId);
  assert.equal(failedValue.injected, true);
  assert.equal(failedValue.redo, true);
  assert.equal(failedValue.passed, false);
  assert.equal(failedValue.revision, 1); // initial revision is 0; one failed evaluation increments to 1
  assert.ok(typeof failedValue.feedbackMessage === 'string' && failedValue.feedbackMessage.includes(failureDetail), 'feedback detail must be preserved');
  assert.ok(failedValue.feedbackMessage.includes(candidateId), 'feedback message must identify the candidate');
  assert.equal(failedValue.deliveredToSession, false); // runtime tool call has no live agent session
  assert.ok(typeof failedValue.deliveryError === 'string' && failedValue.deliveryError.length > 0, 'session delivery must report missing live session');

  const improvementDetail = 'clarify the conclusion ' + probeId;
  const improved = await executeTool('improve', {
    evaluation: { candidateId, passed: true, feedback: improvementDetail }
  });
  assert.equal(improved.isError, false, improved.error?.message);
  const improvedValue = improved.value;
  assert.ok(improvedValue && typeof improvedValue === 'object', 'improvement feedback must return a result object');
  assert.equal(improvedValue.candidateId, candidateId);
  assert.equal(improvedValue.injected, true); // improvement feedback triggers redo even when passed=true
  assert.equal(improvedValue.redo, true);
  assert.equal(improvedValue.passed, false);
  assert.equal(improvedValue.revision, 2); // same candidate prior revision 1 + one feedback cycle
  assert.ok(improvedValue.feedbackMessage.includes(improvementDetail), 'improvement feedback detail must be preserved');

  const plainFeedback = 'please add a citation ' + probeId;
  const plain = await executeTool('plain', { evaluation: plainFeedback });
  assert.equal(plain.isError, false, plain.error?.message);
  const plainValue = plain.value;
  assert.ok(plainValue && typeof plainValue === 'object', 'plain feedback must return a result object');
  assert.equal(plainValue.candidateId, candidateId); // payload has no candidateId, so current candidate retained
  assert.equal(plainValue.injected, true);
  assert.equal(plainValue.redo, true);
  assert.equal(plainValue.passed, false);
  assert.equal(plainValue.revision, 3); // same candidate prior revision 2 + one feedback cycle
  assert.ok(plainValue.feedbackMessage.includes(plainFeedback), 'plain feedback text must be preserved');

  const passed = await executeTool('pass', {
    evaluation: { candidateId, passed: true }
  });
  assert.equal(passed.isError, false, passed.error?.message);
  const passedValue = passed.value;
  assert.ok(passedValue && typeof passedValue === 'object', 'pass must return a result object');
  assert.equal(passedValue.candidateId, candidateId);
  assert.equal(passedValue.injected, false); // passing without feedback must not inject
  assert.equal(passedValue.redo, false);
  assert.equal(passedValue.passed, true);
  assert.equal(passedValue.revision, 3); // pass without feedback does not increment revision
  assert.equal(passedValue.feedbackMessage, null);
  assert.equal(passedValue.deliveredToSession, false);
  assert.equal(passedValue.deliveryError, null);

  const nextCandidateId = 'candidate-' + probeId + '-next';
  const reset = await executeTool('reset', {
    evaluation: { candidateId: nextCandidateId, passed: false, feedback: 'new candidate issue ' + probeId }
  });
  assert.equal(reset.isError, false, reset.error?.message);
  const resetValue = reset.value;
  assert.ok(resetValue && typeof resetValue === 'object', 'candidate change must return a result object');
  assert.equal(resetValue.candidateId, nextCandidateId);
  assert.equal(resetValue.injected, true);
  assert.equal(resetValue.redo, true);
  assert.equal(resetValue.revision, 1); // candidate change resets base revision to 0, then failure increments to 1

  const invalid = await executeTool('invalid', { evaluation: 42 });
  assert.equal(invalid.isError, true, 'numeric evaluation must be rejected by schema or parser');
  assert.ok(invalid.error, 'rejected evaluation must include an error');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.ok(typeof runTask === 'function', 'runTask must be provided');

  const failToken = makeUniqueSuffix('evaluation-feedback-integration');
  const candidateId = 'candidate-' + failToken;
  const failureDetail = 'integration missing required detail ' + failToken;
  const failedTask = await runTask({
    prompt: 'Perform the evaluation feedback acceptance scenario for the current candidate.',
    responses: [
      { tool: TOOL_NAME, arguments: { evaluation: { candidateId, passed: false, feedback: failureDetail } } },
      'Completed the evaluation feedback acceptance scenario.'
    ]
  });
  assert.ok(failedTask && Array.isArray(failedTask.requests), 'runTask must return requests');
  assert.ok(Array.isArray(failedTask.events), 'runTask must return events');
  assert.ok(failedTask.requests.length >= 2, 'failure feedback must lead to a follow-up LLM request');

  const failedCall = failedTask.events.find((event) => event && event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME);
  assert.ok(failedCall && failedCall.data && failedCall.data.callId, 'tool/call event must identify the registered submit tool');
  const failedMessage = failedTask.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === failedCall.data.callId)?.data?.message;
  assert.ok(failedMessage, 'tool/result must match the tool call id');
  assert.notEqual(failedMessage.isError, true);
  const failedPayload = unwrop(failedMessage.content);
  assert.ok(failedPayload && typeof failedPayload === 'object', 'decoded tool result must be an object');
  assert.equal(failedPayload.candidateId, candidateId);
  assert.equal(failedPayload.injected, true);
  assert.equal(failedPayload.redo, true);
  assert.equal(failedPayload.passed, false);
  assert.equal(failedPayload.revision, 1); // first failed evaluation on this candidate
  assert.ok(typeof failedPayload.feedbackMessage === 'string' && failedPayload.feedbackMessage.includes(failureDetail), 'feedback detail must drive the next turn');
  assert.ok(failedPayload.feedbackMessage.includes(candidateId), 'feedback message must reference the candidate');
  assert.equal(failedPayload.deliveredToSession, true, 'feedback must be appended to the live session');
  assert.equal(failedPayload.deliveryError, null);

  const injectedIntoLaterRequest = failedTask.requests.slice(1).some((request) => containsText(request, failedPayload.feedbackMessage, new Set()));
  assert.ok(injectedIntoLaterRequest, 'feedback message must appear in a later LLM request');

  const passToken = makeUniqueSuffix('evaluation-feedback-pass');
  const passCandidateId = 'candidate-' + passToken;
  const passedTask = await runTask({
    prompt: 'Submit a passing quality verification for the current candidate.',
    responses: [
      { tool: TOOL_NAME, arguments: { evaluation: { candidateId: passCandidateId, passed: true } } },
      'Completed the passing quality verification.'
    ]
  });
  assert.ok(passedTask && Array.isArray(passedTask.requests), 'pass runTask must return requests');
  assert.ok(Array.isArray(passedTask.events), 'pass runTask must return events');
  assert.ok(passedTask.requests.length >= 2, 'passing evaluation must still conclude the scripted tool flow');

  const passedCall = passedTask.events.find((event) => event && event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME);
  assert.ok(passedCall && passedCall.data && passedCall.data.callId, 'pass tool/call event must identify the registered submit tool');
  const passedMessage = passedTask.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === passedCall.data.callId)?.data?.message;
  assert.ok(passedMessage, 'pass tool/result must match the tool call id');
  assert.notEqual(passedMessage.isError, true);
  const passedPayload = unwrop(passedMessage.content);
  assert.ok(passedPayload && typeof passedPayload === 'object', 'decoded pass result must be an object');
  assert.equal(passedPayload.candidateId, passCandidateId);
  assert.equal(passedPayload.injected, false);
  assert.equal(passedPayload.redo, false);
  assert.equal(passedPayload.passed, true);
  assert.equal(passedPayload.revision, 0); // fresh candidate passing without feedback keeps revision 0
  assert.equal(passedPayload.feedbackMessage, null);
  assert.equal(passedPayload.deliveredToSession, false);
  assert.equal(passedPayload.deliveryError, null);
}
