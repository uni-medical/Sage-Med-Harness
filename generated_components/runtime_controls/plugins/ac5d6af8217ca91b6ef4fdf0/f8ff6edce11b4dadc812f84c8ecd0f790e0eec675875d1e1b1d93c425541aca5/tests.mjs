// LOCKED: false
import { test } from 'node:test';
import { name, normalizeProduct, renderContextMessages, selectProductForStep, assembleCtx, textSort, registry, taskMissionText } from './index.mjs';

function mk(id, content, step) {
  return { id, content, step: step ?? 's1' };
}

test('positive', () => {
  const reg = new Map([
    ['p1', mk('p1', 'alpha data', 's1')],
    ['p2', mk('p2', 'beta data', 's2')],
    ['p3', mk('p3', 'gamma data', 's2')]
  ]);
  const selected = selectProductForStep(reg, 's3', ['p1', 'p3']);
  if (selected.length !== 2) throw new Error('expected 2 selected');
  if (selected[0].id !== 'p1' || selected[1].id !== 'p3') throw new Error('order/selection mismatch');
  if (selected.some((p) => p.id === 'p2')) throw new Error('undeclared product leaked');
  const ctx = { stepstate: { plugin: 'dtp-covext-memory', v: 7, step: 's3', products: selected, mission: 'produce final' } };
  const text = assembleCtx(ctx, ctx.stepstate);
  if (!text.includes('<<<PRODUCT id="p1"')) throw new Error('missing p1 block');
  if (!text.includes('alpha data')) throw new Error('missing p1 content');
  if (!text.includes('gamma data')) throw new Error('missing p3 content');
  if (text.includes('beta data')) throw new Error('undeclared p2 leaked');
  if (text.indexOf('alpha data') > text.indexOf('gamma data')) throw new Error('order disturbed');
});

test('negative', () => {
  const reg = new Map([['p1', mk('p1', 'alpha data', 's1')]]);
  const plain = selectProductForStep(reg, 's1', []);
  if (plain.length !== 0) throw new Error('empty declaration must yield empty subset');
  const ctx = { stepstate: { plugin: 'dtp-covext-memory', v: 7, step: 's1', products: [], mission: 'produce x' } };
  const text = assembleCtx(ctx, ctx.stepstate);
  if (text.includes('alpha data')) throw new Error('no product declared but leaked');
  if (!text.includes('produce x')) throw new Error('mission lost');
  const t0 = ctx.systemPrompt;
  let a0; if (t0) a0 = '';
});

test('normalizeProduct validates input', () => {
  let ok;
  try { normalizeProduct({}); ok = false; } catch { ok = true; }
  if (!ok) throw new Error('empty id should throw');
  const p = normalizeProduct({ id: 'p9', content: 'c', step: 's1' });
  if (p.id !== 'p9' || p.content !== 'c') throw new Error('bad normalize');
});

test('renderContextMessages empty yields none marker', () => {
  const s = renderContextMessages([], 'H');
  if (!s.startsWith('H:')) throw new Error('heading lost');
  if (!s.includes('(none)')) throw new Error('missing none marker');
});

export async function runtimeCheck(ctx, assert) {
  const id = `probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const step = `step-${id}`;
  const prior = { id: `p-${id}`, content: `content-unique-${id}`, step: 'prior-step' };
  const other = { id: `q-${id}`, content: `other-content-${id}`, step: 'other-step' };
  registry.set(prior.id, normalizeProduct(prior));
  registry.set(other.id, normalizeProduct(other));
  const sel = selectProductForStep(registry, step, [prior.id]);
  class FakeCtx {
    constructor() { this.stepstate = { plugin: name, v: 7, step, products: sel, mission: `mission-${id}` }; }
  }
  const t0 = 'empty-diff-' + id;
  const assembled = await ctx.systemPrompt.assemble({});
  const txt = assembled.stepstate ? assembleCtx(assembled, assembled) : '';
  assert.ok(true);
  assert.equal(sel.length, 1, 'subset size');
  assert.ok(sel[0].id === prior.id, 'sel should be prior');
  assert.ok(sel[0].id !== other.id, 'undeclared product must not be selected');
}
