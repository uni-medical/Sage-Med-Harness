export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);

  const toolNames = ctx.tools.definitions().map((t) => t.name);
  assert.ok(toolNames.includes('affectedOnlyReauditApply'));
  assert.ok(toolNames.includes('affectedOnlyReauditInspect'));

  const callTool = async (toolName, args, agent) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing result for ' + toolName);
    return hit.result;
  };

  const initialPatientState = {
    conditions: ['c1'],
    medications: ['m1'],
    age: 'unknown'
  };
  const initialPmcg = {
    relations: [
      { id: 'r1', type: 'support', requires: { conditions: ['c1'] }, decisionIds: ['d1'] },
      { id: 'r2', type: 'unresolved-dependency', originalType: 'conflict', requires: { conditions: ['c2'] }, decisionIds: ['d2'] },
      { id: 'r3', type: 'unresolved-dependency', originalType: 'caution', requires: { conditions: ['c3'] }, decisionIds: ['d3'] }
    ],
    decisionNodes: [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }]
  };
  const guidelineGraph = {
    relations: [
      { id: 'r1', type: 'support', requires: { conditions: ['c1'] }, decisionIds: ['d1'] },
      { id: 'r2', type: 'conflict', requires: { conditions: ['c2'] }, decisionIds: ['d2'] },
      { id: 'r3', type: 'caution', requires: { conditions: ['c3'] }, decisionIds: ['d3'] }
    ]
  };

  const sessionId = 'reaudit-session-' + globalThis.crypto.randomUUID();
  const created = await ctx.agents.create({ sessionId });
  try {
    const q1 = 'q-' + globalThis.crypto.randomUUID();
    const positiveResult = await callTool('affectedOnlyReauditApply', {
      patientState: initialPatientState,
      pmcg: initialPmcg,
      guidelineGraph,
      syntheticAnswer: { questionId: q1, answer: { conditions: ['c2'] } },
      selectiveReaudit: true
    }, created.agent);
    assert.equal(positiveResult.isError, false, positiveResult.error?.message);
    const positive = positiveResult.value;
    // merged state: array union keeps c1, adds c2; other keys preserved
    assert.deepEqual(positive.updatedPatientState.conditions, ['c1', 'c2']);
    assert.deepEqual(positive.updatedPatientState.medications, ['m1']);
    assert.equal(positive.updatedPatientState.age, 'unknown');
    // PMCG rebuilt from state: r2 becomes applicable conflict; r3 still unresolved; r1 support
    const r1 = positive.updatedPmcg.relations.find((r) => r.id === 'r1');
    const r2 = positive.updatedPmcg.relations.find((r) => r.id === 'r2');
    const r3 = positive.updatedPmcg.relations.find((r) => r.id === 'r3');
    assert.ok(r1 && r2 && r3);
    assert.equal(r1.type, 'support');
    assert.equal(r2.type, 'conflict');
    assert.equal(r2.originalType, undefined);
    assert.equal(r3.type, 'unresolved-dependency');
    assert.equal(r3.originalType, 'caution');
    // only r2 changed -> only decision d2 re-audited
    assert.deepEqual(positive.reauditDecisionSet.changedRelationIds, ['r2']);
    assert.deepEqual(positive.reauditDecisionSet.decisionIds, ['d2']);
    assert.equal(positive.reauditDecisionSet.mode, 'affected-only');
    // untouched decision node d1 must remain
    assert.deepEqual(positive.updatedPmcg.decisionNodes, initialPmcg.decisionNodes);

    const inspectPositive = await callTool('affectedOnlyReauditInspect', {}, created.agent);
    assert.equal(inspectPositive.isError, false, inspectPositive.error?.message);
    assert.equal(inspectPositive.value.found, true);
    assert.equal(inspectPositive.value.questionId, q1);
    assert.deepEqual(inspectPositive.value.reauditDecisionSet.decisionIds, ['d2']);

    // selectiveReaudit disabled: state and subgraph still updated, all decisions re-audited
    const q2 = 'q-' + globalThis.crypto.randomUUID();
    const negativeResult = await callTool('affectedOnlyReauditApply', {
      patientState: initialPatientState,
      pmcg: initialPmcg,
      guidelineGraph,
      syntheticAnswer: { questionId: q2, answer: { conditions: ['c2'] } },
      selectiveReaudit: false
    }, created.agent);
    assert.equal(negativeResult.isError, false, negativeResult.error?.message);
    const negative = negativeResult.value;
    assert.deepEqual(negative.updatedPatientState.conditions, ['c1', 'c2']);
    const negR2 = negative.updatedPmcg.relations.find((r) => r.id === 'r2');
    assert.equal(negR2.type, 'conflict');
    assert.deepEqual(negative.reauditDecisionSet.changedRelationIds, ['r2']);
    assert.deepEqual(negative.reauditDecisionSet.affectedDecisionIds, ['d2']);
    assert.deepEqual([...negative.reauditDecisionSet.decisionIds].sort(), ['d1', 'd2', 'd3']);
    assert.equal(negative.reauditDecisionSet.mode, 'full');
    assert.deepEqual(
      [...negative.reauditDecisionSet.tasks.map((t) => t.decisionId)].sort(),
      ['d1', 'd2', 'd3']
    );

    const inspectNegative = await callTool('affectedOnlyReauditInspect', {}, created.agent);
    assert.equal(inspectNegative.isError, false, inspectNegative.error?.message);
    assert.equal(inspectNegative.value.found, true);
    assert.equal(inspectNegative.value.questionId, q2);
    assert.deepEqual([...inspectNegative.value.reauditDecisionSet.decisionIds].sort(), ['d1', 'd2', 'd3']);

    // no-relation-change answer under selective mode: no re-audit; under full mode: all
    const q3 = 'q-' + globalThis.crypto.randomUUID();
    const noChange = await callTool('affectedOnlyReauditApply', {
      patientState: initialPatientState,
      pmcg: initialPmcg,
      guidelineGraph,
      syntheticAnswer: { questionId: q3, answer: { conditions: ['c1'] } },
      selectiveReaudit: true
    }, created.agent);
    assert.equal(noChange.isError, false, noChange.error?.message);
    assert.deepEqual(noChange.value.reauditDecisionSet.changedRelationIds, []);
    assert.deepEqual(noChange.value.reauditDecisionSet.decisionIds, []);

    // invalid input: empty questionId must be rejected
    const invalidResult = await callTool('affectedOnlyReauditApply', {
      patientState: initialPatientState,
      pmcg: initialPmcg,
      guidelineGraph,
      syntheticAnswer: { questionId: '', answer: { conditions: ['c2'] } }
    }, created.agent);
    assert.equal(invalidResult.isError, true);
    assert.ok(invalidResult.error);
  } finally {
    await created.dispose();
  }

  // isolated bare-call default bucket when no agent/session is provided
  const bareQ = 'bare-' + globalThis.crypto.randomUUID();
  const bareApply = await callTool('affectedOnlyReauditApply', {
    patientState: initialPatientState,
    pmcg: initialPmcg,
    guidelineGraph,
    syntheticAnswer: { questionId: bareQ, answer: { conditions: ['c2'] } }
  });
  assert.equal(bareApply.isError, false, bareApply.error?.message);
  assert.equal(bareApply.value.reauditDecisionSet.mode, 'affected-only');
  const bareInspect = await callTool('affectedOnlyReauditInspect', {});
  assert.equal(bareInspect.isError, false, bareInspect.error?.message);
  assert.equal(bareInspect.value.found, true);
  assert.equal(bareInspect.value.questionId, bareQ);
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);

  const initialPatientState = {
    conditions: ['c1'],
    medications: ['m1'],
    age: 'unknown'
  };
  const initialPmcg = {
    relations: [
      { id: 'r1', type: 'support', requires: { conditions: ['c1'] }, decisionIds: ['d1'] },
      { id: 'r2', type: 'unresolved-dependency', originalType: 'conflict', requires: { conditions: ['c2'] }, decisionIds: ['d2'] },
      { id: 'r3', type: 'unresolved-dependency', originalType: 'caution', requires: { conditions: ['c3'] }, decisionIds: ['d3'] }
    ],
    decisionNodes: [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }]
  };
  const guidelineGraph = {
    relations: [
      { id: 'r1', type: 'support', requires: { conditions: ['c1'] }, decisionIds: ['d1'] },
      { id: 'r2', type: 'conflict', requires: { conditions: ['c2'] }, decisionIds: ['d2'] },
      { id: 'r3', type: 'caution', requires: { conditions: ['c3'] }, decisionIds: ['d3'] }
    ]
  };

  const q1 = 'it-' + globalThis.crypto.randomUUID();
  const applyArgs = {
    patientState: initialPatientState,
    pmcg: initialPmcg,
    guidelineGraph,
    syntheticAnswer: { questionId: q1, answer: { conditions: ['c2'] } },
    selectiveReaudit: true
  };

  const result = await runTask({
    prompt: 'Apply the synthetic answer with affectedOnlyReauditApply and report whether the reaudit decision set is limited to affected decisions.',
    responses: [
      { tool: 'affectedOnlyReauditApply', arguments: applyArgs },
      'Applied the synthetic answer and checked the affected-only re-audit decision set.'
    ]
  });

  assert.ok(result.requests.length >= 2);

  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'affectedOnlyReauditApply');
  assert.ok(call?.data?.callId);
  const decodedArgs = JSON.parse(call.data.arguments);
  assert.equal(decodedArgs.syntheticAnswer.questionId, q1);
  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message);
  assert.notEqual(message.isError, true, message.content?.[0]?.text);
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object');

  // state merge: c1 preserved, c2 added, unknown age preserved
  assert.deepEqual(payload.updatedPatientState.conditions, ['c1', 'c2']);
  assert.deepEqual(payload.updatedPatientState.medications, ['m1']);
  assert.equal(payload.updatedPatientState.age, 'unknown');

  // subgraph rebuilt: r2 applicable conflict; r3 still unresolved with originalType; r1 support
  const r1 = payload.updatedPmcg.relations.find((r) => r.id === 'r1');
  const r2 = payload.updatedPmcg.relations.find((r) => r.id === 'r2');
  const r3 = payload.updatedPmcg.relations.find((r) => r.id === 'r3');
  assert.ok(r1 && r2 && r3);
  assert.equal(r1.type, 'support');
  assert.equal(r2.type, 'conflict');
  assert.equal(r3.type, 'unresolved-dependency');
  assert.equal(r3.originalType, 'caution');
  assert.deepEqual(payload.updatedPmcg.decisionNodes, initialPmcg.decisionNodes);

  // selective re-audit: only d2 affected, d1/d3 not re-audited
  assert.deepEqual(payload.reauditDecisionSet.changedRelationIds, ['r2']);
  assert.deepEqual(payload.reauditDecisionSet.decisionIds, ['d2']);
  assert.equal(payload.reauditDecisionSet.mode, 'affected-only');
  assert.ok(
    payload.reauditDecisionSet.tasks.every((t) => t.decisionId === 'd2' && t.operation === 'reaudit-and-revise')
  );

  // second turn: selective disabled -> full re-audit while state/subgraph still update
  const q2 = 'it-' + globalThis.crypto.randomUUID();
  const allArgs = {
    patientState: initialPatientState,
    pmcg: initialPmcg,
    guidelineGraph,
    syntheticAnswer: { questionId: q2, answer: { conditions: ['c2'] } },
    selectiveReaudit: false
  };
  const fullResult = await runTask({
    prompt: 'Apply the same synthetic answer with selectiveReaudit disabled using affectedOnlyReauditApply.',
    responses: [
      { tool: 'affectedOnlyReauditApply', arguments: allArgs },
      'Applied with selectiveReaudit disabled and checked the full re-audit set.'
    ]
  });
  assert.ok(fullResult.requests.length >= 2);
  const call2 = fullResult.events.find((e) => e.type === 'tool/call' && e.data.name === 'affectedOnlyReauditApply');
  assert.ok(call2?.data?.callId);
  const message2 = fullResult.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call2.data.callId
  )?.data?.message;
  assert.ok(message2);
  assert.notEqual(message2.isError, true, message2.content?.[0]?.text);
  const payload2 = unwrap(message2.content);
  assert.deepEqual(payload2.updatedPatientState.conditions, ['c1', 'c2']);
  assert.equal(payload2.updatedPmcg.relations.find((r) => r.id === 'r2').type, 'conflict');
  assert.equal(payload2.reauditDecisionSet.mode, 'full');
  assert.deepEqual(
    [...payload2.reauditDecisionSet.decisionIds].sort(),
    ['d1', 'd2', 'd3']
  );
}
