export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('uneexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medCtxMemory');
  assert.ok(service, 'medCtxMemory service must be registered');
  assert.ok(typeof service.recordEvaluationBatch === 'function', 'recordEvaluationBatch must be a function');
  assert.ok(typeof service.getBatchState === 'function', 'getBatchState must be a function');
  assert.ok(typeof service.clearSession === 'function', 'clearSession must be a function');

  const unique = globalThis.crypto.randomUUID();
  const sidOne = 'ctx-session-one-' + unique;
  const sidTwo = 'ctx-session-two-' + unique;
  const marker = '[[med-ctx-memory:clusters]]';

  try {
    service.clearSession();
    const baseline = assembledText(await ctx.systemPrompt.assemble({}));
    assert.equal(baseline.includes(marker), false, 'baseline must not contain the cluster context');

    const task = 'log-triage-' + unique;
    const repAId = 'rep-a-' + unique;
    const lowAId = 'low-a-' + unique;
    const repBId = 'rep-b-' + unique;
    const lowBId = 'low-b-' + unique;
    const repCId = 'rep-c-' + unique;
    const pendingId = 'pending-' + unique;
    const missingId = 'missing-' + unique;
    const excludedId = 'excluded-' + unique;
    const batchId = 'batch-positive-' + unique;

    const repA = makeCase(repAId, {
      task: task,
      priority: 5,
      modelPrediction: { label: 'pred-a-' + unique },
      referenceLabel: { label: 'ref-a-' + unique },
      consequence: { score: 0.75, justification: 'reason-a-' + unique },
      runRecord: {
        toolVersions: ['2.1.0'],
        toolCalls: ['grep'],
        returnedMeasurements: [{ count: 2 }],
        evidenceSummary: 'evidence-a-' + unique,
        finalPrediction: 'pred-a-' + unique,
        secretField: 'must-not-appear-' + unique
      }
    });
    const lowA = makeCase(lowAId, {
      task: task,
      priority: 4,
      modelPrediction: { label: 'pred-low-a-' + unique },
      referenceLabel: { label: 'ref-low-a-' + unique },
      consequence: { score: 0.25, justification: 'reason-low-a-' + unique }
    });
    const repB = makeCase(repBId, {
      task: task,
      priority: 3,
      failedIntermediateOperations: ['index'],
      toolUsePatterns: ['file-read'],
      modelPrediction: { label: 'pred-b-' + unique },
      referenceLabel: { label: 'ref-b-' + unique },
      consequence: { score: 0.5, justification: 'reason-b-' + unique },
      runRecord: {
        toolVersions: ['2.1.0'],
        toolCalls: ['file-read'],
        returnedMeasurements: [{ count: 3 }],
        evidenceSummary: 'evidence-b-' + unique,
        finalPrediction: 'pred-b-' + unique
      }
    });
    const lowB = makeCase(lowBId, {
      task: task,
      priority: 2,
      failedIntermediateOperations: ['index'],
      toolUsePatterns: ['file-read'],
      modelPrediction: { label: 'pred-low-b-' + unique },
      referenceLabel: { label: 'ref-low-b-' + unique },
      consequence: { score: 0.1, justification: 'reason-low-b-' + unique }
    });
    const repC = makeCase(repCId, {
      task: task,
      priority: 1,
      modalities: ['image'],
      modelPrediction: { label: 'pred-c-' + unique },
      referenceLabel: { label: 'ref-c-' + unique },
      consequence: { score: 0.4, justification: 'reason-c-' + unique }
    });
    const pending = makeCase(pendingId, {
      task: task,
      priority: 9,
      resolutionStatus: 'unresolved',
      modelPrediction: { label: 'pred-pending-' + unique },
      referenceLabel: { label: 'ref-pending-' + unique },
      consequence: { score: 0.9, justification: 'reason-pending-' + unique }
    });
    const missing = makeCase(missingId, {
      task: task,
      priority: 11,
      consequence: { score: 0.8 }
    });
    const excluded = makeCase(excludedId, {
      task: task,
      priority: 10,
      highPriority: false
    });

    const positiveResult = service.recordEvaluationBatch({
      batchId: batchId,
      cases: [repA, lowA, repB, lowB, repC, pending, missing, excluded]
    });

    assert.equal(positiveResult.batchId, batchId);
    assert.equal(positiveResult.pendingCaseIds.join(','), [pendingId, missingId].join(','));
    assert.equal(positiveResult.excludedCaseIds.join(','), excludedId);
    assert.ok(positiveResult.contextPackage, 'positive batch must produce a context package');
    assert.equal(positiveResult.contextPackage.clusters.length, 3, 'three independent clusters expected');
    assert.equal(
      positiveResult.contextPackage.clusters.map(item => item.representativeCaseId).join(','),
      [repAId, repBId, repCId].join(','),
      'clusters must be ordered by representative priority'
    );
    assert.equal(
      positiveResult.contextPackage.clusters.map(item => item.caseIds.join('|')).join(','),
      [repAId + '|' + lowAId, repBId + '|' + lowBId, repCId].join(','),
      'cluster membership must preserve priority order'
    );
    assert.equal(
      positiveResult.contextPackage.orderedCases.map(item => item.caseId).join(','),
      [repAId, repBId, repCId, lowAId, lowBId].join(','),
      'representatives must all precede lower-ranked cases'
    );
    assert.equal(
      positiveResult.contextPackage.orderedCases.map(item => item.representativeForCluster).join(','),
      [true, true, true, false, false].join(','),
      'representative flags must match selector rules'
    );

    const firstCase = positiveResult.contextPackage.orderedCases[0];
    assert.equal(firstCase.priority, 5);
    assert.equal(firstCase.referenceLabel.label, 'ref-a-' + unique);
    assert.equal(firstCase.consequence.score, 0.75);
    assert.equal(firstCase.consequence.justification, 'reason-a-' + unique);
    assert.equal(firstCase.runExcerpt.evidenceSummary, 'evidence-a-' + unique);
    assert.equal(firstCase.runExcerpt.secretField, undefined, 'only allowed runRecord fields may be excerpted');

    const afterPositive = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(afterPositive.includes(marker), 'positive batch must inject the cluster context');
    const expectedLabels = [
      'case 1 [cluster representative]: ' + repAId,
      'case 2 [cluster representative]: ' + repBId,
      'case 3 [cluster representative]: ' + repCId,
      'case 4 [lower-ranked]: ' + lowAId,
      'case 5 [lower-ranked]: ' + lowBId
    ];
    const positions = expectedLabels.map(label => afterPositive.indexOf(label));
    assert.ok(
      positions[0] >= 0 &&
      positions[0] < positions[1] &&
      positions[1] < positions[2] &&
      positions[2] < positions[3] &&
      positions[3] < positions[4],
      'injected case ordering must match selector priority'
    );
    assert.ok(afterPositive.includes('reason-a-' + unique), 'consequence justification must be injected');
    assert.ok(afterPositive.includes('ref-a-' + unique), 'reference label must be injected');
    assert.ok(afterPositive.includes('evidence-a-' + unique), 'run excerpt evidence summary must be injected');
    assert.equal(afterPositive.includes(pendingId), false, 'unresolved pending case must be withheld');
    assert.equal(afterPositive.includes(missingId), false, 'incomplete high-priority case must be withheld');
    assert.equal(afterPositive.includes(excludedId), false, 'non-high-priority case must be excluded');
    assert.equal(afterPositive.includes('must-not-appear-' + unique), false, 'non-excerpt runRecord fields must not leak');

    const adjudicatedCase = makeCase(pendingId, {
      task: task,
      priority: 9,
      resolutionStatus: 'resolved',
      modelPrediction: { label: 'pred-pending-' + unique },
      referenceLabel: { label: 'ref-pending-' + unique },
      consequence: { score: 0.9, justification: 'reason-pending-' + unique }
    });
    const adjudicatedResult = service.recordEvaluationBatch({
      batchId: 'batch-adjudicated-' + unique,
      cases: [adjudicatedCase]
    });
    assert.ok(adjudicatedResult.contextPackage, 'adjudicated case must become clusterable');
    assert.equal(adjudicatedResult.contextPackage.orderedCases[0].caseId, pendingId);
    assert.equal(adjudicatedResult.contextPackage.orderedCases[0].representativeForCluster, true);
    const afterAdjudicated = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(afterAdjudicated.includes(marker), 'adjudicated case must inject context');
    assert.ok(afterAdjudicated.includes('case 1 [cluster representative]: ' + pendingId));
    const dimBase = makeCase('dim-base-' + unique, { task: 'dim-task-' + unique, priority: 5, consequence: { score: 0.5, justification: 'dim-' + unique } });
    const dimCases = [
      dimBase,
      { ...dimBase, caseId: 'dim-task-' + unique, task: 'dim-task-other-' + unique, priority: 4 },
      { ...dimBase, caseId: 'dim-modality-' + unique, modalities: ['image'], priority: 3 },
      { ...dimBase, caseId: 'dim-ops-' + unique, failedIntermediateOperations: ['index'], priority: 2 },
      { ...dimBase, caseId: 'dim-pattern-' + unique, toolUsePatterns: ['file-read'], priority: 1 },
      { ...dimBase, caseId: 'dim-same-' + unique, priority: 0 }
    ];

    const dim = service.recordEvaluationBatch({ batchId: 'batch-dims-' + unique, cases: dimCases });
    assert.equal(dim.contextPackage.clusters.length, 5, 'each single-key difference splits clusters');
    assert.deepEqual(dim.contextPackage.clusters[0].caseIds, ['dim-base-' + unique, 'dim-same-' + unique]);
    assert.deepEqual(dim.contextPackage.clusters.map(c => c.representativeCaseId), ['dim-base-' + unique, 'dim-task-' + unique, 'dim-modality-' + unique, 'dim-ops-' + unique, 'dim-pattern-' + unique]);
    assert.ok(assembledText(await ctx.systemPrompt.assemble({})).includes('cluster 5:'));
    const negativeId = 'negative-' + unique;
    const negativeCase = makeCase(negativeId, { priority: 100, highPriority: false });
    const negativeResult = service.recordEvaluationBatch({
      batchId: 'batch-negative-' + unique,
      cases: [negativeCase]
    });
    assert.equal(negativeResult.contextPackage, null, 'batch without high-priority failures must yield null package');
    assert.equal(negativeResult.pendingCaseIds.length, 0);
    assert.equal(negativeResult.excludedCaseIds.join(','), negativeId);
    const afterNegative = assembledText(await ctx.systemPrompt.assemble({}));
    assert.equal(afterNegative.includes(marker), false, 'new non-injectable batch must clear prior injection');
    assert.equal(afterNegative.includes(negativeId), false);
    assert.equal(afterNegative.includes(pendingId), false);

    const unresolvedOnlyId = 'unresolved-only-' + unique;
    const unresolvedOnly = makeCase(unresolvedOnlyId, {
      priority: 3,
      resolutionStatus: 'unresolved'
    });
    const unresolvedResult = service.recordEvaluationBatch({
      batchId: 'batch-unresolved-' + unique,
      cases: [unresolvedOnly]
    });
    assert.equal(unresolvedResult.contextPackage, null);
    assert.equal(unresolvedResult.pendingCaseIds.join(','), unresolvedOnlyId);
    const afterUnresolved = assembledText(await ctx.systemPrompt.assemble({}));
    assert.equal(afterUnresolved.includes(marker), false);
    assert.equal(afterUnresolved.includes(unresolvedOnlyId), false);

    const s1CaseId = 'session-one-case-' + unique;
    const s2CaseId = 'session-two-case-' + unique;
    service.recordEvaluationBatch({
      batchId: 'batch-session-one-' + unique,
      sessionId: sidOne,
      cases: [makeCase(s1CaseId, { priority: 2, consequence: { score: 0.25, justification: 'session-one-' + unique } })]
    });
    service.recordEvaluationBatch({
      batchId: 'batch-session-two-' + unique,
      sessionId: sidTwo,
      cases: [makeCase(s2CaseId, { priority: 3, consequence: { score: 0.5, justification: 'session-two-' + unique } })]
    });
    const stateOne = service.getBatchState(sidOne);
    const stateTwo = service.getBatchState(sidTwo);
    assert.ok(stateOne && stateOne.contextPackage, 'session one state must exist');
    assert.ok(stateTwo && stateTwo.contextPackage, 'session two state must exist');
    assert.equal(stateOne.batchId, 'batch-session-one-' + unique);
    assert.equal(stateTwo.batchId, 'batch-session-two-' + unique);
    assert.equal(stateOne.contextPackage.orderedCases[0].caseId, s1CaseId);
    assert.equal(stateTwo.contextPackage.orderedCases[0].caseId, s2CaseId);
    service.clearSession(sidOne);
    assert.equal(service.getBatchState(sidOne), null, 'clearSession must remove only the requested session');
    assert.ok(service.getBatchState(sidTwo), 'other session must remain intact');
    service.clearSession(sidTwo);
    assert.equal(service.getBatchState(sidTwo), null);

    assert.throws(() => service.recordEvaluationBatch(null), TypeError);
    assert.throws(() => service.recordEvaluationBatch({ cases: [] }), TypeError);
    assert.throws(() => service.recordEvaluationBatch({ batchId: 'bad-' + unique, cases: 'no' }), TypeError);
    assert.throws(() => service.recordEvaluationBatch({ batchId: 'bad-' + unique, cases: [{}] }), TypeError);
  } finally {
    service.clearSession();
    service.clearSession(sidOne);
    service.clearSession(sidTwo);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'contextMemory') {
    assert.fail('uneexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medCtxMemory');
  assert.ok(service, 'medCtxMemory service must be registered');

  const unique = globalThis.crypto.randomUUID();
  const marker = '[[med-ctx-memory:clusters]]';
  let positiveSessionId = null;
  let negativeSessionId = null;

  try {
    const task = 'integration-triage-' + unique;
    const repAId = 'int-rep-a-' + unique;
    const lowAId = 'int-low-a-' + unique;
    const repBId = 'int-rep-b-' + unique;
    const lowBId = 'int-low-b-' + unique;
    const pendingId = 'int-pending-' + unique;

    const cases = [
      makeCase(repAId, {
        task: task,
        priority: 5,
        modelPrediction: { label: 'int-pred-a-' + unique },
        referenceLabel: { label: 'int-ref-a-' + unique },
        consequence: { score: 0.8, justification: 'int-reason-a-' + unique },
        runRecord: {
          toolVersions: ['2.1.0'],
          toolCalls: ['grep'],
          returnedMeasurements: [{ count: 4 }],
          evidenceSummary: 'int-evidence-a-' + unique,
          finalPrediction: 'int-pred-a-' + unique
        }
      }),
      makeCase(lowAId, {
        task: task,
        priority: 4,
        consequence: { score: 0.3, justification: 'int-reason-low-a-' + unique }
      }),
      makeCase(repBId, {
        task: task,
        priority: 3,
        failedIntermediateOperations: ['index'],
        toolUsePatterns: ['file-read'],
        referenceLabel: { label: 'int-ref-b-' + unique },
        consequence: { score: 0.5, justification: 'int-reason-b-' + unique }
      }),
      makeCase(lowBId, {
        task: task,
        priority: 2,
        failedIntermediateOperations: ['index'],
        toolUsePatterns: ['file-read'],
        consequence: { score: 0.2, justification: 'int-reason-low-b-' + unique }
      }),
      makeCase(pendingId, {
        task: task,
        priority: 9,
        resolutionStatus: 'unresolved',
        consequence: { score: 0.9, justification: 'int-reason-pending-' + unique }
      })
    ];

    const rawFailureEvent = 'RAW_FAILURE_EVENT id=' + repAId + ' outcome=diagnosis-failed';
    const controlPrompt = '请根据当前上下文完成一次确认。原始失败事件：' + rawFailureEvent;
    const controlResponses = ['已完成。'];
    assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask must be provided for the disabled-plugin baseline');
    const baselineResult = await runBaselineTask({ prompt: controlPrompt, responses: controlResponses });
    assert.ok(baselineResult.requests.length >= 1, 'plugin-disabled baseline must send at least one model request');
    const baselineText = requestText(baselineResult.requests[0]);
    assert.ok(baselineText.includes(rawFailureEvent), 'baseline must receive the same raw event input');
    assert.equal(baselineText.includes(marker), false, 'baseline must not contain cluster marker');
    assert.equal(baselineText.includes('case 1 [cluster representative]: ' + repAId), false, 'baseline must not compress raw events');
    assert.equal(baselineText.includes('runExcerpt:'), false, 'baseline must not inject snippets');
    const positiveResult = await runTask({
      prompt: controlPrompt,
      responses: controlResponses,
      before: (agent) => {
        const activeService = ctx.reflect.get('medCtxMemory');
        assert.ok(activeService, 'medCtxMemory service must remain available before the turn');
        const sessionId = agent && agent.session && typeof agent.session.id === 'string'
          ? agent.session.id
          : null;
        positiveSessionId = sessionId;
        const hostBatch = { batchId: 'int-batch-positive-' + unique, cases: cases };
        if (sessionId) hostBatch.sessionId = sessionId;
        activeService.recordEvaluationBatch(hostBatch);
      }
    });

    assert.ok(positiveResult.requests.length >= 1, 'time.sent at least one model request for the task');
    const positiveText = requestText(positiveResult.requests[0]);
    assert.ok(positiveText.includes(rawFailureEvent), 'enabled turn must receive the same raw event input');
    assert.ok(positiveText.includes(marker), 'real turn must receive the injected cluster context');
    const labels = [
      'case 1 [cluster representative]: ' + repAId,
      'case 2 [cluster representative]: ' + repBId,
      'case 3 [lower-ranked]: ' + lowAId,
      'case 4 [lower-ranked]: ' + lowBId
    ];
    const labelPositions = labels.map(label => positiveText.indexOf(label));
    assert.ok(
      labelPositions[0] >= 0 &&
      labelPositions[0] < labelPositions[1] &&
      labelPositions[1] < labelPositions[2] &&
      labelPositions[2] < labelPositions[3],
      'real turn context must present cluster representatives before lower-ranked cases'
    );
    assert.ok(positiveText.includes('int-reason-a-' + unique), 'real turn must receive consequence justification');
    assert.ok(positiveText.includes('int-ref-a-' + unique), 'real turn must receive reference label');
    assert.ok(positiveText.includes('int-evidence-a-' + unique), 'real turn must receive run excerpt evidence');
    assert.equal(positiveText.includes(pendingId), false, 'unresolved case must not enter the real turn context');

    const negativeCaseId = 'int-negative-' + unique;
    const negativeCases = [
      makeCase(negativeCaseId, {
        task: task,
        priority: 3,
        resolutionStatus: 'unresolved',
        consequence: { score: 0.6, justification: 'int-reason-negative-' + unique }
      })
    ];
    const negativeResult = await runTask({
      prompt: '请仅作简短确认。',
      responses: ['确认完成。'],
      before: (agent) => {
        const activeService = ctx.reflect.get('medCtxMemory');
        assert.ok(activeService, 'medCtxMemory service must remain available before the negative turn');
        const sessionId = agent && agent.session && typeof agent.session.id === 'string'
          ? agent.session.id
          : null;
        negativeSessionId = sessionId;
        const hostBatch = { batchId: 'int-batch-negative-' + unique, cases: negativeCases };
        if (sessionId) hostBatch.sessionId = sessionId;
        activeService.recordEvaluationBatch(hostBatch);
      }
    });

    assert.ok(negativeResult.requests.length >= 1, 'negative turn must still send at least one model request');
    const negativeText = requestText(negativeResult.requests[0]);
    assert.equal(negativeText.includes(marker), false, 'unresolved-only batch must not inject cluster context');
    assert.equal(negativeText.includes(negativeCaseId), false, 'withheld unresolved case must not be injected');
  } finally {
    service.clearSession();
    if (positiveSessionId) service.clearSession(positiveSessionId);
    if (negativeSessionId) service.clearSession(negativeSessionId);
  }
}

