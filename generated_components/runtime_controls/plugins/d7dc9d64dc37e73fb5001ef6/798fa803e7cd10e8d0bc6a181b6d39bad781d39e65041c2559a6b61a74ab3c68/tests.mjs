// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  toolName,
  normalizeRubric,
  createInstance,
  selectFeaturesForInstance,
  recordLocalEvidence,
  buildAbstractView,
  mergeTransition,
  renderInstanceContext
} from './index.mjs';

function sampleRubric() {
  return normalizeRubric({
    states: [
      { id: 'S0', semantics: 'low', evidenceRequirements: ['alpha', 'beta'] },
      { id: 'S1', semantics: 'high', evidenceRequirements: ['alpha', 'gamma'] }
    ],
    transitionStructure: { edges: [{ from: 'S0', to: 'S1' }] }
  });
}

function makeInitial() {
  const rubrics = sampleRubric();
  const instance = createInstance(rubrics, {
    taskId: 'unit-task',
    instanceId: 'unit-instance',
    initialCategory: 'S0',
    observedValues: { alpha: 'unit-raw-alpha' }
  });
  return { rubrics, instance };
}

test('positive', () => {
  const rubrics = sampleRubric();
  let instance = createInstance(rubrics, {
    taskId: 'unit-positive-task',
    instanceId: 'unit-positive-instance',
    initialCategory: 'S0',
    observedValues: { alpha: 'unit-raw-alpha' }
  });
  assert.equal(instance.currentCategory, 'S0', 'initial category should be retained');
  assert.deepEqual(instance.selectedFeatures, [], 'no features are selected before the selection action');
  instance = selectFeaturesForInstance(instance);
  assert.deepEqual(instance.selectedFeatures, ['beta'], 'missing required feature must be selected');
  instance = recordLocalEvidence(instance, { beta: 'unit-raw-beta' });
  assert.deepEqual(instance.selectedFeatures, [], 'recorded evidence must remove the pending feature');
  assert.equal(instance.observedValues.beta, 'unit-raw-beta', 'new evidence must stay in local context');
  const merged = mergeTransition(
    instance,
    { candidateStateIds: ['S1'] },
    { category: 'S1', reason: 'unit-merged-reason', evidenceFeatureTypes: ['beta'] }
  );
  assert.equal(merged.merged, true, merged.reason);
  instance = merged.instance;
  assert.equal(instance.currentCategory, 'S1', 'updated category must be used');
  assert.equal(instance.initialCategory, 'S0', 'initial category must remain in trace');
  assert.equal(instance.reason, 'unit-merged-reason', 'updated reason must be retained');
  assert.equal(instance.updates.length, 1, 'one update entry must be accumulated');
  assert.deepEqual(instance.updates, [{ from: 'S0', to: 'S1', reason: 'unit-merged-reason' }], 'update trace mismatch');
  const view = buildAbstractView(instance);
  assert.ok(!JSON.stringify(view).includes('unit-raw-beta'), 'abstract view must not contain raw local evidence');
  const prompt = renderInstanceContext(instance);
  assert.ok(prompt.includes('initialCategory: S0'), 'local context must expose initial category');
  assert.ok(prompt.includes('updatedCategory: S1'), 'local context must expose updated category');
  assert.ok(prompt.includes('unit-raw-beta'), 'local context must expose local evidence');
});

test('negative', () => {
  const rubrics = sampleRubric();
  const instance = createInstance(rubrics, {
    taskId: 'unit-negative-task',
    instanceId: 'unit-negative-instance',
    initialCategory: 'S0',
    observedValues: { alpha: 'unit-raw-alpha' }
  });
  assert.equal(instance.currentCategory, 'S0', 'without the mechanism the initial category remains unchanged');
  assert.deepEqual(instance.selectedFeatures, [], 'without selection no pending feature is added');
  assert.equal(instance.updates.length, 0, 'without the mechanism no trace update is accumulated');
  assert.deepEqual(Object.keys(instance.observedValues), ['alpha'], 'without evidence recording no new local feature appears');
  assert.equal(instance.reason, '', 'without the mechanism no updated reason appears');
});

