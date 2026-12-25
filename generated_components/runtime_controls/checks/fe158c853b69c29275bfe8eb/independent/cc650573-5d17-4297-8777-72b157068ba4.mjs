const ALL_SPEC_IDS = [
  'reporting_standard',
  'primary_estimand',
  'time_zero',
  'eligibility_lookback_windows',
  'follow_up',
  'censoring',
  'competing_risks',
  'immortal_time_bias_check'
];

const RECORD_TOOL = 'pre-extraction-spec-gate-record';
const REQUEST_TOOL = 'pre-extraction-spec-gate-request';

function safeStringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (error) {
    return String(value);
  }
}

function blockedResponseText(item) {
  if (item?.isError === true) {
    const err = item.error;
    if (typeof err === 'string') return err;
    if (err && typeof err.message === 'string') return err.message;
    return safeStringify(err);
  }
  const value = item?.value;
  if (typeof value === 'string') return value;
  if (value && typeof value.reason === 'string') return value.reason;
  if (value && typeof value.message === 'string') return value.message;
  return safeStringify(value);
}

function assertBlockedItem(item, assert, expectedMissing, label) {
  assert.ok(item && typeof item === 'object', label + ': missing tool result object');
  const text = blockedResponseText(item);
  for (const specId of expectedMissing) {
    assert.ok(text.includes(specId), label + ': blocked result must name missing specification ' + specId + '; got: ' + text);
  }
  if (item.isError !== true) {
    assert.equal(item.isError, false, label + ': business rejection must set isError=false (' + (item.error?.message ?? '') + ')');
    assert.ok(item.value && typeof item.value === 'object', label + ': business rejection must carry a value object');
    assert.notEqual(item.value.allowed, true, label + ': incomplete extraction request must not be allowed');
    assert.notEqual(item.value.extractionStageEntered, true, label + ': incomplete extraction request must not enter extraction stage');
  }
}

function assertBlockedMissingList(item, assert, expectedMissing, label) {
  if (item.isError !== true && item.value && typeof item.value === 'object') {
    assert.deepEqual([...(item.value.missingSpecs ?? [])], expectedMissing, label + ': missingSpecs must list exactly the remaining explicit specifications');
  }
}

async function executeTool(ctx, assert, name, args) {
  const callId = 'check-call-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && batch.results && typeof batch.results.find === 'function', 'ctx.tools.execute must return a results array for ' + name);
  const hit = batch.results.find(entry => entry.callId === callId);
  assert.ok(hit, 'missing tool result for callId ' + callId + ' of ' + name);
  return hit.result;
}

