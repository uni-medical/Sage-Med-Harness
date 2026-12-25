// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SIX_CATEGORIES,
  INGEST_TOOL,
  RESET_TOOL,
  createResidualState,
  normalizeSummary,
  ingestsRoundSummary,
  nextRoundOf,
  visibleSummaryEntries,
  formatWindowSection
} from './index.mjs';

const CATEGORIES = ['Consistency', 'Conflict', 'Independence', 'Integration', 'Tools Usage', 'Long-Term Memory'];

function makeSummary(marker) {
  const summary = {};
  for (let index = 0; index < CATEGORIES.length; index += 1) {
    summary[CATEGORIES[index]] = marker + ':' + CATEGORIES[index];
  }
  return summary;
}

test('positive', () => {
  let state = createResidualState();
  state = ingestsRoundSummary(state, 1, makeSummary('POS_R1'));
  assert.equal(nextRoundOf(state), 2);
  const viewAtRound2 = visibleSummaryEntries(state, 2);
  assert.equal(viewAtRound2.length, 1);
  assert.equal(viewAtRound2[0].round, 1);
  const textAtRound2 = formatWindowSection(state);
  assert.ok(textAtRound2.includes('POS_R1'));
  assert.ok(!textAtRound2.includes('POS_R2'));

  state = ingestsRoundSummary(state, 2, makeSummary('POS_R2'));
  assert.equal(nextRoundOf(state), 3);
  const viewAtRound3 = visibleSummaryEntries(state, 3);
  assert.equal(viewAtRound3.length, 2);
  assert.deepEqual(viewAtRound3.map(entry => entry.round), [1, 2]);
  const textAtRound3 = formatWindowSection(state);
  assert.ok(textAtRound3.includes('POS_R1'));
  assert.ok(textAtRound3.includes('POS_R2'));

  state = ingestsRoundSummary(state, 3, makeSummary('POS_R3'));
  assert.equal(state.queue.length, 2);
  assert.deepEqual(state.queue.map(entry => entry.round), [2, 3]);
  assert.deepEqual(Object.keys(state.queue[1].summary), CATEGORIES);
  const textAtRound4 = formatWindowSection(state);
  assert.ok(!textAtRound4.includes('POS_R1'));
  assert.ok(textAtRound4.includes('POS_R2'));
  assert.ok(textAtRound4.includes('POS_R3'));
  assert.ok(textAtRound4.includes('visible summaries: 2'));
});

test('negative', () => {
  const rawHistory = [makeSummary('NEG_R1'), makeSummary('NEG_R2'), makeSummary('NEG_R3')];
  const snapshot = JSON.stringify(rawHistory);
  const state = createResidualState();
  assert.equal(formatWindowSection(state), '');
  assert.deepEqual(visibleSummaryEntries(state, 4), []);
  assert.ok(snapshot.includes('NEG_R1'));
  assert.ok(snapshot.includes('NEG_R2'));
  assert.ok(snapshot.includes('NEG_R3'));
  assert.equal(JSON.stringify(rawHistory), snapshot);
  assert.equal(rawHistory.length, 3);
});

test('window boundary and state immutability', () => {
  const base = createResidualState();
  const next = ingestsRoundSummary(base, 1, makeSummary('BND_R1'));
  assert.equal(base.queue.length, 0);
  assert.deepEqual(visibleSummaryEntries(next, 1), []);
  assert.deepEqual(visibleSummaryEntries(next, 2).map(entry => entry.round), [1]);
  assert.deepEqual(visibleSummaryEntries(next, 3).map(entry => entry.round), [1]);
  const full = { queue: [
    { round: 1, summary: makeSummary('BND_R1') },
    { round: 2, summary: makeSummary('BND_R2') },
    { round: 3, summary: makeSummary('BND_R3') },
    { round: 4, summary: makeSummary('BND_R4') }
  ] };
  assert.deepEqual(visibleSummaryEntries(full, 2).map(entry => entry.round), [1]);
  assert.deepEqual(visibleSummaryEntries(full, 3).map(entry => entry.round), [1, 2]);
  assert.deepEqual(visibleSummaryEntries(full, 5).map(entry => entry.round), [3, 4]);
});

