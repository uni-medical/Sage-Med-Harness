// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeContex,
  normalizeStatEntry,
  mergeContex,
  appendStats,
  renderContext,
  createStore,
  applyPlugin,
} from './index.mjs';

test('positive', () => {
  const st = normalizeContex({ hypothyses: 'NR4A1 elevated post-treatment', experimantalDesign: 'before/after scRNA' });
  assert.equal(st.hypothyses, 'NR4A1 elevated post-treatment');
  assert.equal(st.hypotheses, 'NR4A1 elevated post-treatment');
  assert.equal(st.hypotheseses, 'NR4A1 elevated post-treatment');
  assert.equal(st.experimantalDesign, 'before/after scRNA');
});

test('negative', () => {
  assert.throws(() => normalizeContex('not-json'), /valid JSON|object/);
  assert.throws(() => normalizeStatEntry({ statistics: { mean: 1 } }), /functionName/);
});

test('contex merge keeps existing fields', () => {
  const a = mergeContex({}, { background: 'immune atlas' });
  const b = mergeContex(a, { hypothyses: 'Treg rises after tx' });
  assert.equal(b.background, 'immune atlas');
  assert.equal(b.hypotheses, 'Treg rises after tx');
  assert.equal(b.hypotheseses, 'Treg rises after tx');
  assert.deepEqual(b.experimantalDesign, undefined);
});

test('stats append preserves order and rejects empty', () => {
  const list = appendStats([], [{ functionName: 'deg_analysis', statistics: { padj: 0.01, log2fc: 2.3 } }]);
  const more = appendStats(list, [{ functionName: 'cell_ratio', statistics: 'Treg 12%; Tcf 34%' }]);
  assert.equal(more.length, 2);
  assert.equal(more[0].functionName, 'deg_analysis');
  assert.equal(more[0].statistics, '{"padj":0.01,"log2fc":2.3}');
  assert.equal(more[1].statistics, 'Treg 12%; Tcf 34%');
});

test('render includes saved context and statistics anchoring text', () => {
  const text = renderContext({ contex: { background: 'tumor atlas', hypothyses: 'Treg increased' }, statistics: [{ functionName: 'deg_analysis', statistics: 'log2fc=2.3' }] });
  assert.ok(text.includes('tumor atlas'));
  assert.ok(text.includes('Treg increased'));
  assert.ok(text.includes('deg_analysis'));
  assert.ok(text.includes('log2fc=2.3'));
});

test('render empty state is empty', () => {
  assert.equal(renderContext({ contex: {}, statistics: [] }), '');
});

test('store isolates sessions', () => {
  const s = createStore();
  s.setContext('a', { background: 'A study' });
  s.addStats('b', [{ functionName: 'f', statistics: { x: 1 } }]);
  assert.equal(s.get('a').contex.background, 'A study');
  assert.equal(s.get('b').contex.background, undefined);
  assert.equal(s.get('b').statistics.length, 1);
});

export async function runtimeCheck(ctx, assert) {
  const created = [];
  try {
    const before = await ctx.systemPrompt.assemble({});
    const beforeText = (before?.contexts || []).map((c) => c.text || '').join('\n');
    const sid = 'rc-' + Math.random().toString(36);

    const batch1 = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: `${sid}-1`, name: 'scchat-ctxmem-save-context', arguments: JSON.stringify({ background: `unique background ${sid}`, hypothyses: `unique hypothesis ${sid}`, experimantalDesign: 'paired design' }) },
      ],
      signal: new AbortController().signal,
    });
    const hit1 = batch1.results.find((r) => r.callId === `${sid}-1`);
    assert.ok(hit1);
    assert.equal(hit1.result.isError, false, hit1.result.error?.message);
    assert.equal(hit1.result.value.saved, true);

    const batch2 = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: `${sid}-2`, name: 'scchat-ctxmem-record-stats', arguments: JSON.stringify({ functionName: 'deg_analysis', statistics: { padj: 0.01, log2fc: 2.3 }, note: 'tumor vs control' }) },
      ],
      signal: new AbortController().signal,
    });
    const hit2 = batch2.results.find((r) => r.callId === `${sid}-2`);
    assert.ok(hit2);
    assert.equal(hit2.result.isError, false, hit2.result.error?.message);
    assert.equal(hit2.result.value.recorded, true);

    const after = await ctx.systemPrompt.assemble({});
    const ctxText = (after?.contexts || []).find((c) => c.name === 'scChatCtxMem-context') || (after?.sections || []).find((c) => c.name === 'scChatCtxMem-context');
    const text = (ctxText?.text || '') + '\n' + (after?.contexts || []).map((c) => c.text || '').join('\n');
    assert.ok(text.envelope || text.includes(`unique background ${sid}`));
    assert.ok(text.includes(`unique hypothesis ${sid}`));
    assert.ok(text.includes('deg_analysis'));
    assert.ok(text.includes('log2fc'));
  } finally {
    for (const r of created) { try { await r(); } catch {} }
  }
}
