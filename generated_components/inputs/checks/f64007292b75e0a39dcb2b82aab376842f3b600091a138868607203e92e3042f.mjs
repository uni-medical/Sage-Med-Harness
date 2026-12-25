const toolName = 'medAbsFloorSafeStop';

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

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(ctx?.tools, 'tools service unavailable');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const definition = definitions.find((entry) => entry && entry.name === toolName);
  assert.ok(definition, 'tool ' + toolName + ' must be registered');
  assert.ok(definition.parameters?.properties?.deploymentContract, 'required parameter deploymentContract missing');
  assert.ok(definition.parameters?.properties?.testResults, 'required parameter testResults missing');
  assert.ok(definition.parameters?.properties?.attemptedAdjustments, 'required parameter attemptedAdjustments missing');
  assert.ok(definition.parameters?.properties?.supportingEvidence, 'required parameter supportingEvidence missing');

  const probe = globalThis.crypto.randomUUID();
  const stopCallId = globalThis.crypto.randomUUID();
  const proceedCallId = globalThis.crypto.randomUUID();
  const equalFloorCallId = globalThis.crypto.randomUUID();
  const invalidCallId = globalThis.crypto.randomUUID();

  const testResults = [
    { optionId: 'pretrained', score: 0.479, probe: probe },
    { optionId: 'tent', score: 0.508, probe: probe }
  ];
  // Highest tested score is 0.508, derived from the two supplied scores (0.479 < 0.508).
  const attempts = [{ adjustment: 'tent', probe: probe }];
  const evidence = [{ metric: 'synthetic AUROC', value: 0.508, probe: probe }];

  const stopPayload = {
    deploymentContract: JSON.stringify({ siteRef: probe, absolutePerformanceFloor: 0.6 }),
    testResults: testResults,
    attemptedAdjustments: attempts,
    supportingEvidence: evidence
  };
  const proceedPayload = {
    deploymentContract: { siteRef: probe },
    testResults: testResults,
    attemptedAdjustments: attempts,
    supportingEvidence: evidence
  };
  const equalFloorPayload = {
    deploymentContract: { siteRef: probe, absolutePerformanceFloor: 0.508 },
    testResults: testResults,
    attemptedAdjustments: attempts,
    supportingEvidence: evidence
  };
  const invalidPayload = {
    deploymentContract: { siteRef: probe, absolutePerformanceFloor: '0.6' },
    testResults: testResults,
    attemptedAdjustments: attempts,
    supportingEvidence: evidence
  };

  const batch = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: stopCallId, name: toolName, arguments: JSON.stringify(stopPayload) },
      { type: 'tool-call', id: proceedCallId, name: toolName, arguments: JSON.stringify(proceedPayload) },
      { type: 'tool-call', id: equalFloorCallId, name: toolName, arguments: JSON.stringify(equalFloorPayload) },
      { type: 'tool-call', id: invalidCallId, name: toolName, arguments: JSON.stringify(invalidPayload) }
    ],
    signal: new AbortController().signal
  });

  const stopHit = batch.results.find((result) => result.callId === stopCallId);
  assert.ok(stopHit, 'safe-stop call result missing');
  const stopItem = stopHit.result;
  assert.ok(stopItem, 'safe-stop result envelope missing');
  assert.equal(stopItem.isError, false, stopItem.error?.message);
  const stopValue = stopItem.value;
  assert.ok(stopValue, 'safe-stop tool value missing');
  assert.equal(stopValue.deploymentDecision?.action, 'safe-stop');
  assert.equal(stopValue.deploymentDecision?.safeStop, true);
  assert.equal(stopValue.deploymentDecision?.absolutePerformanceFloorSet, true);
  assert.equal(stopValue.deploymentDecision?.absolutePerformanceFloorMet, false);
  assert.equal(stopValue.deploymentDecision?.bestTestedScore, 0.508);
  assert.equal(stopValue.deploymentPackage, null);
  assert.ok(stopValue.safeStopReport, 'safe-stop report missing');
  assert.equal(stopValue.safeStopReport.kind, 'med-absolute-floor-safe-stop-report');
  assert.equal(stopValue.safeStopReport.reason, 'floor-not-met-by-any-tested-option');
  assert.equal(stopValue.safeStopReport.absolutePerformanceFloor, 0.6);
  assert.equal(stopValue.safeStopReport.bestTestedScore, 0.508);
  assert.equal(stopValue.safeStopReport.testedOptionCount, 2);
  assert.deepEqual(stopValue.safeStopReport.attemptedAdjustments, attempts);
  assert.deepEqual(stopValue.safeStopReport.supportingEvidence, evidence);

  const proceedHit = batch.results.find((result) => result.callId === proceedCallId);
  assert.ok(proceedHit, 'continue call result missing');
  const proceedItem = proceedHit.result;
  assert.ok(proceedItem, 'continue result envelope missing');
  assert.equal(proceedItem.isError, false, proceedItem.error?.message);
  const proceedValue = proceedItem.value;
  assert.ok(proceedValue, 'continue tool value missing');
  assert.equal(proceedValue.deploymentDecision?.action, 'continue-to-replacement-gate');
  assert.equal(proceedValue.deploymentDecision?.safeStop, false);
  assert.equal(proceedValue.deploymentDecision?.absolutePerformanceFloorSet, false);
  assert.equal(proceedValue.deploymentDecision?.absolutePerformanceFloorMet, null);
  assert.equal(proceedValue.deploymentDecision?.bestTestedScore, 0.508);
  assert.equal(proceedValue.safeStopReport, null);
  assert.equal(proceedValue.deploymentPackage, null);

  const equalHit = batch.results.find((result) => result.callId === equalFloorCallId);
  assert.ok(equalHit, 'floor-equality call result missing');
  const equalItem = equalHit.result;
  assert.ok(equalItem, 'floor-equality result envelope missing');
  assert.equal(equalItem.isError, false, equalItem.error?.message);
  const equalValue = equalItem.value;
  assert.ok(equalValue, 'floor-equality tool value missing');
  assert.equal(equalValue.deploymentDecision?.absolutePerformanceFloorSet, true);
  assert.equal(equalValue.deploymentDecision?.absolutePerformanceFloorMet, true);
  assert.equal(equalValue.deploymentDecision?.safeStop, false);
  assert.equal(equalValue.deploymentDecision?.action, 'continue-to-replacement-gate');
  assert.equal(equalValue.deploymentDecision?.bestTestedScore, 0.508);
  assert.equal(equalValue.safeStopReport, null);

  const invalidHit = batch.results.find((result) => result.callId === invalidCallId);
  assert.ok(invalidHit, 'invalid-floor call result missing');
  const invalidItem = invalidHit.result;
  assert.ok(invalidItem, 'invalid-floor result envelope missing');
  assert.equal(invalidItem.isError, true, 'non-numeric floor must be rejected by the tool');
  assert.ok(invalidItem.error, 'rejected invalid-floor call must carry an error');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(typeof runTask === 'function', 'runTask must be provided');

  const probe = globalThis.crypto.randomUUID();
  const attempts = [{ adjustment: 'tent', probe: probe }];
  const evidence = [{ metric: 'synthetic AUROC', value: 0.508, probe: probe }];
  const argsPayload = {
    deploymentContract: { siteRef: probe, absolutePerformanceFloor: 0.6 },
    testResults: [
      { optionId: 'pretrained', score: 0.479, probe: probe },
      { optionId: 'tent', score: 0.508, probe: probe }
    ],
    attemptedAdjustments: attempts,
    supportingEvidence: evidence
  };
  // Highest tested score is 0.508, so a floor of 0.6 must trigger safe-stop even though
  // the adapted candidate improves over the pretrained 0.479 baseline.
  const result = await runTask({
    prompt: '请调用工具 ' + toolName + ' 评估该站点的绝对性能底线是否允许继续部署。',
    responses: [
      { tool: toolName, arguments: argsPayload },
      '已完成绝对底线安全停止评估。'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runtime result requests missing');
  assert.ok(result.requests.length >= 2, 'runTask must produce at least two requests');
  assert.ok(Array.isArray(result.events), 'runtime result events missing');

  const call = result.events.find((event) => event.type === 'tool/call' && event.data?.name === toolName);
  assert.ok(call?.data?.callId, 'tool/call event callId missing');
  const message = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'matching tool/result message missing');
  assert.notEqual(message.isError, true, 'safe-stop tool execution returned an error');

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload missing');
  assert.equal(payload.deploymentDecision?.action, 'safe-stop');
  assert.equal(payload.deploymentDecision?.safeStop, true);
  assert.equal(payload.deploymentDecision?.absolutePerformanceFloorSet, true);
  assert.equal(payload.deploymentDecision?.absolutePerformanceFloorMet, false);
  assert.equal(payload.deploymentDecision?.bestTestedScore, 0.508);
  assert.equal(payload.deploymentPackage, null);
  assert.ok(payload.safeStopReport, 'integration safe-stop report missing');
  assert.equal(payload.safeStopReport.kind, 'med-absolute-floor-safe-stop-report');
  assert.equal(payload.safeStopReport.absolutePerformanceFloor, 0.6);
  assert.equal(payload.safeStopReport.bestTestedScore, 0.508);
  assert.equal(payload.safeStopReport.testedOptionCount, 2);
  assert.deepEqual(payload.safeStopReport.attemptedAdjustments, attempts);
  assert.deepEqual(payload.safeStopReport.supportingEvidence, evidence);
}
