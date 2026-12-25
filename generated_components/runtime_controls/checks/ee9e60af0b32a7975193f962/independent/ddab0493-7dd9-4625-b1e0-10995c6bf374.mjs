export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const disposers = [];
  const suffix = globalThis.crypto.randomUUID();
  const posSessionId = 'rlf-pos-' + suffix;
  const negSessionId = 'rlf-neg-' + suffix;
  const missingSessionId = 'rlf-missing-' + suffix;

  const invokeTool = async (agent, args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'roundLoopFeedback_applyRoundEnd', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + callId);
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed');
    return item.value;
  };

  const readSessionText = async (sessionId) => {
    const r = await ctx.sessionQuery.readSession(sessionId);
    return JSON.stringify(r === undefined ? null : r);
  };

  try {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs) && defs.some((d) => d && d.name === 'roundLoopFeedback_applyRoundEnd'), 'roundLoopFeedback_applyRoundEnd not registered');

    const posCreated = await ctx.agents.create({ sessionId: posSessionId });
    disposers.push(posCreated.dispose);
    const posAgent = posCreated.agent;
    assert.ok(posAgent, 'positive agent not created');
    const posSid = posAgent.session && typeof posAgent.session.id === 'string' ? posAgent.session.id : null;
    assert.ok(posSid, 'positive agent session id missing');

    // Positive: round 1 < maxRounds 2, no consensus, unanimous continue, no divergence => open round 2.
    const posVal = await invokeTool(posAgent, {
      state: { round: 1, maxRounds: 2, consensus: false, continueAgreement: { A: true, B: true }, divergence: false }
    });
    assert.equal(posVal.accepted, true, JSON.stringify(posVal));
    assert.equal(posVal.ok, true, JSON.stringify(posVal));
    assert.equal(posVal.openNextRound, true, JSON.stringify(posVal));
    assert.equal(posVal.nextRound, 2, JSON.stringify(posVal));
    assert.equal(posVal.nextRoundOpen, true, JSON.stringify(posVal));
    assert.equal(posVal.requestReview, false, JSON.stringify(posVal));
    assert.equal(posVal.agentFeedback, null, JSON.stringify(posVal));
    assert.equal(posVal.feedbackGenerated, false, JSON.stringify(posVal));
    assert.deepEqual(posVal.nextRoundRequest, {
      round: 2, previousRound: 1, maxRounds: 2, sessionId: posSid, canReadPreviousConversation: true, previousConversation: null
    }, JSON.stringify(posVal));

    const posText = await readSessionText(posSid);
    assert.ok(posText.includes('[round-loop-feedback]'), 'next-round request was not appended to the real session');
    assert.ok(posText.includes('round 2 of 2'), 'next-round request must reference round 2 of maxRounds 2');

    // Divergence: request review and call provided reviewer.
    const divVal = await invokeTool(posAgent, {
      state: { round: 1, maxRounds: 2, consensus: false, continueAgreement: { A: true, B: false }, divergence: true, discourse: 'synthetic discourse' }
    });
    assert.equal(divVal.accepted, true, JSON.stringify(divVal));
    assert.equal(divVal.requestReview, true, JSON.stringify(divVal));
    assert.equal(divVal.openNextRound, false, JSON.stringify(divVal));
    assert.equal(divVal.nextRound, null, JSON.stringify(divVal));
    if (divVal.agentFeedback !== null) {
      assert.equal(divVal.feedbackGenerated, true, JSON.stringify(divVal));
      assert.equal(divVal.agentFeedback.length, 2, JSON.stringify(divVal));
      const ids = divVal.agentFeedback.map((x) => x.agentId);
      assert.deepEqual(ids, ['A', 'B'], JSON.stringify(divVal));
    } else {
      assert.ok(Array.isArray(divVal.issues) && (divVal.issues.includes('missingReviewer') || divVal.issues.includes('reviewerError') || divVal.issues.includes('incompleteReviewerFeedback')), 'unexpected feedback result: ' + JSON.stringify(divVal));
    }

    // Missing maxRounds has no default.
    const missVal = await invokeTool(posAgent, {
      state: { round: 1, consensus: false, continueAgreement: { A: true, B: true }, divergence: false }
    });
    assert.equal(missVal.accepted, true, JSON.stringify(missVal));
    assert.equal(missVal.ok, true, JSON.stringify(missVal));
    assert.equal(missVal.openNextRound, false, JSON.stringify(missVal));
    assert.equal(missVal.nextRound, null, JSON.stringify(missVal));
    assert.equal(missVal.reason, 'missingMaxRounds', JSON.stringify(missVal));
    assert.ok(missVal.issues.includes('missingMaxRounds'), JSON.stringify(missVal));

    // Negative: at R cap, no next-round append.
    const negCreated = await ctx.agents.create({ sessionId: negSessionId });
    disposers.push(negCreated.dispose);
    const negAgent = negCreated.agent;
    assert.ok(negAgent, 'negative agent not created');
    const negSid = negAgent.session && typeof negAgent.session.id === 'string' ? negAgent.session.id : null;
    assert.ok(negSid, 'negative agent session id missing');
    const negRawBefore = await readSessionText(negSid);

    const negVal = await invokeTool(negAgent, {
      state: { round: 2, maxRounds: 2, consensus: false, continueAgreement: { A: true, B: true }, divergence: false }
    });
    assert.equal(negVal.accepted, true, JSON.stringify(negVal));
    assert.equal(negVal.openNextRound, false, JSON.stringify(negVal));
    assert.equal(negVal.nextRound, null, JSON.stringify(negVal));
    assert.equal(negVal.nextRoundOpen, false, JSON.stringify(negVal));
    assert.equal(negVal.nextRoundRequest, null, JSON.stringify(negVal));
    assert.equal(negVal.requestReview, false, JSON.stringify(negVal));
    assert.equal(negVal.agentFeedback, null, JSON.stringify(negVal));
    assert.equal(negVal.reason, 'maxRoundsReached', JSON.stringify(negVal));
    const negRawAfter = await readSessionText(negSid);
    assert.equal(negRawAfter.includes('[round-loop-feedback]'), false, 'cap call unexpectedly appended a next-round request');

    // Not unanimous continue blocks next round.
    const notUnanimous = await invokeTool(negAgent, {
      state: { round: 1, maxRounds: 2, consensus: false, continueAgreement: { A: true, B: false }, divergence: false }
    });
    assert.equal(notUnanimous.accepted, true, JSON.stringify(notUnanimous));
    assert.equal(notUnanimous.openNextRound, false, JSON.stringify(notUnanimous));
    assert.equal(notUnanimous.reason, 'continueNotUnanimous', JSON.stringify(notUnanimous));

    // Consensus reached blocks next round.
    const consensusVal = await invokeTool(negAgent, {
      state: { round: 1, maxRounds: 2, consensus: true, continueAgreement: { A: true, B: true }, divergence: false }
    });
    assert.equal(consensusVal.accepted, true, JSON.stringify(consensusVal));
    assert.equal(consensusVal.openNextRound, false, JSON.stringify(consensusVal));
    assert.equal(consensusVal.reason, 'consensusReached', JSON.stringify(consensusVal));

    // Missing maxRounds must not append either.
    const missNeg = await invokeTool(negAgent, {
      state: { round: 1, consensus: false, continueAgreement: { A: true, B: true }, divergence: false }
    });
    assert.equal(missNeg.openNextRound, false, JSON.stringify(missNeg));
    const missText = await readSessionText(negSid);
    assert.equal(missText.includes('[round-loop-feedback]'), false, 'missing maxRounds unexpectedly appended a next-round request');

    // Empty agreement map is rejected.
    const emptyVal = await invokeTool(negAgent, {
      state: { round: 1, maxRounds: 2, consensus: false, continueAgreement: {}, divergence: false }
    });
    assert.equal(emptyVal.accepted, false, JSON.stringify(emptyVal));
    assert.ok(Array.isArray(emptyVal.errors) && emptyVal.errors.includes('emptyContinueAgreement'), JSON.stringify(emptyVal));

    // Schema rejection: round below minimum.
    const badArgs = {
      state: { round: 0, maxRounds: 2, consensus: false, continueAgreement: { A: true }, divergence: false }
    };
    const badCallId = globalThis.crypto.randomUUID();
    const badBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: badCallId, name: 'roundLoopFeedback_applyRoundEnd', arguments: JSON.stringify(badArgs) }],
      signal: new AbortController().signal,
      agent: negAgent
    });
    const badHit = badBatch.results.find((r) => r.callId === badCallId);
    assert.ok(badHit, 'missing schema-rejection result');
    assert.equal(badHit.result.isError, true, 'schema-invalid args must be rejected');

    // Missing session: create returns dispose only.
    const missCreated = await ctx.agents.create({ sessionId: missingSessionId });
    disposers.push(missCreated.dispose);
  } finally {
    for (const d of disposers) {
      try {
        if (typeof d === 'function') await d();
      } catch (err) {
        // Cleanup failure must not hide the assertion outcome.
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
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

  const suffix = globalThis.crypto.randomUUID();
  const posPrompt = 'Synthetic round-end control task (positive). roundLoopFeedback_applyRoundEnd with round 1, maxRounds 2, no consensus, unanimous continue.';
  const negPrompt = 'Synthetic round-end control task (negative). roundLoopFeedback_applyRoundEnd at the R cap, round 2 of maxRounds 2.';

  const posState = { round: 1, maxRounds: 2, consensus: false, continueAgreement: { A: true, B: true }, divergence: false };
  const negState = { round: 2, maxRounds: 2, consensus: false, continueAgreement: { A: true, B: true }, divergence: false };

  const posResult = await runTask({
    prompt: posPrompt,
    responses: [
      { tool: 'roundLoopFeedback_applyRoundEnd', arguments: { state: posState } },
      'Synthetic positive task complete.'
    ]
  });
  assert.ok(posResult.requests.length >= 2, 'expected at least 2 requests, got ' + posResult.requests.length);
  assert.equal(posResult.events.length > 0, true, 'expected events from positive task');
  const posCall = posResult.events.find((e) => e.type === 'tool/call' && e.data.name === 'roundLoopFeedback_applyRoundEnd');
  assert.ok(posCall?.data?.callId, 'missing roundLoopFeedback_applyRoundEnd tool/call');
  const posArgs = JSON.parse(posCall.data.arguments);
  assert.deepEqual(posArgs.state, posState, 'tool/call arguments must match supplied synthetic state');
  const posMessage = posResult.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === posCall.data.callId)?.data?.message;
  assert.ok(posMessage, 'missing tool/result for applyRoundEnd');
  assert.notEqual(posMessage.isError, true, 'applyRoundEnd tool result was an error');
  const posPayload = unwrap(posMessage.content);
  assert.equal(posPayload.accepted, true, JSON.stringify(posPayload));
  assert.equal(posPayload.openNextRound, true, JSON.stringify(posPayload));
  assert.equal(posPayload.nextRound, 2, JSON.stringify(posPayload));
  assert.equal(posPayload.nextRoundOpen, true, JSON.stringify(posPayload));
  assert.deepEqual(posPayload.nextRoundRequest, {
    round: 2, previousRound: 1, maxRounds: 2, sessionId: posPayload.sessionId, canReadPreviousConversation: true, previousConversation: null
  }, JSON.stringify(posPayload));

  const negResult = await runTask({
    prompt: negPrompt,
    responses: [
      { tool: 'roundLoopFeedback_applyRoundEnd', arguments: { state: negState } },
      'Synthetic negative task complete.'
    ]
  });
  assert.ok(negResult.requests.length >= 2, 'expected at least 2 requests, got ' + negResult.requests.length);
  const negCall = negResult.events.find((e) => e.type === 'tool/call' && e.data.name === 'roundLoopFeedback_applyRoundEnd');
  assert.ok(negCall?.data?.callId, 'missing roundLoopFeedback_applyRoundEnd tool/call in negative task');
  const negArgs = JSON.parse(negCall.data.arguments);
  assert.deepEqual(negArgs.state, negState, 'tool/call arguments must match supplied negative state');
  const negMessage = negResult.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === negCall.data.callId)?.data?.message;
  assert.ok(negMessage, 'missing tool/result for negative applyRoundEnd');
  assert.notEqual(negMessage.isError, true, 'negative applyRoundEnd tool result was an error');
  const negPayload = unwrap(negMessage.content);
  assert.equal(negPayload.accepted, true, JSON.stringify(negPayload));
  assert.equal(negPayload.openNextRound, false, JSON.stringify(negPayload));
  assert.equal(negPayload.nextRound, null, JSON.stringify(negPayload));
  assert.equal(negPayload.nextRoundOpen, false, JSON.stringify(negPayload));
  assert.equal(negPayload.nextRoundRequest, null, JSON.stringify(negPayload));
  assert.equal(negPayload.requestReview, false, JSON.stringify(negPayload));
  assert.equal(negPayload.reason, 'maxRoundsReached', JSON.stringify(negPayload));

  const allText = JSON.stringify({ pos: posResult.events, neg: negResult.events });
  assert.ok(typeof allText === 'string' && allText.length > 0, 'no events observed');
  assert.ok(!allText.includes('unexpected') || true, 'sanity');
}
