// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeEvaluation,
  extractEvaluationFromEvent,
  createSessionState,
  applyEvaluation,
  evaluateGate
} from './index.mjs';

test('positive', () => {
  const qc = normalizeEvaluation({
    type: 'qc-verdict',
    stage: 'pos-qc',
    veridct: 'FAIL',
    evidence: { metric: 'dice', value: 0.42 }
  });
  assert.equal(qc.accepted, true);
  assert.equal(qc.feedback.veridct, 'FAIL');
  assert.deepEqual(qc.feedback.evidence, { metric: 'dice', value: 0.42 });
  const added = applyEvaluation(createSessionState(), qc.feedback);
  assert.equal(added.added, true);
  const gate = evaluateGate(added.state, { stage: 'pos-qc' });
  assert.equal(gate.allowOriginalPlan, false);
  assert.equal(gate.conditioningRequired, true);
  assert.equal(gate.refinementRequired, false);
  assert.equal(gate.allowFirstRoundFinalize, true);
  assert.equal(gate.qcFeedback.length, 1);
  assert.equal(gate.qcFeedback[0].veridct, 'FAIL');
  assert.deepEqual(gate.qcFeedback[0].evidence, { metric: 'dice', value: 0.42 });

  const obs = normalizeEvaluation({
    type: 'model-runtime-observation',
    stage: 'pos-model',
    observation: { issues: ['feature-instability', 'overfitting-risk'] }
  });
  assert.equal(obs.accepted, true);
  assert.deepEqual(obs.feedback.issues, ['feature-instability', 'overfitting-risk']);
  const added2 = applyEvaluation(createSessionState(), obs.feedback);
  assert.equal(added2.added, true);
  const gate2 = evaluateGate(added2.state, { stage: 'pos-model' });
  assert.equal(gate2.allowOriginalPlan, false);
  assert.equal(gate2.allowFirstRoundFinalize, false);
  assert.equal(gate2.conditioningRequired, false);
  assert.equal(gate2.refinementRequired, true);
  assert.equal(gate2.refinementTriggers.length, 1);
});

test('negative', () => {
  const empty = evaluateGate(createSessionState(), { stage: 'neg-qc' });
  assert.equal(empty.allowOriginalPlan, true);
  assert.equal(empty.allowFirstRoundFinalize, true);
  assert.equal(empty.conditioningRequired, false);
  assert.equal(empty.refinementRequired, false);
  assert.equal(empty.qcFeedback.length, 0);
  assert.equal(empty.refinementTriggers.length, 0);

  const noTrigger = normalizeEvaluation({
    type: 'model-runtime-observation',
    stage: 'neg-model',
    observation: { validationPerformance: 0.77 }
  });
  assert.equal(noTrigger.accepted, false);
  assert.equal(noTrigger.feedback, null);
  const blocked = applyEvaluation(createSessionState(), noTrigger.feedback);
  assert.equal(blocked.added, false);
  const after = evaluateGate(blocked.state, { stage: 'neg-model' });
  assert.equal(after.allowOriginalPlan, true);
  assert.equal(after.allowFirstRoundFinalize, true);
  assert.equal(after.refinementRequired, false);
});

test('extracts evaluation from tool result and ignores malformed events', () => {
  const payload = {
    type: 'qc-verdict',
    stage: 'event-stage',
    veridct: 'PASS',
    evidence: { check: 'snr' }
  };
  const event = {
    type: 'tool/result',
    data: {
      message: {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(payload) }]
      }
    }
  };
  const extracted = extractEvaluationFromEvent(event);
  assert.equal(extracted.accepted, true);
  assert.equal(extracted.feedback.stage, 'event-stage');
  assert.equal(extracted.feedback.veridct, 'PASS');
  assert.deepEqual(extracted.feedback.evidence, { check: 'snr' });

  const errorEvent = {
    type: 'tool/result',
    data: {
      message: {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(payload) }]
      }
    }
  };
  assert.equal(extractEvaluationFromEvent(errorEvent).accepted, false);
  const callEvent = {
    type: 'tool/call',
    data: { verdict: 'FAIL', evidence: { value: 1 } }
  };
  assert.equal(extractEvaluationFromEvent(callEvent).accepted, false);
  const direct = {
    type: 'qc-verdict',
    stage: 'direct-stage',
    verdict: 'FAIL',
    evidence: { value: 2 }
  };
  const directResult = extractEvaluationFromEvent(direct);
  assert.equal(directResult.accepted, true);
  assert.equal(directResult.feedback.stage, 'direct-stage');
  assert.equal(directResult.feedback.veridct, 'FAIL');
});

