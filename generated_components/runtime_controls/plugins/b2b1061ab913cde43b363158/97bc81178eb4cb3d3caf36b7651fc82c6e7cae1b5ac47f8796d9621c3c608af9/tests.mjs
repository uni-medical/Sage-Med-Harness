// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { filterUnretrievedPatches, renderRetrievedPatchMemory, toolName } from './index.mjs';

function assemblyText(assembly) {
  return JSON.stringify(assembly?.sections ?? []) + '\n' + JSON.stringify(assembly?.contexts ?? []);
}

const KEY_A = '{"x":1,"y":2}';
const KEY_B = '[3,4]';
const KEY_C = '{"x":5,"y":6}';

test('positive', () => {
  const first = filterUnretrievedPatches([{ x: 1, y: 2 }, [3, 4]], []);
  assert.deepEqual(first.filteredCandidates, [{ x: 1, y: 2 }, [3, 4]]);
  assert.deepEqual(first.retrievedKeys, [KEY_A, KEY_B]);
  const second = filterUnretrievedPatches([{ y: 2, x: 1 }, { x: 5, y: 6 }, [3, 4]], first.retrievedKeys);
  assert.deepEqual(second.filteredCandidates, [{ x: 5, y: 6 }]);
  assert.deepEqual(second.retrievedKeys, [KEY_A, KEY_B, KEY_C]);
});

test('negative', () => {
  const prior = [KEY_A];
  const result = filterUnretrievedPatches([{ x: 1, y: 2 }], prior, false);
  assert.deepEqual(result.filteredCandidates, [{ x: 1, y: 2 }]);
  assert.deepEqual(result.retrievedKeys, prior);
});

test('same-round duplicates stay unless seen in a previous round', () => {
  const first = filterUnretrievedPatches([{ x: 9, y: 9 }, { x: 9, y: 9 }], []);
  assert.equal(first.filteredCandidates.length, 2);
  assert.deepEqual(first.retrievedKeys, ['{"x":9,"y":9}']);
  const second = filterUnretrievedPatches([{ x: 9, y: 9 }], first.retrievedKeys);
  assert.deepEqual(second.filteredCandidates, []);
  assert.deepEqual(second.retrievedKeys, ['{"x":9,"y":9}']);
});

test('invalid inputs are rejected', () => {
  assert.throws(() => filterUnretrievedPatches('bad', []));
  assert.throws(() => filterUnretrievedPatches([], 'bad'));
  assert.throws(() => filterUnretrievedPatches([{ x: NaN }], []));
  assert.throws(() => filterUnretrievedPatches([() => 1], []));
  assert.throws(() => filterUnretrievedPatches([], [], 'yes'));
});

test('memory text changes with retrieved keys', () => {
  assert.ok(renderRetrievedPatchMemory([]).includes('no patch coordinates retrieved'));
  assert.ok(renderRetrievedPatchMemory([KEY_A]).includes(KEY_A));
});

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const a = { x: 10, y: 20, tag: 'a-' + uid };
  const b = { x: 11, y: 21, tag: 'b-' + uid };
  const c = { x: 12, y: 22, tag: 'c-' + uid };

  const before = await ctx.systemPrompt.assemble({});
  assert.equal(assemblyText(before).includes(uid), false, 'fresh probe must not be in prompt memory yet');

  const id1 = globalThis.crypto.randomUUID();
  const batch1 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: id1, name: toolName, arguments: JSON.stringify({ candidates: [a, b] }) }],
    signal: new AbortController().signal
  });
  const hit1 = batch1.results.find((entry) => entry.callId === id1);
  assert.ok(hit1, 'first tool result is missing');
  const item1 = hit1.result;
  assert.equal(item1.isError, false, item1.error?.message);
  assert.equal(item1.value.filteredCandidates.length, 2, 'first pass should return fresh coordinates');
  assert.equal(item1.value.retrievedPatchCoordinateKeys.length, 2, 'first pass should record coordinates');

  const id2 = globalThis.crypto.randomUUID();
  const batch2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: id2, name: toolName, arguments: JSON.stringify({ candidates: [a, c] }) }],
    signal: new AbortController().signal
  });
  const hit2 = batch2.results.find((entry) => entry.callId === id2);
  assert.ok(hit2, 'second tool result is missing');
  const item2 = hit2.result;
  assert.equal(item2.isError, false, item2.error?.message);
  assert.equal(item2.value.filteredCandidates.length, 1, 'second pass should drop a previously retrieved coordinate');
  assert.equal(item2.value.filteredCandidates[0].tag, c.tag, 'second pass should keep the fresh coordinate');
  assert.equal(item2.value.retrievedPatchCoordinateKeys.length, 3, 'retrieved memory should accumulate across passes');

  const after = await ctx.systemPrompt.assemble({});
  const afterText = assemblyText(after);
  assert.ok(afterText.includes(a.tag), 'system prompt memory should include earlier retrieved coordinates');
  assert.ok(afterText.includes(c.tag), 'system prompt memory should include newly retrieved coordinates');
}
