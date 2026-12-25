// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateProposal, handoffDecision } from './index.mjs';

function proposal(overrides = {}) {
  return {
    candidateId: 'cand-base',
    mainHypothesis: 'Hypothesis H: marker levels differ between groups A and B.',
    testDescription: 'Compare marker levels between group A and group B.',
    nullSubHypothesis: 'No difference in marker levels between groups A and B.',
    alternativeSubHypothesis: 'Marker levels differ between groups A and B.',
    why: 'The comparison tests the measurable implication of H.',
    selfCritique: 'Causality, data availability, and redundancy were checked and the proposal was revised.',
    relevant: true,
    score: 0.8,
    reason: 'Relevance check passed.',
    ...overrides,
  };
}

function expectThrow(fn, label) {
  let threw = false;
  try {
    fn();
  } catch (_error) {
    threw = true;
  }
  assert.equal(threw, true, label);
}

test('positive', () => {
  const feedback = evaluateProposal(proposal({ candidateId: 'positive-candidate' }));
  assert.equal(feedback.relevance, 'relevant', 'relevant verdict');
  assert.equal(feedback.relevant, true, 'relevant flag');
  assert.equal(feedback.handoffStatus, 'passed', 'handoff passed');
  assert.equal(feedback.score, 0.8, 'score stored');
  assert.equal(feedback.reason, 'Relevance check passed.', 'reason stored');
  const handoff = handoffDecision(feedback);
  assert.equal(handoff.allowExecution, true, 'relevant candidate may start execution');
  assert.equal(handoff.handoffStatus, 'passed', 'handoff output passed');
  assert.equal(handoff.candidateId, 'positive-candidate', 'candidate identity');
});

test('negative', () => {
  const feedback = evaluateProposal(proposal({ candidateId: 'negative-candidate', relevant: false }));
  assert.equal(feedback.relevance, 'not-relevant', 'not-relevant verdict');
  assert.equal(feedback.relevant, false, 'not-relevant flag');
  assert.equal(feedback.handoffStatus, 'blocked', 'handoff blocked');
  assert.equal(feedback.score, 0.8, 'score does not override verdict');
  const handoff = handoffDecision(feedback);
  assert.equal(handoff.allowExecution, false, 'not-relevant candidate must not start execution');
  assert.equal(handoff.handoffStatus, 'blocked', 'blocked handoff output');
  const missing = handoffDecision(null);
  assert.equal(missing.allowExecution, false, 'missing feedback must not start execution');
  assert.equal(missing.handoffStatus, 'missing', 'missing status');
  assert.equal(missing.relevant, null, 'missing relevant is null');
});

test('optional relevance fields', () => {
  const input = proposal({ candidateId: 'optional-candidate' });
  delete input.score;
  delete input.reason;
  const feedback = evaluateProposal(input);
  assert.equal(feedback.score, null, 'missing score stored as null');
  assert.equal(feedback.reason, null, 'missing reason stored as null');
  assert.equal(feedback.handoffStatus, 'passed', 'still passed when optional fields absent');
  assert.equal(handoffDecision(feedback).allowExecution, true, 'optional fields are not required for handoff');
});

test('no hard-coded score threshold', () => {
  const low = evaluateProposal(proposal({ candidateId: 'score-true', relevant: true, score: 0.01 }));
  assert.equal(handoffDecision(low).allowExecution, true, 'explicit relevant verdict passes regardless of score');
  const high = evaluateProposal(proposal({ candidateId: 'score-false', relevant: false, score: 0.99 }));
  assert.equal(handoffDecision(high).allowExecution, false, 'high score does not override not-relevant verdict');
});

test('invalid candidate input rejected', () => {
  expectThrow(() => evaluateProposal(null), 'null proposal rejected');
  expectThrow(() => evaluateProposal(proposal({ candidateId: '   ' })), 'empty candidateId rejected');
  expectThrow(() => evaluateProposal(proposal({ testDescription: '' })), 'empty testDescription rejected');
  expectThrow(() => evaluateProposal(proposal({ selfCritique: ' ' })), 'empty selfCritique rejected');
  expectThrow(() => evaluateProposal(proposal({ relevant: 'yes' })), 'non-boolean relevant rejected');
  expectThrow(() => evaluateProposal(proposal({ score: Number.NaN })), 'non-finite score rejected');
});

