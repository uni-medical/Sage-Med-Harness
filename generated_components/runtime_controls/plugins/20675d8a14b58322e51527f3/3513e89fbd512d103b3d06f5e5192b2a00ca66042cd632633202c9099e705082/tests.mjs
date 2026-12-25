// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig, selectEvidence, buildAnswerContext } from './index.mjs';

function makeFixture(tag) {
  return {
    candidates: [
      { id: tag + '-a', rank: 1, text: 'RAW_' + tag + '_A' },
      { id: tag + '-b', rank: 2, text: 'RAW_' + tag + '_B' },
      { id: tag + '-c', rank: 3, text: 'RAW_' + tag + '_C' },
      { id: tag + '-d', rank: 4, text: 'RAW_' + tag + '_D' },
    ],
    judgments: [
      { id: tag + '-b', relevant: true, score: 0.8, summary: 'SUM_' + tag + '_B' },
      { id: tag + '-a', relevant: true, score: 0.9, summary: 'SUM_' + tag + '_A' },
      { id: tag + '-c', relevant: false, score: 0.1, summary: 'SUM_' + tag + '_C' },
    ],
  };
}

test('positive', () => {
  const fixture = makeFixture('pos');
  const state = { candidates: fixture.candidates, judgments: fixture.judgments };
  const result = buildAnswerContext(state, { topK: 3 });
  assert.equal(result.mode, 'gated');
  assert.equal(result.selected.map((item) => item.id).join(','), 'pos-a,pos-b');
  assert.ok(result.answerInput.includes('SUM_pos_A'));
  assert.ok(result.answerInput.includes('SUM_pos_B'));
  assert.ok(result.answerInput.indexOf('SUM_pos_A') < result.answerInput.indexOf('SUM_pos_B'));
  assert.ok(!result.answerInput.includes('RAW_pos_A'));
  assert.ok(!result.answerInput.includes('RAW_pos_B'));
  assert.ok(!result.answerInput.includes('RAW_pos_C'));
  assert.ok(!result.answerInput.includes('SUM_pos_C'));
});

test('negative', () => {
  const fixture = makeFixture('neg');
  const state = { candidates: fixture.candidates, judgments: fixture.judgments };
  const result = buildAnswerContext(state, { topK: 3, active: false });
  assert.equal(result.mode, 'raw-passthrough');
  assert.equal(result.selected.length, 0);
  assert.ok(result.answerInput.includes('RAW_neg_A'));
  assert.ok(result.answerInput.includes('RAW_neg_B'));
  assert.ok(result.answerInput.includes('RAW_neg_C'));
  assert.ok(!result.answerInput.includes('RAW_neg_D'));
  assert.ok(!result.answerInput.includes('SUM_neg_A'));
  assert.ok(!result.answerInput.includes('SUM_neg_B'));
  assert.ok(!result.answerInput.includes('SUM_neg_C'));
});

test('gating applies relevance, score threshold, topK and summary checks', () => {
  const fixture = makeFixture('gate');
  const result = selectEvidence(fixture.candidates, fixture.judgments, { topK: 3, minRelevanceScore: 0.85 });
  assert.equal(result.selected.map((item) => item.id).join(','), 'gate-a');
  assert.equal(result.excluded.find((item) => item.id === 'gate-b')?.reason, 'below-relevance-threshold');
  assert.equal(result.excluded.find((item) => item.id === 'gate-c')?.reason, 'not-relevant');
  assert.equal(result.excluded.find((item) => item.id === 'gate-d')?.reason, 'outside-top-k');
  const missing = selectEvidence([{ id: 'empty', rank: 1, text: 'RAW_EMPTY' }], [{ id: 'empty', relevant: true, summary: '   ' }]);
  assert.equal(missing.selected.length, 0);
  assert.equal(missing.excluded[0].reason, 'missing-summary');
  const empty = selectEvidence([{ id: 'none', rank: 1, text: 'RAW_NONE' }], [{ id: 'none', relevant: false, summary: 'SUM_NONE' }]);
  assert.equal(empty.answerInput, '');
});

