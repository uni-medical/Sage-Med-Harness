// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMemoryBank,
  entryKey,
  parseEntryList,
  partitionCandidates,
  recordEntries,
  renderMemoryContext
} from './index.mjs';

test('positive', () => {
  const initial = createMemoryBank();
  assert.equal(initial.entries.length, 0);
  assert.equal(renderMemoryContext(initial), '');
  const step = recordEntries(initial, [
    { id: 'doc:positive:1', summary: 'retrieved similar case A' }
  ]);
  assert.equal(step.added.length, 1);
  assert.equal(step.dupKeys.length, 0);
  assert.equal(step.total, 1);
  assert.equal(initial.entries.length, 0);
  const injected = renderMemoryContext(step.bank);
  assert.ok(injected.includes('doc:positive:1'));
  assert.ok(injected.includes('retrieved similar case A'));
  const checked = partitionCandidates(step.bank, [
    { id: 'doc:positive:1' },
    { id: 'doc:positive:2' }
  ]);
  assert.deepEqual(checked.fresh, [{ id: 'doc:positive:2' }]);
  assert.equal(checked.recorded.length, 1);
  assert.equal(checked.recorded[0].id, 'doc:positive:1');
});

test('negative', () => {
  const bank = createMemoryBank();
  assert.equal(renderMemoryContext(bank), '');
  const candidates = [
    { id: 'doc:negative:1' },
    { id: 'doc:negative:2' }
  ];
  const checked = partitionCandidates(bank, candidates);
  assert.equal(checked.fresh.length, 2);
  assert.deepEqual(checked.fresh, candidates);
  assert.equal(checked.recorded.length, 0);
});

test('record dedup and custom marker', () => {
  const first = recordEntries(createMemoryBank(), [{ id: 'doc:1', summary: 'first' }]);
  const second = recordEntries(first.bank, [
    { id: 'doc:1', summary: 'duplicate' },
    { id: 'doc:2', summary: 'second' }
  ]);
  assert.equal(second.added.length, 1);
  assert.deepEqual(second.dupKeys, ['doc:1']);
  assert.equal(second.total, 2);
  const injected = renderMemoryContext(second.bank);
  assert.ok(injected.includes('first'));
  assert.ok(injected.includes('second'));
  assert.ok(!injected.includes('duplicate'));
  const custom = recordEntries(createMemoryBank(), [{ acc: 'GENE:1', summary: 'annotation' }], { idField: 'acc' });
  assert.equal(custom.added[0].id, 'GENE:1');
});

test('string candidates, JSON list input and invalid boundaries', () => {
  assert.deepEqual(parseEntryList('[1,2]'), [1, 2]);
  assert.throws(() => parseEntryList('not-json'));
  assert.throws(() => parseEntryList(undefined));
  assert.throws(() => recordEntries(createMemoryBank(), [undefined]));
  assert.throws(() => partitionCandidates(createMemoryBank(), 'x'));
  assert.throws(() => renderMemoryContext({}));
  const fallback = recordEntries(createMemoryBank(), [{ b: 2, a: 1 }]);
  assert.equal(entryKey({ a: 1, b: 2 }), fallback.added[0].id);
  const bank = recordEntries(createMemoryBank(), [{ id: 'x:1', summary: 'stored' }]).bank;
  const checked = partitionCandidates(bank, ['x:1', 'x:2']);
  assert.deepEqual(checked.fresh, ['x:2']);
  assert.equal(checked.recorded.length, 1);
  assert.equal(checked.recorded[0].id, 'x:1');
});

function assembledText(value, depth = 0, seen = new Set()) {
  if (value === null || typeof value === 'undefined') return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'object') return '';
  if (depth > 8) return '';
  if (seen.has(value)) return '';
  seen.add(value);
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) parts.push(assembledText(item, depth + 1, seen));
    return parts.join(' ');
  }
  const parts = [];
  for (const key of Object.keys(value)) {
    parts.push(assembledText(value[key], depth + 1, seen));
  }
  return parts.join(' ');
}

export async function runtimeCheck(ctx, assert) {
  const probeId = globalThis.crypto.randomUUID();
  const entryId = 'rc-entry-' + probeId;
  const newId = 'rc-new-' + probeId;
  const summary = 'rc-summary-' + probeId;
  const duplicateSummary = 'rc-duplicate-' + probeId;

  const callTool = async (toolName, args) => {
    const callId = 'rc-call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }
      ],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result missing for ' + toolName);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  try {
    await callTool('medCtxMemReset', {});
    const before = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(!before.includes(summary), 'empty bank must not inject the summary');
    const recorded = await callTool('medCtxMemRecord', {
      entries: [{ id: entryId, summary: summary }]
    });
    assert.equal(recorded.total, 1, 'recorded total should be 1');
    assert.equal(recorded.added.length, 1, 'first record should be added');
    const after = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(after.includes(summary), 'recorded summary must appear in the next prompt context');
    assert.ok(after.includes(entryId), 'recorded id must appear in the next prompt context');
    const duplicate = await callTool('medCtxMemRecord', {
      entries: [{ id: entryId, summary: duplicateSummary }]
    });
    assert.equal(duplicate.total, 1, 'duplicate record must not increase total');
    assert.equal(duplicate.added.length, 0, 'duplicate record must not be added');
    assert.equal(duplicate.dupKeys.length, 1, 'duplicate key must be reported');
    const afterDuplicate = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(!afterDuplicate.includes(duplicateSummary), 'duplicate summary must not replace recorded summary');
    const checked = await callTool('medCtxMemCheck', {
      items: [{ id: entryId }, { id: newId }]
    });
    assert.equal(checked.fresh.length, 1, 'only the new candidate should be fresh');
    assert.equal(checked.fresh[0].id, newId, 'unrecorded candidate must remain fresh');
    assert.equal(checked.recorded.length, 1, 'recorded candidate must be reused');
    assert.equal(checked.recorded[0].id, entryId, 'reused record must match the bank entry');
  } finally {
    await callTool('medCtxMemReset', {});
    const afterReset = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(!afterReset.includes(summary), 'reset must remove the memory bank summary from prompt context');
  }
}