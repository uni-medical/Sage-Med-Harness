// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldCurate, curateExemplar, selectTopK, formatFewShot } from './index.mjs';

function makeInput(overrides = {}) {
  return {
    taskType: 'task-a',
    specialization: 'spec-a',
    query: 'query-a',
    patientContext: 'synthetic-hpat-a',
    metadata: { split: 'unit' },
    finalReport: 'synthetic report alpha',
    highQuality: true,
    systemError: false,
    ...overrides
  };
}

test('positive', () => {
  const input = makeInput();
  const calls = [];
  const options = {
    cueFn: (taskType, specialization, query, patientContext, metadata, finalReport) => {
      calls.push([taskType, specialization, query, patientContext, metadata, finalReport]);
      return 'cue-alpha';
    },
    tagFn: (finalReport) => {
      calls.push(['tag', finalReport]);
      return ['negation'];
    }
  };
  const initial = { items: [] };
  const outcome = curateExemplar(initial, input, options);
  assert.equal(shouldCurate(input.highQuality, input.systemError), true);
  assert.deepEqual(calls, [
    ['task-a', 'spec-a', 'query-a', 'synthetic-hpat-a', { split: 'unit' }, 'synthetic report alpha'],
    ['tag', 'synthetic report alpha']
  ]);
  assert.equal(outcome.result.curated, true);
  assert.equal(outcome.result.added, true);
  assert.equal(outcome.result.memorySize, 1);
  assert.equal(outcome.result.item.cue, 'cue-alpha');
  assert.deepEqual(outcome.result.item.tags, ['negation']);
  assert.deepEqual(outcome.state.items, [{
    taskType: 'task-a',
    specialization: 'spec-a',
    cue: 'cue-alpha',
    report: 'synthetic report alpha',
    tags: ['negation']
  }]);
  assert.equal(initial.items.length, 0);
  const selection = selectTopK(outcome.state, {
    taskType: 'task-a',
    specialization: 'spec-a',
    cue: 'cue-alpha',
    topK: 1
  }, { scores: [0.7] });
  assert.equal(selection.ok, true);
  assert.equal(selection.selected.length, 1);
  assert.equal(selection.selected[0].cue, 'cue-alpha');
  const prompt = formatFewShot(selection.selected);
  assert.ok(prompt.includes('cue-alpha'));
  assert.ok(prompt.includes('synthetic report alpha'));
});

test('negative', () => {
  const input = makeInput({ highQuality: false });
  let called = false;
  const outcome = curateExemplar({ items: [] }, input, {
    cueFn: () => { called = true; return 'never'; },
    tagFn: () => { called = true; return ['never']; }
  });
  assert.equal(shouldCurate(input.highQuality, input.systemError), false);
  assert.equal(outcome.result.curated, false);
  assert.equal(outcome.result.added, false);
  assert.equal(outcome.result.reason, 'condition_not_met');
  assert.equal(outcome.state.items.length, 0);
  assert.equal(called, false);
  const selection = selectTopK(outcome.state, {
    taskType: 'task-a',
    specialization: 'spec-a',
    cue: 'never',
    topK: 1
  }, { scores: [] });
  assert.equal(selection.ok, true);
  assert.equal(selection.selected.length, 0);
  assert.equal(formatFewShot(selection.selected), '');
});

test('negative-system-error', () => {
  const outcome = curateExemplar({ items: [] }, makeInput({ systemError: true }), {
    cue: 'should-not-use',
    tags: ['x']
  });
  assert.equal(outcome.result.curated, false);
  assert.equal(outcome.result.reason, 'condition_not_met');
  assert.equal(outcome.state.items.length, 0);
});

test('missing-configuration', () => {
  const outcome = curateExemplar({ items: [] }, makeInput(), {});
  assert.equal(outcome.result.curated, false);
  assert.equal(outcome.result.reason, 'missing_configuration');
  assert.deepEqual(outcome.result.missing, ['cue', 'tag']);
  const cueOnly = curateExemplar({ items: [] }, makeInput(), { cue: 'explicit-cue' });
  assert.equal(cueOnly.result.curated, false);
  assert.deepEqual(cueOnly.result.missing, ['tag']);
});

