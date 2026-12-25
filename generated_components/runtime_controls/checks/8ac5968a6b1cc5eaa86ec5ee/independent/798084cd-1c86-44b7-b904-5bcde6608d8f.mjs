function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
  if (raw && typeof raw === 'object' && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch { return raw; }
  }
  return raw;
}

function decodeJsonArg(raw) {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function collectToolNames(value, names = new Set(), depth = 0, seen = new Set()) {
  if (depth > 6 || value === null || typeof value !== 'object') return names;
  if (seen.has(value)) return names;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectToolNames(item, names, depth + 1, seen);
    return names;
  }
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (key === 'tools' && child && typeof child === 'object') {
      if (Array.isArray(child)) {
        for (const tool of child) {
          if (typeof tool === 'string') names.add(tool);
          else if (tool && typeof tool === 'object') {
            if (typeof tool.name === 'string') names.add(tool.name);
            else if (tool.function && typeof tool.function.name === 'string') names.add(tool.function.name);
          }
        }
      } else if (isPlainObject(child)) {
        for (const [toolName, toolDef] of Object.entries(child)) {
          if (toolDef && typeof toolDef === 'object' && typeof toolDef.name === 'string') names.add(toolDef.name);
          else names.add(toolName);
        }
      }
    } else if (child && typeof child === 'object') {
      collectToolNames(child, names, depth + 1, seen);
    }
  }
  return names;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);

  const runId = globalThis.crypto.randomUUID();
  const objectA = `syn-runtime-${runId}-a`;
  const objectB = `syn-runtime-${runId}-b`;
  const objectMissing = `syn-runtime-${runId}-missing`;
  const objectInvalid = `syn-runtime-${runId}-invalid`;
  // Expected risk scores are derived only from the synthetic cache values supplied here.
  const probA = 0.052;
  const probB = 0.017;
  const sharedCache = { [objectA]: probA, [objectB]: probB, [objectInvalid]: 1.2 };

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(
    definitions.some((definition) => definition && definition.name === 'cached-risk-score-reuse'),
    'cached-risk-score-reuse tool must be registered'
  );

  const requests = [
    { id: `${runId}-req-dashboard`, objectId: objectA, consumer: 'dashboard', fullReportRequired: false },
    { id: `${runId}-req-summary`, objectId: objectA, consumer: 'report-summary', fullReportRequired: false },
    { id: `${runId}-req-audit`, objectId: objectA, consumer: 'audit', fullReportRequired: false },
    { id: `${runId}-req-detail`, objectId: objectA, consumer: 'detail', fullReportRequired: true },
    { id: `${runId}-req-detail-b`, objectId: objectB, consumer: 'detail', fullReportRequired: false },
    { id: `${runId}-req-missing`, objectId: objectMissing, consumer: 'detail', fullReportRequired: true },
    { id: `${runId}-req-invalid`, objectId: objectInvalid, consumer: 'dashboard', fullReportRequired: false }
  ];

  const calls = requests.map((request, index) => ({
    type: 'tool-call',
    id: `${runId}-call-${index}`,
    name: 'cached-risk-score-reuse',
    arguments: JSON.stringify({ cache: sharedCache, request })
  }));

  const batch = await ctx.tools.execute({ calls, signal: new AbortController().signal });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch must include a results array');

  const getItem = (callId) => {
    const hit = batch.results.find((entry) => entry && entry.callId === callId);
    assert.ok(hit, `missing tool result for ${callId}`);
    const item = hit.result;
    assert.ok(item, `missing result item for ${callId}`);
    return item;
  };

  const expectedScores = [probA, probA, probA, probA, probB];
  const observedScores = [];
  for (let index = 0; index < 5; index += 1) {
    const request = requests[index];
    const expected = expectedScores[index];
    const item = getItem(calls[index].id);
    assert.equal(item.isError, false, item.error?.message);
    const value = item.value;
    assert.ok(isPlainObject(value), 'tool result value must be an object');
    assert.equal(value.requestId, request.id);
    assert.equal(value.objectId, request.objectId);
    assert.equal(value.consumer, request.consumer);
    assert.equal(value.blocked, false);
    assert.equal(value.fromCache, true);
    assert.equal(value.scoreSource, 'batch-screening-cache');
    assert.equal(value.riskScore, expected);
    assert.equal(value.riskPredictionAction, 'not-run-cache-hit');
    observedScores.push(value.riskScore);

    if (request.fullReportRequired) {
      assert.equal(value.downstreamSteps.length, 1);
      const step = value.downstreamSteps[0];
      assert.equal(step.step, 'full-report-generation');
      assert.equal(step.via, 'existing-downstream-report-flow');
      assert.equal(step.requestId, request.id);
      assert.equal(step.objectId, request.objectId);
      assert.equal(step.consumer, request.consumer);
      assert.equal(step.riskScore, expected);
      assert.ok(isPlainObject(value.downstreamDispatch), 'full report request must expose downstream dispatch outcome');
      const status = value.downstreamDispatch.status;
      if (status === 'pending-existing-report-flow') {
        assert.equal(value.downstreamDispatch.missingConfig, 'reportGenerationTool');
      } else {
        assert.ok(
          status === 'context-execute-ok' || status === 'context-execute-error',
          'unexpected downstream dispatch status: ' + String(status)
        );
        assert.equal(typeof value.downstreamDispatch.tool, 'string');
        assert.ok(value.downstreamDispatch.tool.trim() !== '', 'dispatch outcome must name the downstream tool');
        if (status === 'context-execute-ok') {
          assert.ok(
            definitions.some((definition) => definition && definition.name === value.downstreamDispatch.tool),
            'downstream tool must be registered'
          );
        }
      }
      assert.equal(Object.prototype.hasOwnProperty.call(value, 'report'), false, 'plugin must not generate report content itself');
    } else {
      assert.equal(value.downstreamSteps.length, 0);
      assert.equal(value.downstreamDispatch, undefined);
    }
  }

  assert.equal(observedScores[0], observedScores[1]);
  assert.equal(observedScores[1], observedScores[2]);
  assert.equal(observedScores[2], observedScores[3]);
  assert.equal(observedScores[4], probB);

  const missingItem = getItem(calls[5].id);
  assert.equal(missingItem.isError, false, missingItem.error?.message);
  const missingValue = missingItem.value;
  assert.ok(isPlainObject(missingValue), 'missing-cache result value must be an object');
  assert.equal(missingValue.requestId, requests[5].id);
  assert.equal(missingValue.objectId, objectMissing);
  assert.equal(missingValue.consumer, 'detail');
  assert.equal(missingValue.blocked, true);
  assert.equal(missingValue.fromCache, false);
  assert.equal(missingValue.scoreSource, null);
  assert.equal(missingValue.riskScore, null);
  assert.equal(missingValue.riskPredictionAction, 'not-run-cache-unavailable');
  assert.equal(missingValue.reason, 'cache-missing');
  assert.equal(missingValue.downstreamSteps.length, 0);

  const invalidItem = getItem(calls[6].id);
  assert.equal(invalidItem.isError, false, invalidItem.error?.message);
  const invalidValue = invalidItem.value;
  assert.ok(isPlainObject(invalidValue), 'invalid-cache result value must be an object');
  assert.equal(invalidValue.requestId, requests[6].id);
  assert.equal(invalidValue.objectId, objectInvalid);
  assert.equal(invalidValue.consumer, 'dashboard');
  assert.equal(invalidValue.blocked, true);
  assert.equal(invalidValue.fromCache, false);
  assert.equal(invalidValue.scoreSource, null);
  assert.equal(invalidValue.riskScore, null);
  assert.equal(invalidValue.riskPredictionAction, 'not-run-cache-unavailable');
  assert.equal(invalidValue.reason, 'cache-invalid');
  assert.equal(invalidValue.downstreamSteps.length, 0);

  assert.equal(sharedCache[objectA], probA);
  assert.equal(sharedCache[objectB], probB);
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);

  const runId = globalThis.crypto.randomUUID();
  const objectId = `syn-integration-${runId}`;
  // The cached probability supplied below is the only source for the expected score.
  const probability = 0.038;
  const cache = { [objectId]: probability };

  const dashboardRequest = { id: `${runId}-int-dashboard`, objectId, consumer: 'dashboard', fullReportRequired: false };
  const summaryRequest = { id: `${runId}-int-summary`, objectId, consumer: 'report-summary', fullReportRequired: false };
  const auditRequest = { id: `${runId}-int-audit`, objectId, consumer: 'audit', fullReportRequired: false };
  const detailRequest = { id: `${runId}-int-detail`, objectId, consumer: 'detail', fullReportRequired: true };
  const missingRequest = { id: `${runId}-int-missing`, objectId, consumer: 'detail', fullReportRequired: true };
  const invalidRequest = { id: `${runId}-int-invalid`, objectId, consumer: 'audit', fullReportRequired: false };
  const taskPrompt = `请处理同一合成筛查对象 ${objectId} 的下游消费者请求（dashboard、report-summary、audit、detail），验证缓存风险分数复用、完整报告仅按需调度以及缺失/非法缓存拒绝。`;

  const result = await runTask({
    prompt: taskPrompt,
    responses: [
      { tool: 'cached-risk-score-reuse', arguments: { cache, request: dashboardRequest } },
      { tool: 'cached-risk-score-reuse', arguments: { cache, request: summaryRequest } },
      { tool: 'cached-risk-score-reuse', arguments: { cache, request: auditRequest } },
      { tool: 'cached-risk-score-reuse', arguments: { cache, request: detailRequest } },
      { tool: 'cached-risk-score-reuse', arguments: { cache: {}, request: missingRequest } },
      { tool: 'cached-risk-score-reuse', arguments: { cache: { [objectId]: 1.2 }, request: invalidRequest } },
      '核验完成。'
    ]
  });

  assert.ok(result && Array.isArray(result.events), 'runTask must return events');
  assert.ok(Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(result.requests.length >= 2, 'tool turn must make multiple model requests');

  const enabledToolNames = collectToolNames(result.requests);
  assert.equal(enabledToolNames.has('cached-risk-score-reuse'), true, 'enabled rule must expose cached-risk-score-reuse in model requests');

  const toolCalls = result.events.filter((event) => event && event.type === 'tool/call' && event.data?.name === 'cached-risk-score-reuse');
  assert.equal(toolCalls.length, 6, 'expected exactly six cached-risk-score-reuse tool calls');

  const callsByRequestId = new Map();
  for (const event of toolCalls) {
    assert.ok(typeof event.data.callId === 'string' && event.data.callId.length > 0, 'tool call must have callId');
    const args = decodeJsonArg(event.data.arguments);
    assert.ok(isPlainObject(args) && isPlainObject(args.request) && typeof args.request.id === 'string', 'decoded arguments must carry request id');
    assert.equal(callsByRequestId.has(args.request.id), false, 'request ids must be unique');
    callsByRequestId.set(args.request.id, { callId: event.data.callId, args, event });
  }

  const getDownstreamCalls = (requestId, afterCallId) => {
    let startIndex = 0;
    if (afterCallId) {
      const triggerIndex = result.events.findIndex((event) => event && event.type === 'tool/call' && event.data?.callId === afterCallId);
      assert.ok(triggerIndex >= 0, 'missing trigger tool call event');
      startIndex = triggerIndex + 1;
    }
    return result.events.slice(startIndex).filter((event) => {
      if (!event || event.type !== 'tool/call' || event.data?.name === 'cached-risk-score-reuse') return false;
      const args = decodeJsonArg(event.data?.arguments);
      return isPlainObject(args) && args.source === 'cached-risk-score-reuse' && args.requestId === requestId;
    });
  };

  const getPayload = (request) => {
    const entry = callsByRequestId.get(request.id);
    assert.ok(entry, `missing tool/call for request ${request.id}`);
    assert.equal(entry.args.request.objectId, request.objectId);
    assert.equal(entry.args.request.consumer, request.consumer);
    assert.equal(entry.args.request.fullReportRequired, request.fullReportRequired);
    const resultEvent = result.events.find((event) => event && event.type === 'tool/result' && event.data?.message?.toolCallId === entry.callId);
    assert.ok(resultEvent, `missing tool/result for ${entry.callId}`);
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, message.error?.message ?? 'tool returned an error result');
    const payload = unwrap(message.content);
    assert.ok(isPlainObject(payload), 'decoded payload must be an object');
    return { payload, entry };
  };

  const expectedValid = [
    { request: dashboardRequest, fullReport: false },
    { request: summaryRequest, fullReport: false },
    { request: auditRequest, fullReport: false },
    { request: detailRequest, fullReport: true }
  ];
  const observedScores = [];
  const allowedNonPluginCallIds = new Set();

  for (const entry of expectedValid) {
    const { payload, entry: callEntry } = getPayload(entry.request);
    assert.equal(payload.requestId, entry.request.id);
    assert.equal(payload.objectId, objectId);
    assert.equal(payload.consumer, entry.request.consumer);
    assert.equal(payload.blocked, false);
    assert.equal(payload.fromCache, true);
    assert.equal(payload.scoreSource, 'batch-screening-cache');
    assert.equal(payload.riskScore, probability);
    assert.equal(payload.riskPredictionAction, 'not-run-cache-hit');
    observedScores.push(payload.riskScore);

    const downCalls = getDownstreamCalls(entry.request.id, callEntry.callId);
    if (entry.fullReport) {
      assert.equal(payload.downstreamSteps.length, 1);
      const step = payload.downstreamSteps[0];
      assert.equal(step.step, 'full-report-generation');
      assert.equal(step.via, 'existing-downstream-report-flow');
      assert.equal(step.requestId, entry.request.id);
      assert.equal(step.objectId, objectId);
      assert.equal(step.consumer, entry.request.consumer);
      assert.equal(step.riskScore, probability);
      assert.ok(isPlainObject(payload.downstreamDispatch), 'full report detail must expose downstream dispatch outcome');
      const status = payload.downstreamDispatch.status;
      if (status === 'pending-existing-report-flow') {
        assert.equal(payload.downstreamDispatch.missingConfig, 'reportGenerationTool');
        assert.equal(downCalls.length, 0, 'unconfigured report tool must not receive a call');
      } else {
        assert.ok(
          status === 'context-execute-ok' || status === 'context-execute-error',
          'unexpected downstream dispatch status: ' + String(status)
        );
        assert.equal(typeof payload.downstreamDispatch.tool, 'string');
        assert.ok(payload.downstreamDispatch.tool.trim() !== '', 'dispatch outcome must name the downstream tool');
        if (status === 'context-execute-ok') {
          assert.equal(downCalls.length, 1, 'configured downstream tool must be invoked exactly once after the plugin call');
          assert.equal(downCalls[0].data?.name, payload.downstreamDispatch.tool);
          const downResult = result.events.find((event) => event && event.type === 'tool/result' && event.data?.message?.toolCallId === downCalls[0].data?.callId);
          assert.ok(downResult, 'missing downstream result');
          assert.notEqual(downResult.data?.message?.isError, true, 'downstream tool failed');
          allowedNonPluginCallIds.add(downCalls[0].data.callId);
        } else {
          assert.ok(downCalls.length <= 1, 'downstream error branch may attempt at most one call');
          if (downCalls.length === 1) allowedNonPluginCallIds.add(downCalls[0].data.callId);
        }
      }
      assert.equal(Object.prototype.hasOwnProperty.call(payload, 'report'), false, 'plugin must not generate report content itself');
    } else {
      assert.equal(payload.downstreamSteps.length, 0);
      assert.equal(payload.downstreamDispatch, undefined);
      assert.equal(downCalls.length, 0, 'non-report consumer must not trigger report generation');
    }
  }

  for (const score of observedScores) assert.equal(score, probability);

  // Receiver check across the whole enabled run: only the configured downstream report
  // call may appear outside this plugin, so no risk-prediction call is executed.
  const allNonPluginCalls = result.events.filter((event) => event && event.type === 'tool/call' && event.data?.name !== 'cached-risk-score-reuse');
  assert.equal(allNonPluginCalls.length, allowedNonPluginCallIds.size, 'only the configured downstream report call may run; no risk prediction call is allowed');
  for (const call of allNonPluginCalls) {
    assert.ok(allowedNonPluginCallIds.has(call.data?.callId), 'unexpected non-plugin tool call: ' + String(call.data?.name));
  }

  const missingCall = getPayload(missingRequest);
  assert.equal(missingCall.payload.requestId, missingRequest.id);
  assert.equal(missingCall.payload.objectId, objectId);
  assert.equal(missingCall.payload.consumer, 'detail');
  assert.equal(missingCall.payload.blocked, true);
  assert.equal(missingCall.payload.fromCache, false);
  assert.equal(missingCall.payload.scoreSource, null);
  assert.equal(missingCall.payload.riskScore, null);
  assert.equal(missingCall.payload.riskPredictionAction, 'not-run-cache-unavailable');
  assert.equal(missingCall.payload.reason, 'cache-missing');
  assert.equal(missingCall.payload.downstreamSteps.length, 0);
  assert.equal(getDownstreamCalls(missingRequest.id, missingCall.entry.callId).length, 0);

  const invalidCall = getPayload(invalidRequest);
  assert.equal(invalidCall.payload.requestId, invalidRequest.id);
  assert.equal(invalidCall.payload.objectId, objectId);
  assert.equal(invalidCall.payload.consumer, 'audit');
  assert.equal(invalidCall.payload.blocked, true);
  assert.equal(invalidCall.payload.fromCache, false);
  assert.equal(invalidCall.payload.scoreSource, null);
  assert.equal(invalidCall.payload.riskScore, null);
  assert.equal(invalidCall.payload.riskPredictionAction, 'not-run-cache-unavailable');
  assert.equal(invalidCall.payload.reason, 'cache-invalid');
  assert.equal(invalidCall.payload.downstreamSteps.length, 0);
  assert.equal(getDownstreamCalls(invalidRequest.id, invalidCall.entry.callId).length, 0);

  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask helper is required to verify the disabled-rule contrast');
  const baselineProbeValue = `native-risk-recompute:${runId}:${objectId}`;
  const baseline = await runBaselineTask({
    prompt: taskPrompt,
    responses: [
      { tool: '__med_probe__', arguments: { value: baselineProbeValue, fail: false } },
      '已按规则停用路径处理同一请求。'
    ]
  });

  assert.ok(baseline && Array.isArray(baseline.events), 'baseline run must return events');
  assert.ok(Array.isArray(baseline.requests) && baseline.requests.length >= 1, 'baseline run must issue at least one model request');
  assert.equal(typeof baseline.probeTool, 'string');

  const baselineToolNames = collectToolNames(baseline.requests);
  assert.equal(baselineToolNames.has('cached-risk-score-reuse'), false, 'disabled rule must not expose cached-risk-score-reuse in model requests');

  const baselinePluginCalls = baseline.events.filter((event) => event && event.type === 'tool/call' && event.data?.name === 'cached-risk-score-reuse');
  assert.equal(baselinePluginCalls.length, 0, 'disabled rule must not execute cached-risk-score-reuse');

  // In the disabled profile the same consumer request follows the native host path.
  // The real receiver record below proves that this path executes its recompute action.
  const baselineProbeCalls = baseline.events.filter((event) => event && event.type === 'tool/call' && event.data?.name === baseline.probeTool);
  assert.equal(baselineProbeCalls.length, 1, 'baseline path must perform one host recompute action for the same request');
  const baselineProbeArgs = decodeJsonArg(baselineProbeCalls[0].data?.arguments);
  assert.ok(isPlainObject(baselineProbeArgs), 'baseline probe arguments must decode');
  assert.equal(baselineProbeArgs.value, baselineProbeValue);
  assert.equal(baselineProbeArgs.fail, false);
  const baselineProbeResult = baseline.events.find((event) => event && event.type === 'tool/result' && event.data?.message?.toolCallId === baselineProbeCalls[0].data?.callId);
  assert.ok(baselineProbeResult, 'missing baseline host action tool/result');
  assert.notEqual(baselineProbeResult.data?.message?.isError, true, baselineProbeResult.data?.message?.error?.message ?? 'baseline host action failed');
  assert.deepEqual(unwrap(baselineProbeResult.data?.message?.content), { observation: baselineProbeValue });

  const baselineCacheReuse = baseline.events.filter((event) => {
    if (!event || event.type !== 'tool/result') return false;
    const payload = unwrap(event.data?.message?.content);
    return isPlainObject(payload) && (payload.fromCache === true || payload.riskPredictionAction === 'not-run-cache-hit' || payload.riskScore === probability);
  });
  assert.equal(baselineCacheReuse.length, 0, 'disabled rule must not read the cached risk score or skip prediction');
}
