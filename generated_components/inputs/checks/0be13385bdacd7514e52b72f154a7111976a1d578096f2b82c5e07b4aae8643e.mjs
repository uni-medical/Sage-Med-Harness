function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_error) { return raw; }
  }
  if (raw !== null && typeof raw === 'object' && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_error) { return raw; }
  }
  if (raw !== null && typeof raw === 'object' && Array.isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_error) { return raw; }
  }
  return raw;
}

function readVerdict(entry) {
  if (entry === null || typeof entry !== 'object') return undefined;
  if (entry['verdict'] !== undefined) return entry['verdict'];
  if (entry['veridct'] !== undefined) return entry['veridct'];
  return undefined;
}

function readEvidence(entry) {
  if (entry === null || typeof entry !== 'object') return undefined;
  if (entry['evidence'] !== undefined) return entry['evidence'];
  if (entry['evidnce'] !== undefined) return entry['evidnce'];
  return undefined;
}

function readRefinementRequired(gate) {
  if (gate === null || typeof gate !== 'object') return undefined;
  if (gate['refinementRequired'] !== undefined) return gate['refinementRequired'];
  if (gate['refirementRequired'] !== undefined) return gate['refirementRequired'];
  return undefined;
}

function getTriggerList(gate) {
  if (gate === null || typeof gate !== 'object') return [];
  if (Array.isArray(gate['refinementTriggers'])) return gate['refinementTriggers'];
  if (Array.isArray(gate['refirementTriggers'])) return gate['refirementTriggers'];
  return [];
}

