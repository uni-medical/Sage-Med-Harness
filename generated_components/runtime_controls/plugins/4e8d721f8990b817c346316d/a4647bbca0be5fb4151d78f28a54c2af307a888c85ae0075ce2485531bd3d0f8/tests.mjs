// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  serviceName,
  normalizeComplexity,
  normalizeMaterial,
  selectFinalInputs,
  renderFinalInputs,
  createFinalInputSelectionService,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'final-input-selection');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(serviceName, 'finalInputSelection');
});

test('positive', () => {
  const base = {
    stage: 'finalSynthesis',
    initialResponse: 'INIT-POS',
    convesationHistory: ['CONV-A', 'CONV-B'],
    agentReports: ['REP-A', 'REP-B'],
  };
  const low = selectFinalInputs({ ...base, complexity: 'low' });
  assert.equal(low.active, true);
  assert.equal(low.selectedType, 'low');
  assert.deepEqual(low.materials, ['INIT-POS']);
  assert.ok(renderFinalInputs({ ...base, complexity: 'low' }).includes('INIT-POS'));
  assert.ok(!renderFinalInputs({ ...base, complexity: 'low' }).includes('CONV-A'));

  const moderate = selectFinalInputs({ ...base, complexity: 'moderate' });
  assert.equal(moderate.active, true);
  assert.equal(moderate.selectedType, 'moderate');
  assert.deepEqual(moderate.materials, ['CONV-A', 'CONV-B']);
  assert.ok(!renderFinalInputs({ ...base, complexity: 'moderate' }).includes('REP-A'));

  const high = selectFinalInputs({ ...base, complexity: 'high' });
  assert.equal(high.active, true);
  assert.equal(high.selectedType, 'high');
  assert.deepEqual(high.materials, ['REP-A', 'REP-B']);
  assert.ok(!renderFinalInputs({ ...base, complexity: 'high' }).includes('INIT-POS'));
});

test('negative', () => {
  const input = {
    stage: 'analysis',
    complexity: 'low',
    initialResponse: 'INIT-NEG',
    convesationHistory: ['CONV-NEG'],
    agentReports: ['REP-NEG'],
  };
  const selected = selectFinalInputs(input);
  assert.equal(selected.active, false);
  assert.equal(selected.reason, 'not-final-synthesis');
  assert.deepEqual(selected.materials, []);
  assert.equal(renderFinalInputs(input), '');
});

test('complexity normalization and unsupported labels', () => {
  assert.equal(normalizeComplexity(' Low '), 'low');
  assert.equal(normalizeComplexity('MODERATE'), 'moderate');
  assert.equal(normalizeComplexity('High'), 'high');
  assert.equal(normalizeComplexity('medium'), null);
  assert.equal(normalizeComplexity(3), null);
  const unsupported = selectFinalInputs({
    stage: 'finalSynthesis',
    complexity: 'medium',
    initialResponse: 'I',
    convesationHistory: ['C'],
    agentReports: ['R'],
  });
  assert.equal(unsupported.active, false);
  assert.equal(unsupported.reason, 'unsupported-complexity');
  assert.equal(unsupported.missingField, 'complexity');
});

test('material validation and missing selected material', () => {
  assert.deepEqual(normalizeMaterial('x'), ['x']);
  assert.deepEqual(normalizeMaterial(['x', '', 'y']), ['x', 'y']);
  assert.deepEqual(normalizeMaterial(undefined), []);
  assert.throws(() => normalizeMaterial(7), TypeError);
  assert.throws(() => normalizeMaterial(['ok', 1]), TypeError);
  const missing = selectFinalInputs({
    stage: 'finalSynthesis',
    complexity: 'high',
    initialResponse: 'I',
    convesationHistory: ['C'],
  });
  assert.equal(missing.active, false);
  assert.equal(missing.reason, 'missing-material');
  assert.equal(missing.missingField, 'agentReports');
  assert.deepEqual(missing.materials, []);
  const invalid = selectFinalInputs({
    stage: 'finalSynthesis',
    complexity: 'low',
    initialResponse: 5,
    convesationHistory: ['C'],
    agentReports: ['R'],
  });
  assert.equal(invalid.active, false);
  assert.equal(invalid.reason, 'invalid-material');
});

