// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAugmentedPrompt, semanticRetrieve, tagOverlapCount, TASK_TOOL_NAME } from './index.mjs';

test('positive', () => {
  const records = [
    { semanticScore: 0.9, tags: ['room'], constraintPatterns: ['PATIENT-A'], codeStructures: ['CODE-A'], solution: 'SOLUTION-A' },
    { semanticScore: 0.5, tags: ['room', 'capacity'], constraintPatterns: ['PATIENT-B'], codeStructures: ['CODE-B'], solution: 'SOLUTION-B' }
  ];
  const out = buildAugmentedPrompt({
    objective: 'room capacity scheduling',
    constraints: 'room capacity',
    records,
    ragEnabled: true
  });
  assert.equal(out.ragEnabled, true);
  assert.equal(out.selectedCount, 2);
  assert.ok(out.guidance.includes('PATIENT-B'));
  assert.ok(out.guidance.includes('CODE-B'));
  assert.ok(out.guidance.indexOf('PATIENT-B') < out.guidance.indexOf('PATIENT-A'));
  assert.equal(out.guidance.includes('SOLUTION-'), false);
});

test('negative', () => {
  const records = [
    { semanticScore: 0.9, tags: ['room'], constraintPatterns: ['PATIENT-A'], codeStructures: ['CODE-A'] }
  ];
  const out = buildAugmentedPrompt({
    objective: 'room scheduling',
    constraints: 'room',
    records,
    ragEnabled: false
  });
  assert.equal(out.ragEnabled, false);
  assert.equal(out.guidance, '');
  assert.equal(out.selectedCount, 0);
  assert.equal(out.constraintPatterns.length, 0);
  assert.equal(out.codeStructures.length, 0);
});

test('semantic-retrieve-orders-by-provided-score', () => {
  const records = [
    { semanticScore: 0.2, tags: ['a'], constraintPatterns: ['P1'], codeStructures: ['S1'] },
    { semanticScore: 0.8, tags: ['b'], constraintPatterns: ['P2'], codeStructures: ['S2'] },
    { semanticScore: 0.5, tags: ['c'], constraintPatterns: ['P3'], codeStructures: ['S3'] }
  ];
  const retrieved = semanticRetrieve(records, 2);
  assert.equal(retrieved.length, 2);
  assert.equal(retrieved[0].constraintPatterns[0], 'P2');
  assert.equal(retrieved[1].constraintPatterns[0], 'P3');
});

test('tag-overlap-counts-distinct-normalized-tags', () => {
  assert.equal(tagOverlapCount(['Room', 'capacity', 'room'], 'room capacity', ''), 2);
  assert.equal(tagOverlapCount(['other'], 'room capacity', ''), 0);
});

test('invalid-input-rejected', () => {
  assert.throws(() => buildAugmentedPrompt({
    objective: 'x',
    constraints: 'y',
    records: [{ semanticScore: '0.9', tags: ['a'], constraintPatterns: ['p'], codeStructures: ['s'] }],
    ragEnabled: true
  }), /semanticScore/);
  assert.throws(() => semanticRetrieve([], 0), /candidateLimit/);
});

function readPromptText(assembled) {
  const chunks = [];
  const collect = (value) => {
    if (typeof value === 'string') {
      chunks.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    if (value && typeof value === 'object') {
      if (typeof value.text === 'string') chunks.push(value.text);
      else if (typeof value.content === 'string') chunks.push(value.content);
    }
  };
  collect(assembled?.sections);
  collect(assembled?.contexts);
  return chunks.join('\n');
}

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const onPattern = `GUIT-PATIENT-${runId}`;
  const onStructure = `GUIT-STRUCT-${runId}`;
  const onSolution = `GUIT-SOLUTION-${runId}`;
  const offPattern = `GUIT-OFF-PATIENT-${runId}`;
  const offStructure = `GUIT-OFF-STRUCT-${runId}`;

  const callTool = async (input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TASK_TOOL_NAME,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value?.accepted, true);
    return item.value;
  };

  try {
    const onValue = await callTool({
      objective: 'room capacity scheduling',
      constraints: 'room capacity',
      records: [{
        semanticScore: 0.9,
        tags: ['room', 'capacity'],
        constraintPatterns: [onPattern],
        codeStructures: [onStructure],
        solution: onSolution
      }],
      ragEnabled: true
    });
    assert.equal(onValue.ragEnabled, true);
    assert.equal(onValue.injected, true);
    assert.ok(onValue.guidance.includes(onPattern));

    const onText = readPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(onText.includes(onPattern));
    assert.ok(onText.includes(onStructure));
    assert.equal(onText.includes(onSolution), false);

    const offValue = await callTool({
      objective: 'room capacity scheduling',
      constraints: 'room capacity',
      records: [{
        semanticScore: 0.9,
        tags: ['room', 'capacity'],
        constraintPatterns: [offPattern],
        codeStructures: [offStructure]
      }],
      ragEnabled: false
    });
    assert.equal(offValue.ragEnabled, false);
    assert.equal(offValue.injected, false);
    assert.equal(offValue.guidance, '');

    const offText = readPromptText(await ctx.systemPrompt.assemble({}));
    assert.equal(offText.includes(offPattern), false);
    assert.equal(offText.includes(offStructure), false);
    assert.equal(offText.includes(onPattern), false);
  } finally {
    try {
      await callTool({ objective: '', constraints: '', records: [], ragEnabled: false });
    } catch (error) {
      void error;
    }
  }
}