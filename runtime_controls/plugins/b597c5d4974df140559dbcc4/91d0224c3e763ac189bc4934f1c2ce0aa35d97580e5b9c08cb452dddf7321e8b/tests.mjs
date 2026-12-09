// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  meanReward,
  splitDataset,
  classifyGap,
  skillKey,
  gateDecision,
  upsertCandidate,
  createGateService,
  apply,
} from './index.mjs';

test('meanReward computes four-dimension mean', () => {
  const r = meanReward({ correctness: 3, detail: 4, context: 2, temporal: 5 });
  assert.equal(r, 3.5);
});

test('meanReward rejects out-of-range score', () => {
  assert.throws(() => meanReward({ correctness: 6, detail: 4, context: 2, temporal: 5 }), RangeError);
});

test('meanReward rejects missing dimension', () => {
  assert.throws(() => meanReward({ correctness: 3, detail: 4, context: 2 }), TypeError);
});

test('splitDataset is deterministic and respects ratio', () => {
  const samples = Array.from({ length: 10 }, (_, i) => ({ id: `q${i}` }));
  const a = splitDataset(samples, 0.6);
  const b = splitDataset([...samples].reverse(), 0.6);
  assert.equal(a.mining.length, 6);
  assert.equal(a.validation.length, 4);
  assert.deepEqual(a.mining.map((s) => s.id), b.mining.map((s) => s.id));
});

test('splitDataset rejects duplicate ids', () => {
  assert.throws(() => splitDataset([{ id: 'a' }, { id: 'a' }], 0.5), /duplicate/);
});

test('classifyGap maps cases', () => {
  assert.equal(classifyGap({ blindCorrect: true, goldVisible: true, fixableByLooking: false }), 'C');
  assert.equal(classifyGap({ blindCorrect: false, goldVisible: false, fixableByLooking: true }), 'B');
  assert.equal(classifyGap({ blindCorrect: false, goldVisible: true, fixableByLooking: true }), 'A');
  assert.equal(classifyGap({ blindCorrect: false, goldVisible: true, fixableByLooking: false }), 'B');
});

test('skillKey normalizes trigger and tool', () => {
  assert.equal(skillKey({ trigger: ' Before ', tool: 'CROP' }), 'before::crop');
  assert.throws(() => skillKey({ trigger: '', tool: 'crop' }), TypeError);
});

test('gateDecision keeps when both gates pass', () => {
  const d = gateDecision({ baselineReward: 2.9, candidateReward: 3.0, perQuestionDeltas: [0, -1, 1] });
  assert.equal(d.keep, true);
});

test('gateDecision keeps when no per-question drop reaches the limit', () => {
  const d = gateDecision({ baselineReward: 2.9, candidateReward: 3.06, perQuestionDeltas: [0.3, -0.2, 0.5, 0.1] });
  assert.equal(d.keep, true);
  assert.equal(d.worstDrop, -0.2);
  assert.deepEqual(d.reasons, []);
});

test('gateDecision rejects when mean gate fails', () => {
  const d = gateDecision({ baselineReward: 2.9, candidateReward: 2.94, perQuestionDeltas: [0, 0] });
  assert.equal(d.keep, false);
  assert.ok(d.reasons.includes('mean-reward-gate-failed'));
});

test('gateDecision rejects when Rs exactly equals R0 + delta', () => {
  const d = gateDecision({ baselineReward: 2.9, candidateReward: 2.9 + 0.05, perQuestionDeltas: [0, 0] });
  assert.equal(d.keep, false);
  assert.ok(d.reasons.includes('mean-reward-gate-failed'));
});

test('gateDecision rejects when per-question drop >= 2', () => {
  const d = gateDecision({ baselineReward: 2.9, candidateReward: 3.2, perQuestionDeltas: [0, -2] });
  assert.equal(d.keep, false);
  assert.ok(d.reasons.includes('per-question-drop-gate-failed'));
});

test('gateDecision rejects empty deltas', () => {
  assert.throws(() => gateDecision({ baselineReward: 2.9, candidateReward: 3.0, perQuestionDeltas: [] }), TypeError);
});

test('upsertCandidate dedupes by key and enforces cap', () => {
  let lib = [];
  let r = upsertCandidate(lib, { trigger: 'before', tool: 'crop' }, 2);
  assert.equal(r.action, 'added');
  lib = r.library;
  r = upsertCandidate(lib, { trigger: 'before', tool: 'crop', note: 'x' }, 2);
  assert.equal(r.action, 'updated');
  lib = r.library;
  r = upsertCandidate(lib, { trigger: 'after', tool: 'crop' }, 2);
  assert.equal(r.action, 'added');
  lib = r.library;
  r = upsertCandidate(lib, { trigger: 'other', tool: 'frame' }, 2);
  assert.equal(r.action, 'rejected-capacity');
});

test('createGateService rejects bad config', () => {
  assert.throws(() => createGateService({ miningRatio: 1.5 }), RangeError);
  assert.throws(() => createGateService({ maxCandidates: 0 }), RangeError);
});

