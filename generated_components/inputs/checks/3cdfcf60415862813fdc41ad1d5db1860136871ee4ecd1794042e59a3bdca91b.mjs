function uid() {
  return globalThis.crypto.randomUUID();
}

function makeRecord(caseId, e, c, evidenceOk) {
  const rec = {
    caseId,
    pred: 'pred-' + caseId,
    reference: 'ref-' + caseId,
    execRecord: { toolVersion: 'v1', calls: [] },
    observiations: [{ note: 'synthetic-observation' }],
    e,
    evidenceOk,
  };
  if (c !== undefined) rec.c = c;
  return rec;
}

async function callTool(ctx, assert, toolName, payload, agent) {
  const callId = uid();
  const request = {
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(payload) }],
    signal: new AbortController().signal,
  };
  if (agent) request.agent = agent;
  const batch = await ctx.tools.execute(request);
  assert.ok(batch && Array.isArray(batch.results));
  const hit = batch.results.find((item) => item && item.callId === callId);
  assert.ok(hit);
  assert.ok(hit.result);
  return hit.result;
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_error) { return raw; }
  }
  return raw;
}

function payloadForCall(result, assert, call) {
  const resultEvent = result.events.find((event) =>
    event && event.type === 'tool/result' && event.data && event.data.message &&
    event.data.message.toolCallId === call.data.callId
  );
  assert.ok(resultEvent);
  const message = resultEvent.data.message;
  assert.notEqual(message.isError, true);
  return unwrap(message.content);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const expectedTools = [
    'medEvalFeedback_submitEvaluations',
    'medEvalFeedback_feedbackState',
    'medEvalFeedback_nextImprovementTarget',
  ];
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs));
  for (const toolName of expectedTools) {
    assert.ok(defs.some((def) => def && def.name === toolName));
  }

  const svc = ctx.reflect.get('medEvalFeedback');
  assert.ok(svc);
  assert.equal(typeof svc.evaluate, 'function');
  assert.equal(typeof svc.getState, 'function');
  assert.equal(typeof svc.getTargets, 'function');
  assert.equal(typeof svc.getWithheld, 'function');
  assert.equal(typeof svc.selectNextTarget, 'function');

  const sidA = 'rt-eval-A-' + uid();
  const sidB = 'rt-eval-B-' + uid();
  const caseHigh = 'case-high-' + uid();
  const caseLow = 'case-low-' + uid();
  const caseRight = 'case-right-' + uid();
  const casePending = 'case-pending-' + uid();

  const initialA = svc.getState(sidA);
  assert.equal(initialA.targets.length, 0);
  assert.equal(initialA.withheld.length, 0);
  assert.equal(svc.selectNextTarget(sidA), null);

  const evaluatedA = svc.evaluate(sidA, [
    makeRecord(caseHigh, 1, 0.75, true),
    makeRecord(caseLow, 1, 0.25, true),
    makeRecord(caseRight, 0, undefined, true),
    makeRecord(casePending, 1, 0.9, false),
  ], false);
  assert.equal(evaluatedA.ok, true);
  assert.equal(evaluatedA.rejected.length, 0);
  assert.equal(evaluatedA.accepted.length, 4);

  const acceptedHigh = evaluatedA.accepted.find((item) => item.caseId === caseHigh);
  const acceptedLow = evaluatedA.accepted.find((item) => item.caseId === caseLow);
  const acceptedRight = evaluatedA.accepted.find((item) => item.caseId === caseRight);
  const acceptedPending = evaluatedA.accepted.find((item) => item.caseId === casePending);
  assert.ok(acceptedHigh && acceptedLow && acceptedRight && acceptedPending);
  // q = e(1 + lambda*c), default lambda = 2 from the specification
  assert.equal(acceptedHigh.q, 1 * (1 + 2 * 0.75));
  assert.equal(acceptedLow.q, 1 * (1 + 2 * 0.25));
  assert.equal(acceptedRight.q, 0);
  assert.equal(acceptedPending.status, 'withheld');
  assert.equal(acceptedPending.withheld, true);

  const targetsA = svc.getTargets(sidA);
  assert.ok(Array.isArray(targetsA));
  assert.equal(targetsA.length, 2);
  assert.equal(targetsA[0].caseId, caseHigh);
  assert.equal(targetsA[0].q, 1 * (1 + 2 * 0.75));
  assert.equal(targetsA[1].caseId, caseLow);
  assert.equal(targetsA[1].q, 1 * (1 + 2 * 0.25));

  const heldA = svc.getWithheld(sidA);
  assert.equal(heldA.length, 1);
  assert.equal(heldA[0].caseId, casePending);

  const nextA = svc.selectNextTarget(sidA);
  assert.ok(nextA);
  assert.equal(nextA.caseId, caseHigh);
  assert.equal(nextA.q, 1 * (1 + 2 * 0.75));

  const snapA = svc.getState(sidA);
  assert.equal(snapA.targets.length, 2);
  assert.equal(snapA.withheld.length, 1);

  const retryNoAdjudication = svc.evaluate(sidA, [
    makeRecord(casePending, 1, 0.9, true),
  ], false);
  assert.equal(retryNoAdjudication.accepted.length, 1);
  assert.equal(retryNoAdjudication.accepted[0].status, 'withheld');
  assert.equal(svc.getTargets(sidA).length, 2);
  assert.equal(svc.getWithheld(sidA).length, 1);
  assert.equal(svc.selectNextTarget(sidA).caseId, caseHigh);

  const retryInsufficient = svc.evaluate(sidA, [
    makeRecord(casePending, 1, 0.9, false),
  ], true);
  assert.equal(retryInsufficient.accepted.length, 1);
  assert.equal(retryInsufficient.accepted[0].status, 'withheld');
  assert.equal(svc.getTargets(sidA).length, 2);
  assert.equal(svc.getWithheld(sidA).length, 1);

  const released = svc.evaluate(sidA, [
    makeRecord(casePending, 1, 0.9, true),
  ], true);
  assert.equal(released.ok, true);
  assert.equal(released.accepted.length, 1);
  assert.equal(released.accepted[0].status, 'priority');
  assert.equal(released.accepted[0].q, 1 * (1 + 2 * 0.9));
  assert.equal(released.accepted[0].released, true);

  const targetsAfterRelease = svc.getTargets(sidA);
  assert.equal(targetsAfterRelease.length, 3);
  assert.equal(targetsAfterRelease[0].caseId, casePending);
  assert.equal(targetsAfterRelease[0].q, 1 * (1 + 2 * 0.9));
  assert.equal(targetsAfterRelease[1].caseId, caseHigh);
  assert.equal(targetsAfterRelease[2].caseId, caseLow);
  assert.equal(svc.getWithheld(sidA).length, 0);
  assert.equal(svc.selectNextTarget(sidA).caseId, casePending);

  const initialB = svc.getState(sidB);
  assert.equal(initialB.targets.length, 0);
  const caseB = 'case-B-' + uid();
  const evaluatedB = svc.evaluate(sidB, [
    makeRecord(caseB, 1, 0.5, true),
  ], false);
  assert.equal(evaluatedB.ok, true);
  const targetsB = svc.getTargets(sidB);
  assert.equal(targetsB.length, 1);
  assert.equal(targetsB[0].caseId, caseB);
  assert.equal(targetsB[0].q, 1 * (1 + 2 * 0.5));
  assert.equal(svc.getTargets(sidA).length, 3);
  assert.ok(!svc.getTargets(sidA).some((item) => item.caseId === caseB));
  assert.ok(!targetsB.some((item) => item.caseId === casePending));

  const caseDefault = 'case-default-' + uid();
  const defaultResult = svc.evaluate(null, [
    makeRecord(caseDefault, 1, 0.1, true),
  ], false);
  assert.equal(defaultResult.ok, true);
  const defaultTargets = svc.getTargets(null);
  assert.ok(defaultTargets.some((item) => item.caseId === caseDefault && item.q === 1 * (1 + 2 * 0.1)));
  assert.ok(!svc.getTargets(sidA).some((item) => item.caseId === caseDefault));
  assert.ok(!svc.getTargets(sidB).some((item) => item.caseId === caseDefault));

  const targetsBeforeInvalid = svc.getTargets(sidA).length;
  const noPred = makeRecord('bad-no-pred-' + uid(), 1, 0.5, true);
  noPred.pred = null;
  const invalidBatch = svc.evaluate(sidA, [
    noPred,
    makeRecord('bad-e-' + uid(), 2, 0.5, true),
    makeRecord('bad-c-' + uid(), 1, 1.5, true),
    makeRecord('bad-missing-c-' + uid(), 1, undefined, true),
  ], false);
  assert.equal(invalidBatch.ok, false);
  assert.equal(invalidBatch.accepted.length, 0);
  assert.equal(invalidBatch.rejected.length, 4);
  assert.equal(svc.getTargets(sidA).length, targetsBeforeInvalid);

  const emptyBatch = svc.evaluate(sidA, [], false);
  assert.equal(emptyBatch.ok, false);
  assert.equal(emptyBatch.accepted.length, 0);
  assert.ok(emptyBatch.rejected.length >= 1);
  assert.equal(svc.getTargets(sidA).length, targetsBeforeInvalid);

  const toolSessionA = 'rt-tool-A-' + uid();
  const toolSessionB = 'rt-tool-B-' + uid();
  const toolHigh = 'tool-high-' + uid();
  const toolLow = 'tool-low-' + uid();
  const toolPending = 'tool-pending-' + uid();
  const toolRight = 'tool-right-' + uid();
  let createdA = null;
  let createdB = null;

  try {
    createdA = await ctx.agents.create({ sessionId: toolSessionA });

    const toolInitialState = await callTool(ctx, assert, 'medEvalFeedback_feedbackState', {}, createdA.agent);
    assert.equal(toolInitialState.isError, false, toolInitialState.error?.message || '');
    assert.equal(toolInitialState.value.targets.length, 0);
    assert.equal(toolInitialState.value.withheld.length, 0);

    const toolSubmit = await callTool(ctx, assert, 'medEvalFeedback_submitEvaluations', {
      adudicated: false,
      evaluations: [
        makeRecord(toolHigh, 1, 0.75, true),
        makeRecord(toolLow, 1, 0.25, true),
        makeRecord(toolPending, 1, 0.9, false),
        makeRecord(toolRight, 0, undefined, true),
      ],
    }, createdA.agent);
    assert.equal(toolSubmit.isError, false, toolSubmit.error?.message || '');
    assert.equal(toolSubmit.value.ok, true);
    assert.equal(toolSubmit.value.rejected.length, 0);
    assert.equal(toolSubmit.value.accepted.length, 4);
    const toolAcceptedHigh = toolSubmit.value.accepted.find((item) => item.caseId === toolHigh);
    const toolAcceptedPending = toolSubmit.value.accepted.find((item) => item.caseId === toolPending);
    assert.ok(toolAcceptedHigh && toolAcceptedPending);
    assert.equal(toolAcceptedHigh.q, 1 * (1 + 2 * 0.75));
    assert.equal(toolAcceptedPending.status, 'withheld');

    const toolState = await callTool(ctx, assert, 'medEvalFeedback_feedbackState', {}, createdA.agent);
    assert.equal(toolState.isError, false, toolState.error?.message || '');
    assert.equal(toolState.value.targets.length, 2);
    assert.equal(toolState.value.targets[0].caseId, toolHigh);
    assert.equal(toolState.value.targets[0].q, 1 * (1 + 2 * 0.75));
    assert.equal(toolState.value.withheld.length, 1);
    assert.equal(toolState.value.withheld[0].caseId, toolPending);

    const toolNext = await callTool(ctx, assert, 'medEvalFeedback_nextImprovementTarget', {}, createdA.agent);
    assert.equal(toolNext.isError, false, toolNext.error?.message || '');
    assert.equal(toolNext.value.found, true);
    assert.equal(toolNext.value.target.caseId, toolHigh);
    assert.equal(toolNext.value.target.q, 1 * (1 + 2 * 0.75));
    assert.equal(toolNext.value.withheldCount, 1);

    const toolInvalidSubmit = await callTool(ctx, assert, 'medEvalFeedback_submitEvaluations', {
      adudicated: false,
      evaluations: [
        makeRecord('tool-bad-e-' + uid(), 2, 0.5, true),
        makeRecord('tool-bad-c-' + uid(), 1, 1.5, true),
        makeRecord('tool-missing-c-' + uid(), 1, undefined, true),
      ],
    }, createdA.agent);
    assert.equal(toolInvalidSubmit.isError, false, toolInvalidSubmit.error?.message || '');
    assert.equal(toolInvalidSubmit.value.ok, false);
    assert.equal(toolInvalidSubmit.value.accepted.length, 0);
    assert.equal(toolInvalidSubmit.value.rejected.length, 3);

    const stateAfterInvalid = await callTool(ctx, assert, 'medEvalFeedback_feedbackState', {}, createdA.agent);
    assert.equal(stateAfterInvalid.isError, false, stateAfterInvalid.error?.message || '');
    assert.equal(stateAfterInvalid.value.targets.length, 2);
    assert.equal(stateAfterInvalid.value.targets[0].caseId, toolHigh);

    createdB = await ctx.agents.create({ sessionId: toolSessionB });
    const stateB = await callTool(ctx, assert, 'medEvalFeedback_feedbackState', {}, createdB.agent);
    assert.equal(stateB.isError, false, stateB.error?.message || '');
    assert.equal(stateB.value.targets.length, 0);
    const nextB = await callTool(ctx, assert, 'medEvalFeedback_nextImprovementTarget', {}, createdB.agent);
    assert.equal(nextB.isError, false, nextB.error?.message || '');
    assert.equal(nextB.value.found, false);
  } finally {
    if (createdA) await createdA.dispose();
    if (createdB) await createdB.dispose();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const caseHigh = 'it-high-' + uid();
  const caseLow = 'it-low-' + uid();
  const caseRight = 'it-right-' + uid();
  const casePending = 'it-pending-' + uid();

  const result = await runTask({
    prompt: '执行评价反馈验收：提交评估记录，读取下一改进目标，提交裁决后再次读取下一目标，并确认完成。',
    responses: [
      {
        tool: 'medEvalFeedback_submitEvaluations',
        arguments: {
          adudicated: false,
          evaluations: [
            makeRecord(caseHigh, 1, 0.75, true),
            makeRecord(caseLow, 1, 0.25, true),
            makeRecord(caseRight, 0, undefined, true),
            makeRecord(casePending, 1, 0.9, false),
          ],
        },
      },
      {
        tool: 'medEvalFeedback_nextImprovementTarget',
        arguments: {},
      },
      {
        tool: 'medEvalFeedback_submitEvaluations',
        arguments: {
          adudicated: true,
          evaluations: [
            makeRecord(casePending, 1, 0.9, true),
          ],
        },
      },
      {
        tool: 'medEvalFeedback_nextImprovementTarget',
        arguments: {},
      },
      '已完成评价反馈验收。',
    ],
  });

  assert.ok(result && Array.isArray(result.requests));
  assert.ok(result.requests.length >= 5);
  assert.ok(Array.isArray(result.events));

  const toolCalls = result.events.filter((event) =>
    event && event.type === 'tool/call' && event.data && event.data.name &&
    event.data.name.indexOf('medEvalFeedback_') === 0
  );
  assert.equal(toolCalls.length, 4);
  assert.equal(toolCalls[0].data.name, 'medEvalFeedback_submitEvaluations');
  assert.equal(toolCalls[1].data.name, 'medEvalFeedback_nextImprovementTarget');
  assert.equal(toolCalls[2].data.name, 'medEvalFeedback_submitEvaluations');
  assert.equal(toolCalls[3].data.name, 'medEvalFeedback_nextImprovementTarget');

  const firstSubmit = payloadForCall(result, assert, toolCalls[0]);
  assert.equal(firstSubmit.ok, true);
  assert.equal(firstSubmit.rejected.length, 0);
  assert.equal(firstSubmit.accepted.length, 4);
  const acceptedHigh = firstSubmit.accepted.find((item) => item.caseId === caseHigh);
  const acceptedLow = firstSubmit.accepted.find((item) => item.caseId === caseLow);
  const acceptedRight = firstSubmit.accepted.find((item) => item.caseId === caseRight);
  const acceptedPending = firstSubmit.accepted.find((item) => item.caseId === casePending);
  assert.ok(acceptedHigh && acceptedLow && acceptedRight && acceptedPending);
  assert.equal(acceptedHigh.q, 1 * (1 + 2 * 0.75));
  assert.equal(acceptedLow.q, 1 * (1 + 2 * 0.25));
  assert.equal(acceptedRight.q, 0);
  assert.equal(acceptedPending.status, 'withheld');
  assert.equal(firstSubmit.nextTarget.caseId, caseHigh);
  assert.equal(firstSubmit.nextTarget.q, 1 * (1 + 2 * 0.75));

  const firstNext = payloadForCall(result, assert, toolCalls[1]);
  assert.equal(firstNext.found, true);
  assert.equal(firstNext.target.caseId, caseHigh);
  assert.equal(firstNext.target.q, 1 * (1 + 2 * 0.75));
  assert.equal(firstNext.withheldCount, 1);

  const adjudicatedSubmit = payloadForCall(result, assert, toolCalls[2]);
  assert.equal(adjudicatedSubmit.ok, true);
  assert.equal(adjudicatedSubmit.accepted.length, 1);
  assert.equal(adjudicatedSubmit.accepted[0].status, 'priority');
  assert.equal(adjudicatedSubmit.accepted[0].q, 1 * (1 + 2 * 0.9));
  assert.equal(adjudicatedSubmit.accepted[0].released, true);

  const secondNext = payloadForCall(result, assert, toolCalls[3]);
  assert.equal(secondNext.found, true);
  assert.equal(secondNext.target.caseId, casePending);
  assert.equal(secondNext.target.q, 1 * (1 + 2 * 0.9));
  assert.equal(secondNext.withheldCount, 0);
}
