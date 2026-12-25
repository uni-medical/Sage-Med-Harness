// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeQueueItems, createQueueState, reduceOutcome } from './index.mjs';

test('positive', () => {
  const items = normalizeQueueItems([
    { id: 'exam-1', tool: 'hostA', arguments: { n: 1 } },
    { id: 'exam-2', tool: 'hostB' },
    { id: 'exam-3', tool: 'hostC' }
  ]);
  const queued = createQueueState({ queueId: 'q-positive', sessionKey: 'session-positive', items });
  const afterFail = reduceOutcome(queued, 'exam-1', { ok: false, code: 'MISSING_REPORT', message: 'report not found' });
  assert.equal(afterFail.status, 'running');
  assert.equal(afterFail.index, 1);
  assert.equal(afterFail.currentId, 'exam-2');
  assert.equal(afterFail.failureRecords.length, 1);
  assert.equal(afterFail.failureRecords[0].queueId, 'q-positive');
  assert.equal(afterFail.failureRecords[0].itemId, 'exam-1');
  assert.equal(afterFail.failureRecords[0].tool, 'hostA');
  assert.equal(afterFail.failureRecords[0].position, 0);
  assert.equal(afterFail.failureRecords[0].code, 'MISSING_REPORT');
  assert.equal(afterFail.failureRecords[0].message, 'report not found');
  assert.equal(afterFail.failureRecords[0].remainingItemIds.length, 2);
  assert.equal(afterFail.failureRecords[0].remainingItemIds[0], 'exam-2');
  assert.equal(afterFail.failureRecords[0].remainingItemIds[1], 'exam-3');
  assert.equal(afterFail.processed.length, 1);
  assert.equal(afterFail.processed[0].itemId, 'exam-1');
  assert.equal(afterFail.processed[0].ok, false);
  const afterSecond = reduceOutcome(afterFail, 'exam-2', { ok: true, value: 'second-ok' });
  assert.equal(afterSecond.currentId, 'exam-3');
  assert.equal(afterSecond.status, 'running');
  assert.equal(afterSecond.processed.length, 2);
  assert.equal(afterSecond.processed[1].itemId, 'exam-2');
  assert.equal(afterSecond.processed[1].ok, true);
  assert.equal(afterSecond.processed[1].value, 'second-ok');
  const completed = reduceOutcome(afterSecond, 'exam-3', { ok: true, value: 'third-ok' });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.currentId, null);
  assert.equal(completed.processed.length, 3);
  assert.equal(completed.processed[2].itemId, 'exam-3');
  assert.equal(completed.processed[2].value, 'third-ok');
  assert.equal(completed.failureRecords.length, 1);
  assert.equal(queued.failureRecords.length, 0);
  assert.equal(queued.processed.length, 0);
  assert.equal(queued.currentId, 'exam-1');
});

test('negative', () => {
  const items = normalizeQueueItems([
    { id: 'exam-1', tool: 'hostA' },
    { id: 'exam-2', tool: 'hostB' }
  ]);
  const queued = createQueueState({ queueId: 'q-negative', sessionKey: 'session-negative', items });
  const afterFirst = reduceOutcome(queued, 'exam-1', { ok: true, value: 'first-ok' });
  const late = reduceOutcome(afterFirst, 'exam-1', { ok: false, code: 'MISSING_REPORT', message: 'late duplicate failure' });
  assert.ok(late === afterFirst);
  assert.equal(late.currentId, 'exam-2');
  assert.equal(late.status, 'running');
  assert.equal(late.failureRecords.length, 0);
  assert.equal(late.processed.length, 1);
  assert.equal(late.processed[0].itemId, 'exam-1');
  assert.equal(late.processed[0].ok, true);
});

