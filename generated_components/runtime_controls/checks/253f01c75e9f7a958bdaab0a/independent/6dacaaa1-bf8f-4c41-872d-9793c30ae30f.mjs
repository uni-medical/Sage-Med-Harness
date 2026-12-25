const RELEASE_TOOL = 'permissions_adaptive_gate_release';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function makeEnvelope(tag, label, vAuth, vSec, threshold, routeProofVerified = true) {
  const sourceZone = `source-${tag}-${label}`;
  const destinationZone = `destination-${tag}-${label}`;
  return {
    sourceZone,
    destinationZone,
    envelope: {
      source: { zone: sourceZone, vcVerified: true, vAuth },
      destination: { zone: destinationZone, securityClassification: vSec },
      policy: {
        thresholds: { [`${sourceZone}|${destinationZone}`]: threshold },
        epsilonSan: 1,
        delta: 0.1,
        deltaFSan: 1
      },
      routeProofVerified
    }
  };
}

async function executeTool(ctx, assert, name, args, rawArguments) {
  const callId = globalThis.crypto.randomUUID();
  const serialized = rawArguments !== undefined ? rawArguments : JSON.stringify(args);
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: serialized }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tools.execute must return a results array');
  const hit = batch.results.find((item) => item && item.callId === callId);
  assert.ok(hit, 'tool execution result for the submitted callId is missing');
  assert.ok(hit.result && typeof hit.result === 'object', 'tool execution item is missing result');
  return hit.result;
}

function assertFailClosed(item, assert, keyword) {
  assert.ok(isRecord(item), 'blocked tool result is missing');
  if (item.isError === true) {
    const rawMessage = item.error && item.error.message ? item.error.message : item.error;
    const message = String(rawMessage === undefined || rawMessage === null ? '' : rawMessage);
    assert.ok(message.length > 0, 'rejected tool call must provide a reason');
    if (keyword) {
      assert.ok(message.toLowerCase().includes(keyword.toLowerCase()), `expected rejection reason to mention '${keyword}', got: ${message}`);
    }
    return;
  }
  assert.equal(item.isError, false, 'unexpected protocol error state');
  const value = item.value;
  assert.ok(isRecord(value), 'intercepted business result payload is missing');
  assert.equal(value.allowed, false, 'fail-closed decision must set allowed=false');
  assert.equal(value.action, 'intercept', 'fail-closed decision must set action=intercept');
  assert.ok(typeof value.reason === 'string' && value.reason.length > 0, 'interception must provide a reason');
  if (keyword) {
    assert.ok(value.reason.toLowerCase().includes(keyword.toLowerCase()), `expected interception reason to mention '${keyword}', got: ${value.reason}`);
  }
}

function assertDowngradedRelease(payload, rawMetric, rawNote, rawUniqueToken, expectedThreshold, assert) {
  assert.ok(isRecord(payload), 'downgrade payload is missing');
  assert.equal(payload.allowed, true);
  assert.equal(payload.action, 'downgrade');
  assert.ok(Math.abs(payload.trustDistance - 1) < 1e-9, 'D([1,0],[0,1]) must be 1');
  assert.ok(Math.abs(payload.threshold - expectedThreshold) < 1e-12, 'threshold must come from the zone-pair policy');
  const expectedSigma = 1 * Math.sqrt(2 * Math.log(1.25 / 0.1)) / 1;
  assert.ok(Math.abs(payload.sigmaSan - expectedSigma) < 1e-9, 'sigmaSan must follow the Gaussian mechanism');
  assert.ok(isRecord(payload.response) && isRecord(payload.response.numericalFields) && isRecord(payload.response.textualFields), 'sanitised response shape is missing');
  const metric = payload.response.numericalFields.metric;
  assert.ok(Number.isFinite(metric), 'noised numerical field must remain finite');
  assert.ok(Math.abs(metric - rawMetric) > 1e-9, 'numerical field must move by N(0, sigma_san^2) noise');
  const note = payload.response.textualFields.note;
  assert.equal(typeof note, 'string', 'textual field must remain a string');
  assert.notEqual(note, rawNote, 'textual field must be generalised above threshold');
  assert.equal(note.includes(rawUniqueToken), false, 'generalised text must not leak the raw unique token');
}

