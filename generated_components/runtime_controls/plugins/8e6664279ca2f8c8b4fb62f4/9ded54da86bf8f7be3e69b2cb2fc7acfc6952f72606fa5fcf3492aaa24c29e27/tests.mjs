// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  APPLY_TOOL_NAME,
  INSPECT_TOOL_NAME,
  deriveStateUpdate,
  applyStateUpdate,
  rebuildPmcg,
  runAffectedOnlyReaudit
} from './index.mjs';

const initialPatientState = {
  conditions: ['c1'],
  medications: ['m1'],
  safetyModifier: 'unknown'
};

const initialPmcg = {
  relations: [
    { id: 'r1', type: 'support', requires: { conditions: ['c1'] }, decisionIds: ['d1'] },
    { id: 'r2', type: 'unresolved-dependency', originalType: 'conflict', requires: { conditions: ['c2'] }, decisionIds: ['d2'] },
    { id: 'r3', type: 'unresolved-dependency', originalType: 'caution', requires: { riskFactors: ['fall'] }, decisionIds: ['d3'] }
  ],
  decisionNodes: [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }]
};

const initialGraph = {
  relations: [
    { id: 'r1', type: 'support', requires: { conditions: ['c1'] }, decisionIds: ['d1'] },
    { id: 'r2', type: 'conflict', requires: { conditions: ['c2'] }, decisionIds: ['d2'] },
    { id: 'r3', type: 'caution', requires: { riskFactors: ['fall'] }, decisionIds: ['d3'] }
  ]
};

const newEvidenceAnswer = { questionId: 'q1', answer: { conditions: ['c2'] } };

function runtimePayload(questionId, selectiveReaudit) {
  return {
    patientState: initialPatientState,
    pmcg: initialPmcg,
    guidelineGraph: initialGraph,
    syntheticAnswer: { questionId, answer: { conditions: ['c2'] } },
    selectiveReaudit
  };
}

test('plugin-name', () => {
  assert.equal(name, 'affected-only-reaudit');
  assert.ok(APPLY_TOOL_NAME.length > 0);
  assert.ok(INSPECT_TOOL_NAME.length > 0);
});

test('positive', () => {
  const result = runAffectedOnlyReaudit({
    patientState: initialPatientState,
    pmcg: initialPmcg,
    guidelineGraph: initialGraph,
    syntheticAnswer: newEvidenceAnswer,
    selectiveReaudit: true
  });
  assert.deepEqual(result.updatedPatientState.conditions, ['c1', 'c2']);
  assert.deepEqual(result.updatedPatientState.medications, ['m1']);
  assert.equal(result.updatedPatientState.safetyModifier, 'unknown');
  const r2 = result.updatedPmcg.relations.find((relation) => relation.id === 'r2');
  assert.ok(r2);
  assert.equal(r2.type, 'conflict');
  const r3 = result.updatedPmcg.relations.find((relation) => relation.id === 'r3');
  assert.ok(r3);
  assert.equal(r3.type, 'unresolved-dependency');
  assert.deepEqual(result.reauditDecisionSet.changedRelationIds, ['r2']);
  assert.deepEqual(result.reauditDecisionSet.decisionIds, ['d2']);
  assert.deepEqual(result.reauditDecisionSet.affectedDecisionIds, ['d2']);
  assert.equal(result.reauditDecisionSet.mode, 'affected-only');
  assert.deepEqual(result.updatedPmcg.decisionNodes, initialPmcg.decisionNodes);
});