test('abstract view filters raw values and clones rule structure', () => {
  const { rubrics, instance } = makeInitial();
  const view = buildAbstractView(instance);
  assert.deepEqual(Object.keys(view).sort(), ['availableFeatureTypes', 'currentCategory', 'transitionStructure'], 'abstract view keys mismatch');
  assert.equal(view.currentCategory, 'S0', 'abstract view category mismatch');
  assert.deepEqual(view.availableFeatureTypes, ['alpha'], 'abstract feature types mismatch');
  assert.ok(!JSON.stringify(view).includes('unit-raw-alpha'), 'abstract view must exclude raw values');
  view.transitionStructure.edges.push({ from: 'S1', to: 'S0' });
  assert.equal(rubrics.transitionStructure.edges.length, 1, 'mutating the view must not change the loaded rubrics');
});

test('merge rejects unguided or ungrounded transitions', () => {
  const { instance } = makeInitial();
  let state = selectFeaturesForInstance(instance);
  state = recordLocalEvidence(state, { beta: 'unit-raw-beta' });
  let result = mergeTransition(state, { candidateStateIds: [] }, { category: 'S1', reason: 'no-candidate', evidenceFeatureTypes: ['beta'] });
  assert.equal(result.merged, false, 'unguided transition must not merge');
  assert.equal(result.instance.currentCategory, 'S0', 'unguided merge must keep the current category');
  result = mergeTransition(state, { candidateStateIds: ['S1'] }, { category: 'S1', reason: 'missing-evidence', evidenceFeatureTypes: ['gamma'] });
  assert.equal(result.merged, false, 'transition citing absent local evidence must not merge');
  assert.equal(result.instance.currentCategory, 'S0', 'failed merge must keep the current category');
});

test('invalid inputs are rejected', () => {
  assert.throws(() => normalizeRubric({ states: [], transitionStructure: {} }), Error, 'empty states must throw');
  assert.throws(() => normalizeRubric({ states: [{ id: 'S0', evidenceRequirements: [] }, { id: 'S0', evidenceRequirements: [] }], transitionStructure: {} }), Error, 'duplicate state ids must throw');
  assert.throws(() => createInstance(sampleRubric(), { taskId: 't', instanceId: 'i', initialCategory: 'S9', observedValues: {} }), Error, 'unknown initial category must throw');
  const { instance } = makeInitial();
  assert.throws(() => recordLocalEvidence(instance, {}), Error, 'empty evidence must throw');
  assert.throws(() => mergeTransition(instance, { candidateStateIds: 'S1' }, { category: 'S1', reason: 'x', evidenceFeatureTypes: ['alpha'] }), Error, 'non-array candidate ids must throw');
});

function collectText(value, seen, out) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) {
    collectText(value[key], seen, out);
  }
}

async function assembleText(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const out = [];
  collectText(assembled, new Set(), out);
  return out.join('\n');
}

