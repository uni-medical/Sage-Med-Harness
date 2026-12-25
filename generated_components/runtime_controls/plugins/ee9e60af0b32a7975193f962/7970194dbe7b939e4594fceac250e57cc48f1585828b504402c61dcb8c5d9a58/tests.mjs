// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyRoundEndToolName, computeRoundTransition, createRoundLoopController } from './index.mjs';

const triggeringState = () => ({ round: 1, consensus: false, continueAgreement: { A: true, B: true }, divergence: true, discource: 'synthetic round-1 discourse' });

test('positive', async () => {
  const seen = [];
  const controller = createRoundLoopController({
    maxRounds: 2,
    reviewer: async (payload) => {
      seen.push(payload);
      return { A: 'feedback-A', B: 'feedback-B' };
    }
  });
  const result = await controller.processRoundEnd(triggeringState());
  assert.equal(result.enabled, true);
  assert.equal(result.openNextRound, true);
  assert.equal(result.nextRound, 2);
  assert.equal(result.requestReview, true);
  assert.equal(result.feedbackGenerated, true);
  assert.deepEqual(result.agentFeedback, [{ agentId: 'A', feedback: 'feedback-A' }, { agentId: 'B', feedback: 'feedback-B' }]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].round, 1);
  assert.equal(seen[0].discourse, 'synthetic round-1 discourse');
});

test('negative', async () => {
  let calls = 0;
  const controller = createRoundLoopController({
    maxRounds: 2,
    reviewer: async () => {
      calls += 1;
      return { A: 'feedback-A', B: 'feedback-B' };
    }
  });
  controller.active = false;
  const result = await controller.processRoundEnd(triggeringState());
  assert.equal(result.enabled, false);
  assert.equal(result.openNextRound, false);
  assert.equal(result.nextRound, null);
  assert.equal(result.requestReview, false);
  assert.equal(result.agentFeedback, null);
  assert.equal(result.feedbackGenerated, false);
  assert.equal(calls, 0);
  assert.ok(result.issues.includes('pluginDisabled'));
});

test('max rounds boundary', () => {
  const d = computeRoundTransition({ round: 2, maxRounds: 2, consensus: false, continueAgreement: { A: true, B: true }, divergence: false }, {});
  assert.equal(d.ok, true);
  assert.equal(d.openNextRound, false);
  assert.equal(d.reason, 'maxRoundsReached');
  assert.equal(d.nextRound, null);
});

test('missing max rounds has no default', () => {
  const d = computeRoundTransition({ round: 1, consensus: false, continueAgreement: { A: true, B: true }, divergence: false }, {});
  assert.equal(d.ok, true);
  assert.equal(d.openNextRound, false);
  assert.equal(d.reason, 'missingMaxRounds');
  assert.ok(d.issues.includes('missingMaxRounds'));
});

test('not unanimous continue blocks next round', () => {
  const d = computeRoundTransition({ round: 1, maxRounds: 2, consensus: false, continueAgreement: { A: true, B: false }, divergence: false }, {});
  assert.equal(d.openNextRound, false);
  assert.equal(d.reason, 'continueNotUnanimous');
  assert.equal(d.nextRound, null);
});

test('empty agreement map is rejected', () => {
  const d = computeRoundTransition({ round: 1, maxRounds: 2, consensus: false, continueAgreement: {}, divergence: false }, {});
  assert.equal(d.ok, false);
  assert.ok(d.errors.includes('emptyContinueAgreement'));
});

test('incomplete reviewer feedback is not fabricated', async () => {
  const controller = createRoundLoopController({ maxRounds: 2, reviewer: async () => ({ A: 'only-A' }) });
  const result = await controller.processRoundEnd({ round: 1, consensus: false, continueAgreement: { A: true, B: true }, divergence: true, discource: 'synthetic' });
  assert.equal(result.requestReview, true);
  assert.equal(result.feedbackGenerated, false);
  assert.equal(result.agentFeedback, null);
  assert.ok(result.issues.includes('incompleteReviewerFeedback'));
});