async function callTool(ctx, assert, toolName, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

function collectToolResults(result, assert, toolName) {
  assert.ok(Array.isArray(result.events));
  const calls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === toolName);
  const payloads = [];
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index];
    assert.ok(call?.data?.callId);
    const resultEvent = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId);
    assert.ok(resultEvent);
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true);
    payloads.push(unwrap(message.content));
  }
  return payloads;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const unique = globalThis.crypto.randomUUID();
  const qcStage = 'qc-' + unique;
  const obsStage = 'obs-' + unique;
  const triggeredStage = 'triggered-' + unique;
  const negStage = 'neg-' + unique;
  const otherStage = 'other-' + unique;

  const initial = await callTool(ctx, assert, 'evalFeedbackLoop.gate', { stage: qcStage });
  assert.equal(initial.allowOriginalPlan, true);
  assert.equal(initial.allowFirstRoundFinalize, true);
  assert.equal(initial.conditioningRequired, false);
  assert.equal(readRefinementRequired(initial), false);
  assert.equal(initial.qcFeedback.length, 0);
  assert.equal(getTriggerList(initial).length, 0);

  const qcEvidence = { metric: 'dice', value: 0.41, source: 'independent-runtime-check' };
  const recordQc = await callTool(ctx, assert, 'evalFeedbackLoop.record', {
    type: 'qc-verdict',
    stage: qcStage,
    verdict: 'FAIL',
    evidence: qcEvidence
  });
  assert.equal(recordQc.accepted, true);
  assert.equal(readVerdict(recordQc.entry), 'FAIL');
  assert.deepEqual(readEvidence(recordQc.entry), qcEvidence);

  const afterQc = await callTool(ctx, assert, 'evalFeedbackLoop.gate', { stage: qcStage });
  assert.equal(afterQc.allowOriginalPlan, false);
  assert.equal(afterQc.allowFirstRoundFinalize, true);
  assert.equal(afterQc.conditioningRequired, true);
  assert.equal(readRefinementRequired(afterQc), false);
  assert.equal(afterQc.qcFeedback.length, 1);
  assert.equal(readVerdict(afterQc.qcFeedback[0]), 'FAIL');
  assert.deepEqual(readEvidence(afterQc.qcFeedback[0]), qcEvidence);
  assert.equal(getTriggerList(afterQc).length, 0);

  const otherGate = await callTool(ctx, assert, 'evalFeedbackLoop.gate', { stage: otherStage });
  assert.equal(otherGate.allowOriginalPlan, true);
  assert.equal(otherGate.allowFirstRoundFinalize, true);
  assert.equal(otherGate.conditioningRequired, false);
  assert.equal(readRefinementRequired(otherGate), false);
  assert.equal(otherGate.qcFeedback.length, 0);

  const obsIssues = ['overfitting-risk', 'feature-instability'];
  const recordObs = await callTool(ctx, assert, 'evalFeedbackLoop.record', {
    type: 'model-runtime-observation',
    stage: obsStage,
    observation: { issues: obsIssues }
  });
  assert.equal(recordObs.accepted, true);
  assert.equal(recordObs.entry.triggered, true);
  assert.deepEqual(recordObs.entry.issues, obsIssues);

  const afterObs = await callTool(ctx, assert, 'evalFeedbackLoop.gate', { stage: obsStage });
  assert.equal(afterObs.allowOriginalPlan, false);
  assert.equal(afterObs.allowFirstRoundFinalize, false);
  assert.equal(afterObs.conditioningRequired, false);
  assert.equal(readRefinementRequired(afterObs), true);
  assert.equal(afterObs.qcFeedback.length, 0);
  const obsTriggers = getTriggerList(afterObs);
  assert.equal(obsTriggers.length, 1);
  assert.deepEqual(obsTriggers[0].issues, obsIssues);

  const recordTriggered = await callTool(ctx, assert, 'evalFeedbackLoop.record', {
    type: 'model-runtime-observation',
    stage: triggeredStage,
    observation: { triggered: true }
  });
  assert.equal(recordTriggered.accepted, true);
  assert.equal(recordTriggered.entry.triggered, true);

  const afterTriggered = await callTool(ctx, assert, 'evalFeedbackLoop.gate', { stage: triggeredStage });
  assert.equal(afterTriggered.allowOriginalPlan, false);
  assert.equal(afterTriggered.allowFirstRoundFinalize, false);
  assert.equal(afterTriggered.conditioningRequired, false);
  assert.equal(readRefinementRequired(afterTriggered), true);
  assert.equal(getTriggerList(afterTriggered).length, 1);

  const beforeNeg = await callTool(ctx, assert, 'evalFeedbackLoop.gate', { stage: negStage });
  assert.equal(beforeNeg.allowOriginalPlan, true);
  assert.equal(beforeNeg.allowFirstRoundFinalize, true);

  const missingEvidence = await callTool(ctx, assert, 'evalFeedbackLoop.record', {
    type: 'qc-verdict',
    stage: negStage,
    verdict: 'FAIL',
    evidence: {}
  });
  assert.equal(missingEvidence.accepted, false);
  assert.equal(missingEvidence.reason, 'missing-supporting-evidence');

  const afterMissingEvidence = await callTool(ctx, assert, 'evalFeedbackLoop.gate', { stage: negStage });
  assert.equal(afterMissingEvidence.allowOriginalPlan, true);
  assert.equal(afterMissingEvidence.allowFirstRoundFinalize, true);
  assert.equal(afterMissingEvidence.conditioningRequired, false);
  assert.equal(readRefinementRequired(afterMissingEvidence), false);

  const missingVerdict = await callTool(ctx, assert, 'evalFeedbackLoop.record', {
    type: 'qc-verdict',
    stage: negStage,
    evidence: { metric: 'snr', value: 0.93 }
  });
  assert.equal(missingVerdict.accepted, false);
  assert.equal(missingVerdict.reason, 'invalid-verdict');

  const afterMissingVerdict = await callTool(ctx, assert, 'evalFeedbackLoop.gate', { stage: negStage });
  assert.equal(afterMissingVerdict.allowOriginalPlan, true);
  assert.equal(afterMissingVerdict.allowFirstRoundFinalize, true);
  assert.equal(afterMissingVerdict.conditioningRequired, false);

  const invalidObs = await callTool(ctx, assert, 'evalFeedbackLoop.record', {
    type: 'model-runtime-observation',
    stage: negStage,
    observation: { validationPerformance: 0.92 }
  });
  assert.equal(invalidObs.accepted, false);
  assert.equal(invalidObs.reason, 'no-observation-issues');

  const disabledObs = await callTool(ctx, assert, 'evalFeedbackLoop.record', {
    type: 'model-runtime-observation',
    stage: negStage,
    observation: { triggered: false, issues: ['overfitting-risk'] }
  });
  assert.equal(disabledObs.accepted, false);
  assert.equal(disabledObs.reason, 'observation-disabled');

  const afterInvalidObs = await callTool(ctx, assert, 'evalFeedbackLoop.gate', { stage: negStage });
  assert.equal(afterInvalidObs.allowOriginalPlan, true);
  assert.equal(afterInvalidObs.allowFirstRoundFinalize, true);
  assert.equal(afterInvalidObs.conditioningRequired, false);
  assert.equal(readRefinementRequired(afterInvalidObs), false);
  assert.equal(getTriggerList(afterInvalidObs).length, 0);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const unique = globalThis.crypto.randomUUID();
  const qcStage = 'int-qc-' + unique;
  const obsStage = 'int-obs-' + unique;
  const negStage = 'int-neg-' + unique;
  const qcEvidence = { metric: 'dice', value: 0.38, source: 'independent-runtime-check' };
  const obsIssues = ['validation-performance-drop', 'overfitting-risk'];

  const result = await runTask({
    prompt: 'Record one QC verdict and one runtime modeling observation, read the feedback gate after each record, then finish.',
    responses: [
      {
        tool: 'evalFeedbackLoop.record',
        arguments: {
          type: 'qc-verdict',
          stage: qcStage,
          verdict: 'FAIL',
          evidence: qcEvidence
        }
      },
      {
        tool: 'evalFeedbackLoop.gate',
        arguments: { stage: qcStage }
      },
      {
        tool: 'evalFeedbackLoop.record',
        arguments: {
          type: 'model-runtime-observation',
          stage: obsStage,
          observation: { issues: obsIssues }
        }
      },
      {
        tool: 'evalFeedbackLoop.gate',
        arguments: { stage: obsStage }
      },
      {
        tool: 'evalFeedbackLoop.record',
        arguments: {
          type: 'qc-verdict',
          stage: negStage,
          verdict: 'FAIL',
          evidence: {}
        }
      },
      {
        tool: 'evalFeedbackLoop.gate',
        arguments: { stage: negStage }
      },
      {
        tool: 'evalFeedbackLoop.record',
        arguments: {
          type: 'model-runtime-observation',
          stage: negStage,
          observation: { validationPerformance: 0.95 }
        }
      },
      {
        tool: 'evalFeedbackLoop.gate',
        arguments: { stage: negStage }
      },
      '已完成评价记录与门控读取。'
    ]
  });

  assert.ok(result !== null && typeof result === 'object');
  assert.ok(Array.isArray(result.requests));
  assert.ok(Array.isArray(result.events));
  assert.ok(result.requests.length >= 2);

  const recordPayloads = collectToolResults(result, assert, 'evalFeedbackLoop.record');
  const gatePayloads = collectToolResults(result, assert, 'evalFeedbackLoop.gate');
  assert.equal(recordPayloads.length, 4);
  assert.equal(gatePayloads.length, 4);

  assert.equal(recordPayloads[0].accepted, true);
  assert.equal(readVerdict(recordPayloads[0].entry), 'FAIL');
  assert.deepEqual(readEvidence(recordPayloads[0].entry), qcEvidence);

  assert.equal(gatePayloads[0].allowOriginalPlan, false);
  assert.equal(gatePayloads[0].allowFirstRoundFinalize, true);
  assert.equal(gatePayloads[0].conditioningRequired, true);
  assert.equal(readRefinementRequired(gatePayloads[0]), false);
  assert.equal(gatePayloads[0].qcFeedback.length, 1);
  assert.equal(readVerdict(gatePayloads[0].qcFeedback[0]), 'FAIL');
  assert.deepEqual(readEvidence(gatePayloads[0].qcFeedback[0]), qcEvidence);
  assert.equal(getTriggerList(gatePayloads[0]).length, 0);

  assert.equal(recordPayloads[1].accepted, true);
  assert.equal(recordPayloads[1].entry.triggered, true);
  assert.deepEqual(recordPayloads[1].entry.issues, obsIssues);

  assert.equal(gatePayloads[1].allowOriginalPlan, false);
  assert.equal(gatePayloads[1].allowFirstRoundFinalize, false);
  assert.equal(gatePayloads[1].conditioningRequired, false);
  assert.equal(readRefinementRequired(gatePayloads[1]), true);
  assert.equal(gatePayloads[1].qcFeedback.length, 0);
  const integrationTriggers = getTriggerList(gatePayloads[1]);
  assert.equal(integrationTriggers.length, 1);
  assert.deepEqual(integrationTriggers[0].issues, obsIssues);

  assert.equal(recordPayloads[2].accepted, false);
  assert.equal(recordPayloads[2].reason, 'missing-supporting-evidence');
  assert.equal(gatePayloads[2].allowOriginalPlan, true);
  assert.equal(gatePayloads[2].allowFirstRoundFinalize, true);
  assert.equal(gatePayloads[2].conditioningRequired, false);
  assert.equal(readRefinementRequired(gatePayloads[2]), false);
  assert.equal(gatePayloads[2].qcFeedback.length, 0);
  assert.equal(getTriggerList(gatePayloads[2]).length, 0);

  assert.equal(recordPayloads[3].accepted, false);
  assert.equal(recordPayloads[3].reason, 'no-observation-issues');
  assert.equal(gatePayloads[3].allowOriginalPlan, true);
  assert.equal(gatePayloads[3].allowFirstRoundFinalize, true);
  assert.equal(gatePayloads[3].conditioningRequired, false);
  assert.equal(readRefinementRequired(gatePayloads[3]), false);
  assert.equal(getTriggerList(gatePayloads[3]).length, 0);
}
