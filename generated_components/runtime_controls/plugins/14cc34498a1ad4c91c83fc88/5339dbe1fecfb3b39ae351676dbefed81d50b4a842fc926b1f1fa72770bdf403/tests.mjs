// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  DEFAULT_SESSION_ID,
  normalizeInterval,
  normalizeAbstractEvent,
  createStateRecord,
  canRefresh,
  applyRevision,
  renderSharedState,
  extractPromptSessionId,
  extractSessionEvent
} from './index.mjs';

test('positive', function () {
  const record = createStateRecord('synthetic-positive');
  record.events.push(normalizeAbstractEvent({ id: 'ev-1', type: 'synthetic/turn' }, 1));
  const settings = {
    active: true,
    intervalMs: 25,
    reasoner: async function () {
      return { marker: 'rev-alpha' };
    },
    disposed: false
  };
  assert.equal(canRefresh(record, settings), true, 'periodic refresh must trigger when enabled');
  const first = applyRevision(record, { marker: 'rev-alpha', turn: 1 }, '2026-01-01T00:00:01.000Z');
  assert.equal(first.ok, true, first.error);
  assert.equal(record.version, 1);
  record.events.push(normalizeAbstractEvent({ id: 'ev-2', type: 'synthetic/turn' }, 2));
  assert.equal(canRefresh(record, settings), true, 'next period must remain eligible');
  const second = applyRevision(record, { marker: 'rev-beta', turn: 2 }, '2026-01-01T00:00:02.000Z');
  assert.equal(second.ok, true, second.error);
  assert.equal(record.version, 2);
  assert.deepEqual(record.previous, { marker: 'rev-alpha', turn: 1 });
  assert.deepEqual(record.current, { marker: 'rev-beta', turn: 2 });
  const text = renderSharedState(record);
  assert.ok(text.includes('[async-state-refresh]'), text);
  assert.ok(text.includes('version=2'), text);
  assert.ok(text.includes('rev-beta'), text);
  assert.ok(!text.includes('rev-alpha'), 'old revision must not be returned as current');
});

test('negative', function () {
  const record = createStateRecord('synthetic-negative');
  record.events.push(normalizeAbstractEvent({ id: 'ev-1', type: 'synthetic/turn' }, 1));
  const reasoner = async function () {
    return { marker: 'rev-new' };
  };
  const enabled = { active: true, intervalMs: 25, reasoner: reasoner, disposed: false };
  assert.equal(canRefresh(record, enabled), true);
  const first = applyRevision(record, { marker: 'rev-old', turn: 1 }, '2026-01-01T00:00:01.000Z');
  assert.equal(first.ok, true, first.error);
  const oldText = renderSharedState(record);
  record.events.push(normalizeAbstractEvent({ id: 'ev-2', type: 'synthetic/turn' }, 2));
  const disabled = { active: false, intervalMs: 25, reasoner: reasoner, disposed: false };
  assert.equal(canRefresh(record, disabled), false, 'stopped plugin must not trigger refresh');
  assert.equal(record.version, 1);
  assert.equal(renderSharedState(record), oldText);
  assert.ok(renderSharedState(record).includes('rev-old'), 'previous value must remain readable');
});

test('module contract and interval validation', function () {
  assert.equal(name, 'async-state-refresh');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof DEFAULT_SESSION_ID, 'string');
  assert.equal(normalizeInterval(1), 1);
  assert.equal(normalizeInterval(25), 25);
  assert.equal(normalizeInterval(2147483647), 2147483647);
  assert.equal(normalizeInterval(2147483648), null);
  assert.equal(normalizeInterval(0), null);
  assert.equal(normalizeInterval(-3), null);
  assert.equal(normalizeInterval(2.5), null);
  assert.equal(normalizeInterval('25'), null);
  assert.equal(normalizeInterval(1 / 0), null);
  assert.equal(normalizeInterval(0 / 0), null);
});

test('abstract event normalization strips content', function () {
  const raw = { id: 'ev-9', type: 'synthetic/turn', text: 'must-not-be-kept', payload: { private: true } };
  const normalized = normalizeAbstractEvent(raw, 3);
  assert.deepEqual(normalized, { id: 'ev-9', type: 'synthetic/turn', sequence: 3 });
  assert.equal('text' in normalized, false);
  assert.equal('payload' in normalized, false);
  assert.deepEqual(normalizeAbstractEvent({}, 1), { id: 'seq-1', type: 'abstract', sequence: 1 });
  assert.equal(normalizeAbstractEvent(null, 1), null);
  assert.equal(normalizeAbstractEvent('bad', 1), null);
});