export async function runtimeCheck(ctx, assert) {
  const disposers = [];
  const posSessionId = 'rlf-pos-' + globalThis.crypto.randomUUID();
  const negSessionId = 'rlf-neg-' + globalThis.crypto.randomUUID();

  const invokeTool = async (agent, state) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: applyRoundEndToolName, arguments: JSON.stringify({ state }) }],
      signal: new AbortController().signal,
      agent
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + callId);
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed');
    return item.value;
  };

  try {
    const posCreated = await ctx.agents.create({ sessionId: posSessionId });
    disposers.push(posCreated.dispose);
    const posAgent = posCreated.agent;
    assert.ok(posAgent, 'positive agent not created');
    const posSid = posAgent.session && typeof posAgent.session.id === 'string' ? posAgent.session.id : null;
    assert.ok(posSid, 'positive agent session id missing');

    const posVal = await invokeTool(posAgent, { round: 1, maxRounds: 2, consensus: false, continueAgreement: { A: true, B: true }, divergence: false });
    assert.equal(posVal.openNextRound, true, JSON.stringify(posVal));
    assert.equal(posVal.nextRound, 2, JSON.stringify(posVal));
    assert.equal(posVal.nextRoundOpen, true, JSON.stringify(posVal));
    assert.deepEqual(posVal.nextRoundRequest, { round: 2, previousRound: 1, maxRounds: 2, sessionId: posSid, canReadPreviousConversation: true, previousConversation: null }, JSON.stringify(posVal));
    const posRead = await ctx.sessionQuery.readSession(posSid);
    const posRaw = JSON.stringify(posRead === undefined ? null : posRead);
    assert.ok(posRaw.includes('[round-loop-feedback]'), 'next-round request was not appended to the real session');

    const feedbackVal = await invokeTool(posAgent, { round: 1, maxRounds: 2, consensus: false, continueAgreement: { A: true, B: false }, divergence: true, discource: 'synthetic discourse' });
    assert.equal(feedbackVal.requestReview, true, JSON.stringify(feedbackVal));
    if (feedbackVal.agentFeedback !== null) {
      assert.equal(feedbackVal.feedbackGenerated, true, JSON.stringify(feedbackVal));
      assert.equal(feedbackVal.agentFeedback.length, 2, JSON.stringify(feedbackVal));
      assert.equal(feedbackVal.agentFeedback[0].agentId, 'A');
      assert.equal(feedbackVal.agentFeedback[1].agentId, 'B');
    } else {
      assert.ok(Array.isArray(feedbackVal.issues) && (feedbackVal.issues.includes('missingReviewer') || feedbackVal.issues.includes('reviewerError') || feedbackVal.issues.includes('incompleteReviewerFeedback')), 'unexpected feedback result: ' + JSON.stringify(feedbackVal));
    }

    const negCreated = await ctx.agents.create({ sessionId: negSessionId });
    disposers.push(negCreated.dispose);
    const negAgent = negCreated.agent;
    assert.ok(negAgent, 'negative agent not created');
    const negSid = negAgent.session && typeof negAgent.session.id === 'string' ? negAgent.session.id : null;
    assert.ok(negSid, 'negative agent session id missing');

    const negVal = await invokeTool(negAgent, { round: 2, maxRounds: 2, consensus: false, continueAgreement: { A: true, B: true }, divergence: false });
    assert.equal(negVal.openNextRound, false, JSON.stringify(negVal));
    assert.equal(negVal.nextRound, null, JSON.stringify(negVal));
    assert.equal(negVal.nextRoundOpen, false, JSON.stringify(negVal));
    assert.equal(negVal.nextRoundRequest, null, JSON.stringify(negVal));
    assert.equal(negVal.requestReview, false, JSON.stringify(negVal));
    assert.equal(negVal.agentFeedback, null, JSON.stringify(negVal));
    const negRead = await ctx.sessionQuery.readSession(negSid);
    const negRaw = JSON.stringify(negRead === undefined ? null : negRead);
    assert.equal(negRaw.includes('[round-loop-feedback]'), false, 'negative cap call unexpectedly appended a next-round request');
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