function unwrapContent(raw) {
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

function toolMessageText(message) {
  const payload = unwrapContent(message?.content);
  let text = typeof payload === 'string' ? payload : safeStringify(payload);
  if (message && typeof message.error === 'string') text += ' ' + message.error;
  else if (message?.error?.message) text += ' ' + message.error.message;
  return text;
}

function messageForCall(result, assert, call) {
  const callId = call?.data?.callId;
  assert.ok(callId, 'tool/call event must carry a callId');
  const event = result.events.find(entry => entry.type === 'tool/result' && entry.data?.message?.toolCallId === callId);
  assert.ok(event, 'missing tool/result event for callId ' + callId);
  const message = event.data?.message;
  assert.ok(message, 'tool/result event is missing message for callId ' + callId);
  return message;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some(item => item && item.name === RECORD_TOOL), 'record tool must be registered: ' + RECORD_TOOL);
  assert.ok(definitions.some(item => item && item.name === REQUEST_TOOL), 'request tool must be registered: ' + REQUEST_TOOL);

  const suffix = globalThis.crypto.randomUUID();
  const sessionA = 'runtime-a-' + suffix;
  const sessionB = 'runtime-b-' + suffix;
  const requestIdA = 'req-a-' + suffix;
  const requestIdB = 'req-b-' + suffix;

  const blockedAtStart = await executeTool(ctx, assert, REQUEST_TOOL, {
    requestId: requestIdA,
    sessionToken: sessionA
  });
  assertBlockedItem(blockedAtStart, assert, ALL_SPEC_IDS, 'runtime gate with no specifications');
  assertBlockedMissingList(blockedAtStart, assert, ALL_SPEC_IDS, 'runtime gate with no specifications');

  for (let index = 0; index < ALL_SPEC_IDS.length - 1; index++) {
    const specId = ALL_SPEC_IDS[index];
    const recorded = await executeTool(ctx, assert, RECORD_TOOL, {
      specId,
      specification: 'explicit synthetic specification for ' + specId + ' in ' + suffix,
      sessionToken: sessionA
    });
    assert.equal(recorded.isError, false, 'recording ' + specId + ' must succeed: ' + (recorded.error?.message ?? ''));
    assert.equal(recorded.value?.recorded, specId, 'record result must echo ' + specId);
    assert.equal(recorded.value?.readyForExtraction, false, 'partial specification set must not be ready');
    assert.deepEqual([...(recorded.value?.missingSpecs ?? [])], ALL_SPEC_IDS.slice(index + 1), 'remaining missing specs after recording ' + specId);
  }

  const lastSpecId = ALL_SPEC_IDS[ALL_SPEC_IDS.length - 1];

  const blockedWithOneMissing = await executeTool(ctx, assert, REQUEST_TOOL, {
    requestId: requestIdA,
    sessionToken: sessionA
  });
  assertBlockedItem(blockedWithOneMissing, assert, [lastSpecId], 'runtime gate with one specification missing');
  assertBlockedMissingList(blockedWithOneMissing, assert, [lastSpecId], 'runtime gate with one specification missing');

  const finalRecord = await executeTool(ctx, assert, RECORD_TOOL, {
    specId: lastSpecId,
    specification: 'explicit synthetic specification for ' + lastSpecId + ' in ' + suffix,
    sessionToken: sessionA
  });
  assert.equal(finalRecord.isError, false, 'final specification record must succeed: ' + (finalRecord.error?.message ?? ''));
  assert.equal(finalRecord.value?.recorded, lastSpecId);
  assert.equal(finalRecord.value?.readyForExtraction, true);
  assert.deepEqual([...(finalRecord.value?.missingSpecs ?? [])], []);

  const allowed = await executeTool(ctx, assert, REQUEST_TOOL, {
    requestId: requestIdA,
    sessionToken: sessionA
  });
  assert.equal(allowed.isError, false, 'complete specs must allow request: ' + (allowed.error?.message ?? ''));
  assert.ok(allowed.value && typeof allowed.value === 'object', 'allowed request must return a value object');
  assert.equal(allowed.value.allowed, true);
  assert.equal(allowed.value.intercepted, false);
  assert.equal(allowed.value.extractionStageEntered, true);
  assert.equal(allowed.value.requestId, requestIdA);
  assert.deepEqual([...(allowed.value.missingSpecs ?? [])], []);

  const isolatedBlocked = await executeTool(ctx, assert, REQUEST_TOOL, {
    requestId: requestIdB,
    sessionToken: sessionB
  });
  assertBlockedItem(isolatedBlocked, assert, ALL_SPEC_IDS, 'runtime isolated synthetic session');
  assertBlockedMissingList(isolatedBlocked, assert, ALL_SPEC_IDS, 'runtime isolated synthetic session');

  const blankRecord = await executeTool(ctx, assert, RECORD_TOOL, {
    specId: 'reporting_standard',
    specification: '   ',
    sessionToken: sessionB
  });
  assert.equal(blankRecord.isError, true, 'blank explicit specification must be rejected');
  assert.ok(blockedResponseText(blankRecord).includes('non-empty'), 'blank specification rejection must explain non-empty string');

  const afterBlank = await executeTool(ctx, assert, REQUEST_TOOL, {
    requestId: requestIdB,
    sessionToken: sessionB
  });
  assertBlockedItem(afterBlank, assert, ALL_SPEC_IDS, 'runtime session after rejected blank specification');
  assertBlockedMissingList(afterBlank, assert, ALL_SPEC_IDS, 'runtime session after rejected blank specification');

  const unknownRecord = await executeTool(ctx, assert, RECORD_TOOL, {
    specId: 'not_a_real_spec',
    specification: 'synthetic value for unknown id',
    sessionToken: sessionB
  });
  assert.equal(unknownRecord.isError, true, 'unknown specification id must be rejected');

  const blankRequestId = await executeTool(ctx, assert, REQUEST_TOOL, {
    requestId: '   ',
    sessionToken: sessionA
  });
  assert.equal(blankRequestId.isError, true, 'blank requestId must be rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const sessionToken = 'integration-session-' + suffix;
  const requestId = 'integration-req-' + suffix;

  const responses = [
    { tool: REQUEST_TOOL, arguments: { requestId, sessionToken } },
    ...ALL_SPEC_IDS.map(specId => ({
      tool: RECORD_TOOL,
      arguments: {
        specId,
        specification: 'explicit synthetic specification for ' + specId + ' in integration ' + suffix,
        sessionToken
      }
    })),
    { tool: REQUEST_TOOL, arguments: { requestId, sessionToken } },
    'synthetic specifications complete; extraction gate verification finished'
  ];

  const result = await runTask({
    prompt: 'In this synthetic clinical-replication session, first attempt the gated data-extraction request, then explicitly record each required pre-extraction specification without inventing defaults, then retry the extraction request. Run suffix: ' + suffix,
    responses
  });

  assert.ok(result && typeof result === 'object', 'runTask must return a result object');
  assert.ok(Array.isArray(result.requests), 'runTask result must include a requests array');
  assert.ok(result.requests.length >= 2, 'expected multiple model requests for the gated workflow');
  assert.equal(result.requests.length, responses.length, 'each synthetic response must drive exactly one model request');
  assert.ok(Array.isArray(result.events), 'runTask result must include an events array');

  const requestCalls = result.events.filter(event => event.type === 'tool/call' && event.data?.name === REQUEST_TOOL);
  assert.equal(requestCalls.length, 2, 'expected exactly two extraction gate requests in the turn');
  const recordCalls = result.events.filter(event => event.type === 'tool/call' && event.data?.name === RECORD_TOOL);
  assert.equal(recordCalls.length, ALL_SPEC_IDS.length, 'expected exactly eight explicit specification record calls');

  const firstRequestMessage = messageForCall(result, assert, requestCalls[0]);
  const firstRequestText = toolMessageText(firstRequestMessage);
  for (const specId of ALL_SPEC_IDS) {
    assert.ok(firstRequestText.includes(specId), 'blocked integration request must name missing spec ' + specId + '; got: ' + firstRequestText);
  }
  if (firstRequestMessage.isError !== true) {
    assert.equal(firstRequestMessage.isError, false, 'business rejection must set isError=false');
    const firstPayload = unwrapContent(firstRequestMessage.content);
    assert.ok(firstPayload && typeof firstPayload === 'object', 'business rejection must carry a payload object');
    assert.notEqual(firstPayload.allowed, true, 'incomplete integration request must not be allowed');
    assert.notEqual(firstPayload.extractionStageEntered, true, 'blocked integration request must not enter extraction stage');
    assert.deepEqual([...(firstPayload.missingSpecs ?? [])], ALL_SPEC_IDS, 'blocked integration request must report all eight missing specs');
  }

  for (let index = 0; index < recordCalls.length; index++) {
    const recordMessage = messageForCall(result, assert, recordCalls[index]);
    assert.notEqual(recordMessage.isError, true, 'record call ' + ALL_SPEC_IDS[index] + ' must succeed');
    const recordPayload = unwrapContent(recordMessage.content);
    assert.ok(recordPayload && typeof recordPayload === 'object', 'record result must be a payload object');
    assert.equal(recordPayload.recorded, ALL_SPEC_IDS[index], 'record calls must follow the requested specification order');
    assert.equal(recordPayload.readyForExtraction, index === ALL_SPEC_IDS.length - 1, 'readiness must remain false until the final explicit specification is recorded');
  }

  const secondRequestMessage = messageForCall(result, assert, requestCalls[1]);
  assert.notEqual(secondRequestMessage.isError, true, 'second extraction request must not be blocked after all specs are recorded');
  const secondPayload = unwrapContent(secondRequestMessage.content);
  assert.ok(secondPayload && typeof secondPayload === 'object', 'allowed request must return a payload object');
  assert.equal(secondPayload.allowed, true);
  assert.equal(secondPayload.intercepted, false);
  assert.equal(secondPayload.extractionStageEntered, true);
  assert.equal(secondPayload.requestId, requestId);
  assert.deepEqual([...(secondPayload.missingSpecs ?? [])], []);
}
