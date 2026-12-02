// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeAnswer,
  agreeExact,
  tokenF1,
  agreeF1,
  agree,
  resolveRegion,
  padBox,
  zoomTargetSize,
  createViewContext,
  addView,
  getView,
  checkConsistency,
  buildReconcileContext,
  closeViewContext,
  summarizeContext,
  apply,
  name,
  inject,
} from './index.mjs';

/* ---------------- normalizeAnswer ---------------- */

test('normalizeAnswer removes punctuation, articles, casefolds', () => {
  assert.equal(normalizeAnswer('The Lung, is NORMAL.'), 'lung is normal');
  assert.equal(normalizeAnswer('A nodule'), 'nodule');
  assert.equal(normalizeAnswer('an AN swer'), 'swer');
});

test('normalizeAnswer canonicalises polarity terms', () => {
  assert.equal(normalizeAnswer('Yes'), 'yes');
  assert.equal(normalizeAnswer('yeah'), 'yes');
  assert.equal(normalizeAnswer('No'), 'no');
  assert.equal(normalizeAnswer('absent'), 'no');
  assert.equal(normalizeAnswer('present'), 'yes');
});

test('normalizeAnswer rejects non-string', () => {
  assert.throws(() => normalizeAnswer(42), TypeError);
  assert.throws(() => normalizeAnswer(null), TypeError);
});

test('normalizeAnswer empty string yields empty', () => {
  assert.equal(normalizeAnswer('   '), '');
  assert.equal(normalizeAnswer('...'), '');
});

/* ---------------- agreeExact ---------------- */

test('agreeExact matches after normalization', () => {
  assert.equal(agreeExact('Yes.', 'yes'), true);
  assert.equal(agreeExact('The nodule', 'nodule'), true);
  assert.equal(agreeExact('yes', 'no'), false);
});

/* ---------------- tokenF1 ---------------- */

test('tokenF1 identical strings is 1', () => {
  assert.equal(tokenF1('left lung', 'left lung'), 1);
});

test('tokenF1 partial overlap', () => {
  // a: left lung, b: left lung base -> overlap 2, precision 2/3, recall 1
  const f1 = tokenF1('left lung', 'left lung base');
  assert.ok(Math.abs(f1 - (2 * (2 / 3) * 1) / ((2 / 3) + 1)) < 1e-9);
});

test('tokenF1 disjoint is 0', () => {
  assert.equal(tokenF1('alpha', 'beta'), 0);
});

test('tokenF1 both empty is 1, one empty is 0', () => {
  assert.equal(tokenF1('', ''), 1);
  assert.equal(tokenF1('x', ''), 0);
});

test('tokenF1 handles repeated tokens', () => {
  // 用非冠词 token，避免 normalizeAnswer 去冠词后两侧都变空串（命名单侧重复）。
  // a: x x, b: x -> overlap 1, precision 1, recall 1/2
  const f1 = tokenF1('x x', 'x');
  assert.ok(Math.abs(f1 - (2 * 1 * 0.5) / 1.5) < 1e-9);
});

/* ---------------- agreeF1 ---------------- */

test('agreeF1 threshold behaviour', () => {
  assert.equal(agreeF1('left lung', 'left lung', 0.9), true);
  assert.equal(agreeF1('left lung', 'right lung', 0.9), false);
});

test('agreeF1 rejects invalid theta', () => {
  assert.throws(() => agreeF1('a', 'a', -0.1), RangeError);
  assert.throws(() => agreeF1('a', 'a', 1.1), RangeError);
  assert.throws(() => agreeF1('a', 'a', NaN), RangeError);
});

/* ---------------- agree ---------------- */

test('agree dispatches by kind', () => {
  assert.equal(agree('Yes', 'yes', { kind: 'closed' }), true);
  assert.equal(agree('left lung', 'left lung base', { kind: 'open', theta: 0.5 }), true);
  assert.equal(agree('left lung', 'left lung base', { kind: 'open', theta: 0.99 }), false);
});

test('agree rejects unknown kind', () => {
  assert.throws(() => agree('a', 'a', { kind: 'weird' }), TypeError);
});

/* ---------------- resolveRegion ---------------- */

test('resolveRegion accepts valid box', () => {
  const r = resolveRegion({ u1: 10, v1: 10, u2: 60, v2: 60 }, { width: 100, height: 100 });
  assert.equal(r.source, 'self');
  assert.equal(r.valid, true);
  assert.deepEqual(r.box, { u1: 10, v1: 10, u2: 60, v2: 60 });
});

test('resolveRegion falls back to center on degenerate box', () => {
  const r = resolveRegion({ u1: 50, v1: 50, u2: 50, v2: 50 }, { width: 100, height: 100 });
  assert.equal(r.source, 'center');
  assert.equal(r.valid, false);
  assert.deepEqual(r.box, { u1: 25, v1: 25, u2: 75, v2: 75 });
});

test('resolveRegion falls back on tiny area', () => {
  const r = resolveRegion({ u1: 0, v1: 0, u2: 1, v2: 1 }, { width: 100, height: 100, minAreaFraction: 0.01 });
  assert.equal(r.source, 'center');
});

