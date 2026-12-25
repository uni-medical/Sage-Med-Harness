// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, parseSnapshotEmpty, evaluateSnapshotGate, createGateStore } from './index.mjs';

test('positive', () => {
  const decision = evaluateSnapshotGate({ empty: true }, true);
  assert.equal(decision.ok, true);
  assert.equal(decision.action, 'skip');
  assert.equal(decision.skipped, true);
  assert.equal(decision.snapshotEmpty, true);
  assert.equal(decision.skipEnabled, true);
  assert.equal(decision.reason, 'empty-snapshot');

  const store = createGateStore();
  const record = store.recordDecision('session-a', 'episode-a', decision);
  assert.equal(record.skipped, true);
  const marker = store.getSkipMarker('session-a', 'episode-a');
  assert.ok(marker);
  assert.equal(marker.episodeId, 'episode-a');
  assert.equal(marker.action, 'skip');
  assert.equal(marker.reason, 'empty-snapshot');
  assert.equal(store.getSkipMarker('session-b', 'episode-a'), null);
});

test('negative', () => {
  const store = createGateStore();

  const nonEmptyDecision = evaluateSnapshotGate({ empty: false }, true);
  assert.equal(nonEmptyDecision.ok, true);
  assert.equal(nonEmptyDecision.action, 'continue');
  assert.equal(nonEmptyDecision.skipped, false);
  assert.equal(nonEmptyDecision.reason, 'non-empty-snapshot');
  const nonEmptyRecord = store.recordDecision('session-n', 'episode-nonempty', nonEmptyDecision);
  assert.equal(nonEmptyRecord.skipped, false);
  assert.equal(store.getSkipMarker('session-n', 'episode-nonempty'), null);

  const disabledDecision = evaluateSnapshotGate({ empty: true }, false);
  assert.equal(disabledDecision.ok, true);
  assert.equal(disabledDecision.action, 'continue');
  assert.equal(disabledDecision.skipped, false);
  assert.equal(disabledDecision.reason, 'skip-disabled');
  const disabledRecord = store.recordDecision('session-n', 'episode-disabled', disabledDecision);
  assert.equal(disabledRecord.skipped, false);
  assert.equal(store.getSkipMarker('session-n', 'episode-disabled'), null);

  assert.equal(store.getSkipMarker('session-n', 'episode-absent'), null);
  assert.equal(store.getDecision('session-n', 'episode-absent'), null);
  assert.equal(store.listSkipped('session-n').length, 0);
});

test('snapshot parsing and missing switch', () => {
  assert.equal(parseSnapshotEmpty({ empty: true }).empty, true);
  assert.equal(parseSnapshotEmpty('{"empty":false}').empty, false);
  assert.equal(parseSnapshotEmpty({ empty: 'yes' }).ok, false);
  assert.equal(parseSnapshotEmpty({ empty: 'yes' }).reason, 'missing-snapshot-empty-flag');
  assert.equal(parseSnapshotEmpty([]).reason, 'invalid-snapshot');
  assert.equal(parseSnapshotEmpty('not-json').reason, 'invalid-snapshot-json');

  const missing = evaluateSnapshotGate({ empty: true }, undefined);
  assert.equal(missing.ok, false);
  assert.equal(missing.action, 'blocked');
  assert.equal(missing.reason, 'missing-skip-switch');
  assert.equal(missing.missing[0], 'skipEnabled');

  const invalid = evaluateSnapshotGate({ empty: true }, 'true');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'invalid-skip-switch');
});

test('state replacement and session isolation', () => {
  const store = createGateStore();
  const skipDecision = evaluateSnapshotGate({ empty: true }, true);
  const continueDecision = evaluateSnapshotGate({ empty: false }, true);

  store.recordDecision('s1', 'e1', skipDecision);
  store.recordDecision('s2', 'e1', continueDecision);
  assert.ok(store.getSkipMarker('s1', 'e1'));
  assert.equal(store.getSkipMarker('s2', 'e1'), null);
  assert.equal(store.listSkipped('s1').length, 1);
  assert.equal(store.listSkipped('s2').length, 0);

  store.recordDecision('s1', 'e1', continueDecision);
  assert.equal(store.getSkipMarker('s1', 'e1'), null);
  assert.equal(store.getDecision('s1', 'e1').action, 'continue');
});