test('revision guards and rendering', function () {
  const record = createStateRecord('session-revision');
  assert.equal(renderSharedState(record), '');
  assert.equal(applyRevision(record, ['bad'], 't1').ok, false);
  assert.equal(applyRevision(record, null, 't1').ok, false);
  const loopObject = {};
  loopObject.self = loopObject;
  assert.equal(applyRevision(record, loopObject, 't1').ok, false);
  assert.equal(record.version, 0);
  assert.equal(record.current, null);
  assert.equal(renderSharedState(record), '');
  const first = applyRevision(record, { marker: 'rev-one' }, 't2');
  assert.equal(first.ok, true, first.error);
  assert.equal(record.version, 1);
  assert.deepEqual(record.current, { marker: 'rev-one' });
  assert.deepEqual(record.previous, null);
  const firstText = renderSharedState(record);
  assert.ok(firstText.includes('[async-state-refresh]'), firstText);
  assert.ok(firstText.includes('rev-one'), firstText);
  const second = applyRevision(record, { marker: 'rev-two' }, 't3');
  assert.equal(second.ok, true, second.error);
  assert.equal(record.version, 2);
  assert.deepEqual(record.previous, { marker: 'rev-one' });
  assert.deepEqual(record.current, { marker: 'rev-two' });
  const secondText = renderSharedState(record);
  assert.ok(secondText.includes('rev-two'), secondText);
  assert.ok(!secondText.includes('rev-one'), 'previous value must not be rendered as current');
});

test('refresh eligibility boundaries', function () {
  const record = createStateRecord('boundary');
  const reasoner = async function () {
    return {};
  };
  const base = { active: true, intervalMs: 25, reasoner: reasoner, disposed: false };
  assert.equal(canRefresh(record, base), false);
  record.events.push(normalizeAbstractEvent({ id: 'e1', type: 'synthetic/turn' }, 1));
  assert.equal(canRefresh(record, base), true);
  assert.equal(canRefresh(record, { active: false, intervalMs: 25, reasoner: reasoner, disposed: false }), false);
  assert.equal(canRefresh(record, { active: true, intervalMs: 0, reasoner: reasoner, disposed: false }), false);
  assert.equal(canRefresh(record, { active: true, intervalMs: 25, reasoner: null, disposed: false }), false);
  assert.equal(canRefresh(record, { active: true, intervalMs: 25, reasoner: reasoner, disposed: true }), false);
  record.inFlight = true;
  assert.equal(canRefresh(record, base), false);
  record.inFlight = false;
  assert.equal(canRefresh(record, base), true);
  assert.equal(canRefresh(null, base), false);
});

