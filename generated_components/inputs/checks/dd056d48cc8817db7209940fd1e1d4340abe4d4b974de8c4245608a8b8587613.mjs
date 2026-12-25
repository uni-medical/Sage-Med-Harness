export function deepContains(value, target) {
  if (value === target) return true;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (deepContains(item, target)) return true;
    }
    return false;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (deepContains(value[key], target)) return true;
    }
  }
  return false;
}

export function unwrap(raw) {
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

export async function callTool(ctx, assert, toolName, input) {
  const callId = `call-${globalThis.crypto.randomUUID()}`;
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(input)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), `missing tool batch for ${toolName}`);
  const hit = batch.results.find((item) => item.callId === callId);
  assert.ok(hit, `missing runtime tool result for ${toolName}`);
  assert.ok(hit.result, `missing runtime tool result payload for ${toolName}`);
  return hit.result;
}

export function findToolMessage(events, assert, toolName) {
  const call = events.find((event) => event.type === 'tool/call' && event.data && event.data.name === toolName);
  assert.ok(call && call.data && call.data.callId, `missing tool/call for ${toolName}`);
  const resultEvent = events.find((event) =>
    event.type === 'tool/result' &&
    event.data &&
    event.data.message &&
    event.data.message.toolCallId === call.data.callId
  );
  assert.ok(resultEvent && resultEvent.data && resultEvent.data.message, `missing tool/result for ${toolName}`);
  return resultEvent.data.message;
}

