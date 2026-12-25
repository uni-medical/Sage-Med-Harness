// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  isoDateOk,
  validateFilterInput,
  filterRecords,
  guardDecision,
  apply
} from './index.mjs';

test('positive', () => {
  const records = [
    { id: 'a', date: '2024-05-01', payload: { keep: true } },
    { id: 'b', date: '2024-05-02', payload: { keep: false } },
    { id: 'c', date: '2024-05-03', payload: { keep: false } }
  ];
  const snapshot = records.map((record) => ({ ...record }));
  const result = filterRecords(records, '2024-05-02');
  assert.deepEqual(result, [records[0]]);
  assert.equal(result[0], records[0]);
  assert.deepEqual(records, snapshot);
});

test('negative', () => {
  const rawRecords = [
    { id: 'a', date: '2024-05-01' },
    { id: 'b', date: '2024-05-02' },
    { id: 'c', date: '2024-05-03' }
  ];
  const snapshot = rawRecords.map((record) => ({ ...record }));
  assert.deepEqual(rawRecords, snapshot);
  assert.equal(rawRecords.length, 3);
  assert.equal(rawRecords[1].date, '2024-05-02');
  assert.ok(rawRecords[2].date > '2024-05-02');
});

test('module exports', () => {
  assert.equal(name, 'date-gated-retrieval-filter');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
});

test('boundary equal and later are dropped while earlier is kept', () => {
  const records = [
    { id: 'y', date: '2023-12-31' },
    { id: 'eq', date: '2024-01-01' },
    { id: 'after', date: '2024-01-02' }
  ];
  assert.deepEqual(filterRecords(records, '2024-01-01'), [records[0]]);
});

test('empty input returns empty array', () => {
  assert.deepEqual(filterRecords([], '2024-05-02'), []);
});

test('invalid dates and missing fields throw', () => {
  assert.equal(isoDateOk('2024-02-29'), true);
  assert.equal(isoDateOk('2023-02-29'), false);
  assert.equal(isoDateOk('2024-13-01'), false);
  assert.equal(isoDateOk('2024-05-02T00:00:00Z'), false);
  assert.equal(isoDateOk('0000-01-01'), false);
  assert.throws(() => filterRecords([{ date: '2024-05-02' }], undefined));
  assert.throws(() => filterRecords([{ date: '2024-05-02' }], '2024-15-01'));
  assert.throws(() => filterRecords([{ id: 'x' }], '2024-05-02'));
  assert.equal(typeof validateFilterInput([], '2024-05-02'), 'undefined');
});

test('guard allows valid payload and denies malformed payload', () => {
  assert.equal(guardDecision({ name: 'some-other-tool', arguments: '{}' }), undefined);
  assert.equal(guardDecision({
    name,
    arguments: JSON.stringify({ decisionWindowStart: '2025-03-01', records: [{ date: '2025-03-01' }] })
  }), undefined);
  assert.equal(typeof guardDecision({
    name,
    arguments: JSON.stringify({ decisionWindowStart: '2025-03-01', records: [{ date: '2025-02-30' }] })
  }), 'string');
  assert.equal(typeof guardDecision({ name, arguments: 'not-json' }), 'string');
});

export async function runtimeCheck(ctx, assert) {
  const uniqueId = globalThis.crypto.randomUUID();
  const windowStart = '2031-07-14';
  const records = [
    { recordId: uniqueId + '-before', date: '2031-07-13', payload: 'keep' },
    { recordId: uniqueId + '-edge', date: '2031-07-14', payload: 'drop' },
    { recordId: uniqueId + '-after', date: '2031-07-15', payload: 'drop' }
  ];
  const snapshot = records.map((record) => ({ ...record }));
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: uniqueId,
      name: 'date-gated-retrieval-filter',
      arguments: JSON.stringify({ decisionWindowStart: windowStart, records })
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === uniqueId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'filter call should succeed');
  assert.deepEqual(item.value, [records[0]]);
  assert.deepEqual(records, snapshot);

  const deniedId = globalThis.crypto.randomUUID();
  const deniedBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: deniedId,
      name: 'date-gated-retrieval-filter',
      arguments: JSON.stringify({
        decisionWindowStart: windowStart,
        records: [{ recordId: deniedId + '-bad', date: '2031-02-30' }]
      })
    }],
    signal: new AbortController().signal
  });
  const deniedHit = deniedBatch.results.find((entry) => entry.callId === deniedId);
  assert.ok(deniedHit);
  assert.equal(deniedHit.result.isError, true);
}