test('resolveRegion projects out-of-bounds box', () => {
  const r = resolveRegion({ u1: -10, v1: -10, u2: 200, v2: 200 }, { width: 100, height: 100 });
  assert.equal(r.source, 'self');
  assert.deepEqual(r.box, { u1: 0, v1: 0, u2: 100, v2: 100 });
});

test('resolveRegion rejects invalid dimensions', () => {
  assert.throws(() => resolveRegion(null, { width: 0, height: 100 }), RangeError);
  assert.throws(() => resolveRegion(null, { width: 100, height: NaN }), RangeError);
});

/* ---------------- padBox ---------------- */

test('padBox expands and clamps', () => {
  const p = padBox({ u1: 10, v1: 10, u2: 20, v2: 20 }, 0.5, { width: 100, height: 100 });
  assert.deepEqual(p, { u1: 5, v1: 5, u2: 25, v2: 25 });
});

test('padBox clamps at image edges', () => {
  const p = padBox({ u1: 0, v1: 0, u2: 10, v2: 10 }, 1, { width: 100, height: 100 });
  assert.deepEqual(p, { u1: 0, v1: 0, u2: 20, v2: 20 });
});

test('padBox rejects negative p', () => {
  assert.throws(() => padBox({ u1: 0, v1: 0, u2: 1, v2: 1 }, -1, { width: 10, height: 10 }), RangeError);
});

/* ---------------- zoomTargetSize ---------------- */

test('zoomTargetSize >= max dimension', () => {
  assert.equal(zoomTargetSize({ width: 100, height: 50, scale: 2 }), 200);
  assert.equal(zoomTargetSize({ width: 50, height: 100, scale: 1 }), 100);
});

test('zoomTargetSize rejects bad scale', () => {
  assert.throws(() => zoomTargetSize({ width: 10, height: 10, scale: 0.5 }), RangeError);
});

/* ---------------- view context lifecycle ---------------- */

test('createViewContext defaults', () => {
  const c = createViewContext({ question: 'is it normal?' });
  assert.equal(c.kind, 'closed');
  assert.equal(c.views.length, 0);
  assert.equal(c.closed, false);
  assert.ok(typeof c.id === 'string' && c.id.length > 0);
});

test('createViewContext rejects bad kind', () => {
  assert.throws(() => createViewContext({ kind: 'x' }), TypeError);
});

test('addView normalizes and stores', () => {
  const c = createViewContext({ kind: 'closed' });
  const rec = addView(c, { kind: 'global', answer: 'Yes.', confidence: 0.9 });
  assert.equal(rec.normalized, 'yes');
  assert.equal(c.views.length, 1);
});

test('addView rejects bad confidence', () => {
  const c = createViewContext({});
  assert.throws(() => addView(c, { kind: 'global', answer: 'a', confidence: 1.5 }), RangeError);
  assert.throws(() => addView(c, { kind: 'global', answer: 'a', confidence: NaN }), RangeError);
});

test('addView rejects bad kind', () => {
  const c = createViewContext({});
  assert.throws(() => addView(c, { kind: 'other', answer: 'a', confidence: 0.5 }), TypeError);
});

test('addView rejects closed context', () => {
  const c = createViewContext({});
  closeViewContext(c);
  assert.throws(() => addView(c, { kind: 'global', answer: 'a', confidence: 0.5 }), Error);
});

test('checkConsistency closed exact', () => {
  const c = createViewContext({ kind: 'closed' });
  addView(c, { kind: 'global', answer: 'Yes', confidence: 0.8 });
  addView(c, { kind: 'zoom', answer: 'yes.', confidence: 0.7 });
  const r = checkConsistency(c);
  assert.equal(r.agree, true);
  assert.equal(r.reason, 'exact');
});

test('checkConsistency open f1', () => {
  const c = createViewContext({ kind: 'open' });
  addView(c, { kind: 'global', answer: 'left lung', confidence: 0.8 });
  addView(c, { kind: 'zoom', answer: 'left lung base', confidence: 0.7 });
  const r = checkConsistency(c, { theta: 0.5 });
  assert.equal(r.agree, true);
  assert.ok(r.f1 > 0.5);
});

test('checkConsistency open f1 uses default threshold when omitted', () => {
  const c = createViewContext({ kind: 'open' });
  addView(c, { kind: 'global', answer: 'left lung', confidence: 0.8 });
  addView(c, { kind: 'zoom', answer: 'left lung base', confidence: 0.7 });
  const r = checkConsistency(c);
  assert.equal(r.agree, true);
  assert.equal(r.theta, 0.5);
  assert.ok(r.f1 > 0.5);
});

test('checkConsistency missing view', () => {
  const c = createViewContext({ kind: 'closed' });
  addView(c, { kind: 'global', answer: 'yes', confidence: 0.8 });
  const r = checkConsistency(c);
  assert.equal(r.agree, false);
  assert.equal(r.reason, 'missing-view');
});

