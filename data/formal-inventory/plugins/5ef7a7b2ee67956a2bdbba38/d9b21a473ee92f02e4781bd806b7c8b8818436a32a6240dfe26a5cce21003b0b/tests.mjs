// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  structureFingerprint,
  fingerprintDistance,
  makeRecord,
  makeEligibility,
  ExperienceArchive,
  selectRecoveryAnchors,
  formatReplayBlock,
  formatAnchorBlock,
  apply,
} from './index.mjs';

// ---------- fingerprint ----------

test('fingerprint is deterministic and length matches bits', () => {
  const a = structureFingerprint('CCO', { radius: 2, bits: 2048 });
  const b = structureFingerprint('CCO', { radius: 2, bits: 2048 });
  assert.equal(a.length, 64);
  assert.deepEqual(Array.from(a), Array.from(b));
});

test('fingerprint rejects empty key and bad bits', () => {
  assert.throws(() => structureFingerprint(''), TypeError);
  assert.throws(() => structureFingerprint('CCO', { bits: 100 }), TypeError);
  assert.throws(() => structureFingerprint('CCO', { radius: -1 }), TypeError);
});

test('distance is zero for identical and positive for different', () => {
  const a = structureFingerprint('CCO');
  const b = structureFingerprint('CCO');
  const c = structureFingerprint('c1ccccc1');
  assert.equal(fingerprintDistance(a, b), 0);
  assert.ok(fingerprintDistance(a, c) > 0);
});

test('distance rejects mismatched lengths', () => {
  const a = structureFingerprint('CCO', { bits: 64 });
  const b = structureFingerprint('CCO', { bits: 128 });
  assert.throws(() => fingerprintDistance(a, b), TypeError);
});

// ---------- record ----------

test('makeRecord freezes and normalizes property deltas', () => {
  const r = makeRecord({
    sourceKey: 'CCO',
    targetKey: 'CCN',
    targetDelta: 0.1,
    objectiveDelta: 0.05,
    propertyDeltas: { logP: -0.2 },
    originRound: 3,
    originPhase: 1,
  });
  assert.equal(r.sourceKey, 'CCO');
  assert.equal(r.propertyDeltas.logP, -0.2);
  assert.ok(Object.isFrozen(r));
});

test('makeRecord rejects non-finite deltas and prose fields', () => {
  assert.throws(() => makeRecord({ sourceKey: 'CCO', targetKey: 'CCN', targetDelta: NaN, objectiveDelta: 0, originRound: 0, originPhase: 1 }), TypeError);
  assert.throws(() => makeRecord({ sourceKey: 'CCO', targetKey: 'CCN', targetDelta: 0, objectiveDelta: 0, propertyDeltas: { logP: 'high' }, originRound: 0, originPhase: 1 }), TypeError);
  assert.throws(() => makeRecord({ sourceKey: '', targetKey: 'CCN', targetDelta: 0, objectiveDelta: 0, originRound: 0, originPhase: 1 }), TypeError);
});

// ---------- eligibility ----------

test('eligibility filters by criterion and phase cutoff', () => {
  const eligible = makeEligibility({ criterion: 'target', phaseCutoffs: { 1: 20, 2: 60, 3: Infinity } });
  const good = makeRecord({ sourceKey: 'CCO', targetKey: 'CCN', targetDelta: 0.2, objectiveDelta: 0.1, originRound: 5, originPhase: 1 });
  const bad = makeRecord({ sourceKey: 'CCO', targetKey: 'CCN', targetDelta: -0.2, objectiveDelta: 0.1, originRound: 5, originPhase: 1 });
  const late = makeRecord({ sourceKey: 'CCO', targetKey: 'CCN', targetDelta: 0.2, objectiveDelta: 0.1, originRound: 25, originPhase: 2 });
  assert.equal(eligible(good, 1), true);
  assert.equal(eligible(bad, 1), false);
  assert.equal(eligible(late, 1), false);
  assert.equal(eligible(late, 2), true);
  assert.equal(eligible(late, 3), true);
});

// ---------- archive ----------

test('archive evicts FIFO beyond capacity', () => {
  const archive = new ExperienceArchive({ capacity: 2 });
  archive.add({ sourceKey: 'A', targetKey: 'B', targetDelta: 1, objectiveDelta: 1, originRound: 0, originPhase: 1 });
  archive.add({ sourceKey: 'C', targetKey: 'D', targetDelta: 1, objectiveDelta: 1, originRound: 1, originPhase: 1 });
  archive.add({ sourceKey: 'E', targetKey: 'F', targetDelta: 1, objectiveDelta: 1, originRound: 2, originPhase: 1 });
  assert.equal(archive.size, 2);
  const keys = archive.entries.map((e) => e.sourceKey);
  assert.deepEqual(keys, ['C', 'E']);
});