test('session and event extraction', function () {
  const session = { id: 'session-a' };
  const event = { type: 'synthetic/turn', id: 'event-1' };
  assert.deepEqual(extractSessionEvent(session, event), { sessionId: 'session-a', event: event });
  const eventWithSession = { type: 'synthetic/turn', id: 'event-2', sessionId: 'session-b' };
  assert.deepEqual(extractSessionEvent(eventWithSession), { sessionId: 'session-b', event: eventWithSession });
  assert.equal(extractSessionEvent({ type: 'synthetic/turn' }), null);
  assert.equal(extractSessionEvent(null, null), null);
  assert.equal(extractPromptSessionId({ sessionId: 'prompt-session' }), 'prompt-session');
  assert.equal(extractPromptSessionId({ session: { id: 'nested-session' } }), 'nested-session');
  assert.equal(extractPromptSessionId({ session: 'string-session' }), 'string-session');
  assert.equal(extractPromptSessionId({}), null);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt, 'systemPrompt service is required');
  const service = ctx.reflect.get('asyncStateRefresh');
  assert.ok(service, 'asyncStateRefresh service must be registered');
  const before = service.getStatus();
  const probeId = 'async-state-refresh-probe-' + globalThis.crypto.randomUUID();
  const intervalMs = 25;
  const wait = function (ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  };
  const usedTestReasoner = !before.hasReasoner;
  try {
    service.clear(DEFAULT_SESSION_ID);
    const testReasoner = async function (input) {
      const last = input.events.length > 0 ? input.events[input.events.length - 1] : null;
      return {
        probe: probeId,
        eventCount: input.events.length,
        lastEventId: last ? last.id : null
      };
    };
    const firstConfig = usedTestReasoner
      ? { active: true, intervalMs: intervalMs, reasoner: testReasoner }
      : { active: true, intervalMs: intervalMs };
    const configured = service.configure(firstConfig);
    assert.equal(configured.ok, true, JSON.stringify(configured));
    const ing1 = service.recordEvent(DEFAULT_SESSION_ID, { id: probeId + '-e1', type: 'synthetic/turn' });
    assert.equal(ing1.ok, true, JSON.stringify(ing1));
    assert.equal(ing1.scheduled, true, 'periodic background timer must be scheduled');
    await wait(intervalMs * 4);
    const freezeOne = service.configure({ active: false });
    assert.equal(freezeOne.ok, true, JSON.stringify(freezeOne));
    const afterOne = service.read(DEFAULT_SESSION_ID);
    assert.equal(afterOne.ok, true, JSON.stringify(afterOne));
    assert.ok(afterOne.version >= 1, 'state must be revised by background refresh');
    const afterOneVersion = afterOne.version;
    const assembledOne = await ctx.systemPrompt.assemble({});
    const textOne = JSON.stringify(assembledOne) ?? '';
    assert.ok(textOne.includes('[async-state-refresh]'), 'assembled prompt must expose plugin section');
    assert.ok(textOne.includes('version=' + afterOneVersion), 'assembled prompt must contain updated version');
    if (usedTestReasoner) {
      assert.equal(afterOne.current.probe, probeId);
      assert.equal(afterOne.current.eventCount, 1);
      assert.ok(textOne.includes(probeId), 'assembled prompt must contain revised state content');
    }
    const wakeTwo = service.configure({ active: true });
    assert.equal(wakeTwo.ok, true, JSON.stringify(wakeTwo));
    const ing2 = service.recordEvent(DEFAULT_SESSION_ID, { id: probeId + '-e2', type: 'synthetic/turn' });
    assert.equal(ing2.ok, true, JSON.stringify(ing2));
    await wait(intervalMs * 4);
    const freezeTwo = service.configure({ active: false });
    assert.equal(freezeTwo.ok, true, JSON.stringify(freezeTwo));
    const afterTwo = service.read(DEFAULT_SESSION_ID);
    assert.ok(afterTwo.version > afterOneVersion, 'subsequent period must replace previous version');
    const assembledTwo = await ctx.systemPrompt.assemble({});
    const textTwo = JSON.stringify(assembledTwo) ?? '';
    assert.ok(textTwo.includes('version=' + afterTwo.version), 'assembled prompt must show new version');
    assert.ok(!textTwo.includes('version=' + afterOneVersion), 'previous version must no longer be current');
    if (usedTestReasoner) {
      assert.equal(afterTwo.current.probe, probeId);
      assert.equal(afterTwo.current.eventCount, 2);
      assert.deepEqual(afterTwo.previous, afterOne.current);
      assert.ok(textTwo.includes(probeId), 'assembled prompt must contain revised state content');
    }
    const stopEvent = service.recordEvent(DEFAULT_SESSION_ID, { id: probeId + '-e3', type: 'synthetic/turn' });
    assert.equal(stopEvent.ok, true, JSON.stringify(stopEvent));
    assert.equal(stopEvent.scheduled, false, 'stopped plugin must not schedule refresh');
    await wait(intervalMs * 4);
    const afterStop = service.read(DEFAULT_SESSION_ID);
    assert.equal(afterStop.version, afterTwo.version, 'stopped plugin must keep previous version');
    const assembledStop = await ctx.systemPrompt.assemble({});
    const textStop = JSON.stringify(assembledStop) ?? '';
    assert.ok(textStop.includes('version=' + afterStop.version), 'old version must remain readable');
    if (usedTestReasoner) {
      assert.equal(afterStop.current.probe, probeId);
      assert.equal(afterStop.current.eventCount, 2);
      assert.ok(textStop.includes(probeId), 'old state content must remain readable');
    }
  } finally {
    service.clear(DEFAULT_SESSION_ID);
    try {
      if (usedTestReasoner) {
        service.configure({ active: before.active, intervalMs: before.intervalMs, reasoner: null });
      } else {
        service.configure({ active: before.active, intervalMs: before.intervalMs });
      }
    } catch (error) {
      void error;
    }
  }
}