test('handoff requires consistent passed feedback', () => {
  const feedback = evaluateProposal(proposal({ candidateId: 'inconsistent-candidate' }));
  const corrupted = { ...feedback, handoffStatus: 'blocked' };
  assert.equal(handoffDecision(corrupted).allowExecution, false, 'inconsistent feedback cannot bypass gate');
});

export async function runtimeCheck(ctx, assert) {
  const created = [];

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

  try {
    const token = globalThis.crypto.randomUUID();
    const mainHypothesis = 'Runtime hypothesis ' + token + ': marker X is higher in group A.';
    const passId = 'pass-' + token;
    const blockId = 'block-' + token;
    const missingId = 'missing-' + token;
    created.push(passId, blockId, missingId);

    const baseArgs = (candidateId, relevant, score) => ({
      candidateId,
      mainHypothesis,
      testDescription: 'Compare marker X between group A and group B.',
      nullSubHypothesis: 'No difference in marker X between group A and group B.',
      alternativeSubHypothesis: 'Marker X is higher in group A than group B.',
      why: 'The candidate targets the measurable implication of the current main hypothesis.',
      selfCritique: 'Causality, data availability, and redundancy checked; proposal refined.',
      relevant,
      score,
      reason: relevant ? 'marked relevant by relevance check' : 'marked not relevant by relevance check',
    });

    const passFeedback = await callTool('evalFeedback.submitProposal', baseArgs(passId, true, 0.8));
    assert.equal(passFeedback.relevance, 'relevant', 'pass feedback verdict');
    assert.equal(passFeedback.relevant, true, 'pass feedback flag');
    assert.equal(passFeedback.handoffStatus, 'passed', 'pass feedback handoff status');
    assert.equal(passFeedback.candidateId, passId, 'pass feedback identity');
    assert.equal(passFeedback.score, 0.8, 'optional score preserved');

    const passHandoff = await callTool('evalFeedback.requestExecutionHandoff', { candidateId: passId });
    assert.equal(passHandoff.allowExecution, true, 'relevant candidate starts execution handoff');
    assert.equal(passHandoff.handoffStatus, 'passed', 'relevant handoff status');
    assert.equal(passHandoff.candidateId, passId, 'relevant handoff identity');

    const blockFeedback = await callTool('evalFeedback.submitProposal', baseArgs(blockId, false, 0.8));
    assert.equal(blockFeedback.relevance, 'not-relevant', 'blocked feedback verdict');
    assert.equal(blockFeedback.handoffStatus, 'blocked', 'blocked feedback status');
    assert.equal(blockFeedback.score, 0.8, 'score retained without becoming a threshold');

    const blockHandoff = await callTool('evalFeedback.requestExecutionHandoff', { candidateId: blockId });
    assert.equal(blockHandoff.allowExecution, false, 'not-relevant candidate must not start execution');
    assert.equal(blockHandoff.handoffStatus, 'blocked', 'blocked handoff status');

    const missingHandoff = await callTool('evalFeedback.requestExecutionHandoff', { candidateId: missingId });
    assert.equal(missingHandoff.allowExecution, false, 'missing candidate feedback must not start execution');
    assert.equal(missingHandoff.handoffStatus, 'missing', 'missing handoff status');

    const gate = ctx.reflect.get('evalFeedbackGate');
    assert.ok(gate, 'evalFeedbackGate service must be registered');
    assert.equal(gate.canStartExecution(passId), true, 'service permits relevant candidate');
    assert.equal(gate.canStartExecution(blockId), false, 'service blocks not-relevant candidate');
  } finally {
    for (const candidateId of created) {
      try {
        await callTool('evalFeedback.clearFeedback', { candidateId });
      } catch (_error) {
      }
    }
  }
}