test('invalid input and config are rejected', () => {
  let threw = false;
  try {
    selectEvidence([{ id: 'dup', rank: 1, text: 'RAW_1' }, { id: 'dup', rank: 2, text: 'RAW_2' }], []);
  } catch (error) {
    threw = true;
  }
  assert.ok(threw);
  threw = false;
  try {
    selectEvidence([{ id: 'one', rank: 1, text: 'RAW_1' }], [], { topK: 0 });
  } catch (error) {
    threw = true;
  }
  assert.ok(threw);
  threw = false;
  try {
    buildAnswerContext({ candidates: 'not-an-array', judgments: [] });
  } catch (error) {
    threw = true;
  }
  assert.ok(threw);
});

test('normalizeConfig exposes configured defaults', () => {
  const defaults = normalizeConfig();
  assert.equal(defaults.active, true);
  assert.equal(defaults.topK, 30);
  assert.equal(defaults.minRelevanceScore, null);
  const custom = normalizeConfig({ active: false, topK: 7, minRelevanceScore: 0.5 });
  assert.equal(custom.active, false);
  assert.equal(custom.topK, 7);
  assert.equal(custom.minRelevanceScore, 0.5);
});

export async function runtimeCheck(ctx, assert) {
  const gate = ctx.reflect.get('rgeGate');
  assert.ok(gate && typeof gate.update === 'function', 'rgeGate service must be available');
  const tag = 'rt' + globalThis.crypto.randomUUID().split('-').join('').slice(0, 12);
  const sessionId = 'rge-runtime-session-' + tag;
  const rawA = 'RAW_' + tag + '_A';
  const rawB = 'RAW_' + tag + '_B';
  const ignoredRaw = 'RAW_' + tag + '_C';
  const summaryA = 'SUMMARY_' + tag + '_A';
  const summaryB = 'SUMMARY_' + tag + '_B';
  const ignoredSummary = 'SUMMARY_' + tag + '_C';
  const otherSummary = 'SUMMARY_' + tag + '_OTHER';
  const candidates = [
    { id: tag + '-a', rank: 1, text: rawA },
    { id: tag + '-b', rank: 2, text: rawB },
    { id: tag + '-c', rank: 3, text: ignoredRaw },
  ];
  const judgments = [
    { id: tag + '-a', relevant: true, score: 0.9, summary: summaryA },
    { id: tag + '-b', relevant: true, score: 0.8, summary: summaryB },
    { id: tag + '-c', relevant: false, score: 0.1, summary: ignoredSummary },
  ];
  try {
    gate.reset();
    gate.reset(sessionId);
    const update = gate.update({ candidates, judgments });
    assert.equal(update.mode, 'gated');
    assert.equal(update.selected.map((item) => item.id).join(','), tag + '-a,' + tag + '-b');
    assert.ok(update.answerInput.includes(summaryA));
    assert.ok(!update.answerInput.includes(rawA));
    const assembled = await ctx.systemPrompt.assemble({});
    const assembledText = JSON.stringify(assembled);
    assert.ok(assembledText.includes(summaryA), 'assembled prompt must include the gated summary');
    assert.ok(assembledText.includes(summaryB), 'assembled prompt must include the second ranked summary');
    assert.ok(!assembledText.includes(rawA), 'raw chunk must not enter the assembled prompt');
    assert.ok(!assembledText.includes(ignoredSummary), 'irrelevant summary must not enter the assembled prompt');
    const isolated = gate.update({
      sessionId,
      candidates: [{ id: tag + '-o', rank: 1, text: 'RAW_' + tag + '_O' }],
      judgments: [{ id: tag + '-o', relevant: true, summary: otherSummary }],
    });
    assert.ok(isolated.answerInput.includes(otherSummary));
    assert.ok(gate.getAnswerInput(sessionId).includes(otherSummary));
    const defaultAnswer = gate.getAnswerInput();
    assert.ok(defaultAnswer.includes(summaryA));
    assert.ok(!defaultAnswer.includes(otherSummary));
    const assembledAfter = await ctx.systemPrompt.assemble({});
    const afterText = JSON.stringify(assembledAfter);
    assert.ok(afterText.includes(summaryA));
    assert.ok(!afterText.includes(otherSummary), 'other session state must not leak into the default prompt');
  } finally {
    gate.reset();
    gate.reset(sessionId);
  }
}