test('retrieve applies eligibility before distance ranking', () => {
  const archive = new ExperienceArchive({ capacity: 10, topK: 2 });
  archive.add({ sourceKey: 'CCO', targetKey: 'CCN', targetDelta: 0.5, objectiveDelta: 0.5, originRound: 1, originPhase: 1 });
  archive.add({ sourceKey: 'CCO', targetKey: 'CCC', targetDelta: -0.5, objectiveDelta: -0.5, originRound: 2, originPhase: 1 });
  archive.add({ sourceKey: 'c1ccccc1', targetKey: 'c1ccncc1', targetDelta: 0.5, objectiveDelta: 0.5, originRound: 3, originPhase: 1 });
  const eligible = makeEligibility({ criterion: 'target' });
  const out = archive.retrieve('CCO', { eligible, currentPhase: 1, k: 5 });
  assert.equal(out.length, 2);
  assert.equal(out[0].targetKey, 'CCN');
  assert.ok(out.every((r) => r.targetDelta > 0));
});

test('retrieve is stable for equal distances', () => {
  const archive = new ExperienceArchive({ capacity: 10, topK: 5 });
  archive.add({ sourceKey: 'CCO', targetKey: 'T1', targetDelta: 1, objectiveDelta: 1, originRound: 0, originPhase: 1 });
  archive.add({ sourceKey: 'CCO', targetKey: 'T2', targetDelta: 1, objectiveDelta: 1, originRound: 1, originPhase: 1 });
  const out = archive.retrieve('CCO', { currentPhase: 1 });
  assert.deepEqual(out.map((r) => r.targetKey), ['T1', 'T2']);
});

test('archive round-trips through JSON', () => {
  const archive = new ExperienceArchive({ capacity: 5 });
  archive.add({ sourceKey: 'CCO', targetKey: 'CCN', targetDelta: 0.3, objectiveDelta: 0.2, propertyDeltas: { logP: -0.1 }, originRound: 4, originPhase: 1 });
  const restored = ExperienceArchive.fromJSON(JSON.parse(JSON.stringify(archive.toJSON())));
  assert.equal(restored.size, 1);
  assert.equal(restored.entries[0].propertyDeltas.logP, -0.1);
});

// ---------- anchors ----------

test('anchors pick highest target and lowest violation above best feasible', () => {
  const obs = [
    { key: 'A', targetScore: 0.9, totalViolation: 0.4 },
    { key: 'B', targetScore: 0.8, totalViolation: 0.1 },
    { key: 'C', targetScore: 0.5, totalViolation: 0.05 },
  ];
  const anchors = selectRecoveryAnchors(obs, { bestFeasibleTarget: 0.6, maxAnchors: 2 });
  assert.deepEqual(anchors.map((a) => a.key), ['A', 'B']);
});

test('anchors dedupe when one observation is both extremes', () => {
  const obs = [
    { key: 'A', targetScore: 0.9, totalViolation: 0.1 },
    { key: 'B', targetScore: 0.7, totalViolation: 0.5 },
  ];
  const anchors = selectRecoveryAnchors(obs, { bestFeasibleTarget: 0.5, maxAnchors: 2 });
  assert.deepEqual(anchors.map((a) => a.key), ['A']);
});

test('anchors return empty when nothing exceeds best feasible', () => {
  const obs = [{ key: 'A', targetScore: 0.4, totalViolation: 0.1 }];
  assert.deepEqual(selectRecoveryAnchors(obs, { bestFeasibleTarget: 0.5 }), []);
});

test('anchors reject malformed observations', () => {
  assert.throws(() => selectRecoveryAnchors('nope'), TypeError);
  assert.deepEqual(selectRecoveryAnchors([{ key: '', targetScore: 1, totalViolation: 0 }]), []);
});

// ---------- formatting ----------

test('replay block contains only structured fields', () => {
  const r = makeRecord({ sourceKey: 'CCO', targetKey: 'CCN', targetDelta: 0.25, objectiveDelta: 0.1, propertyDeltas: { logP: -0.3 }, originRound: 1, originPhase: 1 });
  const text = formatReplayBlock([r]);
  assert.match(text, /CCO -> CCN/);
  assert.match(text, /targetDelta=0\.2500/);
  assert.match(text, /logP=-0\.3000/);
});