test('buildReconcileContext requires both views', () => {
  const c = createViewContext({ kind: 'closed' });
  addView(c, { kind: 'global', answer: 'yes', confidence: 0.8 });
  assert.throws(() => buildReconcileContext(c), Error);
  addView(c, { kind: 'zoom', answer: 'no', confidence: 0.7 });
  const r = buildReconcileContext(c);
  assert.equal(r.merged, true);
  assert.equal(r.views.length, 2);
});

test('closeViewContext clears views', () => {
  const c = createViewContext({});
  addView(c, { kind: 'global', answer: 'a', confidence: 0.5 });
  closeViewContext(c);
  assert.equal(c.closed, true);
  assert.equal(c.views.length, 0);
});

test('summarizeContext reflects views', () => {
  const c = createViewContext({ queryId: 'q1', kind: 'closed' });
  addView(c, { kind: 'global', answer: 'Yes', confidence: 0.9 });
  const s = summarizeContext(c);
  assert.ok(s.includes('q1'));
  assert.ok(s.includes('global'));
  assert.ok(s.includes('yes'));
});

test('summarizeContext includes the consistency verdict', () => {
  const c = createViewContext({ queryId: 'q2', kind: 'open' });
  addView(c, { kind: 'global', answer: 'left lung', confidence: 0.8 });
  addView(c, { kind: 'zoom', answer: 'left lung base', confidence: 0.7 });
  const s = summarizeContext(c, { theta: 0.5 });
  assert.ok(s.includes('verdict: agree=true'), s);
  assert.ok(s.includes('reason=f1'), s);
  assert.ok(s.includes('theta=0.5'), s);
});

test('summarizeContext closed context', () => {
  const c = createViewContext({});
  closeViewContext(c);
  assert.ok(summarizeContext(c).includes('no active view context'));
});

/* ---------------- plugin metadata ---------------- */

test('plugin exports name and inject', () => {
  assert.equal(name, 'evade-view-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

/* ---------------- runtimeCheck ---------------- */

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // 原生契约探针只传 {}，独立检查才传 role；仅在传入时校验，避免缺省参数被当成违约。
  if (role !== undefined) assert.equal(role, 'contextMemory');
  assert.ok(ctx && ctx.systemPrompt, 'systemPrompt service required');

  // 通过真实宿主服务取得插件实例（apply 已由宿主调用）。
  const memory =
    (ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('evadeViewContextMemory') : undefined) ??
    (typeof ctx.get === 'function' ? ctx.get('evadeViewContextMemory') : undefined);
  assert.ok(memory, 'evadeViewContextMemory service must be provided');

  // 1) 无活跃上下文时，prompt 组装结果包含占位文本。
  const before = await ctx.systemPrompt.assemble({});
  const beforeText = collectText(before);
  assert.ok(
    beforeText.includes('evadeViewContext: no active view context'),
    'expected placeholder before any context is created',
  );

  // 2) 创建上下文并追加两个视图，验证真实 prompt 内容更新。
  memory.begin({ queryId: 'runtime-q1', question: 'is the lung normal?', kind: 'closed' });
  memory.add({ kind: 'global', answer: 'Yes.', confidence: 0.91 });
  memory.add({ kind: 'zoom', answer: 'yes', confidence: 0.72 });

  const after = await ctx.systemPrompt.assemble({});
  const afterText = collectText(after);
  assert.ok(afterText.includes('runtime-q1'), 'query id must appear in assembled prompt');
  assert.ok(afterText.includes('global'), 'global view must appear');
  assert.ok(afterText.includes('zoom'), 'zoom view must appear');
  assert.ok(afterText.includes('normalized="yes"'), 'normalized answer must appear');
  assert.notEqual(beforeText, afterText, 'assembled prompt must change after state update');

  // 3) 一致性判定走真实服务。
  const consistency = memory.consistency();
  assert.equal(consistency.agree, true);
  assert.equal(consistency.reason, 'exact');

  // 4) 拒绝路径：非法视图输入必须抛错。
  assert.throws(() => memory.add({ kind: 'bogus', answer: 'x', confidence: 0.5 }), TypeError);
  assert.throws(() => memory.add({ kind: 'global', answer: 'x', confidence: 2 }), RangeError);

  // 5) 关闭后 prompt 回到占位文本。
  memory.end();
  const closed = await ctx.systemPrompt.assemble({});
  const closedText = collectText(closed);
  assert.ok(closedText.includes('evadeViewContext: no active view context'));
}

function collectText(assembled) {
  const parts = [];
  if (assembled && Array.isArray(assembled.sections)) {
    for (const s of assembled.sections) {
      if (typeof s === 'string') parts.push(s);
      else if (s && typeof s.text === 'string') parts.push(s.text);
    }
  }
  if (assembled && Array.isArray(assembled.contexts)) {
    for (const c of assembled.contexts) {
      if (typeof c === 'string') parts.push(c);
      else if (c && typeof c.text === 'string') parts.push(c.text);
    }
  }
  return parts.join('\n');
}
