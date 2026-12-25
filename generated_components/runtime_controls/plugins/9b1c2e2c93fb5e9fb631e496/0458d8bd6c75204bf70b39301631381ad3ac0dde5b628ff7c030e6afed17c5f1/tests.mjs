// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeK,
  resolveRunKey,
  levenshteinDistance,
  rankDemos,
  selectDemos,
  buildMemoryPrompt
} from './index.mjs';

const DEMOS = [
  { id: 'd1', input: 'open lab report', output: 'read lab report', plan: 'PLAN_OPEN', code: 'CODE_OPEN' },
  { id: 'd2', input: 'delete patient row', output: 'delete row', plan: 'PLAN_DELETE', code: 'CODE_DELETE' },
  { id: 'd3', input: 'list roles', output: 'roles listing', plan: 'PLAN_ROLES', code: 'CODE_ROLES' }
];

test('positive', () => {
  const sectionText = buildMemoryPrompt(DEMOS, 'open lab report', 'read lab report', 1, false);
  assert.ok(sectionText.includes('guardagentCtxMem'), 'section marker should appear');
  assert.ok(sectionText.includes('PLAN_OPEN'), 'nearest demo plan should be injected');
  assert.ok(!sectionText.includes('PLAN_DELETE'), 'non-selected demo must be absent');
});

test('negative', () => {
  const withoutMemory = buildMemoryPrompt([], 'open lab report', 'read lab report', 1, false);
  assert.equal(withoutMemory, '');
  const disabled = buildMemoryPrompt(DEMOS, 'open lab report', 'read lab report', 0, false);
  assert.equal(disabled, '');
});

test('levenshtein-basic', () => {
  assert.equal(levenshteinDistance('kitten', 'sitting'), 3);
  assert.equal(levenshteinDistance('abc', 'abc'), 0);
  assert.equal(levenshteinDistance('', 'abc'), 3);
  assert.equal(levenshteinDistance('猫', '猫狗'), 1);
});

test('retrieval-nearest-k', () => {
  const raw = DEMOS.map(item => ({ ...item }));
  const ranked = rankDemos(raw, 'open lab report', 'read lab report');
  assert.equal(ranked[0].demo.id, 'd1');
  assert.equal(ranked[0].distance, 0);
  assert.deepEqual(raw.map(item => item.id), ['d1', 'd2', 'd3']);
  const one = selectDemos(raw, 'open lab report', 'read lab report', 1);
  assert.deepEqual(one.map(item => item.id), ['d1']);
  const two = selectDemos(raw, 'open lab report', 'read lab report', 2);
  assert.equal(two.length, 2);
  assert.equal(two[0].id, 'd1');
});

test('tie-keeps-insertion-order', () => {
  const memory = [
    { id: 'a', input: 'same', output: 'out', plan: 'P_A', code: 'C_A' },
    { id: 'b', input: 'same', output: 'out', plan: 'P_B', code: 'C_B' }
  ];
  const rows = rankDemos(memory, 'same', 'out');
  assert.deepEqual(rows.map(row => row.demo.id), ['a', 'b']);
  assert.equal(rows[0].distance, 0);
  assert.equal(rows[1].distance, 0);
});

test('section-renders-plan-not-code-by-default', () => {
  const sectionText = buildMemoryPrompt(DEMOS, 'open lab report', 'read lab report', 1, false);
  assert.ok(sectionText.includes('PLAN_OPEN'));
  assert.ok(!sectionText.includes('CODE_OPEN'));
  assert.ok(!sectionText.includes('PLAN_DELETE'));
  const withCode = buildMemoryPrompt(DEMOS, 'open lab report', 'read lab report', 1, true);
  assert.ok(withCode.includes('CODE_OPEN'));
});

test('invalid-and-config', () => {
  assert.throws(() => levenshteinDistance('abc', 3));
  assert.throws(() => rankDemos('not-array', 'x', 'y'));
  assert.throws(() => selectDemos(DEMOS, 'x', 'y', -1));
  assert.throws(() => selectDemos(DEMOS, 'x', 'y', 1.5));
  assert.equal(normalizeK(0), 0);
  assert.equal(normalizeK(3), 3);
  assert.equal(normalizeK(-1), 2);
  assert.equal(normalizeK(undefined), 2);
  assert.equal(resolveRunKey(undefined), 'default');
  assert.equal(resolveRunKey({}), 'default');
  assert.equal(resolveRunKey({ agent: { session: { id: 's-alpha' } } }), 'session:s-alpha');
  assert.equal(resolveRunKey({ agent: { session: 's-beta' } }), 'session:s-beta');
  assert.equal(resolveRunKey({ sessionId: 's-gamma' }), 'session:s-gamma');
});

function collectStringValues(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) collectStringValues(value[key], out);
  }
  return out;
}

export async function runtimeCheck(ctx, assert) {
  const callTool = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'guardagentCtxMem', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(row => row.callId === callId);
    assert.ok(hit, 'tool call result must exist');
    return hit.result;
  };

  const nonce = globalThis.crypto.randomUUID();
  const demo = {
    input: `ctxmem-input-${nonce}`,
    output: `ctxmem-output-${nonce}`,
    plan: `CTXMEM_PLAN_${nonce}`,
    code: `CTXMEM_CODE_${nonce}`
  };
  let addedId = null;
  let prior = null;
  let hadPrior = false;
  let currentChanged = false;

  try {
    let item = await callTool({ action: 'addDemo', demo });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true);
    addedId = item.value.added.id;
    assert.ok(typeof addedId === 'string' && addedId.length > 0, 'demo id is required');

    const before = collectStringValues(await ctx.systemPrompt.assemble({})).join('\n');
    assert.ok(!before.includes(demo.plan), 'demo must not be retrieved before current input/output is set');

    item = await callTool({ action: 'setCurrent', input: demo.input, output: demo.output });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true);
    prior = item.value.previous;
    hadPrior = prior !== null;
    currentChanged = true;

    const active = collectStringValues(await ctx.systemPrompt.assemble({})).join('\n');
    assert.ok(active.includes('guardagentCtxMem'), 'retrieved demonstration section should be assembled');
    assert.ok(active.includes(demo.plan), 'selected demonstration plan should enter the assembled prompt');

    item = await callTool({ action: 'removeDemo', id: addedId });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.removed, true);
    addedId = null;

    const off = collectStringValues(await ctx.systemPrompt.assemble({})).join('\n');
    assert.ok(!off.includes(demo.plan), 'removing selected memory must change the prompt immediately');
  } finally {
    if (addedId !== null) {
      try { await callTool({ action: 'removeDemo', id: addedId }); } catch (error) {}
    }
    if (currentChanged) {
      if (hadPrior) {
        try { await callTool({ action: 'setCurrent', input: prior.input, output: prior.output }); } catch (error) {}
      } else {
        try { await callTool({ action: 'clearCurrent' }); } catch (error) {}
      }
    }
  }
}