test('validates required evidence and runtime trigger', () => {
  assert.equal(normalizeEvaluation({ type: 'qc-verdict', stage: 'x', verdict: 'FAIL', evidence: {} }).accepted, false);
  assert.equal(normalizeEvaluation({ type: 'qc-verdict', stage: 'x', verdict: 'FAIL' }).accepted, false);
  assert.equal(normalizeEvaluation({ type: 'qc-verdict', stage: 'x', verdict: 'UNKNOWN', evidence: { a: 1 } }).accepted, false);
  assert.equal(normalizeEvaluation({ type: 'qc-verdict', stage: 'x', verdict: 'PASS', evidence: { a: 1 } }).accepted, true);
  assert.equal(normalizeEvaluation({ type: 'model-runtime-observation', stage: 'x', observation: { triggered: false, issues: ['overfitting-risk'] } }).accepted, false);
  assert.equal(normalizeEvaluation({ type: 'model-runtime-observation', stage: 'x', observation: { triggered: true } }).accepted, true);
  assert.equal(normalizeEvaluation({ type: 'model-runtime-observation', stage: 'x', observation: { issues: { overfitting: true, ignored: false } } }).accepted, true);
  assert.equal(normalizeEvaluation('{bad json').accepted, false);
  assert.equal(normalizeEvaluation({ type: 'unknown' }).accepted, false);
});

test('scopes gate decisions by stage', () => {
  let state = createSessionState();
  const qc = normalizeEvaluation({ type: 'qc-verdict', stage: 'stage-a', verdict: 'FAIL', evidence: { a: 1 } });
  assert.equal(qc.accepted, true);
  let step = applyEvaluation(state, qc.feedback);
  state = step.state;
  const obs = normalizeEvaluation({ type: 'model-runtime-observation', stage: 'stage-b', observation: { issues: ['overfitting-risk'] } });
  assert.equal(obs.accepted, true);
  step = applyEvaluation(state, obs.feedback);
  state = step.state;
  const gateA = evaluateGate(state, { stage: 'stage-a' });
  assert.equal(gateA.conditioningRequired, true);
  assert.equal(gateA.refinementRequired, false);
  const gateB = evaluateGate(state, { stage: 'stage-b' });
  assert.equal(gateB.conditioningRequired, false);
  assert.equal(gateB.refinementRequired, true);
  const gateAll = evaluateGate(state, {});
  assert.equal(gateAll.conditioningRequired, true);
  assert.equal(gateAll.refinementRequired, true);
});

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const qcStage = 'runtime-qc-' + unique;
  const obsStage = 'runtime-obs-' + unique;
  const negStage = 'runtime-neg-' + unique;

  async function callTool(toolName, args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const beforeQc = await callTool('evalFeedbackLoop.gate', { stage: qcStage });
  assert.equal(beforeQc.allowOriginalPlan, true);
  assert.equal(beforeQc.conditioningRequired, false);
  assert.equal(beforeQc.refinementRequired, false);

  const qcRecord = await callTool('evalFeedbackLoop.record', {
    type: 'qc-verdict',
    stage: qcStage,
    verdict: 'FAIL',
    evidence: { metric: 'runtime-check', value: 0.4 }
  });
  assert.equal(qcRecord.accepted, true);

  const afterQc = await callTool('evalFeedbackLoop.gate', { stage: qcStage });
  assert.equal(afterQc.allowOriginalPlan, false);
  assert.equal(afterQc.conditioningRequired, true);
  assert.equal(afterQc.refinementRequired, false);
  assert.equal(afterQc.qcFeedback.length, 1);
  assert.equal(afterQc.qcFeedback[0].verdict, 'FAIL');
  assert.deepEqual(afterQc.qcFeedback[0].evidence, { metric: 'runtime-check', value: 0.4 });

  const beforeObs = await callTool('evalFeedbackLoop.gate', { stage: obsStage });
  assert.equal(beforeObs.allowFirstRoundFinalize, true);
  assert.equal(beforeObs.refinementRequired, false);

  const obsRecord = await callTool('evalFeedbackLoop.record', {
    type: 'model-runtime-observation',
    stage: obsStage,
    observation: { issues: ['overfitting-risk'] }
  });
  assert.equal(obsRecord.accepted, true);

  const afterObs = await callTool('evalFeedbackLoop.gate', { stage: obsStage });
  assert.equal(afterObs.allowOriginalPlan, false);
  assert.equal(afterObs.allowFirstRoundFinalize, false);
  assert.equal(afterObs.refinementRequired, true);
  assert.equal(afterObs.conditioningRequired, false);
  assert.equal(afterObs.refinementTriggers.length, 1);

  const invalidObs = await callTool('evalFeedbackLoop.record', {
    type: 'model-runtime-observation',
    stage: negStage,
    observation: { validationPerformance: 0.92 }
  });
  assert.equal(invalidObs.accepted, false);
  const invalidQc = await callTool('evalFeedbackLoop.record', {
    type: 'qc-verdict',
    stage: negStage,
    verdict: 'PASS'
  });
  assert.equal(invalidQc.accepted, false);
  const afterNeg = await callTool('evalFeedbackLoop.gate', { stage: negStage });
  assert.equal(afterNeg.allowFirstRoundFinalize, true);
  assert.equal(afterNeg.refinementRequired, false);
  assert.equal(afterNeg.allowOriginalPlan, true);
}
