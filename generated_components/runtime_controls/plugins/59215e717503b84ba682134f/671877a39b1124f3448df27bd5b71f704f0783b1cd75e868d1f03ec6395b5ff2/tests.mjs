// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendToolOutputMemory, formatMemoryContext, normalizeToolOutput } from './index.mjs';

test('positive', async () => {
  const initial = { capacity: 2, entries: [] };
  const seen = [];
  const result = await appendToolOutputMemory({
    memory: initial,
    capacity: 2,
    output: { text: 'synthetic alpha output', images: ['synthetic://image/alpha'] },
    sumarizer: (text) => {
      seen.push(text);
      return 'S:' + text;
    },
    enabled: true
  });
  assert.equal(result.ok, true);
  assert.equal(result.added, true);
  assert.deepEqual(seen, ['synthetic alpha output']);
  assert.equal(result.memory.entries.length, 1);
  assert.equal(result.memory.entries[0].summary, 'S:synthetic alpha output');
  assert.deepEqual(result.memory.entries[0].images, ['synthetic://image/alpha']);
  assert.ok(result.context.includes('[1] summary='));
  assert.ok(result.context.includes('S:synthetic alpha output'));
  assert.ok(result.context.includes('synthetic://image/alpha'));
});

test('negative', async () => {
  const initial = { capacity: 2, entries: [{ summary: 'existing', images: [] }] };
  const beforeContext = formatMemoryContext(initial);
  let calls = 0;
  const result = await appendToolOutputMemory({
    memory: initial,
    capacity: 2,
    output: { text: 'must not be written', images: ['synthetic://image/negative'] },
    sumarizer: () => {
      calls += 1;
      return 'should not happen';
    },
    enabled: false
  });
  assert.equal(result.ok, true);
  assert.equal(result.added, false);
  assert.equal(calls, 0);
  assert.deepEqual(result.memory, initial);
  assert.equal(result.context, beforeContext);
  assert.ok(!result.context.includes('must not be written'));
  assert.ok(!result.context.includes('synthetic://image/negative'));
});

test('fifo capacity keeps newest entries', async () => {
  const first = await appendToolOutputMemory({ capacity: 2, output: { text: 'one' }, sumarizer: (text) => 'S:' + text, enabled: true });
  const second = await appendToolOutputMemory({ memory: first.memory, capacity: 2, output: { text: 'two', images: ['img-2'] }, sumarizer: (text) => 'S:' + text, enabled: true });
  const third = await appendToolOutputMemory({ memory: second.memory, capacity: 2, output: { text: 'three' }, sumarizer: (text) => 'S:' + text, enabled: true });
  assert.equal(third.ok, true);
  assert.equal(third.memory.entries.length, 2);
  assert.deepEqual(third.memory.entries.map((entry) => entry.summary), ['S:two', 'S:three']);
  assert.deepEqual(third.memory.entries[0].images, ['img-2']);
  assert.ok(!third.context.includes('S:one'));
  assert.ok(third.context.includes('S:two'));
  assert.ok(third.context.includes('S:three'));
});

test('missing configuration and capacity conflict stop safely', async () => {
  const missingCapacity = await appendToolOutputMemory({ output: { text: 'x' }, sumarizer: (text) => 'S:' + text, enabled: true });
  assert.equal(missingCapacity.ok, false);
  assert.equal(missingCapacity.added, false);
  assert.equal(missingCapacity.reason, 'missing_required:capacity');
  const missingSummarizer = await appendToolOutputMemory({ capacity: 1, output: { text: 'x' }, enabled: true });
  assert.equal(missingSummarizer.ok, false);
  assert.equal(missingSummarizer.added, false);
  assert.equal(missingSummarizer.reason, 'missing_required:summarizer');
  const base = await appendToolOutputMemory({ capacity: 2, output: { text: 'x' }, sumarizer: (text) => 'S:' + text, enabled: true });
  const mismatch = await appendToolOutputMemory({ memory: base.memory, capacity: 3, output: { text: 'y' }, sumarizer: (text) => 'S:' + text, enabled: true });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.added, false);
  assert.equal(mismatch.reason, 'capacity_mismatch');
  assert.deepEqual(mismatch.memory, base.memory);
});