function makeCase(caseId, overrides) {
  const record = {
    caseId: caseId,
    task: 'log-triage',
    modalities: ['text'],
    failedIntermediateOperations: ['parse'],
    toolUsePatterns: ['grep-read'],
    highPriority: true,
    priority: 1,
    resolutionStatus: 'resolved',
    modelPrediction: { label: 'ok' },
    referenceLabel: { label: 'bad' },
    consequence: { score: 0.5, justification: 'evidence-linked justification' },
    runRecord: {
      toolVersions: ['1.0.0'],
      toolCalls: ['grep'],
      returnedMeasurements: [{ count: 2 }],
      evidenceSummary: 'log line 42',
      finalPrediction: 'ok'
    }
  };
  if (overrides) {
    const keys = Object.keys(overrides);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      record[key] = overrides[key];
    }
  }
  return record;
}

function collectStrings(value, output) {
  if (typeof value === 'string') {
    output.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) collectStrings(value[i], output);
    return;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) collectStrings(value[keys[i]], output);
  }
}

function assembledText(assembled) {
  const output = [];
  collectStrings(assembled, output);
  return output.join('\n');
}

function requestText(request) {
  const output = [];
  if (request && typeof request === 'object' && request.messages !== undefined) {
    collectStrings(request.messages, output);
  } else {
    collectStrings(request, output);
  }
  return output.join('\n');
}
