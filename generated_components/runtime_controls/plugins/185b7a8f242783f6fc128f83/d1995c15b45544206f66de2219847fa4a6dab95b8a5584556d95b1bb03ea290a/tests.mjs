// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, apply, evaluateBatchStart } from './index.mjs';

const PREV = { runTag: 'prev-v1', synthetic: true };

test('positive', () => {
  const initial = { watermark: null, previousResult: null };
  const records = [
    { recordId: 'syn-1001', position: 100 },
    { recordId: 'syn-1002', position: 101 }
  ];

  const first = evaluateBatchStart(initial, { records, previousResult: PREV }, true);
  assert.equal(first.state.watermark, 101);
  assert.equal(first.state.previousResult, PREV);
  assert.equal(first.result.runBatch, true);
  assert.equal(first.result.skipped, false);
  assert.equal(first.result.reusedPreviousResult, false);
  assert.equal(first.result.includedCount, 2);
  assert.equal(first.result.includedRecordIds.length, 2);
  assert.equal(first.result.includedRecordIds[0], 'syn-1001');
  assert.equal(first.result.includedRecordIds[1], 'syn-1002');
  assert.equal(first.result.watermark, 101);
  assert.equal(first.result.message, '2 new patients were included in this screening run.');

  const replay = evaluateBatchStart(first.state, { records }, true);
  assert.equal(replay.result.runBatch, false);
  assert.equal(replay.result.skipped, true);
  assert.equal(replay.result.reusedPreviousResult, true);
  assert.equal(replay.result.includedCount, 0);
  assert.equal(replay.result.includedRecordIds.length, 0);
  assert.equal(replay.result.watermark, 101);
  assert.equal(replay.result.reusedResult, PREV);
  assert.equal(replay.state.watermark, 101);
  assert.equal(replay.result.message, 'No new laboratory data were detected; previous screening results were reused.');

  const third = evaluateBatchStart(replay.state, {
    records: [...records, { recordId: 'syn-1003', position: 102 }]
  }, true);
  assert.equal(third.result.runBatch, true);
  assert.equal(third.result.includedCount, 1);
  assert.equal(third.result.includedRecordIds[0], 'syn-1003');
  assert.equal(third.state.watermark, 102);
});

test('negative', () => {
  const state = { watermark: 101, previousResult: PREV };
  const records = [
    { recordId: 'syn-old-1', position: 50 },
    { recordId: 'syn-old-2', position: 101 }
  ];

  const off = evaluateBatchStart(state, { records }, false);
  assert.equal(off.result.decision, 'run-all');
  assert.equal(off.result.runBatch, true);
  assert.equal(off.result.skipped, false);
  assert.equal(off.result.reusedPreviousResult, false);
  assert.equal(off.result.includedCount, null);
  assert.equal(off.result.watermark, 101);
  assert.equal(off.state.watermark, 101);
  assert.equal(off.result.reusedResult, null);

  const on = evaluateBatchStart(state, { records }, true);
  assert.equal(on.result.runBatch, false);
  assert.equal(on.result.skipped, true);
  assert.equal(on.result.reusedResult, PREV);
});

test('watermark boundary and validation', () => {
  const state = { watermark: 5, previousResult: null };
  const result = evaluateBatchStart(state, { records: [
    { recordId: 'r-7', position: 7 },
    { recordId: 'r-5', position: 5 },
    { recordId: 'r-6', position: 6 },
    { recordId: 'r-4', position: 4 }
  ] }, true);
  assert.equal(result.result.includedCount, 2);
  assert.equal(result.result.includedRecordIds[0], 'r-6');
  assert.equal(result.result.includedRecordIds[1], 'r-7');
  assert.equal(result.state.watermark, 7);

  const initial = evaluateBatchStart(null, { records: [
    { recordId: 'r-0', position: 0 },
    { recordId: 'r-2', position: 2 }
  ] }, true);
  assert.equal(initial.result.includedCount, 2);
  assert.equal(initial.state.watermark, 2);

  const empty = evaluateBatchStart(initial.state, { records: [] }, true);
  assert.equal(empty.result.skipped, true);
  assert.equal(empty.result.runBatch, false);

  assert.throws(() => evaluateBatchStart({ watermark: -1, previousResult: null }, { records: [] }, true), Error);
  assert.throws(() => evaluateBatchStart({ watermark: 1.5, previousResult: null }, { records: [] }, true), Error);
  assert.throws(() => evaluateBatchStart(state, { records: 'bad' }, true), Error);
  assert.throws(() => evaluateBatchStart(state, { records: [{ recordId: 'x', position: -1 }] }, true), Error);
  assert.throws(() => evaluateBatchStart(state, { records: [{ recordId: 'x', position: 1.5 }] }, true), Error);
  assert.throws(() => evaluateBatchStart(state, { records: [{ recordId: 'x', position: 1 }, { recordId: 'x', position: 2 }] }, true), Error);
  assert.throws(() => evaluateBatchStart(state, null, true), Error);
  assert.throws(() => evaluateBatchStart(state, { records: [], previousResult: [] }, true), Error);
  assert.throws(() => evaluateBatchStart(state, { records: [] }, 'yes'), Error);

  assert.equal(name, 'high-watermark-batch-skip');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('tools'));
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const cohartId = `probe-${uid}`;

  const callTool = async (input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result was not returned');
    assert.equal(hit.result.isError, false, hit.result.error?.message);
    return hit.result.value;
  };

  const previous = { syntheticTag: `prev-${uid}` };
  const records = [
    { recordId: `rec-${uid}-1`, position: 10 },
    { recordId: `rec-${uid}-2`, position: 11 }
  ];

  const first = await callTool({ cohartId, records, previousResult: previous });
  assert.equal(first.runBatch, true);
  assert.equal(first.includedCount, 2);
  assert.equal(first.includedRecordIds.length, 2);
  assert.equal(first.watermark, 11);

  const replay = await callTool({ cohartId, records });
  assert.equal(replay.runBatch, false);
  assert.equal(replay.skipped, true);
  assert.equal(replay.reusedPreviousResult, true);
  assert.equal(replay.includedCount, 0);
  assert.equal(replay.watermark, 11);
  assert.equal(replay.reusedResult.syntheticTag, previous.syntheticTag);
  assert.equal(replay.message, 'No new laboratory data were detected; previous screening results were reused.');

  const third = await callTool({
    cohartId,
    records: [...records, { recordId: `rec-${uid}-3`, position: 12 }]
  });
  assert.equal(third.runBatch, true);
  assert.equal(third.includedCount, 1);
  assert.equal(third.includedRecordIds[0], `rec-${uid}-3`);
  assert.equal(third.watermark, 12);
}
