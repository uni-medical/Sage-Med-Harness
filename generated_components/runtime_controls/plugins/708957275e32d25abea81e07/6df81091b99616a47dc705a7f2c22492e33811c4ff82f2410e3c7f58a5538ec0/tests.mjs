// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateConflictContext, findMatchingZones, SERVICE_NAME } from './index.mjs';

function makeInput(triggerPhrases) {
  return {
    query: 'alpha-hit appears',
    focusProfile: { alpha: true },
    triggerPhrases,
    confictRegistry: {
      'source-a': { stance: 'stance-a', direction: 'left' },
      'source-b': { stance: 'stance-b', direction: 'right' }
    },
    chunks: [
      { id: 'low', sourceId: 'source-a', conflictAnnotation: true, baseScore: 1.5 },
      { id: 'high', sourceId: 'source-b', conflictAnnotation: false, baseScore: 2.0 }
    ]
  };
}

test('positive', () => {
  const plan = evaluateConflictContext(
    makeInput({ 'zone-alpha': ['alpha-hit'] }),
    { conflictBonus: 1, conflictPenalty: 1 }
  );
  assert.equal(plan.status, 'conflict');
  assert.deepEqual(plan.triggeredZones, ['zone-alpha']);
  assert.deepEqual(plan.adjustedEvidence.map((item) => item.id), ['low', 'high']);
  assert.equal(plan.adjustedEvidence[0].adjustedScore, 2.5);
  assert.equal(plan.adjustedEvidence[1].adjustedScore, 2.0);
  assert.ok(plan.note.includes('dual-attribution'));
  assert.ok(plan.note.includes('zone-alpha'));
});

test('negative', () => {
  const plan = evaluateConflictContext(
    makeInput({ 'zone-alpha': ['beta-hit'] }),
    { conflictBonus: 1, conflictPenalty: 1 }
  );
  assert.equal(plan.status, 'no-trigger');
  assert.deepEqual(plan.triggeredZones, []);
  assert.deepEqual(plan.adjustedEvidence.map((item) => item.id), ['high', 'low']);
  assert.equal(plan.adjustedEvidence[0].adjustedScore, 2.0);
  assert.equal(plan.adjustedEvidence[1].adjustedScore, 0.5);
  assert.equal(plan.note, '');
});

test('consensus', () => {
  const input = makeInput({ 'zone-alpha': ['alpha-hit'] });
  input.confictRegistry = {
    'source-a': { direction: 'same' },
    'source-b': { stance: 'stance-b', direction: 'same' }
  };
  const plan = evaluateConflictContext(input, { conflictBonus: 5, conflictPenalty: 5 });
  assert.equal(plan.status, 'consensus');
  assert.deepEqual(plan.adjustedEvidence.map((item) => item.id), ['high', 'low']);
  assert.equal(plan.adjustedEvidence[0].adjustedScore, 2.0);
  assert.equal(plan.adjustedEvidence[1].adjustedScore, 1.5);
  assert.ok(plan.note.includes('Consensus note'));
  assert.ok(plan.note.includes('zone-alpha'));
});

test('unresolved', () => {
  const input = makeInput({ 'zone-alpha': ['alpha-hit'] });
  input.chunks = [
    { id: 'x', sourceId: 'source-x', conflictAnnotation: true, baseScore: 1.5 },
    { id: 'y', sourceId: 'source-y', conflictAnnotation: false, baseScore: 2.0 }
  ];
  const plan = evaluateConflictContext(input, { conflictBonus: 5, conflictPenalty: 5 });
  assert.equal(plan.status, 'unresolved');
  assert.deepEqual(plan.adjustedEvidence.map((item) => item.id), ['y', 'x']);
  assert.equal(plan.adjustedEvidence[0].adjustedScore, 2.0);
  assert.equal(plan.adjustedEvidence[1].adjustedScore, 1.5);
  assert.equal(plan.note, '');
});

test('matching', () => {
  assert.deepEqual(findMatchingZones('An ALPHA-HIT appears', { 'zone-alpha': ['alpha-hit'] }), ['zone-alpha']);
  assert.deepEqual(findMatchingZones('An unrelated query', { 'zone-alpha': ['alpha-hit'] }), []);
});

test('invalid-input', () => {
  assert.throws(() => findMatchingZones(123, {}), TypeError);
  assert.throws(() => findMatchingZones('alpha-hit', { 'zone-alpha': 'not-an-array' }), TypeError);
  assert.throws(() => evaluateConflictContext(null), TypeError);
  const badChunk = makeInput({ 'zone-alpha': ['alpha-hit'] });
  badChunk.chunks[0].baseScore = 'bad';
  assert.throws(() => evaluateConflictContext(badChunk, { conflictBonus: 1, conflictPenalty: 1 }), TypeError);
  assert.throws(() => evaluateConflictContext(makeInput({ 'zone-alpha': ['alpha-hit'] }), { conflictBonus: -1, conflictPenalty: 1 }), TypeError);
});

function collectPromptText(value) {
  const parts = [];
  const seen = new Set();
  function visit(node) {
    if (typeof node === 'string') {
      parts.push(node);
      return;
    }
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    for (const key of Object.keys(node)) visit(node[key]);
  }
  visit(value);
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert) {
  const service = (ctx.reflect && typeof ctx.reflect.get === 'function')
    ? ctx.reflect.get(SERVICE_NAME)
    : undefined;
  const mounted = service ?? ctx[SERVICE_NAME];
  assert.ok(mounted && typeof mounted.processQuery === 'function', 'owned context-memory service must be mounted');
  const tag = globalThis.crypto.randomUUID();
  const zone = `rt-zone-${tag}`;
  const phrase = `rt-hit-${tag}`;
  const sourceA = `rt-source-a-${tag}`;
  const sourceB = `rt-source-b-${tag}`;
  const lowId = `rt-low-${tag}`;
  const highId = `rt-high-${tag}`;
  const triggerPhrases = { [zone]: [phrase] };
  const conflictRegistry = {
    [sourceA]: { stance: 'rt-a', direction: 'rt-left' },
    [sourceB]: { stance: 'rt-b', direction: 'rt-right' }
  };
  const chunks = [
    { id: lowId, sourceId: sourceA, conflictAnnotation: true, baseScore: 1.5 },
    { id: highId, sourceId: sourceB, conflictAnnotation: false, baseScore: 2.0 }
  ];
  try {
    mounted.clear('default');
    const beforeText = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!beforeText.includes(zone), 'fresh default prompt should not contain the probe zone');
    const conflictPlan = mounted.processQuery({
      query: `${phrase} appears`,
      focusProfile: { probe: true },
      triggerPhrases,
      conflictRegistry,
      chunks
    });
    assert.equal(conflictPlan.status, 'conflict');
    assert.equal(conflictPlan.adjustedEvidence[0].id, lowId);
    const conflictText = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(conflictText.includes(zone), 'mounted systemPrompt should include the conflict declaration zone');
    assert.ok(conflictText.includes('dual-attribution'), 'conflict declaration should require dual-attribution');
    const noTriggerPlan = mounted.processQuery({
      query: 'unrelated probe text',
      triggerPhrases,
      conflictRegistry,
      chunks
    });
    assert.equal(noTriggerPlan.status, 'no-trigger');
    assert.equal(noTriggerPlan.adjustedEvidence[0].id, highId);
    const noTriggerText = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!noTriggerText.includes(zone), 'non-triggered query should not keep a conflict declaration in systemPrompt');
  } finally {
    mounted.clear('default');
  }
}