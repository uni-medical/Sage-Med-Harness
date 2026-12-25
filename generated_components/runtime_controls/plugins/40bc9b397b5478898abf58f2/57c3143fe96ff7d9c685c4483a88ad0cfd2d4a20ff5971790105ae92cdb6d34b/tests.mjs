// LOCKED: false
import { test } from 'node:test';
import strictAssert from 'node:assert/strict';
import { PREFIX, TOOL_NAME, buildContextText, addGuidelineRatings, processObservation, validateObservationInput, evaluateEvidence, shouldTriggerActiveVerification } from './index.mjs';
const assert = strictAssert;
test('positive', () => {
  const state = processObservation({
    pT: 0.62,
    uT: 0.8,
    epsilonU: 0.5,
    contextText: 'current software task context',
    finalAnswer: 'candidate-A',
    guidelines: [{ id: 'G1', ratings: [0.25, 0.5] }],
    beta: 0.5,
    aggregators: ['average', 'minimum']
  });
  assert.equal(state.triggered, true);
  assert.equal(state.status, 'expansionRequested');
  const activeText = buildContextText(state);
  assert.ok(activeText.includes('[' + PREFIX + ':expansionRequested]'));
  assert.ok(activeText.includes('G1'));
  const added = addGuidelineRatings(state, [{ id: 'G2', ratings: [0.75, 0.25] }]);
  assert.equal(added.accepted, true);
  const next = added.state;
  assert.equal(next.guidelines.length, 2);
  assert.equal(next.status, 'expanded');
  assert.equal(next.recalibrationPending, true);
  const ev = next['evidence'];
  const stats = ev['stepStatistics'];
  assert.equal(stats[0][0], 0.5);
  assert.equal(stats[0][1], 0.25);
  assert.equal(stats[1][0], 0.375);
  assert.equal(stats[1][1], 0.25);
  const sig = ev['S_T'];
  assert.ok(Math.abs(sig[0] - (-0.5108256238)) < 0.000000001);
  assert.ok(Math.abs(sig[1] - (-1.647918433)) < 0.000000001);
  const expandedText = buildContextText(next);
  assert.ok(expandedText.includes('[' + PREFIX + ':expanded]'));
  assert.ok(expandedText.includes('addedGuidelines=G2'));
  assert.ok(expandedText.includes('accumulatedEvidenceS_T='));
  assert.ok(!expandedText.includes('[' + PREFIX + ':expansionRequested]'));
});
test('negative', () => {
  const state = processObservation({
    pT: 0.62,
    uT: 0.5,
    epsilonU: 0.5,
    contextText: 'current software task context',
    finalAnswer: 'candidate-A',
    guidelines: [{ id: 'G1', ratings: [0.25, 0.5] }],
    beta: 0.5,
    aggregators: ['average', 'minimum']
  });
  assert.equal(state.triggered, false);
  assert.equal(state.status, 'baseline');
  assert.equal(state.guidelines.length, 1);
  assert.equal(buildContextText(state), '');
  const blocked = addGuidelineRatings(state, [{ id: 'G2', ratings: [0.75, 0.25] }]);
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.reason, 'notTriggered');
  assert.equal(state.guidelines.length, 1);
});
test('strict-boundary-and-validation', () => {
  assert.equal(shouldTriggerActiveVerification(0.5, 0.5), false);
  assert.equal(shouldTriggerActiveVerification(0.5000001, 0.5), true);
  let threw = false;
  try { shouldTriggerActiveVerification(-1, 0.5); } catch (error) { threw = true; }
  assert.ok(threw);
  const base = {
    pT: 0.6,
    uT: 0.8,
    epsilonU: 0.5,
    contextText: 'c',
    finalAnswer: 'a',
    guidelines: [{ id: 'g', ratings: [0.25, 0.5] }],
    beta: 0.5,
    aggregators: ['average']
  };
  const missing = validateObservationInput({ ...base, epsilonU: undefined });
  assert.equal(missing.ok, false);
  assert.ok(missing.missingConfig.includes('epsilonU'));
  assert.equal(missing.errors.length, 0);
  const bad = validateObservationInput({ ...base, pT: 1.2 });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length > 0);
  const noEvidenceConfig = validateObservationInput({ ...base, beta: undefined, aggregators: undefined });
  assert.equal(noEvidenceConfig.ok, true);
  assert.ok(noEvidenceConfig.missingConfig.includes('beta'));
  assert.ok(noEvidenceConfig.missingConfig.includes('aggregators'));
});
test('evidence-and-guideline-guards', () => {
  const evBad = evaluateEvidence([{ id: 'x', ratings: [1, 0.5] }], 0.5, ['average']);
  assert.equal(evBad.S_T, null);
  assert.equal(evBad.error, 'nonFiniteLogit');
  const evOk = evaluateEvidence([{ id: 'x', ratings: [0.25, 0.5] }], 0.5, ['average']);
  assert.ok(Array.isArray(evOk.S_T));
  assert.ok(Math.abs(evOk.S_T[0] - (-0.5493061443)) < 0.000000001);
  const state = processObservation({
    pT: 0.6,
    uT: 0.8,
    epsilonU: 0.5,
    contextText: 'c',
    finalAnswer: 'a',
    guidelines: [{ id: 'g', ratings: [0.25, 0.5] }],
    beta: 0.5,
    aggregators: ['average']
  });
  const dup = addGuidelineRatings(state, [{ id: 'g', ratings: [0.75, 0.25] }]);
  assert.equal(dup.accepted, false);
  assert.equal(dup.reason, 'duplicateGuidelineId');
});
export async function runtimeCheck(ctx, assert) {
  const call = async (input) => {
    const id = String(globalThis.crypto.randomUUID());
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: TOOL_NAME, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit, 'missing tool result');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const promptText = async () => JSON.stringify(await ctx.systemPrompt.assemble({}));
  try {
    await call({ operation: 'reset' });
    const baseline = await promptText();
    assert.ok(!baseline.includes('[' + PREFIX + ':'), 'baseline must not contain expansion context');
    const tag = String(globalThis.crypto.randomUUID());
    const initial = {
      pT: 0.62,
      uT: 0.8,
      epsilonU: 0.5,
      contextText: 'software-task-context-' + tag,
      finalAnswer: 'candidate-' + tag,
      guidelines: [{ id: 'g1-' + tag, ratings: [0.25, 0.5] }],
      beta: 0.5,
      aggregators: ['average', 'minimum']
    };
    const observed = await call({ operation: 'observe', ...initial });
    assert.equal(observed.accepted, true);
    assert.equal(observed.triggered, true);
    assert.equal(observed.status, 'expansionRequested');
    const activeText = await promptText();
    assert.ok(activeText.includes('[' + PREFIX + ':expansionRequested]'), 'prompt must contain active verification');
    assert.ok(activeText.includes('software-task-context-' + tag), 'context must be visible');
    assert.ok(activeText.includes('g1-' + tag), 'initial guideline must remain visible');
    const newId = 'g2-' + tag;
    const added = await call({ operation: 'addRatings', newGuidelines: [{ id: newId, ratings: [0.75, 0.25] }] });
    assert.equal(added.accepted, true);
    assert.equal(added.state.status, 'expanded');
    assert.equal(added.state.guidelines.length, 2);
    const ev = added.state['evidence'];
    assert.equal(ev.error, null);
    assert.ok(Math.abs(ev.S_T[0] - (-0.5108256238)) < 0.000000001, 'recomputed average evidence mismatch');
    const expandedText = await promptText();
    assert.ok(expandedText.includes('[' + PREFIX + ':expanded]'), 'prompt must show expanded evidence');
    assert.ok(expandedText.includes(newId), 'new guideline must be injected');
    assert.ok(expandedText.includes('accumulatedEvidenceS_T='), 'recomputed signal must be injected');
    assert.ok(!expandedText.includes('[' + PREFIX + ':expansionRequested]'), 'old request must not remain');
    const negative = await call({ operation: 'observe', ...initial, uT: 0.5, epsilonU: 0.5, contextText: 'negative-context-' + tag });
    assert.equal(negative.accepted, true);
    assert.equal(negative.triggered, false);
    assert.equal(negative.status, 'baseline');
    const baselineAfter = await promptText();
    assert.ok(!baselineAfter.includes('[' + PREFIX + ':'), 'untriggered verification must leave no expansion context');
    const blocked = await call({ operation: 'addRatings', newGuidelines: [{ id: 'g2-' + tag, ratings: [0.75, 0.25] }] });
    assert.equal(blocked.accepted, false);
    assert.equal(blocked.reason, 'notTriggered');
    const missing = await call({ operation: 'observe', ...initial, epsilonU: undefined });
    assert.equal(missing.accepted, false);
    assert.equal(missing.reason, 'missingConfig');
    assert.ok(missing.missingConfig.includes('epsilonU'), 'missing epsilonU must be reported');
  } finally {
    await call({ operation: 'reset' });
  }
}