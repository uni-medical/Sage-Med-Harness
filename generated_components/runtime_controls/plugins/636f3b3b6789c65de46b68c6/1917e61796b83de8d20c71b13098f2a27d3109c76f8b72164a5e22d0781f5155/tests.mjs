// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as plugin from './index.mjs';

test('positive', () => {
  const state = plugin.createState('run-positive', 2);
  plugin.applyVerdicts(state, [
    { code: 'A01', rationale: 'first rationale A', conclusion: 'final A', accepted: true },
    { code: 'B02', rationale: 'first rationale B', conclusion: 'error B', accepted: false }
  ]);
  let summary = plugin.buildResult(state);
  assert.deepEqual(summary.finalCodeSet, ['A01']);
  assert.equal(summary.finalSi.A01, 'final A');
  assert.equal(summary.excluded.length, 1);
  assert.equal(summary.excluded[0].error, 'error B');
  assert.equal(summary.recycleRecord.length, 0);

  const round1Close = plugin.closeRound(state);
  assert.equal(round1Close.recycled, true);
  assert.deepEqual(round1Close.requests, [{ code: 'B02', description: 'error B' }]);
  summary = plugin.buildResult(state);
  assert.equal(summary.round, 2);
  assert.equal(summary.recycleRecord.length, 1);
  assert.deepEqual(summary.pendingRecycle.map(item => ({ code: item.code, description: item.description })), [{ code: 'B02', description: 'error B' }]);

  plugin.applyVerdicts(state, [
    { code: 'B02', rationale: 'regenerated rationale B', conclusion: 'final B2', accepted: true }
  ]);
  summary = plugin.buildResult(state);
  assert.deepEqual(summary.finalCodeSet, ['A01', 'B02']);
  assert.equal(summary.finalSi.B02, 'final B2');
  assert.equal(summary.finalSi.A01, 'final A');
  assert.equal(summary.finalExplanation, 'A01: final A\nB02: final B2');
  assert.equal(summary.excluded.length, 0);
  assert.equal(summary.recycleRecord[0].results[0].accepted, true);
  assert.equal(summary.recycleRecord[0].results[0].conclusion, 'final B2');

  const round2Close = plugin.closeRound(state);
  assert.equal(round2Close.recycled, false);
  assert.equal(round2Close.reason, 'max-rounds-reached');
  summary = plugin.buildResult(state);
  assert.equal(summary.closed, true);
  assert.equal(summary.recycleRecord.length, 1);
});

test('negative', () => {
  const state = plugin.createState('run-negative', 1);
  plugin.applyVerdicts(state, [
    { code: 'A01', rationale: 'first rationale A', conclusion: 'final A', accepted: true },
    { code: 'B02', rationale: 'first rationale B', conclusion: 'error B', accepted: false }
  ]);
  const closeResult = plugin.closeRound(state);
  assert.equal(closeResult.recycled, false);
  assert.equal(closeResult.reason, 'max-rounds-reached');
  assert.deepEqual(closeResult.requests, []);
  const summary = plugin.buildResult(state);
  assert.deepEqual(summary.finalCodeSet, ['A01']);
  assert.equal(summary.finalSi.A01, 'final A');
  assert.equal(summary.excluded.length, 1);
  assert.equal(summary.excluded[0].code, 'B02');
  assert.equal(summary.excluded[0].error, 'error B');
  assert.equal(summary.recycleRecord.length, 0);
  assert.equal(summary.pendingRecycle.length, 0);
  assert.equal(summary.closed, true);
});

test('round-limit-stops', () => {
  const state = plugin.createState('run-limit', 2);
  plugin.applyVerdicts(state, [
    { code: 'A01', rationale: 'x-a', conclusion: 'y-a', accepted: true },
    { code: 'B02', rationale: 'x-b1', conclusion: 'y-b1', accepted: false }
  ]);
  plugin.closeRound(state);
  plugin.applyVerdicts(state, [
    { code: 'B02', rationale: 'x-b2', conclusion: 'y-b2', accepted: false }
  ]);
  const closeResult = plugin.closeRound(state);
  assert.equal(closeResult.recycled, false);
  assert.equal(closeResult.reason, 'max-rounds-reached');
  const summary = plugin.buildResult(state);
  assert.deepEqual(summary.finalCodeSet, ['A01']);
  assert.equal(summary.excluded[0].error, 'y-b2');
  assert.equal(summary.recycleRecord.length, 1);
  assert.equal(summary.recycleRecord[0].results[0].accepted, false);
  assert.equal(summary.pendingRecycle[0].status, 'returned');
});

