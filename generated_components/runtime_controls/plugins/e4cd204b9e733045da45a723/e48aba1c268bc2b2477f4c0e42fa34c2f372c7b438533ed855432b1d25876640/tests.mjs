// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_MARKER,
  buildContextPackage,
  renderContextPackage,
  extractExecutionExcerpt,
  sessionKeyOf,
  resolveAssemblySession,
  storeBatch,
  readBatchState,
  clearBatchSession
} from './index.mjs';

let seq = 0;

function makeCase(overrides = {}) {
  const caseId = overrides.caseId ?? ('case-' + (++seq));
  return {
    caseId,
    task: 'log-triage',
    modalities: ['text'],
    failedIntermediateOperations: ['parse'],
    toolUsePatterns: ['grep-read'],
    highPriority: true,
    priority: 1,
    resolutionStatus: 'resolved',
    modelPrediction: { label: 'ok' },
    referenceLabel: { label: 'bad' },
    consequence: { score: 0.5, justification: 'evidence link reason' },
    runRecord: {
      toolVersions: ['1.0.0'],
      toolCalls: ['grep'],
      returnedMeasurements: [{ count: 2 }],
      evidenceSummary: 'log line 42',
      finalPrediction: 'ok'
    },
    ...overrides
  };
}

test('positive', () => {
  const aRep = makeCase({ caseId: 'pos-a-rep', priority: 5 });
  const aLow = makeCase({ caseId: 'pos-a-low', priority: 4 });
  const bRep = makeCase({ caseId: 'pos-b-rep', priority: 3, failedIntermediateOperations: ['index'], toolUsePatterns: ['file-read'] });
  const bLow = makeCase({ caseId: 'pos-b-low', priority: 2, failedIntermediateOperations: ['index'], toolUsePatterns: ['file-read'] });
  const unresolved = makeCase({ caseId: 'pos-unresolved', priority: 9, resolutionStatus: 'unresolved' });
  const excluded = makeCase({ caseId: 'pos-excluded', priority: 10, highPriority: false });
  const missing = makeCase({ caseId: 'pos-missing', priority: 11, consequence: { score: 0.5 } });
  const result = buildContextPackage({ batchId: 'batch-pos', cases: [aRep, aLow, bRep, bLow, unresolved, excluded, missing] });
  assert.ok(result.contextPackage, 'context package expected');
  assert.equal(result.batchId, 'batch-pos');
  assert.equal(result.pendingCaseIds.join(','), 'pos-unresolved,pos-missing');
  assert.equal(result.excludedCaseIds.join(','), 'pos-excluded');
  assert.equal(result.contextPackage.orderedCases.map(item => item.caseId).join(','), 'pos-a-rep,pos-b-rep,pos-a-low,pos-b-low');
  assert.equal(result.contextPackage.clusters.length, 2);
  assert.equal(result.contextPackage.clusters[0].representativeCaseId, 'pos-a-rep');
  assert.equal(result.contextPackage.clusters[0].caseIds.join(','), 'pos-a-rep,pos-a-low');
  assert.equal(result.contextPackage.clusters[1].representativeCaseId, 'pos-b-rep');
  assert.equal(result.contextPackage.orderedCases[0].representativeForCluster, true);
  assert.equal(result.contextPackage.orderedCases[1].representativeForCluster, true);
  assert.equal(result.contextPackage.orderedCases[2].representativeForCluster, false);
  assert.equal(result.contextPackage.orderedCases[3].representativeForCluster, false);
  assert.equal(result.contextPackage.orderedCases[0].consequence.score, 0.5);
  assert.equal(result.contextPackage.orderedCases[0].referenceLabel.label, 'bad');
  assert.ok(result.contextPackage.orderedCases[0].runExcerpt.toolVersions);
  const rendered = renderContextPackage(result.contextPackage);
  assert.ok(rendered.includes(CONTEXT_MARKER), 'marker expected');
  assert.equal(rendered.includes('pos-unresolved'), false);
  assert.equal(rendered.includes('pos-excluded'), false);
  assert.equal(rendered.includes('pos-missing'), false);
  assert.ok(rendered.includes('evidence link reason'), 'consequence reason expected');
  const labels = [
    'case 1 [cluster representative]: pos-a-rep',
    'case 2 [cluster representative]: pos-b-rep',
    'case 3 [lower-ranked]: pos-a-low',
    'case 4 [lower-ranked]: pos-b-low'
  ];
  const positions = labels.map(text => rendered.indexOf(text));
  assert.ok(positions[0] >= 0 && positions[0] < positions[1] && positions[1] < positions[2] && positions[2] < positions[3], 'selector order expected');
});

