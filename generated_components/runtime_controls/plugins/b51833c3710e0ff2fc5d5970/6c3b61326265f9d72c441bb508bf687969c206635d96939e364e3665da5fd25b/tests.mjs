// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  defaultScreenshotLimit,
  defaultMaxOutputTokens,
  selectTurnInput,
  renderTurnBudget
} from './index.mjs';

function collectText(value, seen, out) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, seen, out);
    return;
  }
  for (const key of Object.keys(value)) collectText(value[key], seen, out);
}

test('metadata', () => {
  assert.equal(name, 'turn-budget-cap');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
  assert.equal(defaultScreenshotLimit, 3);
  assert.equal(defaultMaxOutputTokens, 4096);
});

test('positive', () => {
  const turn = {
    screenshots: ['shot-1', 'shot-2', 'shot-3', 'shot-4', 'shot-5'],
    outputConfig: { maxOutputTokens: 16000 }
  };
  const selection = selectTurnInput(turn);
  assert.equal(selection.capped, true);
  assert.equal(selection.screenshots.length, 3);
  assert.deepEqual(selection.screenshots, ['shot-3', 'shot-4', 'shot-5']);
  assert.equal(selection.maxOutputTokens, 4096);
  const rendered = renderTurnBudget(selection);
  assert.equal(rendered.includes('shot-1'), false);
  assert.equal(rendered.includes('shot-2'), false);
  assert.ok(rendered.includes('shot-3'));
  assert.ok(rendered.includes('shot-4'));
  assert.ok(rendered.includes('shot-5'));
  assert.ok(rendered.includes('maxOutputTokens=4096'));
});

test('negative', () => {
  const turn = {
    screenshots: ['shot-1', 'shot-2', 'shot-3', 'shot-4', 'shot-5'],
    outputConfig: { maxOutputTokens: 16000 }
  };
  const selection = selectTurnInput(turn, { enabled: false });
  assert.equal(selection.capped, false);
  assert.equal(selection.screenshots.length, 5);
  assert.deepEqual(selection.screenshots, ['shot-1', 'shot-2', 'shot-3', 'shot-4', 'shot-5']);
  assert.equal(selection.maxOutputTokens, 16000);
});

test('short screenshot sequence', () => {
  const selection = selectTurnInput({ screenshots: ['only-1', 'only-2'] });
  assert.equal(selection.capped, true);
  assert.deepEqual(selection.screenshots, ['only-1', 'only-2']);
  assert.equal(selection.maxOutputTokens, 4096);
});

test('invalid input', () => {
  assert.throws(() => selectTurnInput({ screenshots: 'not-an-array' }), TypeError);
  assert.throws(() => renderTurnBudget({ screenshots: ['a'], maxOutputTokens: 0 }), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const service = ctx.reflect.get('turnBudgetCap');
  assert.ok(service && typeof service.setTurnInput === 'function', 'turnBudgetCap service is not registered');
  const shots = [
    runId + '-shot-1',
    runId + '-shot-2',
    runId + '-shot-3',
    runId + '-shot-4',
    runId + '-shot-5'
  ];
  try {
    service.clearTurn();
    service.setTurnInput({
      screenshots: shots,
      outputConfig: { maxOutputTokens: 16000 }
    });
    const selected = service.resolveTurn();
    assert.ok(selected, 'turn selection was not produced');
    assert.equal(selected.capped, true);
    assert.equal(selected.screenshots.length, 3);
    assert.equal(selected.screenshots[0], shots[2]);
    assert.equal(selected.screenshots[1], shots[3]);
    assert.equal(selected.screenshots[2], shots[4]);
    assert.equal(selected.maxOutputTokens, 4096);
    const pieces = [];
    collectText(await ctx.systemPrompt.assemble({}), new Set(), pieces);
    const promptText = pieces.join('\n');
    assert.equal(promptText.includes(shots[0]), false, 'old screenshot 1 entered the prompt');
    assert.equal(promptText.includes(shots[1]), false, 'old screenshot 2 entered the prompt');
    assert.ok(promptText.includes(shots[2]), 'screenshot 3 missing');
    assert.ok(promptText.includes(shots[3]), 'screenshot 4 missing');
    assert.ok(promptText.includes(shots[4]), 'screenshot 5 missing');
    assert.ok(promptText.includes('maxOutputTokens=4096'), 'output budget missing from prompt');
  } finally {
    service.clearTurn();
  }
}