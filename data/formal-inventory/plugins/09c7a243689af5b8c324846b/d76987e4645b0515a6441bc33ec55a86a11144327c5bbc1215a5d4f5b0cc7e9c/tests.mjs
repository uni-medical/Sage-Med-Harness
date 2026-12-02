// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  optionAgreement,
  frontierReward,
  inFrontierBand,
  majorityOption,
  majorityConsistencyRewards,
  visibleTriplets,
  dedupTriplets,
  buildCurriculum,
  mergePersistent,
  roundPlan,
  createScheduler,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'medzero-round-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('optionAgreement basic', () => {
  const r = optionAgreement(['A', 'A', 'B', null]);
  assert.equal(r.nValid, 3);
  assert.equal(r.agreement, 2 / 3);
});

test('optionAgreement all abstain', () => {
  const r = optionAgreement([null, null]);
  assert.equal(r.nValid, 0);
  assert.equal(r.agreement, 0);
});

test('optionAgreement empty', () => {
  const r = optionAgreement([]);
  assert.equal(r.nValid, 0);
  assert.equal(r.agreement, 0);
});

test('optionAgreement rejects non-array', () => {
  assert.throws(() => optionAgreement('A'), TypeError);
});

test('optionAgreement rejects bad mapping', () => {
  assert.throws(() => optionAgreement([42]), TypeError);
});

test('frontierReward at gamma', () => {
  assert.equal(frontierReward(0.5, 0.5), 0);
});

test('frontierReward symmetric', () => {
  // -|0.3-0.5| and -|0.7-0.5| differ only by float representation.
  assert.ok(Math.abs(frontierReward(0.3, 0.5) - frontierReward(0.7, 0.5)) < 1e-12);
  assert.ok(frontierReward(0.3, 0.5) < 0);
});

test('frontierReward rejects out of range', () => {
  assert.throws(() => frontierReward(1.5, 0.5), RangeError);
  assert.throws(() => frontierReward(0.5, 0), RangeError);
});

test('inFrontierBand inclusive bounds', () => {
  assert.equal(inFrontierBand(0.3, 1, 0.3, 0.8), true);
  assert.equal(inFrontierBand(0.8, 1, 0.3, 0.8), true);
  assert.equal(inFrontierBand(0.29, 1, 0.3, 0.8), false);
  assert.equal(inFrontierBand(0.81, 1, 0.3, 0.8), false);
});

test('inFrontierBand requires valid mapping', () => {
  assert.equal(inFrontierBand(0.5, 0, 0.3, 0.8), false);
});

test('majorityOption picks max', () => {
  assert.equal(majorityOption(['A', 'B', 'B', 'C']), 'B');
});

test('majorityOption null when no valid', () => {
  assert.equal(majorityOption([null]), null);
});

test('majorityConsistencyRewards', () => {
  assert.deepEqual(majorityConsistencyRewards(['A', 'A', 'B']), [1, 1, 0]);
});

test('majorityConsistencyRewards all zero when no valid', () => {
  assert.deepEqual(majorityConsistencyRewards([null, null]), [0, 0]);
});

test('visibleTriplets excludes current batch', () => {
  const base = [{ subject: 's', predicate: 'p', object: 'o1' }];
  const current = [{ subject: 's', predicate: 'p', object: 'o2' }];
  const out = visibleTriplets({ base, currentBatch: current });
  assert.equal(out.length, 1);
  assert.equal(out[0].object, 'o1');
});

test('visibleTriplets dedups', () => {
  const t = { subject: 's', predicate: 'p', object: 'o' };
  const out = visibleTriplets({ base: [t], persistent: [t] });
  assert.equal(out.length, 1);
});

test('dedupTriplets preserves order', () => {
  const out = dedupTriplets(['a', 'b', 'a', 'c']);
  assert.deepEqual(out, ['a', 'b', 'c']);
});

test('dedupTriplets rejects bad input', () => {
  assert.throws(() => dedupTriplets([42]), TypeError);
});