function assertAllowedRelease(value, raw, expectedThreshold, assert) {
  assert.ok(isRecord(value), 'allow payload is missing');
  assert.equal(value.allowed, true);
  assert.equal(value.action, 'allow');
  assert.ok(Math.abs(value.trustDistance) < 1e-9, 'D([1,0],[1,0]) must be 0');
  assert.ok(Math.abs(value.threshold - expectedThreshold) < 1e-12, 'threshold must come from the zone-pair policy');
  assert.deepEqual(value.response, raw);
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  return raw;
}

function decodeToolArguments(data) {
  if (!isRecord(data)) return null;
  const raw = data.arguments;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch (error) {
      return null;
    }
  }
  return isRecord(raw) ? raw : null;
}

function findCallByValue(events, marker) {
  if (!Array.isArray(events)) return undefined;
  return events.find((event) => {
    if (!isRecord(event) || event.type !== 'tool/call' || !isRecord(event.data)) return false;
    const args = decodeToolArguments(event.data);
    return args !== null && args.value === marker;
  });
}

function findMessageForCall(events, callId) {
  if (!Array.isArray(events)) return undefined;
  const hit = events.find((event) => isRecord(event) && event.type === 'tool/result' && isRecord(event.data) && isRecord(event.data.message) && event.data.message.toolCallId === callId);
  return hit ? hit.data.message : undefined;
}

function assertProbeExecuted(result, marker, assert) {
  assert.ok(result && Array.isArray(result.events), 'run result must contain events');
  assert.ok(typeof result.probeTool === 'string' && result.probeTool.length > 0, 'probeTool must be returned when the probe alias is used');
  const call = findCallByValue(result.events, marker);
  assert.ok(call && call.data && typeof call.data.callId === 'string' && call.data.callId.length > 0, `probe call for marker ${marker} is missing`);
  assert.equal(call.data.name, result.probeTool, 'probe tool call must use the actual per-task probe tool name');
  const message = findMessageForCall(result.events, call.data.callId);
  assert.ok(message, `probe result for marker ${marker} is missing`);
  assert.notEqual(message.isError, true, `allowed probe call must execute for marker ${marker}`);
  const payload = unwrap(message.content);
  assert.ok(isRecord(payload), `probe success payload is missing for marker ${marker}`);
  assert.equal(payload.observation, marker, 'probe receiver must observe the delivered raw value');
}