test('negative', () => {
  const a = makeCase({ caseId: 'neg-a', priority: 5, highPriority: false });
  const b = makeCase({ caseId: 'neg-b', priority: 4, highPriority: false });
  const batch = { batchId: 'batch-neg', cases: [a, b] };
  const result = buildContextPackage(batch);
  assert.equal(result.contextPackage, null);
  assert.equal(result.pendingCaseIds.length, 0);
  assert.equal(result.excludedCaseIds.join(','), 'neg-a,neg-b');
  assert.equal(renderContextPackage(result.contextPackage), '');
  const store = new Map();
  storeBatch(store, batch);
  const state = readBatchState(store);
  assert.ok(state, 'state expected');
  assert.equal(state.contextPackage, null);
});

test('unresolved is withheld until adjudicated', () => {
  const pending = makeCase({ caseId: 'adj-case', priority: 3, resolutionStatus: 'unresolved' });
  const first = buildContextPackage({ batchId: 'batch-adj-1', cases: [pending] });
  assert.equal(first.contextPackage, null);
  assert.equal(first.pendingCaseIds.join(','), 'adj-case');
  const resolved = makeCase({ caseId: 'adj-case', priority: 3, resolutionStatus: 'resolved' });
  const second = buildContextPackage({ batchId: 'batch-adj-2', cases: [resolved] });
  assert.ok(second.contextPackage);
  assert.equal(second.contextPackage.orderedCases[0].caseId, 'adj-case');
  assert.ok(renderContextPackage(second.contextPackage).includes('adj-case'));
});

test('session isolation and clear', () => {
  const store = new Map();
  storeBatch(store, {
    batchId: 'batch-s1',
    sessionId: 'session-one',
    cases: [makeCase({ caseId: 's1-case', priority: 2 })]
  });
  storeBatch(store, {
    batchId: 'batch-s2',
    sessionId: 'session-two',
    cases: [makeCase({ caseId: 's2-case', priority: 3 })]
  });
  const stateA = readBatchState(store, 'session-one');
  const stateB = readBatchState(store, 'session-two');
  assert.ok(stateA && stateA.contextPackage);
  assert.ok(stateB && stateB.contextPackage);
  assert.equal(stateA.contextPackage.orderedCases[0].caseId, 's1-case');
  assert.equal(stateB.contextPackage.orderedCases[0].caseId, 's2-case');
  clearBatchSession(store, 'session-one');
  assert.equal(readBatchState(store, 'session-one'), null);
  assert.ok(readBatchState(store, 'session-two'));
  assert.equal(resolveAssemblySession({ sessionId: 'session-one' }), 'session-one');
  assert.equal(resolveAssemblySession({ session: { id: 'session-two' } }), 'session-two');
  assert.equal(resolveAssemblySession({ agent: { session: { id: 'session-three' } } }), 'session-three');
  assert.equal(resolveAssemblySession({}), sessionKeyOf(undefined));
  assert.equal(sessionKeyOf('   '), sessionKeyOf(undefined));
});

test('invalid batch shape throws', () => {
  assert.throws(() => buildContextPackage(null), TypeError);
  assert.throws(() => buildContextPackage({ cases: [] }), TypeError);
  assert.throws(() => buildContextPackage({ batchId: 'b', cases: 'no' }), TypeError);
  assert.throws(() => buildContextPackage({ batchId: 'b', cases: [{}] }), TypeError);
});

test('run record excerpt keeps only relevant fields', () => {
  const excerpt = extractExecutionExcerpt({ toolVersions: ['1'], evidenceSummary: 'x', ignored: 'secret' });
  assert.ok(excerpt);
  assert.equal(Object.keys(excerpt).length, 2);
  assert.equal(excerpt['toolVersions'][0], '1');
  assert.equal(excerpt['evidenceSummary'], 'x');
  assert.equal(extractExecutionExcerpt({ other: 1 }), null);
});

function collectStrings(value, output) {
  if (typeof value === 'string') {
    output.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, output);
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) collectStrings(value[key], output);
  }
}

