// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCandidate, processCandidate, resolveInitialFilterOn } from './index.mjs';

const acceptable = 'acceptable-summarization-difference';
const other = 'other-inconsistency';
const marker = 'findings-impression-mismatch';

test('positive', () => {
  const suppressed = processCandidate(
    { reports: [] },
    { eventId: 'pos-1', category: acceptable },
    true
  );
  assert.equal(suppressed.outcome.disposition, 'suppressed');
  assert.equal(suppressed.outcome.reported, false);
  assert.equal(suppressed.outcome.marker, null);
  assert.deepEqual(suppressed.reports, []);

  const passed = processCandidate(
    { reports: suppressed.reports },
    { eventId: 'pos-2', category: other },
    true
  );
  assert.equal(passed.outcome.disposition, 'reported');
  assert.equal(passed.outcome.reported, true);
  assert.equal(passed.outcome.marker, marker);
  assert.deepEqual(passed.reports, [{ eventId: 'pos-2', category: other, marker }]);
});

test('negative', () => {
  const restored = processCandidate(
    { reports: [] },
    { eventId: 'neg-1', category: acceptable },
    false
  );
  assert.equal(restored.outcome.disposition, 'reported');
  assert.equal(restored.outcome.reported, true);
  assert.equal(restored.outcome.marker, marker);
  assert.deepEqual(restored.reports, [{ eventId: 'neg-1', category: acceptable, marker }]);

  const passed = processCandidate(
    { reports: restored.reports },
    { eventId: 'neg-2', category: other },
    false
  );
  assert.equal(passed.outcome.disposition, 'reported');
  assert.deepEqual(passed.reports, [
    { eventId: 'neg-1', category: acceptable, marker },
    { eventId: 'neg-2', category: other, marker }
  ]);
});

test('config default and validation', () => {
  assert.equal(resolveInitialFilterOn(undefined), true);
  assert.equal(resolveInitialFilterOn({}), true);
  assert.equal(resolveInitialFilterOn({ enabled: true }), true);
  assert.equal(resolveInitialFilterOn({ enabled: false }), false);
  assert.throws(() => resolveInitialFilterOn({ enabled: 'yes' }), /boolean/);
});

test('invalid inputs are rejected', () => {
  assert.throws(() => evaluateCandidate({ eventId: 'bad-tag', category: 'critical-finding' }, true), /category/);
  assert.throws(() => evaluateCandidate({ eventId: 'bad-tag', category: 'critical-finding' }, false), /category/);
  assert.throws(() => evaluateCandidate({ eventId: '', category: other }, true), /eventId/);
  assert.throws(() => evaluateCandidate({ eventId: 'bad-switch', category: other }, 'on'), /boolean/);
});

test('state transition preserves prior reports', () => {
  const start = { reports: [] };
  const first = processCandidate(start, { eventId: 's-1', category: other }, true);
  assert.deepEqual(start.reports, []);
  assert.deepEqual(first.reports, [{ eventId: 's-1', category: other, marker }]);

  const second = processCandidate(
    { reports: first.reports },
    { eventId: 's-2', category: acceptable },
    true
  );
  assert.equal(second.outcome.disposition, 'suppressed');
  assert.deepEqual(second.reports, first.reports);
  assert.deepEqual(first.reports, [{ eventId: 's-1', category: other, marker }]);

  const third = processCandidate(
    { reports: second.reports },
    { eventId: 's-3', category: acceptable },
    false
  );
  assert.deepEqual(third.reports, [
    { eventId: 's-1', category: other, marker },
    { eventId: 's-3', category: acceptable, marker }
  ]);
});

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const executeTool = async (toolName, input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, `missing host result for ${toolName}`);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const baseline = await executeTool('med-summary-diff-suppression-report', {});
  assert.equal(typeof baseline.enabled, 'boolean');
  const initialEnabled = baseline.enabled;
  const acceptedOnId = `rt-on-acceptable-${runId}`;
  const otherOnId = `rt-on-other-${runId}`;
  const acceptedOffId = `rt-off-acceptable-${runId}`;
  const otherOffId = `rt-off-other-${runId}`;

  try {
    await executeTool('med-summary-diff-suppression-switch', { enabled: true });
    const acceptedOn = await executeTool('med-summary-diff-suppression-ingest', {
      eventId: acceptedOnId,
      category: 'acceptable-summarization-difference'
    });
    assert.equal(acceptedOn.disposition, 'suppressed');
    assert.equal(acceptedOn.reported, false);
    assert.equal(acceptedOn.marker, null);

    const otherOn = await executeTool('med-summary-diff-suppression-ingest', {
      eventId: otherOnId,
      category: 'other-inconsistency'
    });
    assert.equal(otherOn.disposition, 'reported');
    assert.equal(otherOn.reported, true);
    assert.equal(otherOn.marker, 'findings-impression-mismatch');

    const onSnapshot = await executeTool('med-summary-diff-suppression-report', {});
    assert.equal(onSnapshot.enabled, true);
    assert.equal(onSnapshot.reports.some((entry) => entry.eventId === acceptedOnId), false);
    assert.equal(onSnapshot.reports.some((entry) => entry.eventId === otherOnId), true);

    await executeTool('med-summary-diff-suppression-switch', { enabled: false });
    const acceptedOff = await executeTool('med-summary-diff-suppression-ingest', {
      eventId: acceptedOffId,
      category: 'acceptable-summarization-difference'
    });
    assert.equal(acceptedOff.disposition, 'reported');
    assert.equal(acceptedOff.reported, true);
    assert.equal(acceptedOff.marker, 'findings-impression-mismatch');

    const otherOff = await executeTool('med-summary-diff-suppression-ingest', {
      eventId: otherOffId,
      category: 'other-inconsistency'
    });
    assert.equal(otherOff.disposition, 'reported');
    assert.equal(otherOff.reported, true);

    const offSnapshot = await executeTool('med-summary-diff-suppression-report', {});
    assert.equal(offSnapshot.enabled, false);
    assert.equal(offSnapshot.reports.some((entry) => entry.eventId === acceptedOnId), false);
    assert.equal(offSnapshot.reports.some((entry) => entry.eventId === acceptedOffId), true);
    assert.equal(offSnapshot.reports.some((entry) => entry.eventId === otherOnId), true);
    assert.equal(offSnapshot.reports.some((entry) => entry.eventId === otherOffId), true);
  } finally {
    await executeTool('med-summary-diff-suppression-switch', { enabled: initialEnabled });
  }
}