test('anchor block is empty for no anchors', () => {
  assert.equal(formatAnchorBlock([]), '');
});

// ---------- runtimeCheck ----------

const SERVICE_NAME = 'pharmagent-cerMemory';
const CONTEXT_PREFIX = 'pharmagent-cer';
const RECORD_KEYS = ['objectiveDelta', 'originPhase', 'originRound', 'propertyDeltas', 'sourceKey', 'targetDelta', 'targetKey'];

function resolveMemory(ctx) {
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') return ctx.reflect.get(SERVICE_NAME);
  if (ctx && typeof ctx.get === 'function') return ctx.get(SERVICE_NAME);
  return undefined;
}

async function contextText(ctx, assert, contextName) {
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(assembled.contexts), 'systemPrompt.assemble must return contexts');
  const entry = assembled.contexts.find((candidate) => candidate && candidate.name === contextName);
  assert.ok(entry, 'plugin dynamic context must stay registered across assembles');
  assert.equal(typeof entry.text, 'string', 'dynamic context text must resolve to a string');
  return entry.text;
}

// Native generated-Plugin verification calls runtimeCheck(ctx, assert, {}) on the
// installed Profile; the independent check calls it with {entryId, role}. The
// role is therefore validated only when the harness supplies it, while the
// behavioral assertions below always run against the real host.
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) assert.equal(role, 'contextMemory', 'Entry harness role must be contextMemory');
  assert.ok(ctx && typeof ctx === 'object', 'real host context is required');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'real host systemPrompt.assemble is required');

  const memory = resolveMemory(ctx);
  assert.ok(memory && typeof memory === 'object', `plugin must provide ${SERVICE_NAME} through the real registry`);
  for (const method of ['add', 'retrieve', 'setPhase', 'recordRound', 'snapshot', 'serialize', 'restore']) {
    assert.equal(typeof memory[method], 'function', `service.${method} must be provided`);
  }

  // Baseline: no records -> the plugin context exists but contributes no text.
  const initial = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(initial.contexts), 'systemPrompt.assemble must return contexts');
  const own = initial.contexts.filter((candidate) => candidate && typeof candidate.name === 'string' && candidate.name.startsWith(CONTEXT_PREFIX));
  assert.equal(own.length, 1, 'exactly one plugin-prefixed dynamic context must be registered');
  const contextName = own[0].name;
  assert.ok(contextName.length > CONTEXT_PREFIX.length, 'dynamic context name must carry the plugin prefix');
  assert.equal(own[0].text, '', 'dynamic context must be empty before any replay state exists');

  // Validation paths: malformed records and invalid lifecycle inputs are rejected.
  assert.throws(
    () => memory.add({ sourceKey: 'X', targetKey: 'Y', targetDelta: Number.NaN, objectiveDelta: 0.1, originRound: 1, originPhase: 1 }),
    TypeError,
    'non-finite target delta must be rejected',
  );
  assert.throws(
    () => memory.add({ sourceKey: 'X', targetKey: 'Y', targetDelta: 0.1, objectiveDelta: 0.1, propertyDeltas: { logP: 'high' }, originRound: 1, originPhase: 1 }),
    TypeError,
    'non-numeric property delta must be rejected',
  );
  assert.throws(() => memory.retrieve(''), TypeError, 'empty query key must be rejected');
  assert.throws(() => memory.setPhase(0), TypeError, 'invalid phase must be rejected');
  assert.throws(() => memory.recordRound({ improved: 'yes' }), TypeError, 'non-boolean improved flag must be rejected');

  // Stored records keep only the canonical fields, are immutable, and are
  // served through the real dynamic context after retrieval.
  const record = memory.add({
    sourceKey: 'CCO',
    targetKey: 'CCN',
    targetDelta: 0.42,
    objectiveDelta: 0.17,
    propertyDeltas: { logP: -0.11, qed: 0.03 },
    originRound: 2,
    originPhase: 1,
  });
  assert.ok(Object.isFrozen(record), 'stored records must be immutable');
  assert.deepEqual(Object.keys(record).sort(), RECORD_KEYS, 'stored records must keep only canonical structure keys and numeric deltas');

  const retrieved = memory.retrieve('CCO', { currentPhase: 1 });
  assert.equal(retrieved.length, 1);
  assert.equal(retrieved[0].targetKey, 'CCN');

  const replayText = await contextText(ctx, assert, contextName);
  assert.ok(replayText.includes('Retrieved evaluated transitions'), 'retrieved transitions must be rendered into the dynamic context');
  assert.ok(replayText.includes('CCO -> CCN'), 'canonical structure pair must appear');
  assert.ok(replayText.includes('targetDelta=0.4200'), 'numeric delta must appear');
  assert.deepEqual(memory.snapshot().lastReplay.map((item) => item.targetKey), ['CCN'], 'snapshot must expose the rendered replay');

  // Ineligible records must not be replayed, and later phases are gated too.
  memory.add({ sourceKey: 'CCO', targetKey: 'CCC', targetDelta: -0.5, objectiveDelta: -0.5, originRound: 3, originPhase: 1 });
  memory.add({ sourceKey: 'CCN', targetKey: 'CCN-LATE', targetDelta: 0.3, objectiveDelta: 0.1, originRound: 25, originPhase: 2 });
  const filtered = memory.retrieve('CCO', { currentPhase: 1 });
  assert.ok(filtered.every((item) => item.targetDelta > 0), 'ineligible records must be filtered');
  memory.setPhase(2);
  assert.equal(memory.snapshot().currentPhase, 2);
  const phaseTwo = memory.retrieve('CCN');
  assert.equal(phaseTwo[0].targetKey, 'CCN-LATE', 'phase-2 retrieval must admit a record at distance zero');
  memory.setPhase(1);

  // Bounded recovery anchors appear only after the stagnation threshold.
  const observations = [
    { key: 'ANCH_HI', targetScore: 0.92, totalViolation: 0.35, feasible: false },
    { key: 'ANCH_LOWV', targetScore: 0.81, totalViolation: 0.04, feasible: false },
    { key: 'ANCH_BELOW', targetScore: 0.4, totalViolation: 0.01, feasible: false },
  ];
  for (let i = 0; i < 4; i += 1) {
    memory.recordRound({ improved: false, observations: i === 0 ? observations : [], bestFeasibleTarget: 0.5 });
  }
  assert.equal(memory.snapshot().nonImprovingRounds, 4);
  assert.deepEqual(memory.snapshot().lastAnchors.map((anchor) => anchor.key), ['ANCH_HI', 'ANCH_LOWV']);
  const beforeThreshold = await contextText(ctx, assert, contextName);
  assert.ok(!beforeThreshold.includes('Near-feasible Pareto anchors'), 'anchors must stay hidden before the threshold');
  const round = memory.recordRound({ improved: false, observations: [], bestFeasibleTarget: 0.5 });
  assert.equal(round.nonImprovingRounds, 5);
  const anchorText = await contextText(ctx, assert, contextName);
  assert.ok(anchorText.includes('Near-feasible Pareto anchors'), 'anchor block must appear after stagnation');
  assert.ok(anchorText.includes('ANCH_HI') && anchorText.includes('ANCH_LOWV'));
  assert.ok(!anchorText.includes('ANCH_BELOW'), 'anchors must be strictly better than the best feasible target');
  assert.ok(anchorText.indexOf('Retrieved evaluated transitions') < anchorText.indexOf('Near-feasible Pareto anchors'), 'recovery context must be appended after the replay context');

  // An improving round removes the recovery context again.
  memory.recordRound({ improved: true, observations: [], bestFeasibleTarget: 0.5 });
  assert.equal(memory.snapshot().nonImprovingRounds, 0);
  const recovered = await contextText(ctx, assert, contextName);
  assert.ok(recovered.includes('Retrieved evaluated transitions'));
  assert.ok(!recovered.includes('Near-feasible Pareto anchors'), 'anchors must leave the context after an improvement');

  // Persistence round-trip preserves the archive and the retrieval behavior.
  const payload = memory.serialize();
  assert.equal(payload.capacity, 1000);
  assert.equal(payload.topK, 5);
  assert.equal(payload.radius, 2);
  assert.equal(payload.bits, 2048);
  assert.equal(payload.entries.length, 3);
  const restoredSize = memory.restore(JSON.parse(JSON.stringify(payload)));
  assert.equal(restoredSize, payload.entries.length);
  const restoredNearest = memory.retrieve('CCO', { currentPhase: 1 });
  assert.equal(restoredNearest[0].targetKey, 'CCN', 'restored archive must answer the same fingerprint query');
}