// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveConfig,
  priorityValue,
  createEvaluationState,
  evaluateRecords,
  listTargets,
  listWithheld,
  selectNextTarget,
  snapshotState,
} from './index.mjs';

function rec(over) {
  return Object.assign({
    caseId: 'case',
    pred: 'pred',
    reference: 'ref',
    execRecord: { tool: 'v1' },
    observations: [],
    e: 1,
    c: 0.5,
    evidenceOk: true,
  }, over);
}

function expectThrow(fn) {
  let threw = false;
  try {
    fn();
  } catch (_error) {
    threw = true;
  }
  assert.ok(threw);
}

test('positive', () => {
  const state = createEvaluationState(2);
  const result = evaluateRecords(state, 2, [
    rec({ caseId: 'high', e: 1, c: 0.75, evidenceOk: true }),
    rec({ caseId: 'low', e: 1, c: 0.25, evidenceOk: true }),
    rec({ caseId: 'right', e: 0, c: undefined }),
  ], false);
  assert.equal(result.rejected.length, 0);
  const high = result.accepted.find((item) => item.caseId === 'high');
  const low = result.accepted.find((item) => item.caseId === 'low');
  const right = result.accepted.find((item) => item.caseId === 'right');
  assert.ok(high && low && right);
  assert.equal(high.q, 2.5);
  assert.equal(low.q, 1.5);
  assert.equal(right.q, 0);
  const targets = listTargets(state);
  assert.equal(targets.length, 2);
  assert.equal(targets[0].caseId, 'high');
  assert.equal(targets[1].caseId, 'low');
  const next = selectNextTarget(state);
  assert.equal(next.caseId, 'high');
  assert.equal(next.q, 2.5);
  const snap = snapshotState(state);
  assert.equal(snap.targets.length, 2);
  assert.equal(snap.targets[0].caseId, 'high');
  assert.equal(snap.withheld.length, 0);
});

test('negative', () => {
  const baseline = createEvaluationState(2);
  const baselineSnap = snapshotState(baseline);
  assert.equal(baselineSnap.targets.length, 0);
  assert.equal(baselineSnap.withheld.length, 0);
  assert.equal(selectNextTarget(baseline), null);

  const uniform = createEvaluationState(0);
  const result = evaluateRecords(uniform, 0, [
    rec({ caseId: 'high', e: 1, c: 0.75 }),
    rec({ caseId: 'low', e: 1, c: 0.25 }),
  ], false);
  assert.equal(result.rejected.length, 0);
  const targets = listTargets(uniform);
  assert.equal(targets.length, 2);
  assert.equal(targets[0].q, 1);
  assert.equal(targets[1].q, 1);
});

test('config and priority boundaries', () => {
  assert.equal(resolveConfig({}).lambda, 2);
  assert.equal(resolveConfig({ lambda: 0 }).lambda, 0);
  assert.equal(resolveConfig({ lambda: -1 }).ok, false);
  assert.equal(resolveConfig({ lambda: '2' }).ok, false);
  assert.equal(priorityValue(1, 0.75, 2), 2.5);
  assert.equal(priorityValue(1, 0, 2), 1);
  assert.equal(priorityValue(0, 0.75, 2), 0);
  expectThrow(() => priorityValue(2, 0.75, 2));
  expectThrow(() => priorityValue(1, 1.2, 2));
  expectThrow(() => priorityValue(1, 0.75, -0.1));
});

test('withheld until adjudicated', () => {
  const state = createEvaluationState(2);
  const first = evaluateRecords(state, 2, [
    rec({ caseId: 'pending', e: 1, c: 0.75, evidenceOk: false }),
  ], false);
  assert.equal(first.rejected.length, 0);
  assert.equal(first.accepted[0].status, 'withheld');
  assert.equal(first.accepted[0].q, null);
  assert.equal(listTargets(state).length, 0);
  assert.equal(selectNextTarget(state), null);
  assert.equal(listWithheld(state).length, 1);
  assert.equal(listWithheld(state)[0].caseId, 'pending');

  const retry = evaluateRecords(state, 2, [
    rec({ caseId: 'pending', e: 1, c: 0.75, evidenceOk: true }),
  ], false);
  assert.equal(retry.accepted[0].status, 'withheld');
  assert.equal(retry.accepted[0].released, false);
  assert.equal(listTargets(state).length, 0);

  const adjudicated = evaluateRecords(state, 2, [
    rec({ caseId: 'pending', e: 1, c: 0.75, evidenceOk: true }),
  ], true);
  assert.equal(adjudicated.accepted[0].status, 'priority');
  assert.equal(adjudicated.accepted[0].q, 2.5);
  assert.equal(adjudicated.accepted[0].released, true);
  assert.equal(listTargets(state).length, 1);
  assert.equal(listTargets(state)[0].caseId, 'pending');
  assert.equal(listWithheld(state).length, 0);
});

