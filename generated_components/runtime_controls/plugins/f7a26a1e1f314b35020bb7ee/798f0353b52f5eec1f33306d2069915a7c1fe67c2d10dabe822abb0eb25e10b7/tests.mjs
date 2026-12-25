// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LABELS,
  TOOL_NAME,
  DEFAULT_SESSION_KEY,
  gateNodesByLabel,
  applyNodeBatch,
  readDiscussionFocus,
  readLockedNodes,
  renderDiscussionFocus,
  extractNodeBatch,
  resolveSessionKey
} from './index.mjs';

const SAMPLE = [
  { id: 'synthetic-low', label: 'Low credibility' },
  { id: 'synthetic-mid', label: 'Medium credibility' },
  { id: 'synthetic-high', label: 'High credibility' }
];

test('positive', () => {
  const initial = { flagged: [], locked: [] };
  const outcome = gateNodesByLabel(initial, SAMPLE, true);
  assert.equal(outcome.enabled, true);
  assert.equal(
    JSON.stringify(outcome.state.flagged),
    JSON.stringify([{ id: 'synthetic-low', label: 'Low credibility' }]),
    'only low nodes are flagged'
  );
  assert.equal(
    JSON.stringify(outcome.state.locked),
    JSON.stringify([
      { id: 'synthetic-mid', label: 'Medium credibility' },
      { id: 'synthetic-high', label: 'High credibility' }
    ]),
    'medium and high nodes are locked'
  );

  const store = new Map();
  const applied = applyNodeBatch(store, 'session-positive', SAMPLE, true);
  const focus = readDiscussionFocus(store, 'session-positive', true);
  assert.equal(JSON.stringify(focus), JSON.stringify(applied.state.flagged));
  assert.equal(focus.length, 1);
  assert.equal(focus[0].id, 'synthetic-low');
  assert.equal(focus[0].label, 'Low credibility');
  assert.equal(focus.every((node) => node.label === 'Low credibility'), true);
  assert.equal(
    JSON.stringify(readLockedNodes(store, 'session-positive', true)),
    JSON.stringify(applied.state.locked)
  );
  const focusText = renderDiscussionFocus(focus, true);
  assert.equal(focusText.includes('synthetic-low'), true);
  assert.equal(focusText.includes('synthetic-mid'), false);
  assert.equal(focusText.includes('synthetic-high'), false);
  assert.equal(JSON.stringify(initial), JSON.stringify({ flagged: [], locked: [] }));
});

test('negative', () => {
  const initial = { flagged: [], locked: [] };
  const outcome = gateNodesByLabel(initial, SAMPLE, false);
  assert.equal(outcome.enabled, false);
  assert.equal(outcome.state.flagged.length, 0);
  assert.equal(outcome.state.locked.length, 0);

  const store = new Map();
  const applied = applyNodeBatch(store, 'session-negative', SAMPLE, false);
  assert.equal(applied.enabled, false);
  assert.equal(store.size, 0);
  assert.equal(readDiscussionFocus(store, 'session-negative', false).length, 0);
  assert.equal(readDiscussionFocus(store, 'session-negative', true).length, 0);
  assert.equal(readLockedNodes(store, 'session-negative', false).length, 0);
  assert.equal(readLockedNodes(store, 'session-negative', true).length, 0);

  const existing = new Map();
  existing.set('session-negative', {
    flagged: [{ id: 'existing-low', label: 'Low credibility' }],
    locked: [{ id: 'existing-high', label: 'High credibility' }]
  });
  assert.equal(renderDiscussionFocus(readDiscussionFocus(existing, 'session-negative', false), false), '');
  assert.equal(JSON.stringify(readLockedNodes(existing, 'session-negative', false)), JSON.stringify([]));
});

test('session isolation and input validation', () => {
  const store = new Map();
  applyNodeBatch(store, 'session-a', [{ id: 'a-low', label: 'Low credibility' }], true);
  applyNodeBatch(store, 'session-b', [{ id: 'b-high', label: 'High credibility' }], true);
  assert.equal(JSON.stringify(readDiscussionFocus(store, 'session-a', true).map((node) => node.id)), JSON.stringify(['a-low']));
  assert.equal(readDiscussionFocus(store, 'session-b', true).length, 0);
  assert.equal(JSON.stringify(readLockedNodes(store, 'session-b', true).map((node) => node.id)), JSON.stringify(['b-high']));
  assert.equal(readLockedNodes(store, 'session-a', true).length, 0);

  assert.throws(() => gateNodesByLabel({ flagged: [], locked: [] }, [{ id: 'bad', label: 'Unknown credibility' }], true));
  assert.throws(() => gateNodesByLabel({ flagged: [], locked: [] }, [{ id: '', label: 'Low credibility' }], true));

  const event = { payload: { nodes: [{ id: 'e-low', label: 'Low credibility' }] } };
  assert.equal(JSON.stringify(extractNodeBatch(event)), JSON.stringify([{ id: 'e-low', label: 'Low credibility' }]));
  assert.equal(extractNodeBatch({ type: 'unrelated' }), null);
  assert.equal(resolveSessionKey(null), DEFAULT_SESSION_KEY);
  assert.equal(resolveSessionKey({ id: 'abc' }), 'session:abc');
  assert.equal(LABELS.LOW, 'Low credibility');
  assert.equal(TOOL_NAME, 'confidenceGateFlagLock');
});

function collectStrings(value, out = [], seen = new Set()) {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (!value || typeof value !== 'object') {
    return out;
  }
  if (seen.has(value)) {
    return out;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out, seen);
    }
  } else {
    for (const key of Object.keys(value)) {
      collectStrings(value[key], out, seen);
    }
  }
  return out;
}

export async function runtimeCheck(ctx, assert) {
  const uniqueId = globalThis.crypto.randomUUID();
  const lowId = 'runtime-low-' + uniqueId;
  const midId = 'runtime-mid-' + uniqueId;
  const highId = 'runtime-high-' + uniqueId;
  const callId = uniqueId;
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify({
        nodes: [
          { id: lowId, label: LABELS.LOW },
          { id: midId, label: LABELS.MID },
          { id: highId, label: LABELS.HIGH }
        ]
      })
    }],
    signal: new AbortController().signal
  });

  const hit = batch.results.find((result) => result.callId === callId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  const value = item.value;
  assert.equal(value.enabled, true);
  const flaggedIds = value.flagged.map((node) => node.id);
  assert.equal(flaggedIds.includes(lowId), true);
  assert.equal(flaggedIds.includes(midId), false);
  assert.equal(flaggedIds.includes(highId), false);
  const lockedIds = value.locked.map((node) => node.id);
  assert.equal(lockedIds.includes(lowId), false);
  assert.equal(lockedIds.includes(midId), true);
  assert.equal(lockedIds.includes(highId), true);

  const assembled = await ctx.systemPrompt.assemble({});
  const promptText = collectStrings(assembled).join('\n');
  assert.equal(promptText.includes(lowId), true);
  assert.equal(promptText.includes(midId), false);
  assert.equal(promptText.includes(highId), false);
}