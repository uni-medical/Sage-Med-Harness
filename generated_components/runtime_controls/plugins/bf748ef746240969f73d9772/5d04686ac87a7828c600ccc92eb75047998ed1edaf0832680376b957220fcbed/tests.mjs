// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  resolveActive,
  evaluateReselection,
  buildReselectionText,
  extractReviewEvent
} from './index.mjs';

const baseReview = {
  active: true,
  wrongToolSelection: true,
  feedback: 'Synthetic reflection: use the alternative tool set.',
  sessionId: 'synthetic-session-1',
  hasAgent: true
};

test('positive', () => {
  const decision = evaluateReselection({ ...baseReview });
  assert.equal(decision.action, 'reselect');
  assert.equal(decision.sessionId, baseReview.sessionId);
  assert.equal(decision.feedback, baseReview.feedback);
  const text = buildReselectionText(decision.feedback);
  assert.ok(text.includes(baseReview.feedback), 'reselection text must preserve feedback');
});

test('negative', () => {
  const decision = evaluateReselection({ ...baseReview, active: false });
  assert.equal(decision.action, 'ignore');
  assert.equal(decision.reason, 'disabled');
});

test('plugin identity and config gating', () => {
  assert.equal(name, 'wrong-tool-reselect');
  assert.equal(resolveActive(undefined), true);
  assert.equal(resolveActive({}), true);
  assert.equal(resolveActive({ active: true }), true);
  assert.equal(resolveActive({ active: false }), false);
  assert.equal(resolveActive({ active: 'true' }), false);
});

test('wrong signal does not depend on feedback wording', () => {
  const decision = evaluateReselection({
    ...baseReview,
    feedback: 'No tool names are present in this abstract feedback.'
  });
  assert.equal(decision.action, 'reselect');
});

test('missing conditions do not trigger', () => {
  assert.equal(evaluateReselection({ ...baseReview, wrongToolSelection: false }).reason, 'not_wrong_tool_selection');
  assert.equal(evaluateReselection({ ...baseReview, wrongToolSelection: undefined }).reason, 'not_wrong_tool_selection');
  assert.equal(evaluateReselection({ ...baseReview, feedback: '' }).reason, 'missing_feedback');
  assert.equal(evaluateReselection({ ...baseReview, feedback: '   ' }).reason, 'missing_feedback');
  assert.equal(evaluateReselection({ ...baseReview, sessionId: '' }).reason, 'missing_session');
  assert.equal(evaluateReselection({ ...baseReview, hasAgent: false }).reason, 'agent_unavailable');
});

test('abstract review event extraction', () => {
  const review = extractReviewEvent({
    type: 'review/tool-selection',
    data: { wrongToolSelection: true, feedback: 'r', decisionId: 'd1' }
  }, 'fallback-session');
  assert.ok(review, 'matching review event must be extracted');
  assert.equal(review.sessionId, 'fallback-session');
  assert.equal(review.wrongToolSelection, true);
  assert.equal(review.feedback, 'r');
  assert.equal(review.decisionId, 'd1');
  assert.equal(extractReviewEvent({ type: 'turn/end' }, 'fallback-session'), null);
  assert.equal(extractReviewEvent(null, 'fallback-session'), null);
  assert.equal(extractReviewEvent({ type: 'review/tool-selection' }, ''), null);
});

export async function runtimeCheck(ctx, assert) {
  const sessionId = 'wrong-tool-reselect-' + globalThis.crypto.randomUUID();
  let created = null;
  let off = null;
  let armed = false;
  let turnStarted = false;
  let resolveTurnStart = null;
  const turnWait = new Promise((resolve) => { resolveTurnStart = resolve; });
  const onEvent = (session, event) => {
    if (!armed || !session || session.id !== sessionId) return;
    if (event?.type === 'turn/start') {
      turnStarted = true;
      if (resolveTurnStart) resolveTurnStart(true);
    }
  };
  try {
    off = ctx.on('session/event', onEvent, { global: true });
    created = await ctx.agents.create({ sessionId });
    assert.ok(created && created.agent, 'agent creation failed');
    const agent = created.agent;
    assert.equal(typeof agent.followup, 'function', 'agent.followup missing');
    const callId = globalThis.crypto.randomUUID();
    armed = true;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'wrongToolReselectReport',
        arguments: JSON.stringify({
          sessionId,
          wrongToolSelection: true,
          feedback: 'Synthetic abstract reflection for reselecting a tool.'
        })
      }],
      signal: new AbortController().signal,
      agent
    });
    const hit = (batch?.results ?? []).find((item) => item.callId === callId);
    assert.ok(hit, 'tool call result missing');
    const result = hit.result;
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.triggered, true, JSON.stringify(result.value));
    assert.equal(result.value.sessionId, sessionId);
    if (typeof agent.whenIdle === 'function') {
      Promise.resolve(agent.whenIdle()).catch(() => {});
    }
    const observed = await waitWithTimeout(turnWait, 5000);
    assert.equal(observed, true, 'reselection followup did not start an agent turn');
    assert.equal(turnStarted, true);
  } finally {
    armed = false;
    if (typeof off === 'function') off();
    if (created && typeof created.dispose === 'function') {
      await created.dispose();
    }
  }
}

function waitWithTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for host action')), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}