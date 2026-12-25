// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { conservariveFill, renderConservatePrompt } from './index.mjs';

function hasOwn(o, k) {
  return Object.prototype.hasOwnProperty.call(o, k);
}

function flattenPrompt(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(flattenPrompt).join('\n');
  if (value !== null && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    return Object.values(value).map(flattenPrompt).join('\n');
  }
  return '';
}

function promptTextOf(assembled) {
  return `${flattenPrompt(assembled && assembled.sections ? assembled.sections : [])}\n${flattenPrompt(assembled && assembled.contexts ? assembled.contexts : [])}`;
}

test('positive', () => {
  const state = { required: ['varA', 'varB'], determined: [{ name: 'varB', value: 7 }] };
  const result = conservariveFill(state, { varA: false });
  assert.deepEqual(result.filled, [{ name: 'varA', value: false }]);
  assert.deepEqual(result.unresolved, []);
  assert.equal(result.decisionInput.varA, false);
  assert.equal(result.decisionInput.varB, 7);
  const prompt = renderConservatePrompt(result);
  assert.ok(prompt.includes('varA'));
  assert.ok(prompt.includes('false'));
});

test('negative', () => {
  const state = { required: ['varA'], determined: [] };
  const result = conservariveFill(state, {});
  assert.deepEqual(result.filled, []);
  assert.deepEqual(result.unresolved, ['varA']);
  assert.equal(hasOwn(result.decisionInput, 'varA'), false);
  assert.equal(Object.keys(result.decisionInput).length, 0);
  const prompt = renderConservatePrompt(result);
  assert.ok(prompt.includes('varA'));
  assert.ok(!prompt.includes('false'));
});

test('preserves determined values', () => {
  const result = conservariveFill(
    { required: ['varA'], determined: [{ name: 'varA', value: true }] },
    { varA: false }
  );
  assert.deepEqual(result.filled, []);
  assert.deepEqual(result.unresolved, []);
  assert.equal(result.decisionInput.varA, true);
});

test('fills only mapped missing variables', () => {
  const result = conservariveFill(
    { required: ['varA', 'varB', 'varA'], determined: [] },
    { varA: 'non-trigger-default' }
  );
  assert.deepEqual(result.filled, [{ name: 'varA', value: 'non-trigger-default' }]);
  assert.deepEqual(result.unresolved, ['varB']);
  assert.equal(result.decisionInput.varA, 'non-trigger-default');
  assert.equal(hasOwn(result.decisionInput, 'varB'), false);
});

test('requires external policy and valid synthetic state', () => {
  assert.throws(() => conservariveFill({ required: ['varA'], determined: [] }, undefined), /negativeDefaultMap/);
  assert.throws(() => conservariveFill({ required: ['varA'], determined: [] }, { varA: undefined }), /negativeDefaultMap/);
  assert.throws(() => conservariveFill({ required: 'varA', determined: [] }, { varA: false }), /required/);
  assert.throws(() => conservariveFill({ required: ['varA'], determined: [{ name: 'varA', value: 1 }, { name: 'varA', value: 2 }] }, { varA: false }), /duplicate/);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medMissingVarFill');
  assert.ok(service, 'medMissingVarFill service is not available');
  const marker = `probe_${globalThis.crypto.randomUUID()}`;
  service.clear('default');
  const before = await ctx.systemPrompt.assemble({});
  const beforeText = promptTextOf(before);
  assert.ok(!beforeText.includes(marker), 'clean state must not show a fill entry');
  try {
    const result = service.setInputs({
      required: [marker],
      determined: [],
      negativeDefaultMap: { [marker]: false }
    });
    assert.ok(Array.isArray(result.filled) && result.filled.length === 1, 'missing variable must be filled');
    assert.equal(result.filled[0].name, marker);
    assert.equal(result.filled[0].value, false);
    assert.equal(result.decisionInput[marker], false);
    const after = await ctx.systemPrompt.assemble({});
    const afterText = promptTextOf(after);
    assert.ok(afterText.includes(marker), 'assembled prompt must expose the filled variable');
    assert.ok(afterText.includes('medMissingVarFill'), 'assembled prompt must include the plugin section');
    assert.ok(afterText !== beforeText, 'assembled prompt must change after fill');
    const evaluated = service.evaluate('default');
    assert.ok(evaluated, 'stored fill state must be evaluable');
    assert.equal(evaluated.decisionInput[marker], false);
  } finally {
    service.clear('default');
  }
}