export async function runtimeCheck(ctx, assert) {
  const uniq = globalThis.crypto.randomUUID();
  const taskId = 'ctxmem-task-' + uniq;
  const instanceId = 'ctxmem-instance-' + uniq;
  const rawAlpha = 'local-alpha-' + uniq;
  const rawBeta = 'local-beta-' + uniq;
  const mergeReason = 'local-merged-reason-' + uniq;
  const rubrics = {
    states: [
      { id: 'S0', semantics: 'unit low', evidenceRequirements: ['alpha', 'beta'] },
      { id: 'S1', semantics: 'unit high', evidenceRequirements: ['alpha', 'gamma'] }
    ],
    transitionStructure: { edges: [{ from: 'S0', to: 'S1' }] }
  };

  const execute = async (args) => {
    const callId = 'ctxmem-call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new globalThis.AbortController().signal
    });
    const hit = batch && Array.isArray(batch.results) ? batch.results.find((entry) => entry.callId === callId) : null;
    assert.ok(hit, 'tool result not found for ' + args.operation);
    const item = hit.result;
    assert.ok(item, 'tool result payload missing for ' + args.operation);
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed');
    return item.value;
  };

  try {
    const before = await assembleText(ctx);
    assert.ok(!before.includes(taskId), 'new task must not be present before loading');

    let res = await execute({ operation: 'loadRubric', taskId, rubic: rubrics });
    assert.equal(res.ok, true, res.reason);

    res = await execute({
      operation: 'initInstance',
      taskId,
      instanceId,
      initialCategory: 'S0',
      observedValues: { alpha: rawAlpha }
    });
    assert.equal(res.ok, true, res.reason);
    const afterInit = await assembleText(ctx);
    assert.ok(afterInit.includes(taskId), 'loaded instance must appear in assembled prompt context');
    assert.ok(afterInit.includes(rawAlpha), 'local prompt context must expose local evidence');

    res = await execute({ operation: 'selectFeatures', taskId, instanceId });
    assert.equal(res.ok, true, res.reason);
    assert.deepEqual(res.selectedFeatures, ['beta'], 'host action must select the missing required feature');

    const beforeEvidence = await assembleText(ctx);
    assert.ok(!beforeEvidence.includes(rawBeta), 'unrecorded evidence must not appear in prompt');
    res = await execute({ operation: 'recordEvidence', taskId, instanceId, evidence: { beta: rawBeta } });
    assert.equal(res.ok, true, res.reason);
    const afterEvidence = await assembleText(ctx);
    assert.ok(afterEvidence.includes(rawBeta), 'recorded local evidence must change the assembled prompt');

    res = await execute({ operation: 'buildRemoteView', taskId, instanceId });
    assert.equal(res.ok, true, res.reason);
    const view = res.view;
    assert.deepEqual(Object.keys(view).sort(), ['availableFeatureTypes', 'currentCategory', 'transitionStructure'], 'remote abstract view keys mismatch');
    assert.deepEqual(view.availableFeatureTypes, ['alpha', 'beta'], 'remote abstract feature types mismatch');
    const viewText = JSON.stringify(view);
    assert.ok(!viewText.includes(rawAlpha), 'remote abstract view must not include raw alpha value');
    assert.ok(!viewText.includes(rawBeta), 'remote abstract view must not include raw beta value');

    const changedRubric = { states: rubrics.states, transitionStructure: { edges: [] } };
    res = await execute({ operation: 'loadRubric', taskId, rubic: changedRubric });
    assert.equal(res.ok, false, 'changing a task rubrics schema must be rejected');

    res = await execute({
      operation: 'applyGuidance',
      taskId,
      instanceId,
      guidace: { candidateStateIds: ['S1'] },
      localRecompute: { category: 'S1', reason: mergeReason, evidenceFeatureTypes: ['beta'] }
    });
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.merged, true, 'guided transition with local evidence must merge');
    assert.equal(res.context.currentCategory, 'S1', 'merged context must update current category');
    assert.equal(res.context.initialCategory, 'S0', 'merged context must retain initial category');
    assert.equal(res.context.trace.updatedCategory, 'S1', 'trace must expose updated category');
    assert.equal(res.context.trace.evidence.beta, rawBeta, 'trace must retain local evidence');
    const afterMerge = await assembleText(ctx);
    assert.ok(afterMerge.includes('updatedCategory: S1'), 'assembled prompt must reflect updated category');
    assert.ok(afterMerge.includes(mergeReason), 'assembled prompt must reflect updated reason');
  } finally {
    try {
      await execute({ operation: 'clear', taskId });
    } catch (err) {
      void err;
    }
  }
}