test('invalid inputs rejected', () => {
  const state = createEvaluationState(2);
  const bad = evaluateRecords(state, 2, [
    rec({ caseId: 'noPred', pred: null }),
    rec({ caseId: 'badE', e: 2 }),
    rec({ caseId: 'badC', c: 1.5 }),
    rec({ caseId: 'missingC', c: undefined }),
  ], false);
  assert.equal(bad.accepted.length, 0);
  assert.equal(bad.rejected.length, 4);
  assert.equal(listTargets(state).length, 0);
  const nonArray = evaluateRecords(state, 2, { not: 'array' }, false);
  assert.equal(nonArray.rejected.length, 1);
});

test('session state isolation', () => {
  const a = createEvaluationState(2);
  const b = createEvaluationState(2);
  evaluateRecords(a, 2, [rec({ caseId: 'onlyA', e: 1, c: 0.75, evidenceOk: true })], false);
  assert.equal(listTargets(a).length, 1);
  assert.equal(listTargets(b).length, 0);
  assert.equal(selectNextTarget(b), null);
});

export async function runtimeCheck(ctx, assert) {
  function makeId() {
    return globalThis.crypto.randomUUID();
  }

  function runtimeRecord(caseId, e, c, evidenceOk) {
    const rec = {
      caseId,
      pred: 'runtime-pred',
      reference: 'runtime-reference',
      execRecord: { toolVersion: 'v1', calls: [] },
      observations: [],
      e,
      evidenceOk,
    };
    if (c !== undefined) rec.c = c;
    return rec;
  }

  async function callTool(toolName, payload) {
    const callId = makeId();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(payload) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit);
    const result = hit.result;
    assert.ok(result);
    assert.equal(result.isError, false, result.error?.message || ('tool failed: ' + toolName));
    return result.value;
  }

  const svc = ctx.reflect.get('medEvalFeedback');
  assert.ok(svc && typeof svc.evaluate === 'function');

  const sid = 'rt-' + makeId();
  const initial = svc.getState(sid);
  assert.equal(initial.targets.length, 0);
  assert.equal(initial.withheld.length, 0);
  assert.equal(svc.selectNextTarget(sid), null);

  const highId = 'high-' + makeId();
  const lowId = 'low-' + makeId();
  const rightId = 'right-' + makeId();
  const evaluated = svc.evaluate(sid, [
    runtimeRecord(highId, 1, 0.75, true),
    runtimeRecord(lowId, 1, 0.25, true),
    runtimeRecord(rightId, 0, undefined, true),
  ], false);
  assert.equal(evaluated.ok, true);
  assert.equal(evaluated.rejected.length, 0);
  assert.equal(evaluated.accepted.length, 3);

  const scored = svc.getState(sid);
  assert.equal(scored.targets.length, 2);
  assert.equal(scored.targets[0].caseId, highId);
  assert.equal(scored.targets[0].q, 2.5);
  assert.equal(scored.targets[1].caseId, lowId);
  assert.equal(scored.targets[1].q, 1.5);
  const selected = svc.selectNextTarget(sid);
  assert.equal(selected.caseId, highId);
  assert.equal(selected.q, 2.5);

  const sid2 = 'rt-withheld-' + makeId();
  const pendingId = 'pending-' + makeId();
  svc.evaluate(sid2, [runtimeRecord(pendingId, 1, 0.75, false)], false);
  const held = svc.getState(sid2);
  assert.equal(held.targets.length, 0);
  assert.equal(held.withheld.length, 1);
  assert.equal(held.withheld[0].caseId, pendingId);
  assert.equal(svc.selectNextTarget(sid2), null);

  const retry = svc.evaluate(sid2, [runtimeRecord(pendingId, 1, 0.75, true)], false);
  assert.equal(retry.accepted[0].status, 'withheld');
  assert.equal(svc.selectNextTarget(sid2), null);

  const released = svc.evaluate(sid2, [runtimeRecord(pendingId, 1, 0.75, true)], true);
  assert.equal(released.accepted[0].status, 'priority');
  assert.equal(released.accepted[0].q, 2.5);
  const afterRelease = svc.getState(sid2);
  assert.equal(afterRelease.withheld.length, 0);
  assert.equal(afterRelease.targets.length, 1);
  const releasedNext = svc.selectNextTarget(sid2);
  assert.equal(releasedNext.caseId, pendingId);

  const toolHighId = 'tool-high-' + makeId();
  const toolLowId = 'tool-low-' + makeId();
  const submitted = await callTool('medEvalFeedback_submitEvaluations', {
    evaluations: [
      runtimeRecord(toolHighId, 1, 0.75, true),
      runtimeRecord(toolLowId, 1, 0.25, true),
    ],
    adudicated: false,
  });
  assert.equal(submitted.ok, true);
  assert.equal(submitted.rejected.length, 0);
  const highAccepted = submitted.accepted.find((item) => item.caseId === toolHighId);
  assert.ok(highAccepted);
  assert.equal(highAccepted.q, 2.5);

  const stateValue = await callTool('medEvalFeedback_feedbackState', {});
  const foundHigh = stateValue.targets.some((item) => item.caseId === toolHighId && item.q === 2.5);
  assert.ok(foundHigh);
  const nextValue = await callTool('medEvalFeedback_nextImprovementTarget', {});
  assert.equal(nextValue.found, true);
  assert.equal(nextValue.target.caseId, stateValue.targets[0].caseId);
  assert.equal(nextValue.target.q, stateValue.targets[0].q);
}
