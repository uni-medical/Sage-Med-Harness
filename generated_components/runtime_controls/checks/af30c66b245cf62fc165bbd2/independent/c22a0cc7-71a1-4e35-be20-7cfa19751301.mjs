export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const token = globalThis.crypto.randomUUID();
  const passId = 'runtime-pass-' + token;
  const blockId = 'runtime-block-' + token;
  const missingId = 'runtime-missing-' + token;
  const created = [passId, blockId, missingId];

  function proposal(candidateId, relevant, score) {
    return {
      candidateId,
      mainHypothesis: 'Hypothesis H: marker X differs between groups A and B (' + token + ').',
      testDescription: 'Compare marker X between group A and group B.',
      nullSubHypothesis: 'No difference in marker X between group A and group B.',
      alternativeSubHypothesis: 'Marker X is higher in group A than in group B.',
      why: 'The candidate targets a measurable implication of the current main hypothesis.',
      selfCritique: 'Self-critique checked causality, data availability, and redundancy; the proposal was revised.',
      relevant,
      score,
      reason: relevant ? 'Explicit relevance verdict is true.' : 'Explicit relevance verdict is false.',
    };
  }

  async function callTool(name, args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool result for ' + name);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message ?? ('tool error: ' + name));
    return item.value;
  }

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be returned as an array');
  assert.ok(definitions.some((definition) => definition.name === 'evalFeedback.submitProposal'), 'evalFeedback.submitProposal must be registered');
  assert.ok(definitions.some((definition) => definition.name === 'evalFeedback.requestExecutionHandoff'), 'evalFeedback.requestExecutionHandoff must be registered');

  try {
    const gate = ctx.reflect.get('evalFeedbackGate');
    assert.ok(gate, 'evalFeedbackGate service must be registered');
    assert.equal(gate.canStartExecution(passId), false, 'missing feedback must block execution before submission');

    const passFeedback = await callTool('evalFeedback.submitProposal', proposal(passId, true, 0.01));
    assert.equal(passFeedback.candidateId, passId, 'pass candidate identity');
    assert.equal(passFeedback.relevance, 'relevant', 'explicit relevant verdict');
    assert.equal(passFeedback.relevant, true, 'relevant boolean flag');
    assert.equal(passFeedback.handoffStatus, 'passed', 'relevant candidate feedback is passed');
    assert.equal(passFeedback.score, 0.01, 'optional score is recorded without becoming a threshold');

    const passHandoff = await callTool('evalFeedback.requestExecutionHandoff', { candidateId: passId });
    assert.equal(passHandoff.candidateId, passId, 'pass handoff candidate identity');
    assert.equal(passHandoff.handoffStatus, 'passed', 'relevant candidate handoff status');
    assert.equal(passHandoff.allowExecution, true, 'relevant candidate is allowed to start execution');
    assert.equal(gate.canStartExecution(passId), true, 'gate service allows relevant candidate execution');

    const blockFeedback = await callTool('evalFeedback.submitProposal', proposal(blockId, false, 0.99));
    assert.equal(blockFeedback.candidateId, blockId, 'blocked candidate identity');
    assert.equal(blockFeedback.relevance, 'not-relevant', 'explicit not-relevant verdict');
    assert.equal(blockFeedback.relevant, false, 'not-relevant boolean flag');
    assert.equal(blockFeedback.handoffStatus, 'blocked', 'not-relevant candidate feedback is blocked');
    assert.equal(blockFeedback.score, 0.99, 'high score does not override not-relevant verdict');

    const blockHandoff = await callTool('evalFeedback.requestExecutionHandoff', { candidateId: blockId });
    assert.equal(blockHandoff.candidateId, blockId, 'blocked handoff candidate identity');
    assert.equal(blockHandoff.handoffStatus, 'blocked', 'not-relevant candidate handoff status');
    assert.equal(blockHandoff.allowExecution, false, 'not-relevant candidate must not start execution');
    assert.equal(gate.canStartExecution(blockId), false, 'gate service blocks not-relevant candidate execution');

    const missingHandoff = await callTool('evalFeedback.requestExecutionHandoff', { candidateId: missingId });
    assert.equal(missingHandoff.candidateId, missingId, 'missing handoff candidate identity');
    assert.equal(missingHandoff.handoffStatus, 'missing', 'missing feedback handoff status');
    assert.equal(missingHandoff.allowExecution, false, 'missing candidate feedback must not start execution');
  } finally {
    for (const candidateId of created) {
      try {
        await callTool('evalFeedback.clearFeedback', { candidateId });
      } catch (_error) {
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const token = globalThis.crypto.randomUUID();
  const passId = 'integration-pass-' + token;
  const blockId = 'integration-block-' + token;

  function proposal(candidateId, relevant, score) {
    return {
      candidateId,
      mainHypothesis: 'Hypothesis H: marker X differs between groups A and B (' + token + ').',
      testDescription: 'Compare marker X between group A and group B.',
      nullSubHypothesis: 'No difference in marker X between group A and group B.',
      alternativeSubHypothesis: 'Marker X is higher in group A than in group B.',
      why: 'The candidate targets a measurable implication of the current main hypothesis.',
      selfCritique: 'Self-critique checked causality, data availability, and redundancy; the proposal was revised.',
      relevant,
      score,
      reason: relevant ? 'Explicit relevance verdict is true.' : 'Explicit relevance verdict is false.',
    };
  }

  function unwrap(raw) {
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

  function payloadForCall(result, call) {
    const callId = call?.data?.callId;
    assert.ok(callId, 'tool call must expose callId');
    const message = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === callId)?.data?.message;
    assert.ok(message, 'missing tool result for call ' + callId);
    assert.notEqual(message.isError, true, 'tool result reported error: ' + (message.error?.message ?? ''));
    return unwrap(message.content);
  }

  const result = await runTask({
    prompt: 'Evaluate the candidate falsification proposals, expose execution handoff status, and clear the temporary feedback records.',
    responses: [
      { tool: 'evalFeedback.submitProposal', arguments: proposal(passId, true, 0.01) },
      { tool: 'evalFeedback.requestExecutionHandoff', arguments: { candidateId: passId } },
      { tool: 'evalFeedback.submitProposal', arguments: proposal(blockId, false, 0.99) },
      { tool: 'evalFeedback.requestExecutionHandoff', arguments: { candidateId: blockId } },
      { tool: 'evalFeedback.clearFeedback', arguments: { candidateId: passId } },
      { tool: 'evalFeedback.clearFeedback', arguments: { candidateId: blockId } },
      'Completed.',
    ],
  });
  assert.ok(Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(result.requests.length >= 2, 'runTask must produce requests for tool use and completion');
  assert.ok(Array.isArray(result.events), 'runTask must return events');

  const submitCalls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === 'evalFeedback.submitProposal');
  const handoffCalls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === 'evalFeedback.requestExecutionHandoff');
  assert.ok(submitCalls.length >= 2, 'expected both candidate proposal submissions');
  assert.ok(handoffCalls.length >= 2, 'expected both execution handoff checks');

  const passSubmit = payloadForCall(result, submitCalls[0]);
  assert.equal(passSubmit.candidateId, passId, 'integration pass candidate identity');
  assert.equal(passSubmit.relevance, 'relevant', 'integration relevant verdict');
  assert.equal(passSubmit.relevant, true, 'integration relevant flag');
  assert.equal(passSubmit.handoffStatus, 'passed', 'integration relevant feedback passed');

  const passHandoff = payloadForCall(result, handoffCalls[0]);
  assert.equal(passHandoff.candidateId, passId, 'integration pass handoff identity');
  assert.equal(passHandoff.handoffStatus, 'passed', 'integration relevant handoff passed');
  assert.equal(passHandoff.allowExecution, true, 'integration allows execution after relevant verdict');

  const blockSubmit = payloadForCall(result, submitCalls[1]);
  assert.equal(blockSubmit.candidateId, blockId, 'integration blocked candidate identity');
  assert.equal(blockSubmit.relevance, 'not-relevant', 'integration not-relevant verdict');
  assert.equal(blockSubmit.relevant, false, 'integration not-relevant flag');
  assert.equal(blockSubmit.handoffStatus, 'blocked', 'integration not-relevant feedback blocked');
  assert.equal(blockSubmit.score, 0.99, 'integration high score does not override not-relevant verdict');

  const blockHandoff = payloadForCall(result, handoffCalls[1]);
  assert.equal(blockHandoff.candidateId, blockId, 'integration blocked handoff identity');
  assert.equal(blockHandoff.handoffStatus, 'blocked', 'integration not-relevant handoff blocked');
  assert.equal(blockHandoff.allowExecution, false, 'integration blocks execution after not-relevant verdict');
}