test('buildCurriculum retains in-band', () => {
  const samples = [
    { id: 'q1', mappings: ['A', 'A', 'B'], triplets: ['t1'] },
    { id: 'q2', mappings: ['A', 'B', 'C'], triplets: ['t2'] },
    { id: 'q3', mappings: [null], triplets: ['t3'] },
  ];
  const r = buildCurriculum(samples, { smin: 0.3, smax: 0.8 });
  assert.equal(r.retained.length, 2);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].reason, 'no-valid-mapping');
  assert.deepEqual(r.triplets, ['t1', 't2']);
});

test('buildCurriculum rejects out-of-band', () => {
  const samples = [{ id: 'q', mappings: ['A', 'A', 'A', 'A'], triplets: [] }];
  const r = buildCurriculum(samples, { smin: 0.3, smax: 0.8 });
  assert.equal(r.retained.length, 0);
  assert.equal(r.rejected[0].reason, 'out-of-band');
});

test('mergePersistent dedups and appends', () => {
  const out = mergePersistent(['a'], ['a', 'b']);
  assert.deepEqual(out, ['a', 'b']);
});

test('mergePersistent enforces maxTriplets', () => {
  assert.throws(() => mergePersistent(['a'], ['b'], { maxTriplets: 1 }), RangeError);
});

test('roundPlan three phases', () => {
  const plan = roundPlan(1, {});
  assert.equal(plan.length, 3);
  assert.equal(plan[0].phase, 'examiner-update');
  assert.equal(plan[0].reasoner, 'frozen');
  assert.equal(plan[1].phase, 'curriculum-curation');
  assert.equal(plan[2].phase, 'reasoner-update');
  assert.equal(plan[2].examiner, 'frozen');
});

test('roundPlan rejects out of range', () => {
  assert.throws(() => roundPlan(0, {}), RangeError);
  assert.throws(() => roundPlan(5, { maxRounds: 3 }), RangeError);
});

test('scheduler full cycle', () => {
  const s = createScheduler({ maxRounds: 2 });
  assert.equal(s.round, 0);
  const p1 = s.startRound();
  assert.equal(p1.phase, 'examiner-update');
  s.advance();
  const cur = s.curate([{ id: 'q', mappings: ['A', 'A', 'B'], triplets: ['t1'] }]);
  assert.equal(cur.retained.length, 1);
  assert.equal(s.persistent.length, 1);
  s.advance();
  assert.equal(s.phase.phase, 'reasoner-update');
  assert.throws(() => s.advance(), Error);
  s.startRound();
  assert.equal(s.round, 2);
});

test('scheduler rejects curate outside curation phase', () => {
  const s = createScheduler({});
  assert.throws(() => s.curate([]), Error);
  s.startRound();
  assert.throws(() => s.curate([]), Error);
});

test('scheduler rejects exceeding maxRounds', () => {
  const s = createScheduler({ maxRounds: 1 });
  s.startRound();
  s.advance();
  s.advance();
  assert.throws(() => s.startRound(), RangeError);
});

test('apply registers service and prompt section', () => {
  const provided = {};
  const sections = [];
  const ctx = {
    provide: (n, v) => { provided[n] = v; },
    systemPrompt: { section: (s) => sections.push(s) },
  };
  const svc = apply(ctx, { maxRounds: 2 });
  assert.ok(provided['medzeroRoundOrchestratorService']);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'medzeroRoundOrchestratorStatus');
  const text = sections[0].text();
  assert.match(text, /round=0\/2/);
  svc.startRound();
  const text2 = sections[0].text();
  assert.match(text2, /examiner-update/);
});

test('apply rejects bad config', () => {
  assert.throws(() => apply({}, { smin: 0.9, smax: 0.1 }), RangeError);
});

