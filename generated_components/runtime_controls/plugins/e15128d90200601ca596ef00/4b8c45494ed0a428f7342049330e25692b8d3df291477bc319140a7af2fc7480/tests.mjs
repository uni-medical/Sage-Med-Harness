// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCandidate, evaluateToolCall, apply, name, inject } from './index.mjs';

const original = {
  totalEnergy: 600,
  seasoningLevel: 'medium',
  spiceLevel: 'low',
  coreIngredients: ['rice', 'fish', 'cucumber'],
};

const validCandidate = {
  totalEnergy: 630,
  seasoningLevel: 'medium',
  spiceLevel: 'low',
  coreIngredients: ['cucumber', 'rice', 'fish'],
};

const energyViolation = { ...validCandidate, totalEnergy: 700 };
const seasoningViolation = { ...validCandidate, seasoningLevel: 'high' };
const ingredientViolation = { ...validCandidate, coreIngredients: ['rice', 'beef', 'cucumber'] };

test('positive', () => {
  const good = evaluateToolCall('stage1_generate_candidates', JSON.stringify({ originalMeal: original, candidateMeal: validCandidate }), { enabled: true });
  assert.equal(good, undefined);
  const bad = evaluateToolCall('stage1_generate_candidates', JSON.stringify({ originalMeal: original, candidateMeal: energyViolation }), { enabled: true });
  assert.equal(typeof bad, 'string');
  assert.match(bad, /总能量偏差/);
});

test('negative', () => {
  const off = evaluateToolCall('stage1_generate_candidates', JSON.stringify({ originalMeal: original, candidateMeal: energyViolation }), { enabled: false });
  assert.equal(off, undefined);
  const other = evaluateToolCall('some_other_tool', JSON.stringify({ originalMeal: original, candidateMeal: energyViolation }), { enabled: true });
  assert.equal(other, undefined);
});

test('checkCandidate 三项硬约束判定', () => {
  assert.equal(checkCandidate(original, validCandidate).allowed, true);
  assert.equal(checkCandidate(original, energyViolation).allowed, false);
  assert.equal(checkCandidate(original, seasoningViolation).allowed, false);
  assert.equal(checkCandidate(original, ingredientViolation).allowed, false);
});

test('能源偏差边界验证', () => {
  assert.equal(checkCandidate(original, { ...validCandidate, totalEnergy: 660 }).allowed, true);
  assert.equal(checkCandidate(original, { ...validCandidate, totalEnergy: 540 }).allowed, true);
  assert.equal(checkCandidate(original, { ...validCandidate, totalEnergy: 660.01 }).allowed, false);
  assert.equal(checkCandidate(original, { ...validCandidate, totalEnergy: 539.99 }).allowed, false);
});

test('非法输入 fail-closed', () => {
  assert.equal(checkCandidate(null, validCandidate).allowed, false);
  assert.equal(checkCandidate(original, null).allowed, false);
  assert.equal(checkCandidate({ ...original, totalEnergy: 0 }, validCandidate).allowed, false);
  assert.equal(evaluateToolCall('stage1_submit_candidates', '{bad json', { enabled: true })?.startsWith('stage1-hard-constraints:'), true);
  assert.equal(evaluateToolCall('stage1_submit_candidates', JSON.stringify({ originalMeal: original }), { enabled: true })?.startsWith('stage1-hard-constraints:'), true);
});

test('插件导出与注入契约', () => {
  assert.equal(name, 'med-stage1-hard-constraints');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  const seen = [];
  const suffix = globalThis.crypto.randomUUID();
  const toolName = 'stage1_generate_candidates';
  ctx.tools.register({
    name: toolName,
    description: 'probe',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      seen.push(args);
      return { ok: true };
    },
  });
  try {
    const id1 = globalThis.crypto.randomUUID();
    const batch1 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: id1, name: toolName, arguments: JSON.stringify({ originalMeal: original, candidateMeal: validCandidate }) }],
      signal: new AbortController().signal,
    });
    const hit1 = batch1.results.find((r) => r.callId === id1);
    assert.ok(hit1);
    assert.equal(hit1.result.isError, false, hit1.result.error?.message);
    assert.deepEqual(hit1.result.value, { ok: true });
    const id2 = globalThis.crypto.randomUUID();
    const batch2 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: id2, name: toolName, arguments: JSON.stringify({ originalMeal: original, candidateMeal: energyViolation }) }],
      signal: new AbortController().signal,
    });
    const hit2 = batch2.results.find((r) => r.callId === id2);
    assert.equal(hit2.result.isError, true, 'guard should block out-of-range energy candidate');
    assert.ok(hit2.result.error, 'guard should return a rejection reason');
    assert.equal(seen.length, 1);
    if (!hit2.result.isError) throw new Error('guard did not block out-of-range energy candidate');
    assert.match(String(hit2.result.error?.message ?? hit2.result.error ?? ''), /总能量偏差|stage1-hard-constraints/);
  } finally {
    if (typeof ctx.tools.unregister === 'function') ctx.tools.unregister(toolName);
  }
}
