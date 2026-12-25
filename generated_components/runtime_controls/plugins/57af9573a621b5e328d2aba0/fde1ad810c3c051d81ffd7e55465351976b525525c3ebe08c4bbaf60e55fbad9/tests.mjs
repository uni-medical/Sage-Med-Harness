// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY_MS,
  P_THRESHOLD,
  TOOL_NAME,
  computeP,
  resolveP,
  updateCalendar,
  evaluateTrigger
} from './index.mjs';

function near(actual, expected) {
  return Math.abs(actual - expected) < 0.0000000001;
}

test('positive', () => {
  const now = 2000000000000;
  const topics = [
    { topicId: 'high-followup', topic: 'synthetic-emotional-followup', relevance: 'high', intervalDays: 2 },
    { topicId: 'low-followup', topic: 'synthetic-general-education', relevance: 'low', intervalDays: 9 }
  ];
  const calendar = updateCalendar([], topics, now, true);
  assert.equal(calendar.length, 2);
  assert.equal(calendar[0].topicId, 'high-followup');
  assert.equal(calendar[0].scheduledFor, now + 2 * DAY_MS);
  assert.equal(calendar[1].topicId, 'low-followup');
  assert.equal(calendar[1].scheduledFor, now + 9 * DAY_MS);
  assert.ok(calendar[0].scheduledFor < calendar[1].scheduledFor);
  const lastInteractionAt = now - 4 * DAY_MS;
  const state = { userName: 'Synthetic User Positive', lastInteractionAt, contextReference: 'synthetic-followup-ref', v1: 0.8, v2: 0.8, v3: 0.8, v4: 0.8, v5: 0.8, v6: 0.8 };
  const p = computeP(state);
  assert.ok(near(p, 0.8));
  assert.ok(p >= P_THRESHOLD);
  const evalAt = calendar[0].scheduledFor;
  const out = evaluateTrigger(calendar, state, evalAt, true, 'trigger-positive-1');
  assert.ok(out.trigger, out.reason);
  assert.equal(out.trigger.type, 'proactive-dialogue-event');
  assert.equal(out.trigger.userName, 'Synthetic User Positive');
  assert.equal(out.trigger.elapsedMs, evalAt - lastInteractionAt);
  assert.equal(out.trigger.contextReference, 'synthetic-followup-ref');
  assert.ok(near(out.trigger.p, 0.8));
  assert.equal(out.trigger.threshold, 0.55);
  assert.equal(out.trigger.pSource, 'computed');
  const highAfter = out.calendar.find((entry) => entry.topicId === 'high-followup');
  const lowAfter = out.calendar.find((entry) => entry.topicId === 'low-followup');
  assert.equal(highAfter.triggered, true);
  assert.equal(highAfter.triggeredAt, evalAt);
  assert.equal(highAfter.triggerId, 'trigger-positive-1');
  assert.equal(lowAfter.triggered, false);
  assert.equal(calendar[0].triggered, false);
});

test('negative', () => {
  const now = 2000000100000;
  const calendar = updateCalendar([], [{ topicId: 'neg-high', topic: 'synthetic-followup', relevance: 'high', intervalDays: 2 }], now, true);
  const dueAt = calendar[0].scheduledFor;
  const highState = { userName: 'Synthetic User Negative', lastInteractionAt: now - 2 * DAY_MS, v1: 0.9, v2: 0.9, v3: 0.9, v4: 0.9, v5: 0.9, v6: 0.9 };
  const lowPState = { userName: 'Synthetic User Negative', lastInteractionAt: now - 2 * DAY_MS, v1: 0.1, v2: 0.1, v3: 0.1, v4: 0.1, v5: 0.1, v6: 0.1 };
  const below = evaluateTrigger(calendar, lowPState, dueAt, true, 'trigger-negative-p');
  assert.equal(below.trigger, null);
  assert.equal(below.reason, 'p-under-threshold');
  assert.equal(below.calendar[0].triggered, false);
  const early = evaluateTrigger(calendar, highState, dueAt - 1, true, 'trigger-negative-early');
  assert.equal(early.trigger, null);
  assert.equal(early.reason, 'no-due-topic');
  assert.equal(early.calendar[0].triggered, false);
  const off = evaluateTrigger(calendar, highState, dueAt, false, 'trigger-negative-off');
  assert.equal(off.trigger, null);
  assert.equal(off.reason, 'switch-disabled');
  assert.equal(off.calendar[0].triggered, false);
});

test('p-composition-weights', () => {
  assert.ok(near(computeP({ v1: 1, v2: 0, v3: 0, v4: 0, v5: 0, v6: 0 }), 0.3));
  assert.ok(near(computeP({ v1: 0, v2: 1, v3: 0, v4: 0, v5: 0, v6: 0 }), 0.05));
  assert.ok(near(computeP({ v1: 0, v2: 0, v3: 1, v4: 0, v5: 0, v6: 0 }), 0.1));
  assert.ok(near(computeP({ v1: 0, v2: 0, v3: 0, v4: 1, v5: 0, v6: 0 }), 0.15));
  assert.ok(near(computeP({ v1: 0, v2: 0, v3: 0, v4: 0, v5: 1, v6: 0 }), 0.3));
  assert.ok(near(computeP({ v1: 0, v2: 0, v3: 0, v4: 0, v5: 0, v6: 1 }), 0.1));
});

