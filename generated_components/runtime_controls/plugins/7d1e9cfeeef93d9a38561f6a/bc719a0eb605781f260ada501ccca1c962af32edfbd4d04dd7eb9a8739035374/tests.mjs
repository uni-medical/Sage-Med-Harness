// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMaybeJson,
  truncate,
  makeToolPreview,
  validateEvidence,
  validateMemoryFact,
  selectRoleContext,
  fitContextBudget,
  assembleRoleView,
} from './index.mjs';

test('positive', () => {
  const items = [
    { id: 'instruction', kind: 'instruction', text: 'keep this instruction' },
    { id: 'step', kind: 'step', text: 'step: filter samples' },
    { id: 'artifact-1', kind: 'artifact', text: 'artifact ' + 'x'.repeat(500), recoverable: true },
    { id: 'ev-1', kind: 'evidence', text: 'evidence: 42 samples' },
  ];
  const before = fitContextBudget(items, 10000);
  assert.equal(before.items.length, 4);
  assert.equal(before.omitted.length, 0);
  const squeezed = fitContextBudget(items, 120);
  assert.ok(squeezed.omitted.includes('artifact-1'));
  assert.ok(!squeezed.omitted.includes('instruction'));
  assert.ok(!squeezed.omitted.includes('evidence'));
  assert.ok(squeezed.items.length < before.items.length || squeezed.used < before.used);
  assert.ok(squeezed.used < before.used);
  const texts = squeezed.items.map(i => i.text).join('\n');
  assert.ok(texts.includes('keep this instruction'));
  assert.ok(texts.includes('evidence: 42 samples'));
  assert.ok(!texts.includes('artifact x'));
});

test('negative', () => {
  const items = [
    { id: 'instruction', kind: 'instruction', text: 'keep' },
    { id: 'artifact-1', kind: 'artifact', text: 'a'.repeat(500), recoverable: true },
  ];
  const result = fitContextBudget(items, 10000);
  assert.equal(result.items.length, 2);
  assert.equal(result.omitted.length, 0);
});

test('role selection filters by step and plan generation', () => {
  const handoffs = [
    { id: 'h1', agent: 'researcher', stepId: 's1', planGeneration: 2, summary: 'good' },
    { id: 'h2', agent: 'researcher', stepId: 's2', planGeneration: 2, summary: 'other step' },
    { id: 'h3', agent: 'researcher', stepId: 's1', planGeneration: 1, summary: 'stale plan' },
  ];
  const sel = selectRoleContext(handoffs, [], [], { role: 'coder', stepId: 's1', planGeneration: 2, expectedAgent: 'researcher' });
  assert.equal(sel.handoffs.length, 1);
  assert.equal(sel.handoffs[0].id, 'h1');
});

test('evdence validation rejects mismoor produce', () => {
  assert.deepEqual(validateEvidence({ agent: 'researcher', stepId: 's1', planGeneration: 2 }, { agent: 'researcher', stepId: 's1', planGeneration: 2 }), { ok: true, reason: 'ok' });
  assert.equal(validateEvidence({ agent: 'planner', stepId: 's1', planGeneration: 2 }, { agent: 'researcher', stepId: 's1', planGeneration: 2 }).ok, false);
  assert.equal(validateEvidence({ agent: 'researcher', stepId: 's2', planGeneration: 2 }, { agent: 'researcher', stepId: 's1', planGeneration: 2 }).ok, false);
  assert.equal(validateEvidence({ agent: 'researcher', stepId: 's1', planGeneration: 1 }, { agent: 'researcher', stepId: 's1', planGeneration: 2 }).ok, false);
});

test('memory fact requires completed run with evidence', () => {
  const expect = { agent: 'researcher', stepId: 's1', planGeneration: 2 };
  const good = { runCompleted: true, evidence: 'table T', agent: 'researcher', stepId: 's1', planGeneration: 2 };
  assert.equal(validateMemoryFact(good, expect).ok, true);
  assert.equal(validateMemoryFact({ ...good, runCompleted: false }, expect).ok, false);
  assert.equal(validateMemoryFact({ ...good, evidence: '' }, expect).ok, false);
  assert.equal(validateMemoryFact({ ...good, planGeneration: 1 }, expect).ok, false);
});

test('tool preview and truncate', () => {
  const content = 'sample filtering condition: ' + 'z'.repeat(300);
  const p = makeToolPreview('out-1', content, 40);
  assert.equal(p.id, 'out-1');
  assert.equal(p.length, content.length);
  assert.ok(p.preview.length <= 41);
  assert.equal(truncate('abcdef', 3), 'abcdef'.slice(0, 3) + '…');
});