test('negative', () => {
  const result = runAffectedOnlyReaudit({
    patientState: initialPatientState,
    pmcg: initialPmcg,
    guidelineGraph: initialGraph,
    syntheticAnswer: newEvidenceAnswer,
    selectiveReaudit: false
  });
  assert.deepEqual(result.updatedPatientState.conditions, ['c1', 'c2']);
  assert.deepEqual(result.updatedPatientState.medications, ['m1']);
  assert.equal(result.updatedPatientState.safetyModifier, 'unknown');
  const r2 = result.updatedPmcg.relations.find((relation) => relation.id === 'r2');
  assert.ok(r2);
  assert.equal(r2.type, 'conflict');
  const r3 = result.updatedPmcg.relations.find((relation) => relation.id === 'r3');
  assert.ok(r3);
  assert.equal(r3.type, 'unresolved-dependency');
  assert.deepEqual(result.reauditDecisionSet.changedRelationIds, ['r2']);
  assert.deepEqual(result.reauditDecisionSet.affectedDecisionIds, ['d2']);
  assert.deepEqual(result.reauditDecisionSet.decisionIds, ['d1', 'd2', 'd3']);
  assert.deepEqual(result.reauditDecisionSet.tasks.map((task) => task.decisionId), ['d1', 'd2', 'd3']);
  assert.equal(result.reauditDecisionSet.mode, 'full');
});

test('state-update-merge-and-validation', () => {
  const state = { conditions: ['c1'], detail: { a: 1 }, unknownValue: 'unknown' };
  const update = deriveStateUpdate('q', {
    conditions: ['c2', 'c1'],
    detail: { b: 2 },
    flag: false
  });
  const merged = applyStateUpdate(state, update);
  assert.deepEqual(merged.conditions, ['c1', 'c2']);
  assert.deepEqual(merged.detail, { a: 1, b: 2 });
  assert.equal(merged.unknownValue, 'unknown');
  assert.equal(merged.flag, false);
  assert.deepEqual(state.conditions, ['c1']);
  assert.throws(() => deriveStateUpdate('', { conditions: ['c1'] }));
  assert.throws(() => deriveStateUpdate('q', []));
});

test('pmcg-rebuild-marks-missing-and-removes-mismatch', () => {
  const graph = {
    relations: [
      { id: 'a', type: 'support', requires: { conditions: ['c1'] } },
      { id: 'b', type: 'support', requires: { conditions: ['c2'] } },
      { id: 'c', type: 'conflict', requires: { medications: ['m2'] } },
      { id: 'd', type: 'alternative', requires: { absentKey: ['x'] } }
    ]
  };
  const rebuilt = rebuildPmcg(
    { relations: [], decisionNodes: [] },
    graph,
    { conditions: ['c1'], medications: ['m1'] }
  );
  assert.deepEqual(rebuilt.relations.map((relation) => relation.id), ['a', 'b', 'd']);
  const a = rebuilt.relations.find((relation) => relation.id === 'a');
  const b = rebuilt.relations.find((relation) => relation.id === 'b');
  const d = rebuilt.relations.find((relation) => relation.id === 'd');
  assert.equal(a.type, 'support');
  assert.equal(a.originalType, undefined);
  assert.equal(b.type, 'unresolved-dependency');
  assert.equal(b.originalType, 'support');
  assert.equal(d.type, 'unresolved-dependency');
  assert.equal(d.originalType, 'alternative');
  assert.throws(() => rebuildPmcg(
    { relations: [], decisionNodes: [] },
    { relations: [{ id: 'bad', type: 'support', requires: [] }] },
    { conditions: ['c1'] }
  ));
});

test('no-relation-change', () => {
  const noChangeAnswer = { questionId: 'q0', answer: { conditions: ['c1'] } };
  const positiveResult = runAffectedOnlyReaudit({
    patientState: initialPatientState,
    pmcg: initialPmcg,
    guidelineGraph: initialGraph,
    syntheticAnswer: noChangeAnswer,
    selectiveReaudit: true
  });
  assert.deepEqual(positiveResult.reauditDecisionSet.changedRelationIds, []);
  assert.deepEqual(positiveResult.reauditDecisionSet.decisionIds, []);
  assert.equal(positiveResult.reauditDecisionSet.mode, 'affected-only');
  const negativeResult = runAffectedOnlyReaudit({
    patientState: initialPatientState,
    pmcg: initialPmcg,
    guidelineGraph: initialGraph,
    syntheticAnswer: noChangeAnswer,
    selectiveReaudit: false
  });
  assert.deepEqual(negativeResult.reauditDecisionSet.changedRelationIds, []);
  assert.deepEqual(negativeResult.reauditDecisionSet.decisionIds, ['d1', 'd2', 'd3']);
  assert.equal(negativeResult.reauditDecisionSet.mode, 'full');
});