test('service state transitions and session isolation', () => {
  const service = createFinalInputSelectionService();
  const common = {
    stage: 'finalSynthesis',
    initialResponse: 'I-DEFAULT',
    convesationHistory: ['C-DEFAULT'],
    agentReports: ['R-DEFAULT'],
  };
  const first = service.configure({ ...common, sessionId: 's1', complexity: 'low' });
  assert.equal(first.ok, true);
  assert.deepEqual(first.selection.materials, ['I-DEFAULT']);
  service.configure({
    ...common,
    sessionId: 's2',
    complexity: 'high',
    initialResponse: 'I-S2',
    convesationHistory: ['C-S2'],
    agentReports: ['R-S2'],
  });
  assert.deepEqual(service.selection('s1').materials, ['I-DEFAULT']);
  assert.deepEqual(service.selection('s2').materials, ['R-S2']);
  service.configure({ sessionId: 's1', complexity: 'moderate' });
  assert.deepEqual(service.selection('s1').materials, ['C-DEFAULT']);
  assert.deepEqual(service.selection('s2').materials, ['R-S2']);
  service.clear('s1');
  assert.equal(service.selection('s1').active, false);
  assert.deepEqual(service.selection('s2').materials, ['R-S2']);
  assert.ok(service.render('s2').includes('R-S2'));
  assert.equal(service.render('s1'), '');
  service.configure({ ...common, complexity: 'low' });
  assert.deepEqual(service.selection().materials, ['I-DEFAULT']);
  service.clear();
  assert.equal(service.selection().active, false);
  assert.throws(() => service.configure({ complexity: 'medium' }), RangeError);
  assert.throws(() => service.configure({ stage: 1 }), TypeError);
  service.dispose();
  assert.equal(service.selection('s2').active, false);
});

function collectPromptText(assembled) {
  const parts = [];
  const seen = new Set();
  const walk = (value, depth) => {
    if (depth > 6 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      if (seen.has(value)) return;
      seen.add(value);
      for (const key of Object.keys(value)) walk(value[key], depth + 1);
    }
  };
  walk(assembled?.sections, 0);
  walk(assembled?.contexts, 0);
  if (parts.length === 0) parts.push(JSON.stringify(assembled ?? ''));
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(serviceName);
  assert.ok(service, 'finalInputSelection service must be registered');
  const uid = globalThis.crypto.randomUUID();
  const initial = 'INIT-' + uid;
  const historyA = 'CONV-A-' + uid;
  const historyB = 'CONV-B-' + uid;
  const reportA = 'REP-A-' + uid;
  const reportB = 'REP-B-' + uid;

  service.clear();
  try {
    service.configure({
      stage: 'finalSynthesis',
      complexity: 'low',
      initialResponse: initial,
      convesationHistory: [historyA, historyB],
      agentReports: [reportA, reportB],
    });
    let text = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(text.includes(initial), 'low must include initial response');
    assert.ok(!text.includes(historyA), 'low must exclude conversation history');
    assert.ok(!text.includes(reportA), 'low must exclude agent reports');

    service.configure({ complexity: 'moderate' });
    text = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(text.includes(historyA), 'moderate must include conversation history');
    assert.ok(text.includes(historyB), 'moderate must include all history items');
    assert.ok(!text.includes(initial), 'moderate must exclude initial response');
    assert.ok(!text.includes(reportA), 'moderate must exclude agent reports');

    service.configure({ complexity: 'high' });
    text = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(text.includes(reportA), 'high must include agent reports');
    assert.ok(text.includes(reportB), 'high must include all agent reports');
    assert.ok(!text.includes(initial), 'high must exclude initial response');
    assert.ok(!text.includes(historyA), 'high must exclude conversation history');

    service.configure({ stage: 'analysis', complexity: 'low' });
    text = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!text.includes(initial), 'non-final stage must leave baseline inputs unhanged');
    assert.ok(!text.includes(historyA), 'non-final stage must not inject history');
    assert.ok(!text.includes(reportA), 'non-final stage must not inject reports');

    service.clear();
    text = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!text.includes(initial), 'cleared state must not inject inputs');
  } finally {
    service.clear();
  }
}