test('invalid-inputs-are-rejected', () => {
  assert.throws(() => plugin.createState('', 2));
  assert.throws(() => plugin.createState('x', 0));
  assert.throws(() => plugin.createState('x', 1.5));
  assert.throws(() => plugin.validateVerdict({ code: 'A', rationale: 'x', conclusion: 'y', accepted: 'yes' }));
  assert.throws(() => plugin.validateVerdict({ code: '', rationale: 'x', conclusion: 'y', accepted: true }));
  const state = plugin.createState('run-invalid', 2);
  assert.throws(() => plugin.applyVerdicts(state, [
    { code: 'A01', rationale: 'x', conclusion: 'y', accepted: true },
    { code: 'B02', rationale: '', conclusion: 'y', accepted: false }
  ]));
  assert.deepEqual(plugin.buildResult(state).finalCodeSet, []);
});

test('event-parsing', () => {
  const verdicts = [
    { code: 'A01', rationale: 'x', conclusion: 'y', accepted: true }
  ];
  const parsed = plugin.parseSessionEvent({
    type: plugin.VERDICT_EVENT_TYPE,
    data: { runId: 'run-event', runConfig: { rounds: 2 }, verdicts, closeRound: true }
  });
  assert.equal(parsed.kind, 'verdict');
  assert.equal(parsed.runId, 'run-event');
  assert.equal(parsed.rounds, 2);
  assert.deepEqual(parsed.verifications, verdicts);
  assert.equal(parsed.closeRound, true);
  assert.equal(plugin.parseSessionEvent({ type: 'turn/end', data: {} }), null);
});

export async function runtimeCheck(ctx, assert) {
  const runId = `rc-positive-${globalThis.crypto.randomUUID()}`;
  const stopRunId = `rc-stopped-${globalThis.crypto.randomUUID()}`;
  const call = async (input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: plugin.TOOL_NAME, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(result => result.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  try {
    let value = await call({ action: 'init', runId, runConfig: { rounds: 2 } });
    assert.equal(value.ok, true);
    assert.equal(value.maxRounds, 2);
    assert.deepEqual(value.finalCodeSet, []);

    value = await call({
      action: 'verdict',
      runId,
      verdicts: [
        { code: 'RC-A', rationale: 'x-a1', conclusion: 'y-a1', accepted: true },
        { code: 'RC-B', rationale: 'x-b1', conclusion: 'y-b1', accepted: false }
      ]
    });
    assert.deepEqual(value.finalCodeSet, ['RC-A']);
    assert.equal(value.finalSi['RC-A'], 'y-a1');
    assert.equal(value.excluded.length, 1);
    assert.equal(value.excluded[0].code, 'RC-B');
    assert.equal(value.excluded[0].error, 'y-b1');

    value = await call({ action: 'closeRound', runId });
    assert.equal(value.round, 2);
    assert.equal(value.closed, false);
    assert.equal(value.pendingRecycle.length, 1);
    assert.equal(value.pendingRecycle[0].code, 'RC-B');
    assert.equal(value.pendingRecycle[0].description, 'y-b1');
    assert.equal(value.recycleRecord.length, 1);
    assert.equal(value.recycleRecord[0].requests[0].code, 'RC-B');

    value = await call({
      action: 'verdict',
      runId,
      verdicts: [
        { code: 'RC-B', rationale: 'x-b2', conclusion: 'y-b2', accepted: true }
      ]
    });
    assert.deepEqual(value.finalCodeSet, ['RC-A', 'RC-B']);
    assert.equal(value.finalSi['RC-B'], 'y-b2');
    assert.equal(value.excluded.length, 0);
    assert.equal(value.recycleRecord[0].results[0].accepted, true);
    assert.equal(value.pendingRecycle[0].status, 'returned');

    value = await call({ action: 'closeRound', runId });
    assert.equal(value.closed, true);
    assert.equal(value.round, 2);
    assert.equal(value.recycleRecord.length, 1);

    value = await call({ action: 'init', runId: stopRunId, runConfig: { rounds: 1 } });
    value = await call({
      action: 'verdict',
      runId: stopRunId,
      verdicts: [
        { code: 'RC-A', rationale: 'x-a1', conclusion: 'y-a1', accepted: true },
        { code: 'RC-B', rationale: 'x-b1', conclusion: 'y-b1', accepted: false }
      ]
    });
    value = await call({ action: 'closeRound', runId: stopRunId });
    assert.equal(value.closed, true);
    assert.equal(value.recycleRecord.length, 0);
    assert.equal(value.pendingRecycle.length, 0);
    assert.deepEqual(value.finalCodeSet, ['RC-A']);
    assert.equal(value.finalSi['RC-A'], 'y-a1');
    assert.equal(value.excluded.length, 1);
    assert.equal(value.excluded[0].code, 'RC-B');
  } finally {
    try {
      await call({ action: 'clear', runId });
    } catch (error) {
    }
    try {
      await call({ action: 'clear', runId: stopRunId });
    } catch (error) {
    }
  }
}