test('provided-p-and-threshold', () => {
  const now = 2000000200000;
  const calendar = updateCalendar([], [{ topicId: 'provided-p-topic', topic: 'synthetic-provided', relevance: 'high', intervalDays: 2 }], now, true);
  const dueAt = calendar[0].scheduledFor;
  const base = { userName: 'Synthetic User Provided', lastInteractionAt: now - DAY_MS };
  const atThreshold = evaluateTrigger(calendar, { ...base, p: 0.55 }, dueAt, true, 'trigger-p-ok');
  assert.ok(atThreshold.trigger);
  assert.equal(atThreshold.trigger.pSource, 'provided');
  assert.equal(atThreshold.trigger.p, 0.55);
  const over = evaluateTrigger(calendar, { ...base, p: 0.56, v1: 0, v2: 0, v3: 0, v4: 0, v5: 0, v6: 0 }, dueAt, true, 'trigger-p-over');
  assert.ok(over.trigger);
  assert.equal(over.trigger.p, 0.56);
  const under = evaluateTrigger(calendar, { ...base, p: 0.549 }, dueAt, true, 'trigger-p-under');
  assert.equal(under.trigger, null);
  assert.equal(under.reason, 'p-under-threshold');
});

test('schedule-rules-and-switch-off', () => {
  const now = 2000000300000;
  const existing = updateCalendar([], [{ topicId: 'existing-high', topic: 'synthetic-existing', relevance: 'high', intervalDays: 3 }], now, true);
  const disabled = updateCalendar(existing, [{ topicId: 'new-high', topic: 'synthetic-new', relevance: 'high', intervalDays: 2 }], now + DAY_MS, false);
  assert.equal(disabled.length, 1);
  assert.equal(disabled[0].topicId, 'existing-high');
  assert.equal(disabled[0].scheduledFor, now + 3 * DAY_MS);
  assert.throws(() => updateCalendar([], [{ topicId: 'bad-high', topic: 'synthetic-bad', relevance: 'high', intervalDays: 4 }], now, true), /high relevance/);
  assert.throws(() => updateCalendar([], [{ topicId: 'bad-low', topic: 'synthetic-bad', relevance: 'low', intervalDays: 6 }], now, true), /low relevance/);
  const medium = updateCalendar([], [{ topicId: 'medium-topic', topic: 'synthetic-medium', relevance: 'medium', intervalDays: 5 }], now, true);
  assert.equal(medium[0].scheduledFor, now + 5 * DAY_MS);
  assert.equal(medium[0].relevance, 'medium');
  const ordered = updateCalendar([], [{ topicId: 'z-low', topic: 'synthetic-low', relevance: 'low', intervalDays: 7 }, { topicId: 'a-high', topic: 'synthetic-high', relevance: 'high', intervalDays: 1 }], now, true);
  assert.equal(ordered[0].topicId, 'a-high');
  assert.equal(ordered[1].topicId, 'z-low');
});

test('single-consumption-per-evaluation', () => {
  const now = 2000000400000;
  const calendar = updateCalendar([], [
    { topicId: 'a-high', topic: 'synthetic-a', relevance: 'high', intervalDays: 2 },
    { topicId: 'b-high', topic: 'synthetic-b', relevance: 'high', intervalDays: 2 }
  ], now, true);
  const dueAt = calendar[0].scheduledFor;
  const state = { userName: 'Synthetic User Sequence', lastInteractionAt: now - DAY_MS, v1: 0.9, v2: 0.9, v3: 0.9, v4: 0.9, v5: 0.9, v6: 0.9 };
  const first = evaluateTrigger(calendar, state, dueAt, true, 'trigger-seq-1');
  assert.ok(first.trigger);
  assert.equal(first.trigger.topicId, 'a-high');
  const second = evaluateTrigger(first.calendar, state, dueAt, true, 'trigger-seq-2');
  assert.ok(second.trigger);
  assert.equal(second.trigger.topicId, 'b-high');
  const third = evaluateTrigger(second.calendar, state, dueAt, true, 'trigger-seq-3');
  assert.equal(third.trigger, null);
  assert.equal(third.reason, 'no-due-topic');
});