test('invalid-configuration', () => {
  const outcome = curateExemplar({ items: [] }, makeInput(), { cue: '   ', tags: [7] });
  assert.equal(outcome.result.curated, false);
  assert.equal(outcome.result.reason, 'invalid_configuration_value');
  assert.deepEqual(outcome.result.invalid, ['cue', 'tag']);
});

test('invalid-input-throws', () => {
  assert.throws(() => curateExemplar({ items: [] }, makeInput({ highQuality: 'yes' }), { cue: 'c', tags: ['t'] }), /Invalid curration input/);
  assert.throws(() => curateExemplar({ nope: [] }, makeInput(), { cue: 'c', tags: ['t'] }), /Invalid memory state/);
});

test('memory-union-deduplicates', () => {
  const options = { cue: 'cue-dup', tags: ['normal'] };
  const first = curateExemplar({ items: [] }, makeInput({ finalReport: 'same report' }), options);
  const second = curateExemplar(first.state, makeInput({ finalReport: 'same report' }), options);
  assert.equal(first.result.added, true);
  assert.equal(second.result.added, false);
  assert.equal(second.result.memorySize, 1);
  assert.equal(second.state.items.length, 1);
});

test('topk-filters-and-ranks', () => {
  const items = [
    { taskType: 't', specialization: 's', cue: 'cue-a', report: 'r-a', tags: [] },
    { taskType: 't', specialization: 's', cue: 'cue-b', report: 'r-b', tags: [] },
    { taskType: 't2', specialization: 's', cue: 'cue-c', report: 'r-c', tags: [] },
    { taskType: 't', specialization: 's2', cue: 'cue-d', report: 'r-d', tags: [] }
  ];
  const state = { items };
  const result = selectTopK(state, {
    taskType: 't', specialization: 's', cue: 'current', topK: 2
  }, { scores: [0.1, 0.9] });
  assert.equal(result.ok, true);
  assert.equal(result.selected.length, 2);
  assert.equal(result.selected[0].cue, 'cue-b');
  assert.equal(result.selected[1].cue, 'cue-a');
  const top1 = selectTopK(state, {
    taskType: 't', specialization: 's', cue: 'current', topK: 1
  }, { scores: [0.1, 0.9] });
  assert.equal(top1.selected.length, 1);
  assert.equal(top1.selected[0].cue, 'cue-b');
});

test('topk-score-callback', () => {
  const state = {
    items: [
      { taskType: 't', specialization: 's', cue: 'low', report: 'r1', tags: [] },
      { taskType: 't', specialization: 's', cue: 'high', report: 'r2', tags: [] }
    ]
  };
  let calls = 0;
  const result = selectTopK(state, {
    taskType: 't', specialization: 's', cue: 'current-cue', topK: 1
  }, {
    scoreFn: (cue, taskType, specialization, item) => {
      calls += 1;
      assert.equal(cue, 'current-cue');
      assert.equal(taskType, 't');
      assert.equal(specialization, 's');
      return item.cue === 'high' ? 2 : 1;
    }
  });
  assert.equal(result.ok, true);
  assert.equal(calls, 2);
  assert.equal(result.selected.length, 1);
  assert.equal(result.selected[0].cue, 'high');
});

test('topk-missing-score-config', () => {
  const state = {
    items: [{ taskType: 't', specialization: 's', cue: 'cue-a', report: 'r', tags: [] }]
  };
  const result = selectTopK(state, {
    taskType: 't', specialization: 's', cue: 'current', topK: 1
  }, {});
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing_configuration');
  assert.deepEqual(result.missing, ['score']);
  assert.equal(result.selected.length, 0);
});

test('invalid-query-throws', () => {
  assert.throws(() => selectTopK({ items: [] }, {
    taskType: 't', specialization: 's', cue: 'c', topK: 0
  }, {}), /Invalid retrieval query/);
});