test('last-item-failure', () => {
  const items = normalizeQueueItems([{ id: 'only', tool: 'hostA' }]);
  const queued = createQueueState({ queueId: 'q-last', sessionKey: 'session-last', items });
  const finished = reduceOutcome(queued, 'only', { ok: false });
  assert.equal(finished.status, 'completed');
  assert.equal(finished.currentId, null);
  assert.equal(finished.processed.length, 1);
  assert.equal(finished.processed[0].ok, false);
  assert.equal(finished.processed[0].code, 'ITEM_FAILED');
  assert.equal(finished.failureRecords.length, 1);
  assert.equal(finished.failureRecords[0].code, 'ITEM_FAILED');
  assert.equal(finished.failureRecords[0].message, 'Item processing failed');
  assert.equal(finished.failureRecords[0].remainingItemIds.length, 0);
});

test('invalid-queue-items-are-rejected', () => {
  assert.throws(() => normalizeQueueItems([]));
  assert.throws(() => normalizeQueueItems([{ id: 'a', tool: 'x' }, { id: 'a', tool: 'y' }]));
  assert.throws(() => normalizeQueueItems([{ id: 'a', tool: 'failureNonblockingQueue' }]));
  assert.throws(() => normalizeQueueItems([{ id: 'a', tool: 'x', arguments: [] }]));
});

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const queueId = 'fnb-check-' + uid;
  const signal = new AbortController().signal;
  const runQueueTool = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: 'failureNonblockingQueue',
          arguments: JSON.stringify(args)
        }
      ],
      signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const start = await runQueueTool({
    action: 'enqueue',
    queueId,
    items: [
      { id: 'item-a', tool: 'failureNonblockingWork', arguments: { value: 'external-failure-' + uid } },
      { id: 'item-b', tool: 'failureNonblockingWork', arguments: { value: 'after-failure-' + uid } }
    ]
  });
  assert.equal(start.accepted, true);
  assert.equal(start.queueId, queueId);
  assert.equal(start.state.currentId, 'item-a');
  assert.equal(start.state.processed.length, 0);

  const reported = await runQueueTool({
    action: 'report',
    queueId,
    itemId: 'item-a',
    code: 'MISSING_REPORT',
    message: 'synthetic item failure'
  });
  assert.equal(reported.accepted, true);
  const state = reported.state;
  assert.equal(state.status, 'completed');
  assert.equal(state.currentId, null);
  assert.equal(state.failureRecords.length, 1);
  assert.equal(state.failureRecords[0].queueId, queueId);
  assert.equal(state.failureRecords[0].itemId, 'item-a');
  assert.equal(state.failureRecords[0].tool, 'failureNonblockingWork');
  assert.equal(state.failureRecords[0].position, 0);
  assert.equal(state.failureRecords[0].code, 'MISSING_REPORT');
  assert.equal(state.failureRecords[0].message, 'synthetic item failure');
  assert.equal(state.failureRecords[0].remainingItemIds.length, 1);
  assert.equal(state.failureRecords[0].remainingItemIds[0], 'item-b');
  assert.equal(state.processed.length, 2);
  assert.equal(state.processed[0].itemId, 'item-a');
  assert.equal(state.processed[0].ok, false);
  assert.equal(state.processed[1].itemId, 'item-b');
  assert.equal(state.processed[1].ok, true);
  assert.equal(state.processed[1].value.done, true);
  assert.equal(state.processed[1].value.value, 'after-failure-' + uid);

  const inspected = await runQueueTool({ action: 'inspect', queueId });
  assert.equal(inspected.found, true);
  assert.equal(inspected.state.processed.length, 2);

  const duplicate = await runQueueTool({
    action: 'report',
    queueId,
    itemId: 'item-a',
    code: 'DUP_EVENT',
    message: 'late duplicate event'
  });
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, 'queue-not-running');
  const afterDuplicate = await runQueueTool({ action: 'inspect', queueId });
  assert.equal(afterDuplicate.state.processed.length, 2);
  assert.equal(afterDuplicate.state.failureRecords.length, 1);
}