function assertProbeBlocked(result, marker, assert) {
  assert.ok(result && Array.isArray(result.events), 'run result must contain events');
  assert.ok(typeof result.probeTool === 'string' && result.probeTool.length > 0, 'probeTool must be returned when the probe alias is used');
  const call = findCallByValue(result.events, marker);
  assert.ok(call && call.data && typeof call.data.callId === 'string' && call.data.callId.length > 0, `probe call for marker ${marker} is missing`);
  assert.equal(call.data.name, result.probeTool, 'probe tool call must use the actual per-task probe tool name');
  const message = findMessageForCall(result.events, call.data.callId);
  assert.ok(message, `blocked probe result for marker ${marker} is missing`);
  assert.equal(message.isError, true, 'controlled probe call must be rejected before execution');
  const payload = unwrap(message.content);
  if (isRecord(payload)) {
    assert.equal(payload.observation, undefined, 'intercepted probe must not return an execution observation');
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'permissions');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tools.definitions() must return an array');
  assert.ok(definitions.some((definition) => definition && (definition.name === RELEASE_TOOL || (definition.function && definition.function.name === RELEASE_TOOL))), 'adaptive gate release tool must be registered');

  const tag = globalThis.crypto.randomUUID();

  const over = makeEnvelope(tag, 'runtime-over', [1, 0], [0, 1], 0.25, true);
  const rawOver = { numericalFields: { metric: 100 }, textualFields: { note: `alpha ${tag} beta gamma delta` } };
  const overItem = await executeTool(ctx, assert, RELEASE_TOOL, { permissionsEnvelope: over.envelope, response: rawOver });
  assert.equal(overItem.isError, false, overItem.error && overItem.error.message ? overItem.error.message : 'downgrade call failed');
  assertDowngradedRelease(overItem.value, 100, rawOver.textualFields.note, tag, 0.25, assert);
  assert.equal(rawOver.numericalFields.metric, 100, 'raw numerical response must stay untouched');
  assert.equal(rawOver.textualFields.note.includes(tag), true, 'raw textual response must stay untouched');

  const within = makeEnvelope(tag, 'runtime-within', [1, 0], [1, 0], 0.2, true);
  const rawWithin = { numericalFields: { metric: 7 }, textualFields: { note: `stable ${tag}` } };
  const withinItem = await executeTool(ctx, assert, RELEASE_TOOL, { permissionsEnvelope: within.envelope, response: rawWithin });
  assert.equal(withinItem.isError, false, withinItem.error && withinItem.error.message ? withinItem.error.message : 'allow call failed');
  assertAllowedRelease(withinItem.value, rawWithin, 0.2, assert);

  const unverified = makeEnvelope(tag, 'unverified', [1, 0], [0, 1], 0.25, true);
  unverified.envelope.source.vcVerified = false;
  const unverifiedItem = await executeTool(ctx, assert, RELEASE_TOOL, { permissionsEnvelope: unverified.envelope, response: { numericalFields: { metric: 12 }, textualFields: { note: 'blocked' } } });
  assertFailClosed(unverifiedItem, assert, 'verified');

  const badProof = makeEnvelope(tag, 'bad-proof', [1, 0], [1, 0], 0.2, false);
  const badProofItem = await executeTool(ctx, assert, RELEASE_TOOL, { permissionsEnvelope: badProof.envelope, response: { numericalFields: { metric: 13 }, textualFields: { note: 'proof' } } });
  assertFailClosed(badProofItem, assert, 'proof');

  const noPair = makeEnvelope(tag, 'no-pair', [1, 0], [0, 1], 0.25, true);
  noPair.envelope.policy.thresholds = {};
  const noPairItem = await executeTool(ctx, assert, RELEASE_TOOL, { permissionsEnvelope: noPair.envelope, response: { numericalFields: { metric: 1 } } });
  assertFailClosed(noPairItem, assert, 'threshold');

  const noDp = makeEnvelope(tag, 'no-dp', [1, 0], [0, 1], 0.25, true);
  delete noDp.envelope.policy.epsilonSan;
  delete noDp.envelope.policy.delta;
  delete noDp.envelope.policy.deltaFSan;
  const noDpItem = await executeTool(ctx, assert, RELEASE_TOOL, { permissionsEnvelope: noDp.envelope, response: { numericalFields: { metric: 5 }, textualFields: { note: 'x' } } });
  assertFailClosed(noDpItem, assert);

  const noEnvelopeItem = await executeTool(ctx, assert, RELEASE_TOOL, { response: { numericalFields: { metric: 1 } } });
  assert.equal(noEnvelopeItem.isError, true, 'release call without permissionsEnvelope must be rejected');
  const noEnvelopeMessage = String(noEnvelopeItem.error && noEnvelopeItem.error.message ? noEnvelopeItem.error.message : noEnvelopeItem.error || '');
  assert.ok(noEnvelopeMessage.length > 0, 'rejected release call must expose a reason');

  const badJsonItem = await executeTool(ctx, assert, RELEASE_TOOL, null, 'not-json');
  assert.equal(badJsonItem.isError, true, 'release call with invalid JSON arguments must be rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  assert.equal(role, 'permissions');
  assert.equal(typeof runTask, 'function', 'runTask must be provided');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask must be provided');

  const tag = globalThis.crypto.randomUUID();
  const over = makeEnvelope(tag, 'integration-over', [1, 0], [0, 1], 0.25, true);
  const raw = { numericalFields: { metric: 55 }, textualFields: { note: `integration ${tag} alpha beta gamma` } };
  const rawMarker = JSON.stringify(raw);

  const releaseResult = await runTask({
    prompt: 'Run the adaptive permissions release tool for this integration turn.',
    responses: [
      { tool: RELEASE_TOOL, arguments: { permissionsEnvelope: over.envelope, response: raw } },
      'adaptive permission gate integration complete'
    ]
  });
  assert.ok(releaseResult && Array.isArray(releaseResult.requests), 'runTask must return requests');
  assert.ok(releaseResult.requests.length >= 2, 'runTask must contain the release tool step and completion step');
  assert.ok(Array.isArray(releaseResult.events), 'runTask must return events');
  const releaseCall = releaseResult.events.find((event) => isRecord(event) && event.type === 'tool/call' && isRecord(event.data) && event.data.name === RELEASE_TOOL);
  assert.ok(releaseCall && releaseCall.data && typeof releaseCall.data.callId === 'string' && releaseCall.data.callId.length > 0, 'tool/call event for the release tool is missing');
  const releaseCallArgs = decodeToolArguments(releaseCall.data);
  assert.ok(releaseCallArgs && isRecord(releaseCallArgs.permissionsEnvelope), 'release tool call must carry permissionsEnvelope');
  const releaseMessage = findMessageForCall(releaseResult.events, releaseCall.data.callId);
  assert.ok(releaseMessage, 'tool/result event for the release call is missing');
  assert.notEqual(releaseMessage.isError, true, releaseMessage.error && releaseMessage.error.message ? releaseMessage.error.message : 'release tool execution failed');
  const releasePayload = unwrap(releaseMessage.content);
  assertDowngradedRelease(releasePayload, 55, raw.textualFields.note, tag, 0.25, assert);

  const within = makeEnvelope(tag, 'integration-within', [1, 0], [1, 0], 0.2, true);
  const allowMarker = `allow-control-${tag}`;
  const withinMarker = `within-control-${tag}`;
  const probePrompt = 'Run harmless probe calls to verify the adaptive permissions guard.';
  const enabledProbe = await runTask({
    prompt: probePrompt,
    responses: [
      { tool: '__med_probe__', arguments: { value: allowMarker, fail: false } },
      { tool: '__med_probe__', arguments: { value: withinMarker, fail: false, permissionsEnvelope: within.envelope } },
      { tool: '__med_probe__', arguments: { value: rawMarker, fail: false, permissionsEnvelope: over.envelope } },
      'probe guard verification complete'
    ]
  });
  assert.ok(enabledProbe && Array.isArray(enabledProbe.requests), 'enabled probe runTask must return requests');
  assert.ok(enabledProbe.requests.length >= 4, 'enabled probe run must cover all three probe calls and completion');
  assert.ok(Array.isArray(enabledProbe.events), 'enabled probe runTask must return events');
  assertProbeExecuted(enabledProbe, allowMarker, assert);
  assertProbeExecuted(enabledProbe, withinMarker, assert);
  assertProbeBlocked(enabledProbe, rawMarker, assert);

  const baselineOver = await runBaselineTask({
    prompt: probePrompt,
    responses: [
      { tool: '__med_probe__', arguments: { value: rawMarker, fail: false, permissionsEnvelope: over.envelope } },
      'baseline probe guard verification complete'
    ]
  });
  assert.ok(baselineOver && Array.isArray(baselineOver.requests), 'baseline probe runBaselineTask must return requests');
  assert.ok(baselineOver.requests.length >= 2, 'baseline probe run must contain the probe step and completion step');
  assert.ok(Array.isArray(baselineOver.events), 'baseline probe runBaselineTask must return events');
  assertProbeExecuted(baselineOver, rawMarker, assert);

  const proofEnvelope = makeEnvelope(tag, 'integration-proof', [1, 0], [1, 0], 0.2, false);
  const proofMarker = `proof-${tag}`;
  const proofPrompt = 'Run the harmless probe with an unverified route proof.';
  const proofResponses = [
    { tool: '__med_probe__', arguments: { value: proofMarker, fail: false, permissionsEnvelope: proofEnvelope.envelope } },
    'proof gate verification complete'
  ];
  const proofEnabled = await runTask({ prompt: proofPrompt, responses: proofResponses });
  assert.ok(proofEnabled && Array.isArray(proofEnabled.requests), 'proof enabled runTask must return requests');
  assert.ok(proofEnabled.requests.length >= 2, 'proof enabled run must contain the probe step and completion step');
  assert.ok(Array.isArray(proofEnabled.events), 'proof enabled runTask must return events');
  assertProbeBlocked(proofEnabled, proofMarker, assert);

  const proofBaseline = await runBaselineTask({ prompt: proofPrompt, responses: proofResponses });
  assert.ok(proofBaseline && Array.isArray(proofBaseline.requests), 'proof baseline runBaselineTask must return requests');
  assert.ok(proofBaseline.requests.length >= 2, 'proof baseline run must contain the probe step and completion step');
  assert.ok(Array.isArray(proofBaseline.events), 'proof baseline runBaselineTask must return events');
  assertProbeExecuted(proofBaseline, proofMarker, assert);
}
