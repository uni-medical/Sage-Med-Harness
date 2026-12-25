// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as newNodeUUID } from 'node:crypto';
import {
  TOOL_NAME,
  classifyInfoRequest,
  normalizeAvailableItems,
  normalizeRoundAvailability,
  createRequestState,
  applyParserGate
} from './index.mjs';

const ITEMS = [
  { id: 'detailed_treatment_history', label: 'detailed treatment history', availableFromRound: 3 },
  { id: 'family_history', label: 'family history' },
  { id: 'lab_results', label: 'laboratory results' }
];
const R2 = { currentRound: 2, rules: [] };
const R3 = { currentRound: 3, rules: [] };
const VALID_CASE = {
  requestText: 'Please provide the detailed treatment history.',
  availableItems: ITEMS,
  roundAvailability: R3
};

test('positive', () => {
  const mapping = classifyInfoRequest(VALID_CASE);
  assert.equal(mapping.classification, 'released');
  assert.equal(mapping.valid, true);
  assert.equal(mapping.matchedItemId, 'detailed_treatment_history');
  assert.equal(mapping.releasedItemId, 'detailed_treatment_history');
  const next = applyParserGate(createRequestState(), mapping);
  assert.deepEqual(next.releasedItems, ['detailed_treatment_history']);
  assert.equal(next.redirectMessage, null);
});

test('negative', () => {
  const mapping = classifyInfoRequest(VALID_CASE);
  assert.equal(mapping.classification, 'released');
  const enabled = applyParserGate(createRequestState(), mapping, true);
  const disabled = applyParserGate(createRequestState(), mapping, false);
  assert.deepEqual(enabled.releasedItems, ['detailed_treatment_history']);
  assert.deepEqual(disabled.releasedItems, []);
  assert.equal(disabled.releasedItems.length === enabled.releasedItems.length, false);
});

test('invalid and similar-only requests release nothing', () => {
  const unavailable = classifyInfoRequest({
    requestText: 'Please provide the detailed treatment history.',
    availableItems: ITEMS,
    roundAvailability: R2
  });
  assert.equal(unavailable.classification, 'invalid');
  assert.equal(unavailable.reason, 'not_available');
  assert.equal(unavailable.matchedItemId, 'detailed_treatment_history');
  let next = applyParserGate(createRequestState(), unavailable);
  assert.deepEqual(next.releasedItems, []);
  assert.equal(next.redirectMessage, null);

  const noMatch = classifyInfoRequest({
    requestText: 'What is the favorite color',
    availableItems: ITEMS,
    roundAvailability: R3
  });
  assert.equal(noMatch.classification, 'invalid');
  assert.equal(noMatch.reason, 'no_match');
  next = applyParserGate(createRequestState(), noMatch);
  assert.deepEqual(next.releasedItems, []);

  const similar = classifyInfoRequest({
    requestText: 'Can you provide treatment details',
    availableItems: ITEMS,
    roundAvailability: R3
  });
  assert.equal(similar.classification, 'redirect');
  assert.equal(similar.similarItemId, 'detailed_treatment_history');
  assert.deepEqual(similar.similarItemIds, ['detailed_treatment_history']);
  assert.ok(similar.redirectMessage.includes('detailed_treatment_history'));
  next = applyParserGate(createRequestState(), similar);
  assert.deepEqual(next.releasedItems, []);
  assert.ok(next.redirectMessage.includes('similar only to'));
});

test('round availability rules withhold an item until its round', () => {
  const items = [{ id: 'family_history', label: 'family history' }];
  const at2 = classifyInfoRequest({
    requestText: 'family history',
    availableItems: items,
    roundAvailability: { currentRound: 2, rules: [{ itemId: 'family_history', fromRound: 3 }] }
  });
  assert.equal(at2.classification, 'invalid');
  assert.equal(at2.reason, 'not_available');
  assert.equal(at2.availableFromRound, 3);
  const at3 = classifyInfoRequest({
    requestText: 'family history',
    availableItems: items,
    roundAvailability: { currentRound: 3, rules: [{ itemId: 'family_history', fromRound: 3 }] }
  });
  assert.equal(at3.classification, 'released');
  assert.equal(at3.releasedItemId, 'family_history');
});

test('JSON string arguments and alternative labels are accepted', () => {
  const items = [{ id: 'labs', label: 'lab results', altNames: ['blood counts'] }];
  const mapping = classifyInfoRequest({
    requestText: 'Please show blood counts',
    availableItems: JSON.stringify(items),
    roundAvailability: JSON.stringify({ currentRound: 1 })
  });
  assert.equal(mapping.classification, 'released');
  assert.equal(mapping.releasedItemId, 'labs');
});

test('state preserves released items, avoids duplicates and clears stale redirect guidance', () => {
  let state = createRequestState();
  state = applyParserGate(state, classifyInfoRequest(VALID_CASE));
  assert.deepEqual(state.releasedItems, ['detailed_treatment_history']);

  const repeat = classifyInfoRequest({
    requestText: 'Please provide the detailed treatment history.',
    availableItems: ITEMS,
    roundAvailability: R3,
    releasedItems: state.releasedItems
  });
  assert.equal(repeat.classification, 'released');
  assert.equal(repeat.alreadyReleased, true);
  state = applyParserGate(state, repeat);
  assert.deepEqual(state.releasedItems, ['detailed_treatment_history']);

  const similar = classifyInfoRequest({
    requestText: 'treatment details',
    availableItems: ITEMS,
    roundAvailability: R3,
    releasedItems: state.releasedItems
  });
  state = applyParserGate(state, similar);
  assert.deepEqual(state.releasedItems, ['detailed_treatment_history']);
  assert.ok(state.redirectMessage.includes('similar only to'));

  const noMatch = classifyInfoRequest({
    requestText: 'frobnix quasor',
    availableItems: ITEMS,
    roundAvailability: R3,
    releasedItems: state.releasedItems
  });
  state = applyParserGate(state, noMatch);
  assert.deepEqual(state.releasedItems, ['detailed_treatment_history']);
  assert.equal(state.redirectMessage, null);
});