function assembledText(assembled) {
  const output = [];
  if (assembled && typeof assembled === 'object') {
    collectStrings(assembled.sections, output);
    collectStrings(assembled.contexts, output);
  }
  return output.join('\n');
}

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medCtxMemory');
  assert.ok(service && typeof service.recordEvaluationBatch === 'function', 'medCtxMemory service must be registered');
  const unique = globalThis.crypto.randomUUID();
  const repAId = 'rep-a-' + unique;
  const lowAId = 'low-a-' + unique;
  const repBId = 'rep-b-' + unique;
  const lowBId = 'low-b-' + unique;
  const pendingId = 'pending-' + unique;
  const notSelectedId = 'not-selected-' + unique;
  const batchId = 'batch-positive-' + unique;
  try {
    service.clearSession();
    const before = assembledText(await ctx.systemPrompt.assemble({}));
    assert.equal(before.includes(CONTEXT_MARKER), false, 'baseline must not contain the cluster marker');
    const repA = makeCase({ caseId: repAId, priority: 5 });
    const lowA = makeCase({ caseId: lowAId, priority: 4 });
    const repB = makeCase({ caseId: repBId, priority: 3, failedIntermediateOperations: ['index'], toolUsePatterns: ['file-read'] });
    const lowB = makeCase({ caseId: lowBId, priority: 2, failedIntermediateOperations: ['index'], toolUsePatterns: ['file-read'] });
    const pending = makeCase({ caseId: pendingId, priority: 9, resolutionStatus: 'unresolved' });
    const posResult = service.recordEvaluationBatch({
      batchId,
      cases: [repA, lowA, repB, lowB, pending]
    });
    assert.ok(posResult.contextPackage, 'positive host context package expected');
    assert.equal(posResult.pendingCaseIds.join(','), pendingId);
    assert.equal(
      posResult.contextPackage.orderedCases.map(item => item.caseId).join(','),
      [repAId, repBId, lowAId, lowBId].join(',')
    );
    const after = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(after.includes(CONTEXT_MARKER), 'host prompt must include the injected cluster context');
    const labels = [
      'case 1 [cluster representative]: ' + repAId,
      'case 2 [cluster representative]: ' + repBId,
      'case 3 [lower-ranked]: ' + lowAId,
      'case 4 [lower-ranked]: ' + lowBId
    ];
    const positions = labels.map(text => after.indexOf(text));
    assert.ok(positions[0] >= 0 && positions[0] < positions[1] && positions[1] < positions[2] && positions[2] < positions[3], 'host ordering must put each cluster representative first');
    assert.equal(after.includes(pendingId), false, 'pending case must not be injected');
    assert.ok(after.includes('evidence link reason'), 'host prompt must include the evidence-linked justification');
    service.clearSession();
    const afterClear = assembledText(await ctx.systemPrompt.assemble({}));
    assert.equal(afterClear.includes(CONTEXT_MARKER), false, 'cleared session must not inject cluster context');
    const pendingOnly = makeCase({ caseId: pendingId, priority: 3, resolutionStatus: 'unresolved' });
    const pendingResult = service.recordEvaluationBatch({ batchId: 'batch-pending-' + unique, cases: [pendingOnly] });
    assert.equal(pendingResult.contextPackage, null);
    const pendingText = assembledText(await ctx.systemPrompt.assemble({}));
    assert.equal(pendingText.includes(CONTEXT_MARKER), false);
    assert.equal(pendingText.includes(pendingId), false);
    const adjudicated = makeCase({ caseId: pendingId, priority: 3, resolutionStatus: 'resolved' });
    const adjudicatedResult = service.recordEvaluationBatch({ batchId: 'batch-adjudicated-' + unique, cases: [adjudicated] });
    assert.ok(adjudicatedResult.contextPackage, 'adjudicated case must become clusterable');
    const adjudicatedText = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(adjudicatedText.includes(CONTEXT_MARKER));
    assert.ok(adjudicatedText.includes(pendingId));
    service.clearSession();
    const notSelected = makeCase({ caseId: notSelectedId, priority: 100, highPriority: false });
    const negativeResult = service.recordEvaluationBatch({ batchId: 'batch-negative-' + unique, cases: [notSelected] });
    assert.equal(negativeResult.contextPackage, null);
    const negativeText = assembledText(await ctx.systemPrompt.assemble({}));
    assert.equal(negativeText.includes(CONTEXT_MARKER), false);
    assert.equal(negativeText.includes(notSelectedId), false);
    const state = service.getBatchState();
    assert.ok(state, 'batch state must remain readable');
    assert.equal(state.contextPackage, null);
  } finally {
    service.clearSession();
  }
}