test('decision-node-relation-links', () => {
  const graph = {
    relations: [{ id: 'r9', type: 'support', requires: { conditions: ['c9'] } }]
  };
  const pmcg = {
    relations: [
      { id: 'r9', type: 'unresolved-dependency', originalType: 'support', requires: { conditions: ['c9'] } }
    ],
    decisionNodes: [
      { id: 'd9', relationIds: ['r9'] },
      { id: 'd10', relationIds: [] }
    ]
  };
  const result = runAffectedOnlyReaudit({
    patientState: { conditions: [] },
    pmcg,
    guidelineGraph: graph,
    syntheticAnswer: { questionId: 'q9', answer: { conditions: ['c9'] } },
    selectiveReaudit: true
  });
  assert.deepEqual(result.updatedPmcg.relations.map((relation) => relation.id), ['r9']);
  assert.equal(result.updatedPmcg.relations[0].type, 'support');
  assert.deepEqual(result.reauditDecisionSet.changedRelationIds, ['r9']);
  assert.deepEqual(result.reauditDecisionSet.decisionIds, ['d9']);
});

export async function runtimeCheck(ctx, assert) {
  const callTool = async (toolName, argumentsObject) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(argumentsObject)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool result for ' + toolName);
    return hit.result;
  };

  const positiveQuestionId = 'runtime-positive-' + globalThis.crypto.randomUUID();
  const positiveResult = await callTool(APPLY_TOOL_NAME, runtimePayload(positiveQuestionId, true));
  assert.equal(positiveResult.isError, false, positiveResult.error?.message);
  const positiveValue = positiveResult.value;
  assert.equal(positiveValue.reauditDecisionSet.mode, 'affected-only');
  assert.deepEqual(positiveValue.reauditDecisionSet.decisionIds, ['d2']);
  assert.deepEqual(positiveValue.updatedPatientState.conditions, ['c1', 'c2']);
  const positiveR2 = positiveValue.updatedPmcg.relations.find((relation) => relation.id === 'r2');
  assert.ok(positiveR2);
  assert.equal(positiveR2.type, 'conflict');
  const positiveInspect = await callTool(INSPECT_TOOL_NAME, {});
  assert.equal(positiveInspect.isError, false, positiveInspect.error?.message);
  assert.equal(positiveInspect.value.found, true);
  assert.equal(positiveInspect.value.questionId, positiveQuestionId);
  assert.deepEqual(positiveInspect.value.reauditDecisionSet.decisionIds, ['d2']);

  const negativeQuestionId = 'runtime-negative-' + globalThis.crypto.randomUUID();
  const negativeResult = await callTool(APPLY_TOOL_NAME, runtimePayload(negativeQuestionId, false));
  assert.equal(negativeResult.isError, false, negativeResult.error?.message);
  const negativeValue = negativeResult.value;
  assert.equal(negativeValue.reauditDecisionSet.mode, 'full');
  assert.deepEqual(negativeValue.reauditDecisionSet.decisionIds, ['d1', 'd2', 'd3']);
  assert.deepEqual(negativeValue.updatedPatientState.conditions, ['c1', 'c2']);
  const negativeR2 = negativeValue.updatedPmcg.relations.find((relation) => relation.id === 'r2');
  assert.ok(negativeR2);
  assert.equal(negativeR2.type, 'conflict');
  const negativeInspect = await callTool(INSPECT_TOOL_NAME, {});
  assert.equal(negativeInspect.isError, false, negativeInspect.error?.message);
  assert.equal(negativeInspect.value.questionId, negativeQuestionId);
  assert.deepEqual(negativeInspect.value.reauditDecisionSet.decisionIds, ['d1', 'd2', 'd3']);

  const invalidResult = await callTool(APPLY_TOOL_NAME, {
    patientState: initialPatientState,
    pmcg: initialPmcg,
    guidelineGraph: initialGraph,
    syntheticAnswer: { questionId: '', answer: { conditions: ['c2'] } }
  });
  assert.equal(invalidResult.isError, true);
  assert.ok(invalidResult.error);
}