test('ambiguous exact matches are not released', () => {
  const items = [
    { id: 'a_history', label: 'treatment history' },
    { id: 'b_history', label: 'treatment history' }
  ];
  const mapping = classifyInfoRequest({
    requestText: 'treatment history',
    availableItems: items,
    roundAvailability: { currentRound: 1 }
  });
  assert.equal(mapping.classification, 'invalid');
  assert.equal(mapping.reason, 'ambiguous_match');
  assert.deepEqual(mapping.matchedItemIds, ['a_history', 'b_history']);
  const next = applyParserGate(createRequestState(), mapping);
  assert.deepEqual(next.releasedItems, []);
});

test('malformed inputs are rejected', () => {
  assert.throws(() => normalizeAvailableItems({}), /must be an array/);
  assert.throws(
    () => normalizeAvailableItems([{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }]),
    /available item id/
  );
  assert.throws(() => normalizeRoundAvailability({ rules: [] }), /currentRound/);
  assert.throws(
    () => classifyInfoRequest({ requestText: '', availableItems: ITEMS, roundAvailability: R3 }),
    /requestText/
  );
});

function nextUniqueToken() {
  if (typeof globalThis !== 'undefined' && globalThis && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return newNodeUUID();
}

async function executeTool(ctx, assert, suffix, tag, args) {
  const callId = tag + '_' + suffix;
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool result missing for ' + callId);
  const item = hit.result;
  assert.equal(item.isError, false, item.error ? item.error.message : 'tool returned error');
  return item.value;
}

export async function runtimeCheck(ctx, assert) {
  const suffix = nextUniqueToken().replace(/-/g, '');
  const earlyId = 'runtime_early_' + suffix;
  const lateId = 'runtime_late_' + suffix;
  const earlyLabel = 'runtime early item ' + suffix;
  const lateLabel = 'runtime late item ' + suffix;
  const catalogue = [
    { id: earlyId, label: earlyLabel },
    { id: lateId, label: lateLabel, availableFromRound: 3 }
  ];
  const before = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(!before.includes(earlyId), 'fresh item must not already appear in assembled prompt');

  const valid = await executeTool(ctx, assert, suffix, 'valid', {
    requestText: 'Please provide ' + earlyLabel,
    availableItems: catalogue,
    roundAvailability: { currentRound: 3, rules: [] }
  });
  assert.equal(valid.mapping.classification, 'released');
  assert.equal(valid.mapping.releasedItemId, earlyId);
  assert.equal(valid.releasedItems.includes(earlyId), true);
  const afterValid = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterValid.includes(earlyId), 'released item ID must appear in assembled system prompt');
  assert.ok(!afterValid.includes(lateId), 'withheld item must not appear in assembled system prompt');

  const late = await executeTool(ctx, assert, suffix, 'late', {
    requestText: 'Please provide ' + lateLabel,
    availableItems: catalogue,
    roundAvailability: { currentRound: 2, rules: [] }
  });
  assert.equal(late.mapping.classification, 'invalid');
  assert.equal(late.mapping.reason, 'not_available');
  assert.equal(late.releasedItems.includes(lateId), false);
  const countBeforeSimilar = late.releasedItems.length;

  const similar = await executeTool(ctx, assert, suffix, 'similar', {
    requestText: 'Please provide runtime early details',
    availableItems: catalogue,
    roundAvailability: { currentRound: 3, rules: [] }
  });
  assert.equal(similar.mapping.classification, 'redirect');
  assert.equal(similar.releasedItems.length, countBeforeSimilar);
  assert.ok(typeof similar.redirectMessage === 'string' && similar.redirectMessage.includes('similar only to'));
  const afterSimilar = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterSimilar.includes('similar only to'), 'redirect guidance must appear in assembled prompt');

  const noMatch = await executeTool(ctx, assert, suffix, 'nomatch', {
    requestText: 'What is frobnix quasor',
    availableItems: catalogue,
    roundAvailability: { currentRound: 3, rules: [] }
  });
  assert.equal(noMatch.mapping.classification, 'invalid');
  assert.equal(noMatch.mapping.reason, 'no_match');
  assert.equal(noMatch.releasedItems.length, countBeforeSimilar);
  const afterInvalid = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterInvalid.includes(earlyId), 'existing released item must remain in prompt');
  assert.ok(!afterInvalid.includes('similar only to'), 'stale redirect guidance must be cleared');

  const badCallId = 'bad_' + suffix;
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badCallId,
      name: TOOL_NAME,
      arguments: JSON.stringify({ requestText: 'x', availableItems: 'not-json', roundAvailability: { currentRound: 1 } })
    }],
    signal: new AbortController().signal
  });
  const badHit = badBatch.results.find((entry) => entry.callId === badCallId);
  assert.ok(badHit, 'bad-input result missing');
  assert.equal(badHit.result.isError, true);
  assert.ok(badHit.result.error && typeof badHit.result.error.message === 'string');
}
