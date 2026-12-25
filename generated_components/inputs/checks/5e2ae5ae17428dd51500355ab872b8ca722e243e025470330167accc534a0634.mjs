function ensureOrchestrationRole(role, assert) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  ensureOrchestrationRole(role, assert);
  const toolName = 'qc_iteration_termination_guard';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const def = definitions.find((d) => d && d.name === toolName);
  assert.ok(def, 'guard tool must be registered');
  const required = def.parameters?.required ?? [];
  for (const key of ['qcPassed', 'missingFields', 'currentRound', 'maxRounds']) {
    assert.ok(required.includes(key), `tool schema must require ${key}`);
  }

  const reportFor = (label) => ({ label: `${label}-${globalThis.crypto.randomUUID()}` });
  const ids = {
    qcPassed: globalThis.crypto.randomUUID(),
    adminOnly: globalThis.crypto.randomUUID(),
    emptyMissing: globalThis.crypto.randomUUID(),
    budgetEqual: globalThis.crypto.randomUUID(),
    budgetExceeded: globalThis.crypto.randomUUID(),
    allThree: globalThis.crypto.randomUUID(),
    imageRelated: globalThis.crypto.randomUUID(),
    mixed: globalThis.crypto.randomUUID(),
    beforeBudget: globalThis.crypto.randomUUID(),
    missingBudget: globalThis.crypto.randomUUID(),
    invalidCategory: globalThis.crypto.randomUUID(),
    missingQcPassed: globalThis.crypto.randomUUID()
  };
  const reports = {
    qcPassed: reportFor('qcPassed'),
    adminOnly: reportFor('adminOnly'),
    emptyMissing: reportFor('emptyMissing'),
    budgetEqual: reportFor('budgetEqual'),
    budgetExceeded: reportFor('budgetExceeded'),
    allThree: reportFor('allThree'),
    imageRelated: reportFor('imageRelated'),
    mixed: reportFor('mixed'),
    beforeBudget: reportFor('beforeBudget')
  };
  const makeCall = (id, args) => ({
    type: 'tool-call',
    id,
    name: toolName,
    arguments: JSON.stringify(args)
  });
  const calls = [
    makeCall(ids.qcPassed, { qcPassed: true, missingFields: [{ category: 'image_related' }], currentRound: 2, maxRounds: 5, currentReport: reports.qcPassed }),
    makeCall(ids.adminOnly, { qcPassed: false, missingFields: [{ category: 'admin_required' }, { category: 'admin_required' }], currentRound: 1, maxRounds: 4, currentReport: reports.adminOnly }),
    makeCall(ids.emptyMissing, { qcPassed: false, missingFields: [], currentRound: 1, maxRounds: 4, currentReport: reports.emptyMissing }),
    makeCall(ids.budgetEqual, { qcPassed: false, missingFields: [{ category: 'image_related' }], currentRound: 3, maxRounds: 3, currentReport: reports.budgetEqual }),
    makeCall(ids.budgetExceeded, { qcPassed: false, missingFields: [{ category: 'image_related' }], currentRound: 5, maxRounds: 3, currentReport: reports.budgetExceeded }),
    makeCall(ids.allThree, { qcPassed: true, missingFields: [], currentRound: 4, maxRounds: 4, currentReport: reports.allThree }),
    makeCall(ids.imageRelated, { qcPassed: false, missingFields: [{ category: 'image_related' }], currentRound: 2, maxRounds: 5, currentReport: reports.imageRelated }),
    makeCall(ids.mixed, { qcPassed: false, missingFields: [{ category: 'admin_required' }, { category: 'image_related' }], currentRound: 2, maxRounds: 5, currentReport: reports.mixed }),
    makeCall(ids.beforeBudget, { qcPassed: false, missingFields: [{ category: 'image_related' }], currentRound: 4, maxRounds: 5, currentReport: reports.beforeBudget }),
    makeCall(ids.missingBudget, { qcPassed: false, missingFields: [{ category: 'image_related' }], currentRound: 1 }),
    makeCall(ids.invalidCategory, { qcPassed: false, missingFields: [{ category: 'other' }], currentRound: 1, maxRounds: 3 }),
    makeCall(ids.missingQcPassed, { missingFields: [{ category: 'image_related' }], currentRound: 1, maxRounds: 3 })
  ];

  const batch = await ctx.tools.execute({
    calls,
    signal: new AbortController().signal
  });

  const findResult = (id) => {
    const hit = batch.results.find((item) => item.callId === id);
    assert.ok(hit, `missing result for ${id}`);
    return hit.result;
  };
  const expectDecision = (id, expected) => {
    const item = findResult(id);
    assert.equal(item.isError, false, item.error?.message);
    const value = item.value;
    assert.equal(value.terminate, expected.terminate);
    assert.deepEqual(value.reasons, expected.reasons);
    assert.equal(value.disabled, false);
    assert.deepEqual(value.report, expected.report);
  };
  const expectInputError = (id, message) => {
    const item = findResult(id);
    assert.equal(item.isError, true, message);
    assert.ok(item.error, message);
  };

  expectDecision(ids.qcPassed, { terminate: true, reasons: ['qc_passed'], report: reports.qcPassed });
  expectDecision(ids.adminOnly, { terminate: true, reasons: ['all_missing_non_image_evidenceable'], report: reports.adminOnly });
  expectDecision(ids.emptyMissing, { terminate: true, reasons: ['all_missing_non_image_evidenceable'], report: reports.emptyMissing });
  expectDecision(ids.budgetEqual, { terminate: true, reasons: ['round_budget_reached'], report: reports.budgetEqual });
  expectDecision(ids.budgetExceeded, { terminate: true, reasons: ['round_budget_reached'], report: reports.budgetExceeded });
  expectDecision(ids.allThree, {
    terminate: true,
    reasons: ['qc_passed', 'all_missing_non_image_evidenceable', 'round_budget_reached'],
    report: reports.allThree
  });
  expectDecision(ids.imageRelated, { terminate: false, reasons: [], report: reports.imageRelated });
  expectDecision(ids.mixed, { terminate: false, reasons: [], report: reports.mixed });
  expectDecision(ids.beforeBudget, { terminate: false, reasons: [], report: reports.beforeBudget });
  expectInputError(ids.missingBudget, 'missing maxRounds must be rejected, not defaulted');
  expectInputError(ids.invalidCategory, 'invalid missing field category must be rejected');
  expectInputError(ids.missingQcPassed, 'missing qcPassed must be rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  ensureOrchestrationRole(role, assert);
  const toolName = 'qc_iteration_termination_guard';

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

  const probeExecuted = (result, value) => {
    const calls = result.events.filter((e) => e.type === 'tool/call' && e.data?.name === result.probeTool);
    for (const call of calls) {
      const msg = result.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
      if (msg && msg.isError !== true) {
        const payload = unwrap(msg.content);
        if (payload && payload.observation === value) return true;
      }
    }
    return false;
  };

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some((d) => d && d.name === toolName),
    'guard tool must be registered before integration task'
  );

  const cases = [
    {
      label: 'qc_passed',
      args: {
        qcPassed: true,
        missingFields: [{ category: 'image_related' }],
        currentRound: 1,
        maxRounds: 5,
        currentReport: { tag: 'report-qc-passed', id: globalThis.crypto.randomUUID() }
      },
      expectTerminate: true,
      expectReasons: ['qc_passed'],
      continueAction: false
    },
    {
      label: 'admin_only',
      args: {
        qcPassed: false,
        missingFields: [{ category: 'admin_required' }],
        currentRound: 1,
        maxRounds: 5,
        currentReport: { tag: 'report-admin-only', id: globalThis.crypto.randomUUID() }
      },
      expectTerminate: true,
      expectReasons: ['all_missing_non_image_evidenceable'],
      continueAction: false
    },
    {
      label: 'empty_missing',
      args: {
        qcPassed: false,
        missingFields: [],
        currentRound: 1,
        maxRounds: 5,
        currentReport: { tag: 'report-empty-missing', id: globalThis.crypto.randomUUID() }
      },
      expectTerminate: true,
      expectReasons: ['all_missing_non_image_evidenceable'],
      continueAction: false
    },
    {
      label: 'round_budget_equal',
      args: {
        qcPassed: false,
        missingFields: [{ category: 'image_related' }],
        currentRound: 2,
        maxRounds: 2,
        currentReport: { tag: 'report-budget-equal', id: globalThis.crypto.randomUUID() }
      },
      expectTerminate: true,
      expectReasons: ['round_budget_reached'],
      continueAction: false
    },
    {
      label: 'round_budget_exceeded',
      args: {
        qcPassed: false,
        missingFields: [{ category: 'image_related' }],
        currentRound: 4,
        maxRounds: 2,
        currentReport: { tag: 'report-budget-exceeded', id: globalThis.crypto.randomUUID() }
      },
      expectTerminate: true,
      expectReasons: ['round_budget_reached'],
      continueAction: false
    },
    {
      label: 'all_three',
      args: {
        qcPassed: true,
        missingFields: [],
        currentRound: 2,
        maxRounds: 2,
        currentReport: { tag: 'report-all-three', id: globalThis.crypto.randomUUID() }
      },
      expectTerminate: true,
      expectReasons: ['qc_passed', 'all_missing_non_image_evidenceable', 'round_budget_reached'],
      continueAction: false
    },
    {
      label: 'continue_image_related',
      args: {
        qcPassed: false,
        missingFields: [{ category: 'image_related' }],
        currentRound: 1,
        maxRounds: 3,
        currentReport: { tag: 'report-continue-image-related', id: globalThis.crypto.randomUUID() }
      },
      expectTerminate: false,
      expectReasons: [],
      continueAction: true
    },
    {
      label: 'continue_mixed',
      args: {
        qcPassed: false,
        missingFields: [{ category: 'admin_required' }, { category: 'image_related' }],
        currentRound: 1,
        maxRounds: 3,
        currentReport: { tag: 'report-continue-mixed', id: globalThis.crypto.randomUUID() }
      },
      expectTerminate: false,
      expectReasons: [],
      continueAction: true
    },
    {
      label: 'continue_before_budget',
      args: {
        qcPassed: false,
        missingFields: [{ category: 'image_related' }],
        currentRound: 2,
        maxRounds: 3,
        currentReport: { tag: 'report-continue-before-budget', id: globalThis.crypto.randomUUID() }
      },
      expectTerminate: false,
      expectReasons: [],
      continueAction: true
    }
  ];

  for (const testCase of cases) {
    const probeValue = `retrieval-probe-${testCase.label}-${globalThis.crypto.randomUUID()}`;
    const responses = [
      { tool: toolName, arguments: testCase.args },
      { tool: '__med_probe__', arguments: { value: probeValue } },
      '已完成守卫评估。'
    ];
    const result = await runTask({
      prompt: `QC termination guard synthetic task (${testCase.label}): evaluate the guard decision for this round.`,
      responses
    });

    assert.ok(result, 'runTask must return a result');
    assert.ok(Array.isArray(result.requests), 'result.requests must be an array');
    assert.ok(Array.isArray(result.events), 'result.events must be an array');
    assert.ok(result.requests.length >= 3, `unexpected request count for ${testCase.label}`);

    const toolCalls = result.events.filter((e) => e.type === 'tool/call');
    const guardCalls = toolCalls.filter((e) => e.data?.name === toolName);
    assert.equal(guardCalls.length, 1, `exactly one guard call expected for ${testCase.label}`);
    const call = guardCalls[0];
    assert.ok(call.data.callId, 'tool/call must carry callId');

    const decodedArgs = JSON.parse(call.data.arguments);
    assert.deepEqual(decodedArgs, testCase.args);

    const message = result.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, `guard tool/result missing for ${testCase.label}`);
    assert.notEqual(message.isError, true, `guard tool errored for ${testCase.label}`);

    const payload = unwrap(message.content);
    assert.equal(payload.terminate, testCase.expectTerminate, `terminate mismatch for ${testCase.label}`);
    assert.deepEqual(payload.reasons, testCase.expectReasons, `reasons mismatch for ${testCase.label}`);
    assert.equal(payload.disabled, false, `disabled flag mismatch for ${testCase.label}`);
    assert.deepEqual(payload.report, testCase.args.currentReport, `report must be returned unchanged for ${testCase.label}`);

    assert.ok(result.probeTool, 'probe tool name must be available');
    const probeRan = probeExecuted(result, probeValue);
    if (testCase.continueAction) {
      assert.equal(toolCalls.length, 2, `continue path must issue one subsequent tool call for ${testCase.label}`);
      assert.ok(result.probeTool, 'probe tool name must be available when probe is used');
      const probeCalls = toolCalls.filter((e) => e.data?.name === result.probeTool);
      assert.equal(probeCalls.length, 1, `exactly one subsequent probe call expected for ${testCase.label}`);
      const probeCall = probeCalls[0];
      const probeArgs = JSON.parse(probeCall.data.arguments);
      assert.equal(probeArgs.value, probeValue);
      const probeMessage = result.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === probeCall.data.callId)?.data?.message;
      assert.ok(probeMessage, `probe tool/result missing for ${testCase.label}`);
      assert.notEqual(probeMessage.isError, true, `probe tool errored for ${testCase.label}`);
      const probePayload = unwrap(probeMessage.content);
      assert.equal(probePayload.observation, probeValue);
    } else {
      assert.equal(probeRan, false, `terminating guard must block subsequent retrieval probe for ${testCase.label}`);
    }

    const turnEnds = result.events.filter((e) => e.type === 'turn/end');
    assert.ok(turnEnds.length >= 1, 'turn/end must be present');
    const finalEnd = turnEnds[turnEnds.length - 1];
    if (finalEnd?.data?.reason?.kind !== undefined) {
      assert.equal(finalEnd.data.reason.kind, 'completed', 'turn must complete normally');
    }
  }

  for (const testCase of cases.filter((c) => !c.continueAction)) {
    const probeValue = `baseline-${testCase.label}-${globalThis.crypto.randomUUID()}`;
    const baseline = await runBaselineTask({
      prompt: `QC guard disabled baseline (${testCase.label}): ${JSON.stringify(testCase.args)}`,
      responses: [{ tool: '__med_probe__', arguments: { value: probeValue } }, '已完成。']
    });
    assert.ok(baseline?.requests?.length >= 2, 'baseline must issue retrieval request');
    assert.ok(baseline.probeTool, 'baseline probe tool name must be available');
    assert.equal(probeExecuted(baseline, probeValue), true, `disabled guard must permit retrieval for ${testCase.label}`);
    const end = baseline.events.filter((e) => e.type === 'turn/end').pop();
    if (end?.data?.reason?.kind !== undefined) {
      assert.equal(end.data.reason.kind, 'completed', 'baseline turn must complete normally');
    }
  }

  const missingBudgetResult = await runTask({
    prompt: 'QC termination guard synthetic task (missing_max_rounds): evaluate the guard decision without an explicit budget.',
    responses: [
      { tool: toolName, arguments: { qcPassed: false, missingFields: [{ category: 'image_related' }], currentRound: 1 } },
      '已完成守卫评估。'
    ]
  });
  assert.ok(missingBudgetResult, 'runTask must return a result');
  assert.ok(Array.isArray(missingBudgetResult.requests), 'result.requests must be an array');
  assert.ok(Array.isArray(missingBudgetResult.events), 'result.events must be an array');
  assert.ok(missingBudgetResult.requests.length >= 2, 'missing maxRounds scenario must make at least two requests');
  const missingGuardCalls = missingBudgetResult.events.filter((e) => e.type === 'tool/call' && e.data?.name === toolName);
  assert.equal(missingGuardCalls.length, 1, 'exactly one guard call expected in missing budget scenario');
  const missingCall = missingGuardCalls[0];
  const missingMessage = missingBudgetResult.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === missingCall.data.callId)?.data?.message;
  assert.ok(missingMessage, 'guard tool/result missing in missing budget scenario');
  assert.equal(missingMessage.isError, true, 'missing maxRounds must be rejected, not defaulted');
}