test('metadata', () => {
  assert.equal(name, 'skip-empty-snapshot');
  assert.equal(inject.includes('tools'), true);
  assert.equal(inject.includes('loader'), true);
});

export async function runtimeCheck(ctx, assert) {
  const sessionId = 'skip-empty-snapshot-' + globalThis.crypto.randomUUID();
  const episodeSkip = 'episode-skip-' + globalThis.crypto.randomUUID();
  const episodeOff = 'episode-off-' + globalThis.crypto.randomUUID();
  const episodeNonEmpty = 'episode-nonempty-' + globalThis.crypto.randomUUID();
  let handle = null;
  let service = null;

  try {
    handle = await ctx.agents.create({ sessionId });
    const agent = handle.agent;
    assert.ok(agent, 'orchestration agent must be created');

    service = ctx.reflect.get('skipEmptySnapshotGateService');
    assert.ok(service, 'skipEmptySnapshotGateService must be provided');

    const callGate = async (episodeId, empty, skipEnabled) => {
      const callId = globalThis.crypto.randomUUID();
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: 'skipEmptySnapshotGate',
          arguments: JSON.stringify({ episodeId, snapshot: { empty }, skipEnabled })
        }],
        signal: new AbortController().signal,
        agent
      });
      const hit = batch.results.find((r) => r.callId === callId);
      assert.ok(hit, 'tool batch must contain the requested call');
      const item = hit.result;
      assert.equal(item.isError, false, item.error?.message);
      return item.value;
    };

    const skipDecision = await callGate(episodeSkip, true, true);
    assert.equal(skipDecision.applied, true);
    assert.equal(skipDecision.action, 'skip');
    assert.equal(skipDecision.skipped, true);
    assert.equal(skipDecision.dispatched, false);
    const marker = service.getSkipMarker(sessionId, episodeSkip);
    assert.ok(marker, 'skip marker must be stored for the session and episode');
    assert.equal(marker.skipped, true);
    assert.equal(marker.snapshotEmpty, true);
    assert.equal(marker.skipEnabled, true);

    const history = await ctx.sessionQuery.readSession(sessionId);
    const historyText = JSON.stringify(history) ?? '';
    assert.ok(historyText.includes('plugin:skip-empty-snapshot/skip'), 'skip marker record must be appended to real session history');
    assert.ok(historyText.includes(episodeSkip), 'skip marker record must carry the abstract episode id');

    const offDecision = await callGate(episodeOff, true, false);
    assert.equal(offDecision.action, 'continue');
    assert.equal(offDecision.skipped, false);
    assert.equal(offDecision.dispatched, false);
    assert.equal(offDecision.reason, 'skip-disabled');
    assert.equal(service.getSkipMarker(sessionId, episodeOff), null);

    const nonEmptyDecision = await callGate(episodeNonEmpty, false, true);
    assert.equal(nonEmptyDecision.action, 'continue');
    assert.equal(nonEmptyDecision.skipped, false);
    assert.equal(nonEmptyDecision.reason, 'non-empty-snapshot');
    assert.equal(service.getSkipMarker(sessionId, episodeNonEmpty), null);

    const noSessionCallId = globalThis.crypto.randomUUID();
    const noSessionBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: noSessionCallId,
        name: 'skipEmptySnapshotGate',
        arguments: JSON.stringify({
          episodeId: 'episode-no-session-' + globalThis.crypto.randomUUID(),
          snapshot: { empty: true },
          skipEnabled: true
        })
      }],
      signal: new AbortController().signal
    });
    const noSessionHit = noSessionBatch.results.find((r) => r.callId === noSessionCallId);
    assert.ok(noSessionHit, 'no-session batch must contain the requested call');
    const noSessionItem = noSessionHit.result;
    assert.equal(noSessionItem.isError, false, noSessionItem.error?.message);
    assert.equal(noSessionItem.value.applied, false);
    assert.equal(noSessionItem.value.reason, 'missing-session-context');
  } finally {
    if (service && typeof service.clearSession === 'function') {
      service.clearSession(sessionId);
    }
    if (handle && typeof handle.dispose === 'function') {
      await handle.dispose();
    }
  }
}