// Runtime check executed inside a real DSH Profile.
// The host native-contract probe calls runtimeCheck(ctx, assert, {}) with the
// live profile ctx; only the independent review binds {entryId, role}. Assert
// against the real host (the service is read through ctx.reflect.get) and treat
// the two review fields as optional so the native contract is not rejected.
export async function runtimeCheck(ctx, assert, options = {}) {
  const { entryId, role } = options || {};
  if (role !== undefined) assert.equal(role, 'orchestration');
  if (entryId !== undefined) assert.equal(typeof entryId, 'string');

  const service = ctx.reflect.get('medzeroRoundOrchestratorService');
  assert.ok(service, 'live orchestration service must be provided by the plugin');
  for (const method of ['startRound', 'advance', 'curate', 'snapshot', 'isComplete']) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`);
  }

  // Paper defaults are fixed by the acceptance contract.
  assert.equal(service.config.smin, 0.3);
  assert.equal(service.config.smax, 0.8);
  assert.equal(service.config.gamma, 0.5);
  assert.equal(service.config.maxRounds, 3);

  const initial = service.snapshot();
  assert.deepEqual(
    { round: initial.round, phase: initial.phase, persistentSize: initial.persistentSize, curriculumSize: initial.curriculumSize },
    { round: 0, phase: null, persistentSize: 0, curriculumSize: 0 },
  );

  const idlePrompt = await ctx.systemPrompt.assemble({});
  const idleSections = (idlePrompt.sections || []).filter((s) => s && s.name === 'medzeroRoundOrchestratorStatus');
  assert.equal(idleSections.length, 1, 'live prompt must contain exactly one status section');
  assert.match(idleSections[0].text, /round=0\/3, phase=idle\./);

  // Rejection path: curation is only legal inside curriculum-curation.
  assert.throws(() => service.curate([]), /curriculum-curation/);

  // Drive a real round through the live service.
  const p0 = service.startRound();
  assert.equal(p0.phase, 'examiner-update');
  assert.equal(p0.reasoner, 'frozen');
  assert.equal(service.advance().phase, 'curriculum-curation');
  const curated = service.curate([
    { id: 'probe-q1', question: 'probe question', options: ['A', 'B', 'C', 'D'], mappings: ['A', 'A', 'B'], triplets: ['probe-t1', 'probe-t2'] },
    { id: 'probe-q2', question: 'probe question 2', options: ['A', 'B', 'C', 'D'], mappings: ['A', 'A', 'A'], triplets: ['probe-t3'] },
    { id: 'probe-q3', question: 'probe question 3', options: ['A', 'B', 'C', 'D'], mappings: [null, null], triplets: ['probe-t4'] },
  ]);
  assert.equal(curated.retained.length, 1);
  assert.equal(curated.rejected.length, 2);
  assert.deepEqual(curated.triplets, ['probe-t1', 'probe-t2']);
  assert.equal(curated.persistentSize, 2);

  const p2 = service.advance();
  assert.equal(p2.phase, 'reasoner-update');
  assert.equal(p2.examiner, 'frozen');
  assert.equal(p2.reasoner, 'trainable');

  const snap = service.snapshot();
  assert.equal(snap.round, 1);
  assert.equal(snap.phase.phase, 'reasoner-update');
  assert.equal(snap.persistentSize, 2);
  assert.equal(snap.curriculumSize, 1);

  // The dynamic section must project the live state that was just recorded.
  const livePrompt = await ctx.systemPrompt.assemble({});
  const liveSections = (livePrompt.sections || []).filter((s) => s && s.name === 'medzeroRoundOrchestratorStatus');
  assert.equal(liveSections.length, 1, 'live prompt must still contain exactly one status section');
  assert.match(liveSections[0].text, /round=1\/3, phase=reasoner-update \(examiner=frozen, reasoner=trainable\)\./);
  assert.match(liveSections[0].text, /Persistent KG triplets=2, curriculum items=1\./);
  assert.notEqual(idleSections[0].text, liveSections[0].text);

  return { ok: true, entryId, role, round: snap.round, persistentSize: snap.persistentSize };
}