export function isActivationBlocked(item) {
  if (item.isError === true) return true;
  return !!(item.value && item.value.activated === false);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
  } else {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uid = globalThis.crypto.randomUUID();
  const featureId = `synthetic-feature-${uid}`;
  const dataScope = `abstract-data-scope-${uid}`;
  const workflow = `abstract-workflow-${uid}`;
  const iface = `abstract-interface-${uid}`;
  const matchedToken = `abstract-egress-token-${uid}`;
  const unmatchedToken = `abstract-absent-token-${uid}`;
  const matchedRisk = `abstract operational risk matched ${uid}`;
  const unmatchedRisk = `abstract operational risk absent ${uid}`;
  const riskPatterns = [
    { id: `pattern-matched-${uid}`, token: matchedToken, risk: matchedRisk },
    { id: `pattern-absent-${uid}`, token: unmatchedToken, risk: unmatchedRisk }
  ];
  const prepareArgs = {
    featureId,
    moduleSource: `synthetic module source ${uid} containing ${matchedToken} only`,
    dataAccessScope: [dataScope],
    affectedWorkflows: [workflow],
    communicationInterfaces: [iface],
    riskPatterns
  };

  const prepared = await callTool(ctx, assert, 'preactivation_gate_prepare', prepareArgs);
  assert.equal(prepared.isError, false, prepared.error?.message);
  assert.equal(prepared.value.activationGateState, 'blocked');
  const report = prepared.value.report;
  assert.ok(report && typeof report === 'object', 'a structured disclosure report is required');
  assert.ok(typeof report.reportId === 'string' && report.reportId.length > 0, 'reportId is required');
  assert.ok(deepContains(report, dataScope), 'report must include the declared data access scope');
  assert.ok(deepContains(report, workflow), 'report must include the declared affected workflow');
  assert.ok(deepContains(report, iface), 'report must include the declared communication interface');
  assert.ok(deepContains(report, matchedRisk), 'report must include the risk matched by static analysis');
  assert.ok(!deepContains(report, unmatchedRisk), 'report must not contain the unmatched risk');
  const reportId = report.reportId;

  const blockedBefore = await callTool(ctx, assert, 'preactivation_gate_activate', { featureId });
  assert.ok(isActivationBlocked(blockedBefore), 'activation must be blocked before any explicit confirmation');
  if (blockedBefore.isError !== true) {
    assert.equal(blockedBefore.value.activated, false);
    assert.equal(blockedBefore.value.activationGateState, 'blocked');
  }

  const explicitFalse = await callTool(ctx, assert, 'preactivation_gate_confirm', {
    featureId,
    reportId,
    confirmed: false
  });
  assert.equal(explicitFalse.isError, false, explicitFalse.error?.message);
  assert.equal(explicitFalse.value.confirmed, false);
  assert.equal(explicitFalse.value.activationGateState, 'blocked');

  const blockedAfterFalse = await callTool(ctx, assert, 'preactivation_gate_activate', { featureId });
  assert.ok(isActivationBlocked(blockedAfterFalse), 'false confirmation must not permit activation');

  const wrongReport = await callTool(ctx, assert, 'preactivation_gate_confirm', {
    featureId,
    reportId: `other-report-${uid}`,
    confirmed: true
  });
  assert.equal(wrongReport.isError, false, wrongReport.error?.message);
  assert.equal(wrongReport.value.confirmed, false);
  assert.equal(wrongReport.value.activationGateState, 'blocked');

  const blockedAfterWrong = await callTool(ctx, assert, 'preactivation_gate_activate', { featureId });
  assert.ok(isActivationBlocked(blockedAfterWrong), 'confirmation for another report must not permit activation');

  const confirmed = await callTool(ctx, assert, 'preactivation_gate_confirm', {
    featureId,
    reportId,
    confirmed: true
  });
  assert.equal(confirmed.isError, false, confirmed.error?.message);
  assert.equal(confirmed.value.confirmed, true);
  assert.equal(confirmed.value.activationGateState, 'allowed');

  const activated = await callTool(ctx, assert, 'preactivation_gate_activate', { featureId });
  assert.equal(activated.isError, false, activated.error?.message);
  assert.equal(activated.value.activated, true);
  assert.equal(activated.value.activationGateState, 'allowed');

  const unknownFeature = await callTool(ctx, assert, 'preactivation_gate_activate', {
    featureId: `synthetic-unknown-feature-${uid}`
  });
  assert.ok(isActivationBlocked(unknownFeature), 'activation without any disclosure report must be blocked');

  const invalidPrepare = await callTool(ctx, assert, 'preactivation_gate_prepare', {
    featureId: `synthetic-invalid-feature-${uid}`,
    moduleSource: `synthetic invalid module source ${uid}`,
    dataAccessScope: [dataScope],
    affectedWorkflows: [workflow],
    communicationInterfaces: [iface],
    riskPatterns: []
  });
  assert.equal(invalidPrepare.isError, true, 'empty riskPatterns must be rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
  } else {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uid = globalThis.crypto.randomUUID();
  const featureId = `synthetic-integration-feature-${uid}`;
  const dataScope = `abstract-integration-scope-${uid}`;
  const workflow = `abstract-integration-workflow-${uid}`;
  const iface = `abstract-integration-interface-${uid}`;
  const matchedToken = `abstract-integration-egress-${uid}`;
  const unmatchedToken = `abstract-integration-absent-${uid}`;
  const matchedRisk = `abstract integration operational risk matched ${uid}`;
  const unmatchedRisk = `abstract integration operational risk absent ${uid}`;
  const prepareArgs = {
    featureId,
    moduleSource: `synthetic integration source ${uid} containing ${matchedToken}`,
    dataAccessScope: [dataScope],
    affectedWorkflows: [workflow],
    communicationInterfaces: [iface],
    riskPatterns: [
      { id: `integration-pattern-${uid}`, token: matchedToken, risk: matchedRisk },
      { id: `integration-absent-${uid}`, token: unmatchedToken, risk: unmatchedRisk }
    ]
  };

  const result = await runTask({
    prompt: `Prepare the disclosure report for ${featureId} and attempt activation for this synthetic feature.`,
    responses: [
      { tool: 'preactivation_gate_prepare', arguments: prepareArgs },
      { tool: 'preactivation_gate_activate', arguments: { featureId } },
      'Synthetic preactivation gate integration check complete.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 2, 'runTask must return at least two requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');

  const prepareMessage = findToolMessage(result.events, assert, 'preactivation_gate_prepare');
  assert.notEqual(prepareMessage.isError, true);
  const payload = unwrap(prepareMessage.content);
  assert.ok(payload && typeof payload === 'object', 'preactivation report payload must decode to an object');
  assert.equal(payload.activationGateState, 'blocked');
  const report = payload.report;
  assert.ok(report && typeof report === 'object', 'the prepared disclosure report is required');
  assert.ok(deepContains(report, dataScope), 'integration report must summarize the data access scope');
  assert.ok(deepContains(report, workflow), 'integration report must summarize the affected workflow');
  assert.ok(deepContains(report, iface), 'integration report must summarize the communication interface');
  assert.ok(deepContains(report, matchedRisk), 'integration report must include the matched static-analysis risk');
  assert.ok(!deepContains(report, unmatchedRisk), 'integration report must not include unmatched risks');

  const activateMessage = findToolMessage(result.events, assert, 'preactivation_gate_activate');
  let blocked = activateMessage.isError === true;
  if (!blocked) {
    const activatePayload = unwrap(activateMessage.content);
    blocked = activatePayload && activatePayload.activated === false;
  }
  assert.ok(blocked, 'activation must be blocked in a real turn before explicit acknowledgment');
}
