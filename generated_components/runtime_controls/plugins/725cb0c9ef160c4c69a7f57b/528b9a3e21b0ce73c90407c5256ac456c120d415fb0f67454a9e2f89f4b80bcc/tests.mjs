// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SCOPE, createBindingStore, resolveToolArguments, sessionScopeFromAssemble } from './index.mjs';
test('positive', () => {
  const args = { input: '@case.dir/raw.nii', mask: '@node.seg.mask', seq: ['@seq.preproc.output', '@runtime.retry_count', '@case.unknown'], retry: '@runtime.retry_count', keep: 7 };
  const bindings = { '@case.dir': '/cases/c1', '@seq.preproc.output': '/artifacts/c1/preproc.nii', '@node.seg.mask': '/artifacts/c1/seg_mask.nii', '@runtime.retry_count': 2 };
  const result = resolveToolArguments(args, bindings);
  assert.equal(result.input, '/cases/c1/raw.nii');
  assert.equal(result.mask, '/artifacts/c1/seg_mask.nii');
  assert.equal(result.seq.length, 3);
  assert.equal(result.seq[0], '/artifacts/c1/preproc.nii');
  assert.equal(result.seq[1], 2);
  assert.equal(result.seq[2], '@case.unknown');
  assert.equal(result.retry, 2);
  assert.equal(result.keep, 7);
  assert.equal(args.input, '@case.dir/raw.nii');
  assert.equal(args.seq[1], '@runtime.retry_count');
});
test('negative', () => {
  const args = { input: '@case.dir/raw.nii', mask: '@node.seg.mask', seq: ['@seq.preproc.output', '@runtime.retry_count', '@case.unknown'], retry: '@runtime.retry_count', keep: 7 };
  const bindings = { '@case.other': '/not-used' };
  const result = resolveToolArguments(args, bindings);
  assert.equal(result.input, '@case.dir/raw.nii');
  assert.equal(result.mask, '@node.seg.mask');
  assert.equal(result.seq.length, 3);
  assert.equal(result.seq[0], '@seq.preproc.output');
  assert.equal(result.seq[1], '@runtime.retry_count');
  assert.equal(result.seq[2], '@case.unknown');
  assert.equal(result.retry, '@runtime.retry_count');
  assert.equal(result.keep, 7);
});
test('binding store scopes snapshots and validates', () => {
  const store = createBindingStore();
  store.setBindings('case:A', { '@case.dir': '/cases/a' });
  const snapshot = store.getBindings('case:A');
  snapshot['@case.dir'] = '/modified';
  assert.equal(store.getBindings('case:A')['@case.dir'], '/cases/a');
  assert.equal(store.getBindings('case:B')['@case.dir'], undefined);
  const resolved = store.resolveArguments('case:A', { path: '@case.dir/img.nii', mask: '@node.seg.mask' });
  assert.equal(resolved.path, '/cases/a/img.nii');
  assert.equal(resolved.mask, '@node.seg.mask');
  let rejected = false;
  try { store.setBindings('case:A', { '@node.n1': '/x' }); } catch { rejected = true; }
  assert.equal(rejected, true);
  rejected = false;
  try { store.setBindings('case:A', { '@case.bad': undefined }); } catch { rejected = true; }
  assert.equal(rejected, true);
  store.clearBindings('case:A');
  assert.equal(store.getBindings('case:A')['@case.dir'], undefined);
});
test('assemble scope derivation', () => {
  assert.equal(sessionScopeFromAssemble({}), DEFAULT_SCOPE);
  assert.equal(sessionScopeFromAssemble({ session: { id: 'sess-a' } }), 'sess-a');
  assert.equal(sessionScopeFromAssemble({ agent: { session: { id: 'sess-b' } } }), 'sess-b');
});
function containsText(root, targetText) {
  const stack = [root];
  const seen = new Set();
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === 'string') {
      if (item.includes(targetText)) return true;
    } else if (item && typeof item === 'object' && !seen.has(item)) {
      seen.add(item);
      for (const value of Object.values(item)) stack.push(value);
    }
  }
  return false;
}
export async function runtimeCheck(ctx, assert) {
  const store = ctx.reflect.get('medCtxMemSymbolBindingStore');
  assert.ok(store, 'medCtxMemSymbolBindingStore service must be registered');
  const scope = DEFAULT_SCOPE;
  const previous = store.getBindings(scope);
  const tag = globalThis.crypto.randomUUID();
  const symbol = '@case.rt_' + tag;
  const marker = '/artifacts/rt/' + tag + '/recon.nii';
  try {
    store.setBindings(scope, { [symbol]: marker });
    const resolved = store.resolveArguments(scope, { exactBinding: symbol, embeddedBinding: 'pre/' + symbol + '/post', listBinding: [symbol], unboundBinding: '@case.rt_missing' });
    assert.equal(resolved.exactBinding, marker, 'exact token should resolve to the bound path');
    assert.equal(resolved.embeddedBinding, 'pre/' + marker + '/post', 'embedded token should resolve');
    assert.equal(resolved.listBinding[0], marker, 'token in a list should resolve');
    assert.equal(resolved.unboundBinding, '@case.rt_missing', 'unbound token should remain raw');
    const withBinding = await ctx.systemPrompt.assemble({});
    assert.equal(containsText(withBinding, marker), true, 'assembled prompt should expose the resolved binding');
    store.clearBindings(scope);
    if (Object.keys(previous).length > 0) store.setBindings(scope, previous);
    const withoutBinding = await ctx.systemPrompt.assemble({});
    assert.equal(containsText(withoutBinding, marker), false, 'assembled prompt should not expose the removed binding');
  } finally {
    store.clearBindings(scope);
    if (Object.keys(previous).length > 0) store.setBindings(scope, previous);
  }
}