test('output normalisation validates and copies images', () => {
  const source = { text: 'raw', images: ['img-a'] };
  const normalized = normalizeToolOutput(source);
  source.images.push('img-b');
  assert.deepEqual(normalized.images, ['img-a']);
  let message = '';
  try {
    normalizeToolOutput({ text: 7 });
  } catch (error) {
    message = error?.message ?? '';
  }
  assert.equal(message, 'tool_output_text_must_be_string');
  assert.equal(formatMemoryContext(null), '');
});

export async function runtimeCheck(ctx, assert) {
  const control = ctx.reflect.get('fifoMemControl');
  assert.ok(control, 'fifoMemControl service must be available');
  assert.equal(typeof control.setSumarizer, 'function');
  const runId = globalThis.crypto.randomUUID();
  let calls = 0;
  const seenTexts = [];
  const restoreSumarizer = control.setSumarizer((text) => {
    calls += 1;
    seenTexts.push(text);
    return 'FIFO_RC_S::' + text;
  });
  const callAppend = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'fifoMemAppend', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool call result must be present');
    return hit.result;
  };
  try {
    const before = await ctx.systemPrompt.assemble({});
    const beforeText = JSON.stringify(before);
    const offKey = 'off-' + runId;
    const off = await callAppend({ output: { text: offKey, images: ['synthetic://image/off/' + runId] }, enabled: false });
    assert.equal(off.isError, false, off.error?.message);
    assert.equal(off.value.ok, true);
    assert.equal(off.value.added, false);
    assert.equal(calls, 0);
    const afterOff = await ctx.systemPrompt.assemble({});
    assert.equal(JSON.stringify(afterOff), beforeText);
    const existingCapacity = off.value.memory?.capacity;
    const capacity = Number.isInteger(existingCapacity) && existingCapacity >= 1 ? existingCapacity : 2;
    const positiveText = 'positive-' + runId;
    const positiveImage = 'synthetic://image/positive/' + runId;
    const positive = await callAppend({ output: { text: positiveText, images: [positiveImage] }, capacity: capacity });
    assert.equal(positive.isError, false, positive.error?.message);
    assert.equal(positive.value.ok, true);
    assert.equal(positive.value.added, true);
    assert.equal(calls, 1);
    assert.deepEqual(seenTexts, [positiveText]);
    assert.ok(positive.value.memory.entries.length <= capacity);
    const expectedSummary = 'FIFO_RC_S::' + positiveText;
    const afterPositive = await ctx.systemPrompt.assemble({});
    const afterPositiveText = JSON.stringify(afterPositive);
    assert.ok(afterPositiveText.includes(expectedSummary));
    assert.ok(afterPositiveText.includes(positiveImage));
    assert.ok(afterPositiveText !== beforeText);
    const negativeText = 'negative-' + runId;
    const negative = await callAppend({ output: { text: negativeText, images: ['synthetic://image/negative/' + runId] }, enabled: false });
    assert.equal(negative.isError, false, negative.error?.message);
    assert.equal(negative.value.ok, true);
    assert.equal(negative.value.added, false);
    assert.equal(calls, 1);
    const afterNegative = await ctx.systemPrompt.assemble({});
    assert.equal(JSON.stringify(afterNegative), afterPositiveText);
    assert.ok(!JSON.stringify(afterNegative).includes('FIFO_RC_S::' + negativeText));
    if (capacity <= 4) {
      let lastResult = positive;
      let lastSummary = expectedSummary;
      for (let index = 0; index < capacity; index += 1) {
        const fillText = 'fill-' + index + '-' + runId;
        lastResult = await callAppend({ output: { text: fillText, images: ['synthetic://image/fill/' + index + '/' + runId] }, capacity: capacity });
        assert.equal(lastResult.isError, false, lastResult.error?.message);
        assert.equal(lastResult.value.ok, true);
        assert.equal(lastResult.value.added, true);
        assert.ok(lastResult.value.memory.entries.length <= capacity);
        lastSummary = 'FIFO_RC_S::' + fillText;
      }
      assert.equal(lastResult.value.memory.entries.length, capacity);
      const finalOut = await ctx.systemPrompt.assemble({});
      const finalText = JSON.stringify(finalOut);
      assert.ok(finalText.includes(lastSummary));
      assert.ok(!finalText.includes(expectedSummary));
    }
  } finally {
    restoreSumarizer();
  }
}