// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pToEValue,
  createRunState,
  applyExecutionResult,
  extractPValue,
  extractAssistantText,
  serializeRun
} from './index.mjs';

test('positive', () => {
  const state = createRunState({ runId: 'positive-run', mainHypothesis: 'test hypothesis', threshold: 4, maxRounds: 5, kappa: 0.5 });
  const out = applyExecutionResult(state, 0.0001);
  assert.equal(out.decision, 'rejected');
  assert.equal(out.rejectNull, true);
  assert.ok(Math.abs(out.eValue - 50) < 0.000001);
  assert.equal(out.iteration, 1);
  assert.equal(out.state.status, 'stopped');
  assert.ok(out.state.verdict);
  assert.equal(out.state.verdict.terminal, 'evidence_threshold');
  assert.equal(out.state.verdict.rejectNull, true);
  assert.throws(() => applyExecutionResult(out.state, 0.9), /not running/);
});

test('negative', () => {
  const state = createRunState({ runId: 'negative-run', mainHypothesis: 'test hypothesis', threshold: 4, maxRounds: 5, kappa: 0.5 });
  const out = applyExecutionResult(state, 0.9);
  assert.equal(out.decision, 'continue');
  assert.equal(out.rejectNull, false);
  assert.ok(out.aggregatedEvidence < 4);
  assert.equal(out.state.status, 'running');
  assert.equal(out.state.verdict, null);
});

test('pToEValue calibration and validation', () => {
  assert.equal(pToEValue(1, 0.5), 0.5);
  assert.equal(pToEValue(0.25, 0.5), 1);
  assert.ok(Math.abs(pToEValue(0.0001, 0.5) - 50) < 0.000001);
  assert.equal(pToEValue(0, 0.5), 1 / 0);
  assert.equal(pToEValue(0, 2), 0);
  assert.equal(pToEValue(0, 1), 1);
  assert.throws(() => pToEValue(1.1, 0.5), /pValue/);
  assert.throws(() => pToEValue(0.5, 0), /kappa/);
});

test('max rounds exception path', () => {
  let state = createRunState({ runId: 'max-run', threshold: 100, maxRounds: 2, kappa: 0.5 });
  let out = applyExecutionResult(state, 0.9);
  assert.equal(out.decision, 'continue');
  state = out.state;
  out = applyExecutionResult(state, 0.9);
  assert.equal(out.decision, 'max_rounds');
  assert.equal(out.rejectNull, false);
  assert.equal(out.state.status, 'stopped');
  assert.equal(out.state.verdict.terminal, 'max_rounds');
  assert.equal(out.state.verdict.rejectNull, false);
  assert.throws(() => applyExecutionResult(out.state, 0.9), /not running/);
});

test('threshold equality and alpha configuration', () => {
  const configured = createRunState({ runId: 'alpha-run', alpha: 0.05, maxRounds: 6, kappa: 0.5 });
  assert.equal(configured.threshold, 20);
  let state = createRunState({ runId: 'equal-boundary', threshold: 4, maxRounds: 5, kappa: 0.5 });
  let out;
  for (let index = 0; index < 3; index += 1) {
    out = applyExecutionResult(state, 0.25);
    assert.equal(out.decision, 'continue');
    state = out.state;
  }
  out = applyExecutionResult(state, 0.25);
  assert.equal(out.aggregatedEvidence, 4);
  assert.equal(out.decision, 'rejected');
  assert.equal(out.rejectNull, true);
});

test('policy validation', () => {
  assert.throws(() => createRunState({ runId: 'bad-a', maxRounds: 3 }), /alpha|threshold/);
  assert.throws(() => createRunState({ runId: 'bad-b', threshold: 4, maxRounds: 0 }), /maxRounds/);
  assert.throws(() => createRunState({ runId: 'bad-c', threshold: 4, maxRounds: 3, kappa: 0 }), /kappa/);
});

test('p-value extraction from assistant message', () => {
  const Q = String.fromCharCode(34);
  const NL = String.fromCharCode(10);
  const text = 'Analysis complete.' + NL + 'POPPER_RESULT: {' + Q + 'pValue' + Q + ': 0.042}';
  const record = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'run the test' }] },
      { role: 'assistant', content: [{ type: 'text', text: text }] }
    ]
  };
  assert.equal(extractPValue(record), 0.042);
  assert.ok(extractAssistantText(record).includes('POPPER_RESULT'));
  assert.equal(extractPValue({ messages: [{ role: 'assistant', content: [{ type: 'text', text: 'no marker' }] }] }), null);
  assert.equal(extractPValue({ messages: [{ role: 'assistant', content: [{ type: 'text', text: 'POPPER_RESULT: {' + Q + 'pValue' + Q + ': 1.5}' }] }] }), null);
  assert.equal(extractPValue({ pValue: 0.2 }), 0.2);
});

test('serialization of infinite evidence', () => {
  const state = createRunState({ runId: 'inf-run', threshold: 20, maxRounds: 5, kappa: 0.5 });
  const out = applyExecutionResult(state, 0);
  assert.equal(out.decision, 'rejected');
  const snapshot = serializeRun(out.state);
  assert.equal(snapshot.aggregatedEvidence, String(1 / 0));
  assert.equal(snapshot.verdict.rejectNull, true);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('popperOrchestration');
  assert.ok(service, 'popperOrchestration service must be registered');
  const tag = globalThis.crypto.randomUUID();
  let positiveId = null;
  let negativeId = null;
  try {
    const positiveRun = await service.createRun({
      mainHypothesis: 'runtime-check-' + tag + '-positive',
      threshold: 2,
      maxRounds: 5,
      kappa: 0.5,
      mode: 'manual'
    });
    positiveId = positiveRun.runId;
    assert.ok(positiveId);
    assert.equal(positiveRun.iteration, 0);
    assert.equal(positiveRun.status, 'running');
    const first = await service.recordResult(positiveId, 0.000001);
    assert.equal(first.decision, 'rejected');
    assert.equal(first.rejectNull, true);
    assert.equal(first.run.status, 'stopped');
    assert.ok(first.run.verdict);
    assert.equal(first.run.verdict.terminal, 'evidence_threshold');
    assert.equal(first.run.verdict.rejectNull, true);
    const stoppedSnapshot = service.getRun(positiveId);
    assert.equal(stoppedSnapshot.status, 'stopped');
    let rejectedRepeat = false;
    try {
      await service.recordResult(positiveId, 0.9);
    } catch (err) {
      rejectedRepeat = true;
    }
    assert.ok(rejectedRepeat, 'a stopped run must reject a further round');
    const negativeRun = await service.createRun({
      mainHypothesis: 'runtime-check-' + tag + '-negative',
      threshold: 2,
      maxRounds: 2,
      kappa: 0.5,
      mode: 'manual'
    });
    negativeId = negativeRun.runId;
    const n1 = await service.recordResult(negativeId, 0.9);
    assert.equal(n1.decision, 'continue');
    assert.equal(n1.rejectNull, false);
    assert.equal(n1.run.iteration, 1);
    assert.equal(n1.run.status, 'running');
    const n2 = await service.recordResult(negativeId, 0.9);
    assert.equal(n2.decision, 'max_rounds');
    assert.equal(n2.rejectNull, false);
    assert.equal(n2.run.status, 'stopped');
    assert.equal(n2.run.verdict.terminal, 'max_rounds');
    assert.equal(n2.run.verdict.rejectNull, false);
  } finally {
    if (positiveId && service) service.disposeRun(positiveId);
    if (negativeId && service) service.disposeRun(negativeId);
  }
}