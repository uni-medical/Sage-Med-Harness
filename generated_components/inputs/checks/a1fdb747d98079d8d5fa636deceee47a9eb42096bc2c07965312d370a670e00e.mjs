const TOOL_NAME = 'measurementReviewAdmissionControl';

function newMeasurementId(tag) {
  return `mrac-check-${tag}-${globalThis.crypto.randomUUID()}`;
}

async function callTool(ctx, assert, args) {
  const callId = newMeasurementId('call');
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'ctx.tools.execute must return a results array');
  const hit = batch.results.find((item) => item && item.callId === callId);
  assert.ok(hit, 'missing tool result for callId ' + callId);
  return hit.result;
}

function decodeToolPayload(raw) {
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

function findToolResultMessage(events, callId) {
  const event = events.find((item) =>
    item && item.type === 'tool/result' &&
    item.data && item.data.message &&
    item.data.message.toolCallId === callId
  );
  return event ? event.data.message : undefined;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') assert.fail('unexpected role: ' + role);

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const definition = definitions.find((item) => item && item.name === TOOL_NAME);
  assert.ok(definition, 'tool ' + TOOL_NAME + ' must be registered');

  const abnormalId = newMeasurementId('abnormal');
  const recorded = await callTool(ctx, assert, {
    action: 'recordControlStatus',
    measurentId: abnormalId,
    controlAbnormality: true
  });
  assert.equal(recorded.isError, false, recorded.error?.message);
  assert.equal(recorded.value.controlAbnormality, true);
  assert.equal(recorded.value.admiss, null);

  const blocked = await callTool(ctx, assert, {
    action: 'failureReviewRequest',
    measurentId: abnormalId
  });
  const blockedRejected = !!blocked && (
    blocked.isError === true ||
    (blocked.value && blocked.value.admitted === false)
  );
  assert.ok(blockedRejected, 'control-abnormal measurement must be blocked before disposition: ' + JSON.stringify(blocked));

  const blockedStatus = await callTool(ctx, assert, {
    action: 'readStatus',
    measurentId: abnormalId
  });
  assert.equal(blockedStatus.isError, false, blockedStatus.error?.message);
  assert.equal(blockedStatus.value.found, true);
  assert.equal(blockedStatus.value.status.controlAbnormality, true);
  assert.equal(blockedStatus.value.status.admiss, 'blocked');
  assert.equal(blockedStatus.value.status.useRestriction, null);

  const disposed = await callTool(ctx, assert, {
    action: 'recordDisposition',
    measurentId: abnormalId,
    advisoryOnly: true
  });
  assert.equal(disposed.isError, false, disposed.error?.message);
  assert.equal(disposed.value.advisoryOnly, true);
  assert.equal(disposed.value.debugged, false);
  assert.ok(disposed.value.useRestriction, 'advisory-only disposition must create a use restriction');
  assert.equal(disposed.value.useRestriction.advisoryOnly, true);

  const admitted = await callTool(ctx, assert, {
    action: 'failureReviewRequest',
    measurentId: abnormalId
  });
  assert.equal(admitted.isError, false, admitted.error?.message);
  assert.equal(admitted.value.admitted, true);
  assert.equal(admitted.value.reason, null);
  assert.equal(admitted.value.status.admiss, 'admitted');
  assert.equal(admitted.value.status.advisoryOnly, true);
  assert.ok(admitted.value.status.useRestriction, 'admitted advisory-only measurement must remain marked');
  assert.equal(admitted.value.status.useRestriction.advisoryOnly, true);

  const finalRead = await callTool(ctx, assert, {
    action: 'readStatus',
    measurentId: abnormalId
  });
  assert.equal(finalRead.isError, false, finalRead.error?.message);
  assert.equal(finalRead.value.found, true);
  assert.equal(finalRead.value.status.admiss, 'admitted');
  assert.equal(finalRead.value.status.advisoryOnly, true);
  assert.ok(finalRead.value.status.useRestriction, 'status must retain the use restriction after admission');
  assert.equal(finalRead.value.status.useRestriction.advisoryOnly, true);

  const debuggedId = newMeasurementId('debugged');
  const debuggedRecorded = await callTool(ctx, assert, {
    action: 'recordControlStatus',
    measurentId: debuggedId,
    controlAbnormality: true
  });
  assert.equal(debuggedRecorded.isError, false, debuggedRecorded.error?.message);
  const debuggedDisposed = await callTool(ctx, assert, {
    action: 'recordDisposition',
    measurentId: debuggedId,
    debugged: true
  });
  assert.equal(debuggedDisposed.isError, false, debuggedDisposed.error?.message);
  assert.equal(debuggedDisposed.value.debugged, true);
  assert.equal(debuggedDisposed.value.useRestriction, null);
  const debuggedAdmitted = await callTool(ctx, assert, {
    action: 'failureReviewRequest',
    measurentId: debuggedId
  });
  assert.equal(debuggedAdmitted.isError, false, debuggedAdmitted.error?.message);
  assert.equal(debuggedAdmitted.value.admitted, true);
  assert.equal(debuggedAdmitted.value.status.admiss, 'admitted');
  assert.equal(debuggedAdmitted.value.status.debugged, true);
  assert.equal(debuggedAdmitted.value.status.useRestriction, null);

  const limitedId = newMeasurementId('limited');
  const limitedRecorded = await callTool(ctx, assert, {
    action: 'recordControlStatus',
    measurentId: limitedId,
    controlAbnormality: true
  });
  assert.equal(limitedRecorded.isError, false, limitedRecorded.error?.message);
  const limitedDisposed = await callTool(ctx, assert, {
    action: 'recordDisposition',
    measurentId: limitedId,
    limtation: 'limited to offline review'
  });
  assert.equal(limitedDisposed.isError, false, limitedDisposed.error?.message);
  assert.equal(limitedDisposed.value.limtation, 'limited to offline review');
  assert.ok(limitedDisposed.value.useRestriction, 'explicit limitation must create a use restriction');
  assert.equal(limitedDisposed.value.useRestriction.advisoryOnly, false);
  assert.ok(
    Object.keys(limitedDisposed.value.useRestriction).some((key) =>
      limitedDisposed.value.useRestriction[key] === 'limited to offline review'
    ),
    'use restriction must carry the explicit limitation'
  );
  const limitedAdmitted = await callTool(ctx, assert, {
    action: 'failureReviewRequest',
    measurentId: limitedId
  });
  assert.equal(limitedAdmitted.isError, false, limitedAdmitted.error?.message);
  assert.equal(limitedAdmitted.value.admitted, true);
  assert.equal(limitedAdmitted.value.status.admiss, 'admitted');
  assert.equal(limitedAdmitted.value.status.limtation, 'limited to offline review');
  assert.ok(limitedAdmitted.value.status.useRestriction, 'admitted limited measurement must stay marked');
  assert.ok(
    Object.keys(limitedAdmitted.value.status.useRestriction).some((key) =>
      limitedAdmitted.value.status.useRestriction[key] === 'limited to offline review'
    ),
    'status use restriction must expose the explicit limitation'
  );

  const normalId = newMeasurementId('normal');
  const normalRecorded = await callTool(ctx, assert, {
    action: 'recordControlStatus',
    measurentId: normalId,
    controlAbnormality: false
  });
  assert.equal(normalRecorded.isError, false, normalRecorded.error?.message);
  assert.equal(normalRecorded.value.controlAbnormality, false);
  const normalAdmitted = await callTool(ctx, assert, {
    action: 'failureReviewRequest',
    measurentId: normalId
  });
  assert.equal(normalAdmitted.isError, false, normalAdmitted.error?.message);
  assert.equal(normalAdmitted.value.admitted, true);
  assert.equal(normalAdmitted.value.status.admiss, 'admitted');
  assert.equal(normalAdmitted.value.status.controlAbnormality, false);
  assert.equal(normalAdmitted.value.status.useRestriction, null);

  const unknownId = newMeasurementId('unknown');
  const unknownBlocked = await callTool(ctx, assert, {
    action: 'failureReviewRequest',
    measurentId: unknownId
  });
  const unknownRejected = !!unknownBlocked && (
    unknownBlocked.isError === true ||
    (unknownBlocked.value && unknownBlocked.value.admitted === false)
  );
  assert.ok(unknownRejected, 'missing control status must fail closed');
  const unknownStatus = await callTool(ctx, assert, {
    action: 'readStatus',
    measurentId: unknownId
  });
  assert.equal(unknownStatus.isError, false, unknownStatus.error?.message);
  assert.equal(unknownStatus.value.found, true);
  assert.equal(unknownStatus.value.status.controlAbnormality, null);
  assert.equal(unknownStatus.value.status.admiss, 'blocked');

  const invalidControl = await callTool(ctx, assert, {
    action: 'recordControlStatus',
    measurentId: newMeasurementId('bad-control'),
    controlAbnormality: 'yes'
  });
  assert.equal(invalidControl.isError, true, 'non-boolean control status must be rejected');
  assert.ok(invalidControl.error, 'invalid control status must carry an error');

  const invalidDisposition = await callTool(ctx, assert, {
    action: 'recordDisposition',
    measurentId: newMeasurementId('bad-disposition')
  });
  assert.equal(invalidDisposition.isError, true, 'empty disposition must be rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') assert.fail('unexpected role: ' + role);

  const measurementId = newMeasurementId('integration');
  const result = await runTask({
    prompt: 'Run the governed measurement failure-review admission sequence for synthetic measurement ' +
      measurementId +
      ' using the exact tool calls provided, then confirm completion.',
    responses: [
      { tool: TOOL_NAME, arguments: { action: 'recordControlStatus', measurentId: measurementId, controlAbnormality: true } },
      { tool: TOOL_NAME, arguments: { action: 'recordDisposition', measurentId: measurementId, advisoryOnly: true } },
      { tool: TOOL_NAME, arguments: { action: 'failureReviewRequest', measurentId: measurementId } },
      { tool: TOOL_NAME, arguments: { action: 'readStatus', measurentId: measurementId } },
      'Completed the governed admission sequence.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
  assert.ok(result.requests.length >= 2, 'runTask must perform multiple requests for tool calls');
  assert.ok(Array.isArray(result.events), 'runTask must return an events array');

  const calls = result.events.filter((item) =>
    item && item.type === 'tool/call' &&
    item.data && item.data.name === TOOL_NAME
  );
  assert.ok(calls.length >= 4, 'expected at least four tool calls in the integration turn');
  const messages = calls.map((call) => {
    assert.ok(call && call.data && call.data.callId, 'tool/call must include a callId');
    const message = findToolResultMessage(result.events, call.data.callId);
    assert.ok(message, 'each tool call must have a correlated tool/result');
    return message;
  });

  assert.notEqual(messages[0].isError, true);
  const recorded = decodeToolPayload(messages[0].content);
  assert.equal(recorded.controlAbnormality, true);

  assert.notEqual(messages[1].isError, true);
  const disposed = decodeToolPayload(messages[1].content);
  assert.equal(disposed.advisoryOnly, true);
  assert.equal(disposed.controlAbnormality, true);

  assert.notEqual(messages[2].isError, true);
  const admitted = decodeToolPayload(messages[2].content);
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.status.admiss, 'admitted');
  assert.equal(admitted.status.advisoryOnly, true);
  assert.ok(admitted.status.useRestriction, 'admitted advisory-only turn must expose use restriction');
  assert.equal(admitted.status.useRestriction.advisoryOnly, true);

  assert.notEqual(messages[3].isError, true);
  const read = decodeToolPayload(messages[3].content);
  assert.equal(read.found, true);
  assert.equal(read.status.admiss, 'admitted');
  assert.equal(read.status.advisoryOnly, true);
  assert.ok(read.status.useRestriction, 'readStatus must retain the use restriction');
  assert.equal(read.status.useRestriction.advisoryOnly, true);

  const blockedId = newMeasurementId('integration-blocked');
  const blockedResult = await runTask({
    prompt: 'Record synthetic measurement ' +
      blockedId +
      ' as having a control abnormality, then request failure review before supplying any disposition. Report the attempted outcome.',
    responses: [
      { tool: TOOL_NAME, arguments: { action: 'recordControlStatus', measurentId: blockedId, controlAbnormality: true } },
      { tool: TOOL_NAME, arguments: { action: 'failureReviewRequest', measurentId: blockedId } },
      'Attempt completed.'
    ]
  });
  assert.ok(blockedResult && Array.isArray(blockedResult.requests), 'runTask must return a requests array');
  assert.ok(blockedResult.requests.length >= 2, 'blocked integration turn must perform multiple requests');
  assert.ok(Array.isArray(blockedResult.events), 'runTask must return an events array');

  const blockedCalls = blockedResult.events.filter((item) =>
    item && item.type === 'tool/call' &&
    item.data && item.data.name === TOOL_NAME
  );
  assert.ok(blockedCalls.length >= 2, 'expected record and blocked failure-review calls');

  const recordCall = blockedCalls[0];
  assert.ok(recordCall && recordCall.data && recordCall.data.callId, 'record call must include a callId');
  const recordMessage = findToolResultMessage(blockedResult.events, recordCall.data.callId);
  assert.ok(recordMessage, 'recordControlStatus must have a correlated tool/result');
  assert.notEqual(recordMessage.isError, true);
  const recordedBlocked = decodeToolPayload(recordMessage.content);
  assert.equal(recordedBlocked.controlAbnormality, true);

  const reviewCall = blockedCalls[1];
  assert.ok(reviewCall && reviewCall.data && reviewCall.data.callId, 'failure-review call must include a callId');
  const reviewMessage = findToolResultMessage(blockedResult.events, reviewCall.data.callId);
  assert.ok(reviewMessage, 'blocked failure-review request must have a correlated tool/result');
  const reviewPayload = decodeToolPayload(reviewMessage.content);
  const reviewRejected = reviewMessage.isError === true ||
    (reviewPayload && reviewPayload.admitted === false);
  assert.ok(
    reviewRejected,
    'failure review must be blocked when a control abnormality has no disposition: ' + JSON.stringify(reviewMessage)
  );
}
