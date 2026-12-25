// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateFunctionBankFeedback,
  normalizeFunctionBank,
  selectFunctionBankFeedback
} from './index.mjs';

const BANK = [
  { id: 'f1', code: 'function f1() { return 1; }', score: 0.2 },
  { id: 'f2', code: 'function f2() { return 2; }', score: 0.9 },
  { id: 'f3', code: 'function f3() { return 3; }', score: 0.5 },
  { id: 'f4', code: 'function f4() { return 4; }', score: 0.1 },
  { id: 'f5', code: 'function f5() { return 5; }', score: 0.8 },
  { id: 'f6', code: 'function f6() { return 6; }', score: 0.3 },
  { id: 'f7', code: 'function f7() { return 7; }', score: 0.7 },
  { id: 'f8', code: 'function f8() { return 8; }', score: 0.4 }
];

function idsOf(records) {
  return records.map((record) => record.id).join(',');
}

test('positive', () => {
  const result = evaluateFunctionBankFeedback({ enabled: true, iteration: 2, bank: BANK });
  assert.equal(result.shouldInject, true);
  assert.equal(idsOf(result.selection.top), 'f2,f5,f7');
  assert.equal(idsOf(result.selection.bottom), 'f6,f1,f4');
  assert.ok(result.text.includes('function f2()'));
  assert.ok(result.text.includes('function f5()'));
  assert.ok(result.text.includes('function f7()'));
  assert.ok(result.text.includes('function f6()'));
  assert.ok(result.text.includes('function f1()'));
  assert.ok(result.text.includes('function f4()'));
  assert.equal(result.text.includes('function f3()'), false);
  assert.equal(result.text.includes('function f8()'), false);
});

test('negative', () => {
  const result = evaluateFunctionBankFeedback({ enabled: false, iteration: 2, bank: BANK });
  assert.equal(result.shouldInject, false);
  assert.equal(result.reason, 'disabled');
  assert.equal(result.selection, null);
  assert.equal(result.text, '');
  assert.equal(result.text.includes('function f2()'), false);
});

test('first iteration does not inject', () => {
  const result = evaluateFunctionBankFeedback({ enabled: true, iteration: 1, bank: BANK });
  assert.equal(result.shouldInject, false);
  assert.equal(result.reason, 'not-subsequent-iteration');
  assert.equal(result.text, '');
});

test('bank smaller than six does not inject', () => {
  const result = evaluateFunctionBankFeedback({ enabled: true, iteration: 2, bank: BANK.slice(0, 5) });
  assert.equal(result.shouldInject, false);
  assert.equal(result.reason, 'bank-size-lt-6');
  assert.equal(result.text, '');
});

test('equal scores keep insertion order', () => {
  const tied = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({
    id,
    code: 'function ' + id + '() {}',
    score: 1
  }));
  const selection = selectFunctionBankFeedback(tied);
  assert.equal(idsOf(selection.top), 'a,b,c');
  assert.equal(idsOf(selection.bottom), 'd,e,f');
});

test('invalid function bank is rejected', () => {
  let rejected = false;
  try {
    normalizeFunctionBank([
      { id: 'dup', code: 'function dupA() {}', score: 1 },
      { id: 'dup', code: 'function dupB() {}', score: 2 }
    ]);
  } catch (error) {
    rejected = error instanceof TypeError;
  }
  assert.equal(rejected, true);
});

export async function runtimeCheck(ctx, assert) {
  const control = ctx.reflect.get('medFbkControl');
  assert.ok(control, 'medFbkControl service is not available');
  assert.ok(ctx.systemPrompt, 'systemPrompt service is not available');
  const token = globalThis.crypto.randomUUID();
  const ids = [1, 2, 3, 4, 5, 6, 7, 8].map((number) => 'fbk-' + token + '-f' + number);
  const scores = [0.2, 0.9, 0.5, 0.1, 0.8, 0.3, 0.7, 0.4];
  const records = scores.map((score, index) => ({
    id: ids[index],
    code: '// ' + token + '-code-' + (index + 1) + '\nfunction synthetic_' + (index + 1) + '() { return ' + (index + 1) + '; }',
    score
  }));
  const selected = [1, 4, 6, 5, 0, 3];
  const excluded = [2, 7];
  const readText = async () => JSON.stringify(await ctx.systemPrompt.assemble({}));
  control.reset();
  try {
    assert.equal(control.replaceBank(records).ok, true);
    control.setIteration(2);
    control.setEnabled(false);
    const disabledText = await readText();
    assert.equal(disabledText.includes(token), false);
    assert.equal(disabledText.includes(ids[1]), false);

    control.setIteration(1);
    control.setEnabled(true);
    const firstText = await readText();
    assert.equal(firstText.includes(token), false);

    control.setIteration(2);
    const enabledText = await readText();
    for (const index of selected) {
      assert.equal(enabledText.includes(ids[index]), true);
      assert.equal(enabledText.includes(token + '-code-' + (index + 1)), true);
    }
    for (const index of excluded) {
      assert.equal(enabledText.includes(ids[index]), false);
    }

    control.setEnabled(false);
    const disabledAgainText = await readText();
    assert.equal(disabledAgainText.includes(token), false);
  } finally {
    control.reset();
  }
}