export async function runtimeCheck(ctx, assert) {
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let sequence = 0;

  async function callTool(name, input) {
    sequence += 1;
    const callId = 'exemplar-memory-runtime-' + nonce + '-' + sequence;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool result for ' + name);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const taskType = 'rc-task-' + nonce;
  const specialization = 'rc-spec-' + nonce;
  const cue = 'rc-cue-' + nonce;
  const report = 'rc-report-' + nonce;
  const positiveCurate = await callTool('exemplar_memory_curate', {
    taskType,
    specialization,
    query: 'rc-query-' + nonce,
    patientContext: 'synthetic-context',
    metadata: { source: 'runtimeCheck' },
    finalReport: report,
    highQuality: true,
    systemError: false,
    cue,
    tags: ['negation', 'laterality']
  });
  assert.equal(positiveCurate.curated, true);
  assert.equal(positiveCurate.added, true);
  assert.ok(positiveCurate.memorySize >= 1);
  assert.equal(positiveCurate.item.cue, cue);
  assert.deepEqual(positiveCurate.item.tags, ['negation', 'laterality']);
  const positiveSelect = await callTool('exemplar_memory_retrieve', {
    taskType,
    specialization,
    cue,
    topK: 1,
    scores: [1]
  });
  assert.equal(positiveSelect.ok, true);
  assert.equal(positiveSelect.selected.length, 1);
  assert.equal(positiveSelect.selected[0].cue, cue);
  const positiveAssembled = await ctx.systemPrompt.assemble({});
  const positiveText = JSON.stringify(positiveAssembled);
  assert.ok(positiveText.includes(cue), 'positive exemplar cue must appear in assembled systemPrompt');

  const negativeTask = 'rc-neg-task-' + nonce;
  const negativeSpec = 'rc-neg-spec-' + nonce;
  const negativeCue = 'rc-neg-cue-' + nonce;
  const negativeReport = 'rc-neg-report-' + nonce;
  const negativeCurate = await callTool('exemplar_memory_curate', {
    taskType: negativeTask,
    specialization: negativeSpec,
    query: 'rc-neg-query-' + nonce,
    patientContext: 'synthetic-context',
    metadata: { source: 'runtimeCheck' },
    finalReport: negativeReport,
    highQuality: false,
    systemError: false,
    cue: negativeCue,
    tags: ['negation']
  });
  assert.equal(negativeCurate.curated, false);
  assert.equal(negativeCurate.added, false);
  assert.equal(negativeCurate.reason, 'condition_not_met');
  assert.equal(negativeCurate.memorySize, positiveCurate.memorySize);
  const negativeSelect = await callTool('exemplar_memory_retrieve', {
    taskType: negativeTask,
    specialization: negativeSpec,
    cue: negativeCue,
    topK: 1
  });
  assert.equal(negativeSelect.ok, true);
  assert.equal(negativeSelect.selected.length, 0);
  const negativeAssembled = await ctx.systemPrompt.assemble({});
  const negativeText = JSON.stringify(negativeAssembled);
  assert.ok(!negativeText.includes(negativeCue), 'negative cue must not appear in assembled systemPrompt');
  assert.ok(!negativeText.includes(negativeReport), 'negative report must not appear in assembled systemPrompt');

  const errorTask = 'rc-err-task-' + nonce;
  const errorSpec = 'rc-err-spec-' + nonce;
  const errorCue = 'rc-err-cue-' + nonce;
  const errorCurate = await callTool('exemplar_memory_curate', {
    taskType: errorTask,
    specialization: errorSpec,
    query: 'rc-err-query-' + nonce,
    patientContext: 'synthetic-context',
    metadata: { source: 'runtimeCheck' },
    finalReport: 'rc-err-report-' + nonce,
    highQuality: true,
    systemError: true,
    cue: errorCue,
    tags: ['negation']
  });
  assert.equal(errorCurate.curated, false);
  assert.equal(errorCurate.added, false);
  assert.equal(errorCurate.reason, 'condition_not_met');
  assert.equal(errorCurate.memorySize, positiveCurate.memorySize);
  const errorSelect = await callTool('exemplar_memory_retrieve', {
    taskType: errorTask,
    specialization: errorSpec,
    cue: errorCue,
    topK: 1
  });
  assert.equal(errorSelect.ok, true);
  assert.equal(errorSelect.selected.length, 0);
  const errorAssembled = await ctx.systemPrompt.assemble({});
  assert.ok(!JSON.stringify(errorAssembled).includes(errorCue));
}