test('invalid-inputs', () => {
  assert.throws(() => computeP({ v1: 1.1, v2: 0, v3: 0, v4: 0, v5: 0, v6: 0 }), /v1/);
  assert.throws(() => resolveP({ p: 1.2 }), /p/);
  const now = 2000000500000;
  const calendar = updateCalendar([], [{ topicId: 'invalid-state-topic', topic: 'synthetic', relevance: 'high', intervalDays: 2 }], now, true);
  assert.throws(() => evaluateTrigger(calendar, { p: 0.6, lastInteractionAt: now }, calendar[0].scheduledFor, true, 'trigger-invalid'), /userName/);
});

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const callTool = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results are missing');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool result is missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  try {
    const on = await callTool({ action: 'set-switch', isOn: true });
    assert.equal(on.ok, true);
    assert.equal(on.switchEnabled, true);

    const base = Date.now();
    const highId = `rc-high-${uid}`;
    const lowId = `rc-low-${uid}`;
    const scheduled = await callTool({
      action: 'ingest-topics',
      now: base,
      topics: [
        { topicId: highId, topic: 'synthetic-emotional-followup', relevance: 'high', intervalDays: 2 },
        { topicId: lowId, topic: 'synthetic-general-education', relevance: 'low', intervalDays: 9 }
      ]
    });
    assert.equal(scheduled.ok, true);
    assert.equal(scheduled.updated, true);
    const highEntry = scheduled.calendar.find((entry) => entry.topicId === highId);
    const lowEntry = scheduled.calendar.find((entry) => entry.topicId === lowId);
    assert.ok(highEntry && lowEntry, 'scheduled entries are missing');
    assert.equal(highEntry.scheduledFor, base + 2 * DAY_MS);
    assert.equal(lowEntry.scheduledFor, base + 9 * DAY_MS);
    assert.ok(highEntry.scheduledFor < lowEntry.scheduledFor, 'high relevance must be earlier than low relevance');

    const evalAt = highEntry.scheduledFor;
    const userName = `Synthetic User ${uid.slice(0, 8)}`;
    const lastInteractionAt = base - 4 * DAY_MS;
    const triggered = await callTool({
      action: 'ingest-state',
      now: evalAt,
      state: {
        userName,
        lastInteractionAt,
        contextReference: 'synthetic-followup-ref',
        v1: 0.8, v2: 0.8, v3: 0.8, v4: 0.8, v5: 0.8, v6: 0.8
      }
    });
    assert.equal(triggered.ok, true);
    assert.ok(triggered.trigger, 'expected a personalized proactive trigger');
    assert.equal(triggered.trigger.type, 'proactive-dialogue-event');
    assert.equal(triggered.trigger.userName, userName);
    assert.equal(triggered.trigger.elapsedMs, evalAt - lastInteractionAt);
    assert.equal(triggered.trigger.contextReference, 'synthetic-followup-ref');
    assert.ok(triggered.trigger.p >= 0.55, 'expected P to meet the threshold');
    const consumed = triggered.calendar.find((entry) => entry.topicId === highId);
    assert.equal(consumed.triggered, true);
    assert.equal(consumed.triggeredAt, evalAt);

    const secondBase = base + 5 * DAY_MS;
    const pendingId = `rc-pending-${uid}`;
    const scheduled2 = await callTool({
      action: 'ingest-topics',
      now: secondBase,
      topics: [{ topicId: pendingId, topic: 'synthetic-pending-followup', relevance: 'high', intervalDays: 1 }]
    });
    assert.equal(scheduled2.ok, true);
    const pending = scheduled2.calendar.find((entry) => entry.topicId === pendingId);
    assert.ok(pending, 'pending entry is missing');
    const pendingDue = pending.scheduledFor;
    const lowP = await callTool({
      action: 'ingest-state',
      now: pendingDue,
      state: {
        userName: 'Synthetic User Low P',
        lastInteractionAt: pendingDue - 2 * DAY_MS,
        v1: 0.1, v2: 0.1, v3: 0.1, v4: 0.1, v5: 0.1, v6: 0.1
      }
    });
    assert.equal(lowP.ok, true);
    assert.equal(lowP.trigger, null);
    assert.equal(lowP.reason, 'p-under-threshold');
    const pendingAfter = lowP.calendar.find((entry) => entry.topicId === pendingId);
    assert.equal(pendingAfter.triggered, false);

    const off = await callTool({ action: 'set-switch', isOn: false });
    assert.equal(off.switchEnabled, false);
    const blockedId = `rc-blocked-${uid}`;
    const blocked = await callTool({
      action: 'ingest-topics',
      now: pendingDue + DAY_MS,
      topics: [{ topicId: blockedId, topic: 'synthetic-blocked', relevance: 'low', intervalDays: 8 }]
    });
    assert.equal(blocked.ok, true);
    assert.equal(blocked.updated, false);
    assert.equal(blocked.calendar.some((entry) => entry.topicId === blockedId), false);
    const blockedState = await callTool({
      action: 'ingest-state',
      now: pendingDue,
      state: { userName: 'Synthetic User Off', lastInteractionAt: pendingDue - 3 * DAY_MS, p: 0.9 }
    });
    assert.equal(blockedState.ok, true);
    assert.equal(blockedState.trigger, null);
    assert.equal(blockedState.reason, 'switch-disabled');
    const reread = await callTool({ action: 'read' });
    assert.equal(reread.ok, true);
    assert.equal(reread.switchEnabled, false);
    assert.ok(Array.isArray(reread.calendar) && reread.calendar.some((entry) => entry.topicId === pendingId), 'calendar should be readable');
  } finally {
    try {
      await callTool({ action: 'set-switch', isOn: false });
    } catch (_error) {
    }
  }
}
