export async function runtimeCheck(ctx, assert, { role }) {
  const toolName = 'vera_review_crosscheck_gate';
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }
  const defs = await ctx.tools.definitions();
  assert.ok(defs.some((def) => def.name === toolName), 'gate tool is not registered');
  const uid = globalThis.crypto.randomUUID();

  async function callGate(input, agent) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });
    assert.ok(batch && Array.isArray(batch.results), 'gate tool batch has no results');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit && hit.result, 'gate tool result was not returned');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message ?? 'gate tool failed');
    assert.ok(item.value !== undefined, 'gate tool returned no value');
    return item.value;
  }

  // Positive path: description forces bev=1 -> one whole-image crosscheck -> ecross appended once -> fusion, reentry blocked.
  const positiveId = 'runtime-pos-' + uid;
  const first = await callGate({
    operation: 'review',
    reviewId: positiveId,
    answerForm: 'description',
    review: { bev: 0, sev: 'host review rationale' },
    grounding: { status: 'ok' },
    evidenceChain: [{ evidenceId: 'ev-pos-' + uid, scope: 'regional', status: 'ok' }]
  });
  // Expected value: description always requests whole-image cross-check (paper Eq.5 text).
  assert.equal(first.action, 'crosscheck', 'description must force crosscheck');
  assert.equal(first.cev.bev, 1, 'description must set bev=1');
  assert.deepEqual(first.forcedBy, ['description']);
  assert.equal(first.cev.sev, 'host review rationale');
  assert.equal(first.evidenceChain.length, 1);
  assert.equal(first.fusion, null);
  assert.ok(first.crosscheckRequest, 'crosscheckRequest must be returned');
  assert.equal(first.crosscheckRequest.cev.bev, 1);
  assert.equal(first.crosscheckRequest.evidenceChain.length, 1);

  // Reentry before ecross exists must be allowed (normal review not skipped).
  const preReentry = await callGate({ operation: 'review_reentry', reviewId: positiveId });
  assert.equal(preReentry.action, 'review_allowed', 'no ecross record yet must not block normal review');
  assert.equal(preReentry.reviewBlocked, false);

  const ecross = { kind: 'whole_image_crosscheck', evidenceId: 'cross-' + uid, synthetic: true };
  const appended = await callGate({ operation: 'crosscheck', reviewId: positiveId, ecross: ecross });
  assert.equal(appended.action, 'fusion');
  assert.equal(appended.ecrossAppended, true);
  assert.equal(appended.evidenceChain.length, 2, 'ecross must be appended exactly once');
  assert.equal(appended.evidenceChain[1].evidenceId, ecross.evidenceId);
  assert.equal(appended.fusion.route, 'multi-step');
  assert.equal(appended.fusion.evidenceChain.length, 2);
  assert.equal(appended.fusion.crosscheckRecorded, true);

  // Duplicate crosscheck must not append a second time.
  const duplicate = await callGate({ operation: 'crosscheck', reviewId: positiveId, ecross: { kind: 'whole_image_crosscheck', evidenceId: 'dup-' + uid } });
  assert.equal(duplicate.ecrossAppended, false);
  assert.equal(duplicate.evidenceChain.length, 2, 'ecross must only be appended once');

  // Reentry after ecross exists must be blocked and redirected to fusion.
  const blocked = await callGate({ operation: 'review_reentry', reviewId: positiveId });
  assert.equal(blocked.action, 'fusion', 'second review must be redirected to fusion');
  assert.equal(blocked.reviewBlocked, true);
  assert.equal(blocked.evidenceChain.length, 2);

  // Same reviewId second review invocation must also be blocked (single review per path).
  const reReview = await callGate({
    operation: 'review',
    reviewId: positiveId,
    answerForm: 'description',
    review: { bev: 0, sev: 'second review attempt' },
    grounding: { status: 'ok' },
    evidenceChain: [{ evidenceId: 'ev-second-' + uid }]
  });
  assert.equal(reReview.action, 'fusion');
  assert.equal(reReview.reviewBlocked, true);
  assert.equal(reReview.evidenceChain.length, 2, 'blocked re-review must not reset evidence chain');
  assert.equal(reReview.cev.sev, 'host review rationale');

  // Grounding failure forces bev=1 for yes_no too.
  const groundingFailedId = 'runtime-gfail-' + uid;
  const gFailed = await callGate({
    operation: 'review',
    reviewId: groundingFailedId,
    answerForm: 'yes_no',
    review: { bev: 0, sev: 'host said insufficient' },
    grounding: { status: 'failed', reason: 'no valid ROI' },
    evidenceChain: [{ evidenceId: 'ev-gfail-' + uid, scope: 'regional', status: 'failed' }]
  });
  assert.equal(gFailed.cev.bev, 1, 'ROI grounding failure must force bev=1');
  assert.equal(gFailed.action, 'crosscheck');
  assert.deepEqual(gFailed.forcedBy, ['grounding_failed']);
  assert.equal(gFailed.groundingStatus, 'failed');

  // Dependency skip is distinct from grounding failure and must not force bev=1.
  const gSkipped = await callGate({
    operation: 'review',
    reviewId: 'runtime-gskip-' + uid,
    answerForm: 'yes_no',
    review: { bev: 0, sev: 'host existing decision' },
    grounding: { status: 'skipped', reason: 'dependency' },
    evidenceChain: [{ evidenceId: 'ev-gskip-' + uid, scope: 'regional', status: 'skipped' }]
  });
  assert.equal(gSkipped.cev.bev, 0, 'dependency skip must not force crosscheck');
  assert.equal(gSkipped.action, 'fusion');
  assert.deepEqual(gSkipped.forcedBy, []);
  assert.equal(gSkipped.groundingStatus, 'skipped');
  assert.ok(gSkipped.fusion);

  // Negative path: yes_no with healthy grounding keeps host bev=0 -> direct fusion, no ecross.
  const negativeId = 'runtime-neg-' + uid;
  const preserved = await callGate({
    operation: 'review',
    reviewId: negativeId,
    answerForm: 'yes_no',
    review: { bev: 0, sev: 'sufficient and consistent' },
    grounding: { status: 'ok' },
    evidenceChain: [{ evidenceId: 'ev-neg-' + uid }]
  });
  assert.equal(preserved.cev.bev, 0, 'yes_no with healthy grounding must preserve host bev=0');
  assert.equal(preserved.action, 'fusion');
  assert.equal(preserved.crosscheckRequest, null);
  assert.deepEqual(preserved.forcedBy, []);
  assert.equal(preserved.evidenceChain.length, 1);
  assert.ok(preserved.fusion, 'fusion trigger missing on untriggered path');
  assert.equal(preserved.fusion.route, 'multi-step');

  const notAppended = await callGate({
    operation: 'crosscheck',
    reviewId: negativeId,
    ecross: { kind: 'whole_image_crosscheck', evidenceId: 'unrequested-' + uid }
  });
  assert.equal(notAppended.ecrossAppended, false, 'untriggered path must not append ecross');
  assert.equal(notAppended.evidenceChain.length, 1);
  assert.ok(notAppended.fusion, 'fusion must remain available');

  const normalReview = await callGate({ operation: 'review_reentry', reviewId: negativeId });
  assert.equal(normalReview.action, 'review_allowed', 'no ecross record must allow normal review');
  assert.equal(normalReview.reviewBlocked, false);

  // yes_no with host bev=1 keeps bev=1 and requests crosscheck.
  const hostYes = await callGate({
    operation: 'review',
    reviewId: 'runtime-yes-' + uid,
    answerForm: 'yes_no',
    review: { bev: 1, sev: 'uncertain consistency' },
    grounding: { status: 'ok' },
    evidenceChain: [{ evidenceId: 'ev-yes-' + uid }]
  });
  assert.equal(hostYes.cev.bev, 1, 'yes_no with host bev=1 must preserve bev=1');
  assert.equal(hostYes.action, 'crosscheck');
  assert.deepEqual(hostYes.forcedBy, [], 'host-provided bev=1 is not a forced condition');
  assert.equal(hostYes.cev.sev, 'uncertain consistency');

  // Boundary / rejection paths.
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: globalThis.crypto.randomUUID(),
      name: toolName,
      arguments: JSON.stringify({
        operation: 'review',
        reviewId: 'runtime-bad-' + uid,
        answerForm: 'not_a_form',
        review: { bev: 0, sev: 'x' },
        grounding: { status: 'ok' },
        evidenceChain: []
      })
    }],
    signal: new AbortController().signal
  });
  const badHit = badBatch.results.find((entry) => entry.result);
  assert.ok(badHit && badHit.result);
  assert.equal(badHit.result.isError, true, 'invalid answerForm must be rejected');

  const unknown = await callGate({
    operation: 'crosscheck',
    reviewId: 'runtime-unknown-' + uid,
    ecross: { kind: 'whole_image_crosscheck', evidenceId: 'u-' + uid }
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.action, 'none');
  assert.equal(unknown.evidenceChain.length, 0);

  // Session-scoped isolation: same reviewId in a distinct agent session must not see the prior ecross state.
  const sessionId = 'runtime-session-' + uid;
  const created = await ctx.agents.create({ sessionId });
  try {
    const scoped = await callGate({
      operation: 'review_reentry',
      reviewId: positiveId
    }, created.agent);
    assert.equal(scoped.action, 'review_allowed', 'state from another session must not leak into this session');
    assert.equal(scoped.reviewBlocked, false);
  } finally {
    await created.dispose();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  const toolName = 'vera_review_crosscheck_gate';
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
    return raw;
  }

  const uid = globalThis.crypto.randomUUID();
  const reviewId = 'it-pos-' + uid;
  const ecrossEvidenceId = 'it-cross-' + uid;

  assert.equal(typeof runBaselineTask, 'function', 'baseline runner missing');
  const baseValue = 'baseline-fusion-' + uid;
  const base = await runBaselineTask({
    prompt: 'Run the synthetic multi-step evidence review gate cycle for the given review id and report the returned actions.',
    responses: [
      { tool: '__med_probe__', arguments: { value: baseValue } },
      'Synthetic baseline fusion and answer completed.'
    ]
  });
  assert.ok(base.requests.length >= 2, 'baseline answer did not complete');
  assert.ok(base.probeTool, 'baseline probe missing');
  assert.equal(base.events.filter((e) => e.type === 'tool/call' && e.data.name === toolName).length, 0, 'disabled gate was invoked');
  const result = await runTask({
    prompt: 'Run the synthetic multi-step evidence review gate cycle for the given review id and report the returned actions.',
    responses: [
      {
        tool: toolName,
        arguments: {
          operation: 'review',
          reviewId: reviewId,
          answerForm: 'yes_no',
          review: { bev: 0, sev: 'synthetic host review' },
          grounding: { status: 'failed', reason: 'synthetic ROI failure' },
          evidenceChain: [{ evidenceId: 'it-ev-' + uid, scope: 'regional', status: 'ok' }]
        }
      },
      {
        tool: toolName,
        arguments: {
          operation: 'crosscheck',
          reviewId: reviewId,
          ecross: { kind: 'whole_image_crosscheck', evidenceId: ecrossEvidenceId, synthetic: true }
        }
      },
      {
        tool: toolName,
        arguments: {
          operation: 'review_reentry',
          reviewId: reviewId
        }
      },
      'Synthetic gate cycle completed.'
    ]
  });

  assert.ok(result.requests.length >= 4, 'expected one model request per tool call plus a final completion reply');

  const calls = result.events.filter((e) => e.type === 'tool/call' && e.data.name === toolName);
  assert.equal(calls.length, 3, 'expected exactly three gate tool calls in the run');

  function payloadFor(callEvent) {
    assert.ok(callEvent?.data?.callId);
    const message = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === callEvent.data.callId
    )?.data?.message;
    assert.ok(message, 'tool/result not found for callId ' + callEvent.data.callId);
    assert.notEqual(message.isError, true);
    return unwrap(message.content);
  }

  const reviewPayload = payloadFor(calls[0]);
  // Expected: grounding failed forces bev=1 -> crosscheck request.
  assert.equal(reviewPayload.action, 'crosscheck');
  assert.equal(reviewPayload.cev.bev, 1);
  assert.deepEqual(reviewPayload.forcedBy, ['grounding_failed']);
  assert.equal(reviewPayload.evidenceChain.length, 1);

  const crossPayload = payloadFor(calls[1]);
  assert.equal(crossPayload.action, 'fusion');
  assert.equal(crossPayload.ecrossAppended, true);
  assert.equal(crossPayload.evidenceChain.length, 2);
  assert.equal(crossPayload.evidenceChain[1].evidenceId, ecrossEvidenceId);
  assert.equal(crossPayload.fusion.route, 'multi-step');
  assert.equal(crossPayload.fusion.crosscheckRecorded, true);

  const reentryPayload = payloadFor(calls[2]);
  assert.equal(reentryPayload.action, 'fusion', 'second review must be redirected to fusion');
  assert.equal(reentryPayload.reviewBlocked, true);
  assert.equal(reentryPayload.evidenceChain.length, 2);
  const bc = base.events.find((e) => e.type === 'tool/call' && e.data.name === base.probeTool);
  assert.ok(bc?.data?.callId, 'baseline downstream action not invoked');
  const bm = base.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === bc.data.callId)?.data?.message;
  assert.ok(bm);
  assert.notEqual(bm.isError, true);
  assert.equal(unwrap(bm.content).observation, baseValue);
}
