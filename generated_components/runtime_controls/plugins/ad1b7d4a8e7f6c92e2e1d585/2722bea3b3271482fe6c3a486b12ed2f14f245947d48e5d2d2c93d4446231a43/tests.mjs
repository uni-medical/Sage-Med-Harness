// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkBaseVersion,
  applyWriteTransition,
  writeToolName,
  readToolName,
  checkToolName
} from './index.mjs';

test('positive', () => {
  const fresh = { version: 0, state: null };
  const first = applyWriteTransition(fresh, { baseVersion: 0, state: { step: 'one' } });
  assert.deepEqual(first, { version: 1, state: { step: 'one' } });
  assert.deepEqual(fresh, { version: 0, state: null });

  const olderWrite = { baseVersion: 0, state: { step: 'older' } };
  const olderGate = checkBaseVersion(first.version, olderWrite.baseVersion);
  assert.equal(olderGate.decision, 'reject');
  assert.equal(olderGate.code, 'older-base-version');
  const afterRejectedAttempt = olderGate.decision === 'accept'
    ? applyWriteTransition(first, olderWrite)
    : first;
  assert.deepEqual(afterRejectedAttempt, { version: 1, state: { step: 'one' } });

  const currentWrite = { baseVersion: 1, state: { step: 'two' } };
  const currentGate = checkBaseVersion(first.version, currentWrite.baseVersion);
  assert.equal(currentGate.decision, 'accept');
  const afterAcceptedAttempt = currentGate.decision === 'accept'
    ? applyWriteTransition(first, currentWrite)
    : first;
  assert.deepEqual(afterAcceptedAttempt, { version: 2, state: { step: 'two' } });
});

test('negative', () => {
  const fresh = { version: 0, state: null };
  const newer = applyWriteTransition(fresh, { baseVersion: 0, state: { step: 'newer' } });
  assert.deepEqual(newer, { version: 1, state: { step: 'newer' } });

  const olderWrite = { baseVersion: 0, state: { step: 'older' } };
  const overwritten = applyWriteTransition(newer, olderWrite);
  assert.deepEqual(overwritten, { version: 1, state: { step: 'older' } });
  assert.equal(overwritten.version, newer.version);
  assert.equal(overwritten.state.step, 'older');
});

test('version validation and boundaries', () => {
  assert.equal(checkBaseVersion(3, 3).decision, 'accept');
  const olderGate = checkBaseVersion(3, 2);
  assert.equal(olderGate.decision, 'reject');
  assert.equal(olderGate.code, 'older-base-version');
  const newerGate = checkBaseVersion(3, 4);
  assert.equal(newerGate.decision, 'reject');
  assert.equal(newerGate.code, 'newer-base-version');
  const invalidPairs = [
    [-1, 0],
    [0, -1],
    [1.5, 1],
    [1, 1.5],
    [null, 0],
    [0, null],
    ['1', 1],
    [1, '1'],
    [NaN, 0]
  ];
  for (const pair of invalidPairs) {
    const gate = checkBaseVersion(pair[0], pair[1]);
    assert.equal(gate.decision, 'reject');
    assert.equal(gate.code, 'invalid-version');
  }
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.tools, 'tools service must be available');
  const runId = globalThis.crypto.randomUUID();
  const invoke = async (toolName, args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, `missing result for ${toolName}`);
    return hit.result;
  };

  const before = await invoke(readToolName, {});
  assert.equal(before.isError, false, before.error?.message);
  const baseVersion = before.value.version;
  assert.ok(Number.isInteger(baseVersion) && baseVersion >= 0, 'current version must be a non-negative integer');

  const newerMarker = `newer-${runId}`;
  const accepted = await invoke(writeToolName, {
    baseVersion,
    state: { marker: newerMarker, phase: 'newer' }
  });
  assert.equal(accepted.isError, false, accepted.error?.message);
  assert.equal(accepted.value.accepted, true);
  assert.equal(accepted.value.decision, 'accept');
  assert.equal(accepted.value.version, baseVersion + 1);
  assert.equal(accepted.value.state.marker, newerMarker);

  const checkOlder = await invoke(checkToolName, {
    baseVersion,
    state: { marker: `older-check-${runId}`, phase: 'older' }
  });
  assert.equal(checkOlder.isError, false, checkOlder.error?.message);
  assert.equal(checkOlder.value.decision, 'reject');
  assert.equal(checkOlder.value.code, 'older-base-version');

  const olderResult = await invoke(writeToolName, {
    baseVersion,
    state: { marker: `older-${runId}`, phase: 'older' }
  });
  const rejected = olderResult.isError === true || olderResult.value?.decision === 'reject';
  assert.ok(rejected, 'older base version must be rejected');

  const after = await invoke(readToolName, {});
  assert.equal(after.isError, false, after.error?.message);
  assert.equal(after.value.version, baseVersion + 1);
  assert.equal(after.value.state.marker, newerMarker);
  assert.equal(after.value.state.phase, 'newer');

  const checkCurrent = await invoke(checkToolName, {
    baseVersion: baseVersion + 1,
    state: { marker: `next-check-${runId}`, phase: 'next' }
  });
  assert.equal(checkCurrent.isError, false, checkCurrent.error?.message);
  assert.equal(checkCurrent.value.decision, 'accept');
  assert.equal(checkCurrent.value.version, baseVersion + 2);

  const nextMarker = `next-${runId}`;
  const acceptedAgain = await invoke(writeToolName, {
    baseVersion: baseVersion + 1,
    state: { marker: nextMarker, phase: 'next' }
  });
  assert.equal(acceptedAgain.isError, false, acceptedAgain.error?.message);
  assert.equal(acceptedAgain.value.version, baseVersion + 2);
  assert.equal(acceptedAgain.value.state.marker, nextMarker);
}