function decodeToolPayload(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const REPORT_TOOL = 'exec_failure_human_review_report';
  const GATE_TOOL = 'exec_failure_human_review_gate';
  const ERROR_MESSAGE = 'CDR step failed. Manual intervention is required to verify the information processed in earlier steps; subsequent decision aggregation is paused until the review is completed.';

  const suffix = globalThis.crypto.randomUUID();
  const sidFail = 'rx-fail-' + suffix;
  const sidOther = 'rx-other-' + suffix;
  const sidBad = 'rx-bad-' + suffix;
  const failureId = 'evt-fail-' + suffix;
  const secondFailureId = 'evt-fail2-' + suffix;
  const otherFailureId = 'evt-other-' + suffix;

  const errorEvents = [];
  const reviewEvents = [];
  const disposers = [];

  const subscribe = (eventName, sink) => {
    const handler = (first) => {
      let payload = first;
      if (first && typeof first === 'object') {
        if (first.payload && typeof first.payload === 'object') payload = first.payload;
        else if (first.data && typeof first.data === 'object' && (first.data.sessionId !== undefined || first.data.errorMessage !== undefined)) payload = first.data;
      }
      sink.push(payload);
    };
    const off = ctx.on(eventName, handler);
    disposers.push(() => {
      if (typeof off === 'function') off();
      else if (off && typeof off.dispose === 'function') off.dispose();
    });
  };

  try {
    subscribe('execFailureHumanReview/error', errorEvents);
    subscribe('execFailureHumanReview/human-review-required', reviewEvents);

    const definitions = await ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
    assert.ok(definitions.some((entry) => entry && entry.name === REPORT_TOOL), 'report tool must be registered');
    assert.ok(definitions.some((entry) => entry && entry.name === GATE_TOOL), 'gate tool must be registered');

    const executeTool = async (toolName, args) => {
      const callId = globalThis.crypto.randomUUID();
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal
      });
      assert.ok(batch && Array.isArray(batch.results), 'tool batch results must be an array');
      const hit = batch.results.find((resultItem) => resultItem.callId === callId);
      assert.ok(hit, 'tool result must match the issued call id');
      const item = hit.result;
      assert.ok(item, 'tool result item must exist');
      assert.equal(item.isError, false, item.error?.message);
      return item.value;
    };

    const gateBefore = await executeTool(GATE_TOOL, { sessionId: sidOther });
    assert.equal(gateBefore.allowed, true);
    assert.equal(gateBefore.blocked, false);
    assert.equal(gateBefore.route, 'decision-allowed');
    assert.equal(gateBefore.eventId, null);
    assert.equal(gateBefore.errorMessage, null);

    const errorsBefore = errorEvents.length;
    const reviewsBefore = reviewEvents.length;
    const report = await executeTool(REPORT_TOOL, {
      sessionId: sidFail,
      eventId: failureId,
      stage: 'cdr-execution',
      error: 'synthetic script failure',
      priorState: { synthetic: true }
    });
    // Paper rule: an execution failure triggers an error message, prompts manual review of earlier steps, and blocks decision aggregation.
    assert.equal(report.blocked, true);
    assert.equal(report.action, 'human-review');
    assert.equal(report.errorMessage, ERROR_MESSAGE);
    assert.equal(report.humanReviewRequired, true);
    assert.equal(report.decisionAllowed, false);
    assert.equal(report.route, 'human-review-required');
    assert.equal(report.eventId, failureId);
    assert.equal(report.sessionId, sidFail);
    assert.equal(report.priorStateProvided, true);

    const newErrors = errorEvents.slice(errorsBefore);
    assert.ok(newErrors.length >= 1, 'execution failure must emit an error notification');
    const errorNotice = newErrors.find((entry) => entry && entry.sessionId === sidFail);
    assert.ok(errorNotice, 'error notification must target the failed session');
    assert.equal(errorNotice.eventId, failureId);
    assert.equal(errorNotice.stage, 'cdr-execution');
    assert.equal(errorNotice.errorMessage, ERROR_MESSAGE);
    assert.equal(errorNotice.humanReviewRequired, true);
    assert.equal(errorNotice.decisionAllowed, false);
    assert.equal(errorNotice.route, 'human-review-required');

    const newReviews = reviewEvents.slice(reviewsBefore);
    assert.ok(newReviews.length >= 1, 'execution failure must emit a human-review notification');
    const reviewNotice = newReviews.find((entry) => entry && entry.sessionId === sidFail);
    assert.ok(reviewNotice, 'human-review notification must target the failed session');
    assert.equal(reviewNotice.eventId, failureId);
    assert.equal(reviewNotice.errorMessage, ERROR_MESSAGE);
    assert.equal(reviewNotice.route, 'human-review-required');
    assert.equal(reviewNotice.decisionAllowed, false);

    const gateAfter = await executeTool(GATE_TOOL, { sessionId: sidFail });
    assert.equal(gateAfter.allowed, false);
    assert.equal(gateAfter.blocked, true);
    assert.equal(gateAfter.route, 'human-review-required');
    assert.equal(gateAfter.errorMessage, ERROR_MESSAGE);
    assert.equal(gateAfter.eventId, failureId);

    const errorsBeforeSecond = errorEvents.length;
    const reviewsBeforeSecond = reviewEvents.length;
    const reportSecond = await executeTool(REPORT_TOOL, {
      sessionId: sidFail,
      eventId: secondFailureId,
      stage: 'cdr-execution',
      error: 'second synthetic script failure'
    });
    assert.equal(reportSecond.blocked, true);
    assert.equal(reportSecond.action, 'human-review');
    assert.equal(reportSecond.decisionAllowed, false);
    assert.equal(reportSecond.humanReviewRequired, true);
    assert.equal(reportSecond.route, 'human-review-required');

    const secondErrorNotice = errorEvents.slice(errorsBeforeSecond).find((entry) => entry && entry.sessionId === sidFail);
    assert.ok(secondErrorNotice, 'second failure in the same session must emit its own error notification');
    assert.equal(secondErrorNotice.eventId, secondFailureId);
    const secondReviewNotice = reviewEvents.slice(reviewsBeforeSecond).find((entry) => entry && entry.sessionId === sidFail);
    assert.ok(secondReviewNotice, 'second failure in the same session must emit its own human-review notification');
    assert.equal(secondReviewNotice.eventId, secondFailureId);

    const gateAfterSecond = await executeTool(GATE_TOOL, { sessionId: sidFail });
    assert.equal(gateAfterSecond.allowed, false);
    assert.equal(gateAfterSecond.blocked, true);
    assert.equal(gateAfterSecond.route, 'human-review-required');

    const otherErrorsBefore = errorEvents.length;
    const otherReviewsBefore = reviewEvents.length;
    const unrelated = await executeTool(REPORT_TOOL, {
      sessionId: sidOther,
      eventId: otherFailureId,
      stage: 'variable-extraction',
      error: 'synthetic non-execution failure'
    });
    assert.equal(unrelated.blocked, false);
    assert.equal(unrelated.action, 'pass-through');
    assert.equal(unrelated.decisionAllowed, true);
    assert.equal(unrelated.humanReviewRequired, false);
    assert.equal(unrelated.errorMessage, null);
    assert.equal(unrelated.route, 'decision-allowed');
    assert.equal(unrelated.eventId, null);

    const gateOther = await executeTool(GATE_TOOL, { sessionId: sidOther });
    assert.equal(gateOther.allowed, true);
    assert.equal(gateOther.blocked, false);
    assert.equal(gateOther.route, 'decision-allowed');
    assert.equal(errorEvents.slice(otherErrorsBefore).filter((entry) => entry && entry.sessionId === sidOther).length, 0);
    assert.equal(reviewEvents.slice(otherReviewsBefore).filter((entry) => entry && entry.sessionId === sidOther).length, 0);

    const badCallId = globalThis.crypto.randomUUID();
    const badBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: badCallId,
        name: REPORT_TOOL,
        arguments: JSON.stringify({ sessionId: sidBad, eventId: '', stage: 'cdr-execution', error: 'synthetic' })
      }],
      signal: new AbortController().signal
    });
    assert.ok(badBatch && Array.isArray(badBatch.results), 'invalid tool batch results must be an array');
    const badHit = badBatch.results.find((resultItem) => resultItem.callId === badCallId);
    assert.ok(badHit, 'invalid tool result must match the issued call id');
    assert.equal(badHit.result.isError, true);
    assert.ok(badHit.result.error, 'invalid report arguments must expose an error');

    const gateBad = await executeTool(GATE_TOOL, { sessionId: sidBad });
    assert.equal(gateBad.allowed, true);
    assert.equal(gateBad.blocked, false);
  } finally {
    for (const dispose of disposers) dispose();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const REPORT_TOOL = 'exec_failure_human_review_report';
  const GATE_TOOL = 'exec_failure_human_review_gate';
  const ERROR_MESSAGE = 'CDR step failed. Manual intervention is required to verify the information processed in earlier steps; subsequent decision aggregation is paused until the review is completed.';

  const suffix = globalThis.crypto.randomUUID();
  const failureId = 'it-fail-' + suffix;

  const result = await runTask({
    prompt: 'Report a synthetic CDR execution failure and then gate decision aggregation.',
    responses: [
      {
        tool: REPORT_TOOL,
        arguments: {
          eventId: failureId,
          stage: 'cdr-execution',
          error: 'synthetic integration script failure',
          priorState: { synthetic: true }
        }
      },
      { tool: GATE_TOOL, arguments: {} },
      'Synthetic integration check completed.'
    ]
  });

  assert.ok(result && Array.isArray(result.events), 'runTask must return an events array');
  assert.ok(Array.isArray(result.requests), 'runTask must return a requests array');
  assert.ok(result.requests.length >= 2, 'tool-call round must issue at least two model requests');

  const reportCall = result.events.find((event) => event.type === 'tool/call' && event.data?.name === REPORT_TOOL);
  assert.ok(reportCall?.data?.callId, 'report tool call must exist with a callId');
  const reportArgs = typeof reportCall.data.arguments === 'string' ? JSON.parse(reportCall.data.arguments) : reportCall.data.arguments;
  assert.equal(reportArgs.eventId, failureId);
  assert.equal(reportArgs.stage, 'cdr-execution');

  const reportMessage = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === reportCall.data.callId)?.data?.message;
  assert.ok(reportMessage, 'report tool result must exist');
  assert.notEqual(reportMessage.isError, true, reportMessage.error?.message);
  const reportPayload = decodeToolPayload(reportMessage.content);
  // Paper rule: execution failure blocks decision output and routes to human review.
  assert.equal(reportPayload.blocked, true);
  assert.equal(reportPayload.action, 'human-review');
  assert.equal(reportPayload.errorMessage, ERROR_MESSAGE);
  assert.equal(reportPayload.humanReviewRequired, true);
  assert.equal(reportPayload.decisionAllowed, false);
  assert.equal(reportPayload.route, 'human-review-required');
  assert.equal(reportPayload.eventId, failureId);
  assert.ok(typeof reportPayload.sessionId === 'string' && reportPayload.sessionId.length > 0, 'report result must identify the session');

  const gateCall = result.events.find((event) => event.type === 'tool/call' && event.data?.name === GATE_TOOL);
  assert.ok(gateCall?.data?.callId, 'gate tool call must exist with a callId');
  const gateMessage = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === gateCall.data.callId)?.data?.message;
  assert.ok(gateMessage, 'gate tool result must exist');
  assert.notEqual(gateMessage.isError, true, gateMessage.error?.message);
  const gatePayload = decodeToolPayload(gateMessage.content);
  assert.equal(gatePayload.allowed, false);
  assert.equal(gatePayload.blocked, true);
  assert.equal(gatePayload.route, 'human-review-required');
  assert.equal(gatePayload.errorMessage, ERROR_MESSAGE);
  assert.equal(gatePayload.eventId, failureId);
  assert.equal(gatePayload.sessionId, reportPayload.sessionId);
}