test('summary validation and JSON string input', () => {
  const parsed = normalizeSummary(JSON.stringify(makeSummary('STR_R1')));
  assert.deepEqual(Object.keys(parsed), CATEGORIES);
  assert.ok(JSON.stringify(parsed).includes('STR_R1'));
  const withEmpty = makeSummary('EMPTY_R1');
  withEmpty.Conflict = '';
  assert.equal(normalizeSummary(withEmpty).Conflict, '');
  const missing = makeSummary('MISS_R1');
  delete missing.Conflict;
  assert.throws(() => normalizeSummary(missing), /missing category: Conflict/);
  assert.throws(() => normalizeSummary([]), /summary must be an object/);
  assert.throws(() => normalizeSummary('not-json'), /summary must be a JSON object string/);
});

test('one summary per round and last two only', () => {
  let state = ingestsRoundSummary(createResidualState(), 1, makeSummary('DED_R1'));
  state = ingestsRoundSummary(state, 2, makeSummary('DED_R2A'));
  state = ingestsRoundSummary(state, 2, makeSummary('DED_R2B'));
  assert.deepEqual(state.queue.map(entry => entry.round), [1, 2]);
  assert.ok(JSON.stringify(state.queue[1].summary).includes('DED_R2B'));
  assert.ok(!JSON.stringify(state.queue[1].summary).includes('DED_R2A'));
  state = ingestsRoundSummary(state, 3, makeSummary('DED_R3'));
  assert.deepEqual(state.queue.map(entry => entry.round), [2, 3]);
  assert.throws(() => ingestsRoundSummary(state, 0, makeSummary('DED_BAD')), /round must be a positive integer/);
});

async function executeToool(ctx, assert, toool, input) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toool, arguments: JSON.stringify(input) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(result => result.callId === callId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const marker1 = 'RCWC_' + unique + '_R1';
  const marker2 = 'RCWC_' + unique + '_R2';
  const marker3 = 'RCWC_' + unique + '_R3';
  await executeToool(ctx, assert, RESET_TOOL, {});
  try {
    const before = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(!before.includes('Residual Context window for specialist round'));
    assert.ok(!before.includes(marker1));

    const first = await executeToool(ctx, assert, INGEST_TOOL, { round: 1, summary: makeSummary(marker1) });
    assert.deepEqual(first.storedRounds, [1]);
    assert.equal(first.nextRound, 2);
    assert.deepEqual(first.visibleRounds, [1]);
    const atRound2 = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(atRound2.includes('specialist round 2'));
    assert.ok(atRound2.includes('visible summaries: 1'));
    assert.ok(atRound2.includes(marker1));

    const second = await executeToool(ctx, assert, INGEST_TOOL, { round: 2, summary: makeSummary(marker2) });
    assert.deepEqual(second.storedRounds, [1, 2]);
    assert.equal(second.nextRound, 3);
    assert.deepEqual(second.visibleRounds, [1, 2]);
    const atRound3 = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(atRound3.includes('specialist round 3'));
    assert.ok(atRound3.includes('visible summaries: 2'));
    assert.ok(atRound3.includes(marker1));
    assert.ok(atRound3.includes(marker2));

    const third = await executeToool(ctx, assert, INGEST_TOOL, { round: 3, summary: makeSummary(marker3) });
    assert.deepEqual(third.storedRounds, [2, 3]);
    assert.equal(third.nextRound, 4);
    assert.deepEqual(third.visibleRounds, [2, 3]);
    const atRound4 = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(atRound4.includes('specialist round 4'));
    assert.ok(atRound4.includes('visible summaries: 2'));
    assert.ok(!atRound4.includes(marker1));
    assert.ok(atRound4.includes(marker2));
    assert.ok(atRound4.includes(marker3));
  } finally {
    try {
      await executeToool(ctx, assert, RESET_TOOL, {});
    } catch (error) {
      return;
    }
  }
}