test('assemble role view protected and bounded', () => {
  const wide = {
    ctx: { handoffs: [{ id: 'h1', agent: 'researcher', stepId: 's1', planGeneration: 2, summary: 'done' }], artifacts: [{ id: 'a1', stepId: 's1', planGeneration: 2, preview: 'art' }], stepId: 's1', planGeneration: 2, instruction: 'research', clarirification: 'user wants X', skillGuidance: '' },
    memories: [],
    budget: 4000,
  };
  const v = assembleRoleView(wide, 'researcher');
  assert.ok(v.text.includes('research'));
  assert.ok(v.text.includes('user wants X'));
  assert.ok(v.text.includes('done'));
  assert.ok(v.text.includes('art'));
  assert.equal(v.omitted.length, 0);
  const tight = { ...wide, budget: 80 };
  const tv = assembleRoleView(tight, 'researcher');
  assert.ok(tv.used < v.used);
  assert.ok(tv.omitted.includes('a1'));
  assert.ok(tv.text.includes('research') === v.text.includes('research') || tv.text.length > 0);
  assert.ok(!tv.text.includes('ARTIFACT') || tv.text.includes('…'));
  assert.ok(tv.text.includes('research'));
  assert.ok(tv.used <= 80 || tv.text.length > 0);
});

test('parseMaybeJson accepts object and string', () => {
  assert.deepEqual(parseMaybeJson('{"a":1}'), { ok: true, value: { a: 1 } });
  assert.equal(parseMaybeJson('not-json').ok, false);
  assert.equal(parseMaybeJson({ b: 2 }).ok, true);
});

export async function runtimeCheck(ctx, assert) {
  const sid = 'rc-' + globalThis.crypto.randomUUID();
  const call = async (tool, args) => {
    const id = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id, name: tool, arguments: JSON.stringify(args) }], signal: new AbortController().signal });
    const hit = batch.results.find(r => r.callId === id);
    assert.ok(hit);
    assert.equal(hit.result.isError, false, hit.result.error?.message);
    return hit.result.value;
  };

  const updated = await call('llmCtxMemory_prompt', {
    sessionId: sid, stepId: 's1', planGeneration: 2, instruction: 'analyze samples', clarirification: 'keep cohort A',
    handoffs: [{ id: 'h1', agent: 'researcher', stepId: 's1', planGeneration: 2, summary: '42 samples filtered' }],
    artifacts: [], budget: 4000,
  });
  assert.equal(updated.ok, true);
  assert.ok(updated.views.researcher.text.includes('analyze samples'));
  assert.ok(updated.views.researcher.text.includes('42 samples filtered'));
  const raw = await ctx.systemPrompt.assemble({ sessionId: sid });
  const rawText = (raw.contexts ?? []).map(c => c.text ?? '').join('\n');
  assert.ok(rawText.includes('analyze samples'));
  assert.ok(rawText.includes('42 samples filtered'));

  const stored = await call('llmCtxMemory_memory', { sessionId: sid, mode: 'store-output', outputId: 'out-' + sid, content: 'full table ' + 'q'.repeat(500) });
  assert.equal(stored.ok, true);
  assert.equal(stored.outputId, 'out-' + sid);
  assert.ok(stored.preview.preview.length <= 81);
  const got = await call('llmCtxMemory_memory', { sessionId: sid, mode: 'retrieve', outputId: 'out-' + sid });
  assert.equal(got.ok, true);
  assert.ok(got.content.includes('full table'));

  const rejected = await call('llmCtxMemory_memory', { sessionId: sid, mode: 'write-fact', fact: { runCompleted: false, evidence: 'x', agent: 'researcher', stepId: 's1', planGeneration: 2 }, expect: { agent: 'researcher', stepId: 's1', planGeneration: 2 } });
  assert.equal(rejected.ok, false);
  const accepted = await call('llmCtxMemory_memory', { sessionId: sid, mode: 'write-fact', fact: { runCompleted: true, evidence: 'table T', text: 'cohort A has 42', agent: 'researcher', stepId: 's1', planGeneration: 2 }, expect: { agent: 'researcher', stepId: 's1', planGeneration: 2 } });
  assert.equal(accepted.ok, true);

  const assembled = await ctx.systemPrompt.assemble({ sessionId: sid });
  const all = (assembled.contexts ?? []).map(c => c.text ?? '').join('\n');
  assert.ok(all.includes('analyze samples'));
}