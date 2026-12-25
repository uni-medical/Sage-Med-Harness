const reportToolName = 'recordScaleSeverityConflictFlag.reportAssessment';
const gateToolName = 'recordScaleSeverityConflictFlag.deliveryGate';
const conflictReason = 'record-scale-severity-conflict';
const furtherRoute = 'further-investigation';
const standardRoute = 'standard';

async function executeTool(ctx, assert, toolName, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'missing tool result for ' + toolName);
  return hit.result;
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
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const definitions = ctx.tools.definitions();
  assert.ok(definitions && typeof definitions.some === 'function', 'tool definitions must be an array');
  assert.ok(definitions.some((d) => d.name === reportToolName), 'missing tool definition: ' + reportToolName);
  assert.ok(definitions.some((d) => d.name === gateToolName), 'missing tool definition: ' + gateToolName);

  const suffix = globalThis.crypto.randomUUID();
  const conflictCaseId = 'rt-conflict-' + suffix;
  const plainCaseId = 'rt-plain-' + suffix;
  const unknownCaseId = 'rt-unknown-' + suffix;

  const unknownItem = await executeTool(ctx, assert, gateToolName, { caseId: unknownCaseId });
  assert.equal(unknownItem.isError, false, unknownItem.error?.message);
  assert.equal(unknownItem.value.allowed, true, 'unrecorded case must remain allowed');
  assert.equal(unknownItem.value.deliveryFlag, null, 'unrecorded case has no flag');
  assert.equal(unknownItem.value.nextRoute, standardRoute);
  assert.equal(unknownItem.value.known, false);

  const plainReportItem = await executeTool(ctx, assert, reportToolName, {
    caseId: plainCaseId,
    recordHighSeverity: true,
    selfScaleLowOrZero: true,
    observScaleLowOrZero: false
  });
  assert.equal(plainReportItem.isError, false, plainReportItem.error?.message);
  assert.equal(
    plainReportItem.value.conflict,
    false,
    'host judgments true,true,false do not satisfy the all-three conflict condition'
  );
  assert.equal(plainReportItem.value.allowed, true);
  assert.equal(plainReportItem.value.deliveryFlag, null);
  assert.equal(plainReportItem.value.nextRoute, standardRoute);

  const plainGateItem = await executeTool(ctx, assert, gateToolName, { caseId: plainCaseId });
  assert.equal(plainGateItem.isError, false, plainGateItem.error?.message);
  assert.equal(plainGateItem.value.allowed, true);
  assert.equal(plainGateItem.value.deliveryFlag, null);
  assert.equal(plainGateItem.value.nextRoute, standardRoute);
  assert.equal(plainGateItem.value.known, true);

  const otherCaseItem = await executeTool(ctx, assert, gateToolName, { caseId: conflictCaseId });
  assert.equal(otherCaseItem.isError, false, otherCaseItem.error?.message);
  assert.equal(otherCaseItem.value.allowed, true, 'a non-conflict case must not affect another caseId');
  assert.equal(otherCaseItem.value.deliveryFlag, null);
  assert.equal(otherCaseItem.value.known, false);

  const assembledBefore = await ctx.systemPrompt.assemble({});
  const promptBefore = JSON.stringify(assembledBefore);
  assert.ok(
    !promptBefore.includes(conflictCaseId),
    'conflict case must not be injected into the assembled prompt before it is reported'
  );

  const conflictItem = await executeTool(ctx, assert, reportToolName, {
    caseId: conflictCaseId,
    recordHighSeverity: true,
    selfScaleLowOrZero: true,
    observScaleLowOrZero: true
  });
  assert.equal(conflictItem.isError, false, conflictItem.error?.message);
  assert.equal(
    conflictItem.value.conflict,
    true,
    'host judgments true,true,true satisfy the all-three conflict condition'
  );
  assert.equal(conflictItem.value.allowed, false);
  assert.equal(conflictItem.value.reason, conflictReason);
  assert.equal(conflictItem.value.deliveryFlag?.type, 'human-review');
  assert.equal(conflictItem.value.deliveryFlag?.required, true);
  assert.equal(conflictItem.value.deliveryFlag?.reason, conflictReason);
  assert.ok(
    Array.isArray(conflictItem.value.deliveryAnnotations) &&
      conflictItem.value.deliveryAnnotations.some(
        (a) => a.type === 'human-review-required' && a.reason === conflictReason
      ),
    'conflict delivery must carry the human-review annotation'
  );
  assert.equal(conflictItem.value.nextRoute, furtherRoute);

  const conflictGateItem = await executeTool(ctx, assert, gateToolName, { caseId: conflictCaseId });
  assert.equal(conflictGateItem.isError, false, conflictGateItem.error?.message);
  assert.equal(conflictGateItem.value.known, true);
  assert.equal(conflictGateItem.value.allowed, false, 'the delivery gate must reject the conflict case');
  assert.equal(conflictGateItem.value.deliveryFlag?.type, 'human-review');
  assert.equal(conflictGateItem.value.deliveryFlag?.required, true);
  assert.equal(conflictGateItem.value.nextRoute, furtherRoute);

  const conflictGateAgain = await executeTool(ctx, assert, gateToolName, { caseId: conflictCaseId });
  assert.equal(conflictGateAgain.isError, false, conflictGateAgain.error?.message);
  assert.equal(conflictGateAgain.value.allowed, false);
  assert.equal(conflictGateAgain.value.nextRoute, furtherRoute);

  const plainGateAfterConflict = await executeTool(ctx, assert, gateToolName, { caseId: plainCaseId });
  assert.equal(plainGateAfterConflict.isError, false, plainGateAfterConflict.error?.message);
  assert.equal(plainGateAfterConflict.value.allowed, true);
  assert.equal(plainGateAfterConflict.value.deliveryFlag, null);
  assert.equal(plainGateAfterConflict.value.nextRoute, standardRoute);

  const assembledAfter = await ctx.systemPrompt.assemble({});
  const promptAfter = JSON.stringify(assembledAfter);
  assert.ok(promptAfter.includes(conflictCaseId), 'conflict case must appear in the assembled prompt after report');
  assert.ok(promptAfter.includes('human-review'), 'dynamic prompt must retain the human-review marker');
  assert.ok(promptAfter.includes(furtherRoute), 'dynamic prompt must retain the further-investigation route');
  assert.ok(promptAfter.includes('deliveryGate'), 'dynamic prompt must direct use of the delivery gate');

  const invalidReportItem = await executeTool(ctx, assert, reportToolName, {
    caseId: 'rt-invalid-' + suffix,
    recordHighSeverity: true,
    selfScaleLowOrZero: true
  });
  assert.equal(invalidReportItem.isError, true, 'missing observScaleLowOrZero must be rejected');

  const invalidGateItem = await executeTool(ctx, assert, gateToolName, { caseId: '' });
  assert.equal(invalidGateItem.isError, true, 'empty caseId must be rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const conflictCaseId = 'it-conflict-' + suffix;
  const plainCaseId = 'it-plain-' + suffix;

  const conflictResult = await runTask({
    prompt: 'Record the synthetic severity-conflict assessment for case ' + conflictCaseId + ', then check its delivery gate and finish.',
    responses: [
      {
        tool: reportToolName,
        arguments: {
          caseId: conflictCaseId,
          recordHighSeverity: true,
          selfScaleLowOrZero: true,
          observScaleLowOrZero: true
        }
      },
      {
        tool: gateToolName,
        arguments: { caseId: conflictCaseId }
      },
      'Synthetic conflict case reported and gated.'
    ]
  });
  assert.ok(conflictResult.requests.length >= 3, 'conflict turn must execute both tools and finish');

  const conflictCall = conflictResult.events.find(
    (e) => e.type === 'tool/call' && e.data.name === reportToolName
  );
  assert.ok(conflictCall?.data?.callId, 'missing report tool call event in conflict turn');
  const conflictMessage = conflictResult.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === conflictCall.data.callId
  )?.data?.message;
  assert.ok(conflictMessage, 'missing report tool result in conflict turn');
  assert.notEqual(conflictMessage.isError, true, 'report tool must not be an error in conflict turn');
  const conflictPayload = unwrap(conflictMessage.content);
  assert.equal(conflictPayload.conflict, true, 'all-three host judgments must flag a conflict in the real turn');
  assert.equal(conflictPayload.allowed, false);
  assert.equal(conflictPayload.deliveryFlag?.type, 'human-review');
  assert.equal(conflictPayload.deliveryFlag?.required, true);
  assert.equal(conflictPayload.nextRoute, furtherRoute);

  const conflictGateCall = conflictResult.events.find(
    (e) => e.type === 'tool/call' && e.data.name === gateToolName
  );
  assert.ok(conflictGateCall?.data?.callId, 'missing gate tool call event in conflict turn');
  const conflictGateMessage = conflictResult.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === conflictGateCall.data.callId
  )?.data?.message;
  assert.ok(conflictGateMessage, 'missing gate tool result in conflict turn');
  assert.notEqual(conflictGateMessage.isError, true, 'gate tool must not be an error in conflict turn');
  const conflictGatePayload = unwrap(conflictGateMessage.content);
  assert.equal(conflictGatePayload.allowed, false, 'session gate must reject after conflict report');
  assert.equal(conflictGatePayload.deliveryFlag?.type, 'human-review');
  assert.equal(conflictGatePayload.deliveryFlag?.required, true);
  assert.equal(conflictGatePayload.nextRoute, furtherRoute);

  const plainResult = await runTask({
    prompt: 'Record the synthetic non-conflict assessment for case ' + plainCaseId + ', then check its delivery gate and finish.',
    responses: [
      {
        tool: reportToolName,
        arguments: {
          caseId: plainCaseId,
          recordHighSeverity: true,
          selfScaleLowOrZero: false,
          observScaleLowOrZero: true
        }
      },
      {
        tool: gateToolName,
        arguments: { caseId: plainCaseId }
      },
      'Synthetic non-conflict case reported and gated.'
    ]
  });
  assert.ok(plainResult.requests.length >= 3, 'non-conflict turn must execute both tools and finish');

  const plainCall = plainResult.events.find(
    (e) => e.type === 'tool/call' && e.data.name === reportToolName
  );
  assert.ok(plainCall?.data?.callId, 'missing report tool call event in non-conflict turn');
  const plainMessage = plainResult.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === plainCall.data.callId
  )?.data?.message;
  assert.ok(plainMessage, 'missing report tool result in non-conflict turn');
  assert.notEqual(plainMessage.isError, true, 'report tool must not be an error in non-conflict turn');
  const plainPayload = unwrap(plainMessage.content);
  assert.equal(
    plainPayload.conflict,
    false,
    'host judgments true,false,true must not satisfy the all-three conflict condition'
  );
  assert.equal(plainPayload.allowed, true);
  assert.equal(plainPayload.deliveryFlag, null);
  assert.equal(plainPayload.nextRoute, standardRoute);

  const plainGateCall = plainResult.events.find(
    (e) => e.type === 'tool/call' && e.data.name === gateToolName
  );
  assert.ok(plainGateCall?.data?.callId, 'missing gate tool call event in non-conflict turn');
  const plainGateMessage = plainResult.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === plainGateCall.data.callId
  )?.data?.message;
  assert.ok(plainGateMessage, 'missing gate tool result in non-conflict turn');
  assert.notEqual(plainGateMessage.isError, true, 'gate tool must not be an error in non-conflict turn');
  const plainGatePayload = unwrap(plainGateMessage.content);
  assert.equal(plainGatePayload.allowed, true, 'gate must allow the non-conflict case');
  assert.equal(plainGatePayload.deliveryFlag, null);
  assert.equal(plainGatePayload.nextRoute, standardRoute);
}