test('evaluateCandidate audit record carries R0, Rs and every per-question delta', () => {
  const gate = createGateService();
  gate.configureDataset(Array.from({ length: 10 }, (_, i) => ({ id: `s${i}` })));
  assert.equal(
    gate.proposeCandidate({ id: 's1', trigger: 'before', tool: 'crop', template: 'rule' }),
    'added',
  );
  gate.setBaselineReward(2.9);

  const keptDeltas = [0.3, -0.2, 0.5, 0.1];
  const kept = gate.evaluateCandidate('s1', 3.06, keptDeltas);
  assert.equal(kept.keep, true);
  assert.deepEqual(kept.perQuestionDeltas, keptDeltas);

  const rejectedDeltas = [0.8, -2];
  gate.proposeCandidate({ id: 's2', trigger: 'after', tool: 'crop', template: 'rule2' });
  const rejected = gate.evaluateCandidate('s2', 3.4, rejectedDeltas);
  assert.equal(rejected.keep, false);
  assert.deepEqual(rejected.perQuestionDeltas, rejectedDeltas);

  const decisions = gate.snapshot().decisions;
  assert.equal(decisions.length, 2);
  assert.equal(decisions[0].baselineReward, 2.9);
  assert.equal(decisions[0].candidateReward, 3.06);
  assert.deepEqual(decisions[0].perQuestionDeltas, keptDeltas);
  assert.deepEqual(decisions[1].perQuestionDeltas, rejectedDeltas);
  assert.ok(decisions[1].reasons.includes('per-question-drop-gate-failed'));
  // 快照必须返回副本，宿主改写不能污染审计轨迹
  decisions[0].perQuestionDeltas.push(99);
  assert.deepEqual(gate.snapshot().decisions[0].perQuestionDeltas, keptDeltas);
});

test('rejected candidate is removed without trace and the same key can be re-added', () => {
  const gate = createGateService();
  gate.configureDataset(Array.from({ length: 10 }, (_, i) => ({ id: `s${i}` })));
  gate.setBaselineReward(2.9);
  gate.proposeCandidate({ id: 's1', trigger: 't1', tool: 'tool1', template: 'rule 1' });
  gate.proposeCandidate({ id: 's2', trigger: 't2', tool: 'tool2', template: 'rule 2' });
  const rejected = gate.evaluateCandidate('s2', 2.94, [0, 0]);
  assert.equal(rejected.keep, false);
  assert.equal(gate.snapshot().candidateCount, 1);
  assert.equal(
    gate.proposeCandidate({ id: 's2b', trigger: 'T2 ', tool: 'Tool2', template: 'rule 2 retry' }),
    'added',
  );
  assert.equal(gate.snapshot().candidateCount, 2);
});

// 真实宿主行为断言：只用宿主注入的 ctx 服务，不创建假 ctx。
export async function runtimeCheck(ctx, assert) {
  const gate = ctx.hsdGate;
  assert.ok(gate, 'hsdGate service must be provided by the real host');
  for (const method of ['configureDataset', 'recordGap', 'proposeCandidate', 'setBaselineReward', 'evaluateCandidate', 'snapshot']) {
    assert.equal(typeof gate[method], 'function', 'hsdGate missing method: ' + method);
  }

  // 空库基线尚未写入时不得评估候选
  assert.throws(() => gate.evaluateCandidate('none', 3.0, [0]), /baseline/);

  const samples = Array.from({ length: 10 }, (_, i) => ({ id: `q${String(i).padStart(2, '0')}` }));
  const split = gate.configureDataset(samples);
  assert.equal(split.miningCount, 6);
  assert.equal(split.validationCount, 4);

  assert.equal(
    gate.recordGap('q00', { blindCorrect: false, goldVisible: true, fixableByLooking: true }),
    'A',
  );
  assert.deepEqual(gate.snapshot().gapCounts, { A: 1 });

  assert.equal(gate.proposeCandidate({ id: 's1', trigger: 'Temporal Before', tool: 'crop_video', template: 'rule' }), 'added');
  assert.equal(gate.proposeCandidate({ id: 's1', trigger: 'TEMPORAL BEFORE', tool: 'Crop_Video', template: 'rule v2' }), 'updated');
  assert.equal(gate.snapshot().candidateCount, 1);

  gate.setBaselineReward(2.9);
  const deltas = [0.3, -0.2, 0.5, 0.1];
  const decision = gate.evaluateCandidate('s1', 3.06, deltas);
  assert.equal(decision.keep, true);
  assert.deepEqual(decision.perQuestionDeltas, deltas);

  const snap = gate.snapshot();
  assert.equal(snap.retainedCount, 1);
  assert.equal(snap.baselineReward, 2.9);
  assert.equal(snap.decisions.length, 1);
  assert.equal(snap.decisions[0].candidateReward, 3.06);
  assert.deepEqual(snap.decisions[0].perQuestionDeltas, deltas);

  // 真实会话事件必须被机制观察
  const before = gate.snapshot().events;
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0);
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  await new Promise((resolve) => setImmediate(resolve));
  const after = gate.snapshot().events;
  assert.ok(after > before, `session events must be observed: ${before} -> ${after}`);
}