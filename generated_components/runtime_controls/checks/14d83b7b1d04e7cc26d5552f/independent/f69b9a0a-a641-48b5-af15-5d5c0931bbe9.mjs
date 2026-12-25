const VERIFY_TOOL = 'evalFeedbackGroundingVerify';
const STATE_TOOL = 'evalFeedbackGroundingState';
const CONFIRM_TOOL = 'evalFeedbackGroundingConfirm';

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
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
  if (raw && typeof raw === 'object' && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (error) {
      return raw;
    }
  }
  if (raw && typeof raw === 'object' && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

async function executePluginTool(ctx, assert, toolName, input, callId) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'missing result for ' + toolName);
  assert.ok(hit.result, 'missing result envelope for ' + toolName);
  assert.equal(
    hit.result.isError,
    false,
    hit.result.error && hit.result.error.message ? hit.result.error.message : 'tool call failed: ' + toolName
  );
  return hit.result.value;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const token = globalThis.crypto.randomUUID();
  const note = 'Release ' + token + ' passed after one retry. No fever documented for ' + token + '. Queue depth is 12.';

  const badQuoteField = 'release_' + token;
  const badAbsentField = 'fever_' + token;
  const alreadyUnknownField = 'unknown_' + token;

  const badResult = await executePluginTool(ctx, assert, VERIFY_TOOL, {
    note,
    candidates: [
      {
        field: badQuoteField,
        status: 'present',
        value: 'passed',
        unit: 'state',
        quote: 'passed after two retries',
        confidence: 0.99,
        decisionCritical: false
      },
      {
        field: badAbsentField,
        status: 'absent',
        value: false,
        unit: 'presence',
        quote: 'No fever documented for other-' + token,
        confidence: 0.98,
        decisionCritical: false
      },
      {
        field: alreadyUnknownField,
        status: 'unknown',
        value: 'x',
        unit: 'u',
        quote: 'missing',
        confidence: 0.4,
        decisionCritical: true
      }
    ]
  }, 'evalFeedbackRuntimeBad-' + token);

  assert.ok(badResult, 'grounding verify must return a result object');
  assert.equal(badResult.hasRejected, true);
  assert.equal(badResult.rejected.length, 2);
  assert.equal(badResult.unknown.length, 3);
  assert.equal(badResult.acceptedCount, 0);
  assert.equal(badResult.unknownCount, 3);

  const badPresent = badResult.fields.find(f => f.field === badQuoteField);
  assert.ok(badPresent, 'missing rejected present field');
  assert.equal(badPresent.status, 'unknown');
  assert.equal(badPresent.accepted, false);
  assert.equal(badPresent.rejected, true);
  assert.equal(badPresent.unknown, true);
  assert.equal(badPresent.value, null);
  assert.equal(badPresent.unit, null);
  assert.equal(badPresent.requiresConfirmation, false);
  assert.equal(badPresent.reason, 'quote_mismatch');

  const badAbsent = badResult.fields.find(f => f.field === badAbsentField);
  assert.ok(badAbsent, 'missing rejected absent field');
  assert.equal(badAbsent.status, 'unknown');
  assert.equal(badAbsent.accepted, false);
  assert.equal(badAbsent.rejected, true);
  assert.equal(badAbsent.unknown, true);
  assert.equal(badAbsent.value, null);
  assert.equal(badAbsent.unit, null);
  assert.equal(badAbsent.requiresConfirmation, false);
  assert.equal(badAbsent.reason, 'quote_mismatch');

  const alreadyUnknown = badResult.fields.find(f => f.field === alreadyUnknownField);
  assert.ok(alreadyUnknown, 'missing extractor unknown field');
  assert.equal(alreadyUnknown.status, 'unknown');
  assert.equal(alreadyUnknown.accepted, false);
  assert.equal(alreadyUnknown.rejected, false);
  assert.equal(alreadyUnknown.unknown, true);
  assert.equal(alreadyUnknown.value, null);
  assert.equal(alreadyUnknown.unit, null);
  assert.equal(alreadyUnknown.requiresConfirmation, false);
  assert.equal(alreadyUnknown.reason, 'extractor_unknown');

  const badState = await executePluginTool(ctx, assert, STATE_TOOL, {}, 'evalFeedbackRuntimeBadState-' + token);
  assert.ok(badState, 'grounding state must return an object');
  assert.equal(badState.hasRejected, true);
  assert.equal(badState.rejected.length, 2);
  assert.equal(badState.unknownCount, 3);
  const stateBadPresent = badState.fields.find(f => f.field === badQuoteField);
  assert.ok(stateBadPresent, 'missing rejected field in stored state');
  assert.equal(stateBadPresent.status, 'unknown');
  assert.equal(stateBadPresent.rejected, true);
  assert.equal(stateBadPresent.value, null);

  const goodField = 'queue_' + token;
  const secondLowField = 'queue_unknown_' + token;
  const boundaryField = 'release_boundary_' + token;
  const absentValidField = 'fever_ok_' + token;

  const validResult = await executePluginTool(ctx, assert, VERIFY_TOOL, {
    note,
    candidates: [
      {
        field: goodField,
        status: 'present',
        value: 12,
        unit: 'tasks',
        quote: 'Queue depth is 12',
        confidence: 0.89,
        decisionCritical: true
      },
      {
        field: secondLowField,
        status: 'present',
        value: 7,
        unit: 'tasks',
        quote: 'Release ' + token + ' passed',
        confidence: 0.2,
        decisionCritical: true
      },
      {
        field: boundaryField,
        status: 'present',
        value: 'passed',
        unit: 'state',
        quote: 'Release ' + token + ' passed after one retry.',
        confidence: 0.9,
        decisionCritical: true
      },
      {
        field: absentValidField,
        status: 'absent',
        value: false,
        unit: 'presence',
        quote: 'No fever documented for ' + token,
        confidence: 0.95,
        decisionCritical: true
      }
    ]
  }, 'evalFeedbackRuntimeValid-' + token);

  assert.ok(validResult, 'grounding verify must return a result object for valid claims');
  assert.equal(validResult.hasRejected, false);
  assert.equal(validResult.rejected.length, 0);
  assert.equal(validResult.unknownCount, 0);
  assert.equal(validResult.acceptedCount, 4);
  assert.equal(validResult.confirmationRequests.length, 2);

  const goodEntry = validResult.fields.find(f => f.field === goodField);
  assert.ok(goodEntry, 'missing low-confidence decision-critical field');
  assert.equal(goodEntry.status, 'present');
  assert.equal(goodEntry.accepted, true);
  assert.equal(goodEntry.rejected, false);
  assert.equal(goodEntry.unknown, false);
  assert.equal(goodEntry.value, 12);
  assert.equal(goodEntry.unit, 'tasks');
  assert.equal(goodEntry.requiresConfirmation, true);

  const secondLowEntry = validResult.fields.find(f => f.field === secondLowField);
  assert.ok(secondLowEntry, 'missing second low-confidence field');
  assert.equal(secondLowEntry.status, 'present');
  assert.equal(secondLowEntry.accepted, true);
  assert.equal(secondLowEntry.value, 7);
  assert.equal(secondLowEntry.requiresConfirmation, true);

  const boundaryEntry = validResult.fields.find(f => f.field === boundaryField);
  assert.ok(boundaryEntry, 'missing boundary-confidence field');
  assert.equal(boundaryEntry.status, 'present');
  assert.equal(boundaryEntry.accepted, true);
  assert.equal(boundaryEntry.value, 'passed');
  assert.equal(boundaryEntry.unit, 'state');
  assert.equal(boundaryEntry.requiresConfirmation, false);

  const absentEntry = validResult.fields.find(f => f.field === absentValidField);
  assert.ok(absentEntry, 'missing valid absent field');
  assert.equal(absentEntry.status, 'absent');
  assert.equal(absentEntry.accepted, true);
  assert.equal(absentEntry.rejected, false);
  assert.equal(absentEntry.value, false);
  assert.equal(absentEntry.requiresConfirmation, false);

  const goodRequest = validResult.confirmationRequests.find(r => r.field === goodField);
  assert.ok(goodRequest, 'missing confirmation request for low-confidence field');
  assert.equal(goodRequest.threshold, 0.9);
  assert.equal(goodRequest.reason, 'decision_critical_low_confidence');

  const confirmedResult = await executePluginTool(ctx, assert, CONFIRM_TOOL, {
    answers: [
      { field: goodField, status: 'present', value: 14, unit: 'tasks' },
      { field: secondLowField, status: 'unknown' }
    ]
  }, 'evalFeedbackRuntimeConfirm-' + token);

  assert.ok(confirmedResult, 'grounding confirm must return an object');
  assert.equal(confirmedResult.confirmationRequests.length, 0);
  assert.equal(confirmedResult.acceptedCount, 3);
  assert.equal(confirmedResult.unknownCount, 1);
  assert.equal(confirmedResult.unknown[0], secondLowField);

  const confirmedGood = confirmedResult.fields.find(f => f.field === goodField);
  assert.ok(confirmedGood, 'missing confirmed good field');
  assert.equal(confirmedGood.status, 'present');
  assert.equal(confirmedGood.accepted, true);
  assert.equal(confirmedGood.requiresConfirmation, false);
  assert.equal(confirmedGood.confirmed, true);
  assert.equal(confirmedGood.value, 14);
  assert.equal(confirmedGood.unit, 'tasks');

  const confirmedUnknown = confirmedResult.fields.find(f => f.field === secondLowField);
  assert.ok(confirmedUnknown, 'missing confirmed-as-unknown field');
  assert.equal(confirmedUnknown.status, 'unknown');
  assert.equal(confirmedUnknown.accepted, false);
  assert.equal(confirmedUnknown.rejected, false);
  assert.equal(confirmedUnknown.unknown, true);
  assert.equal(confirmedUnknown.requiresConfirmation, false);
  assert.equal(confirmedUnknown.confirmed, true);
  assert.equal(confirmedUnknown.value, null);
  assert.equal(confirmedUnknown.unit, null);
  assert.equal(confirmedUnknown.reason, 'confirmation_unknown');

  const finalState = await executePluginTool(ctx, assert, STATE_TOOL, {}, 'evalFeedbackRuntimeFinalState-' + token);
  assert.ok(finalState, 'final grounding state must return an object');
  assert.equal(finalState.confirmationRequests.length, 0);
  assert.equal(finalState.unknownCount, 1);
  const finalGood = finalState.fields.find(f => f.field === goodField);
  assert.ok(finalGood, 'missing confirmed good field in stored state');
  assert.equal(finalGood.value, 14);
  assert.equal(finalGood.confirmed, true);
  const finalUnknown = finalState.fields.find(f => f.field === secondLowField);
  assert.ok(finalUnknown, 'missing confirmed unknown field in stored state');
  assert.equal(finalUnknown.status, 'unknown');
  assert.equal(finalUnknown.unknown, true);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the host');

  const token = globalThis.crypto.randomUUID();
  const note = 'Release ' + token + ' passed after one retry. Queue depth is 12.';
  const rejectedField = 'bad_' + token;
  const lowField = 'low_' + token;

  const result = await runTask({
    prompt: 'Verify extracted candidate facts against the source note and report completion.',
    responses: [
      {
        tool: VERIFY_TOOL,
        arguments: {
          note,
          candidates: [
            {
              field: rejectedField,
              status: 'present',
              value: 99,
              unit: 'tasks',
              quote: 'passed after two retries',
              confidence: 0.99,
              decisionCritical: true
            },
            {
              field: lowField,
              status: 'present',
              value: 12,
              unit: 'tasks',
              quote: 'Queue depth is 12',
              confidence: 0.89,
              decisionCritical: true
            }
          ]
        }
      },
      'Verification completed.'
    ]
  });

  assert.ok(result, 'runTask must return a result');
  assert.ok(Array.isArray(result.requests), 'runTask result.requests must be an array');
  assert.ok(result.requests.length >= 2, 'expected at least two requests in the task run');
  assert.ok(Array.isArray(result.events), 'runTask result.events must be an array');

  const call = result.events.find(e => e.type === 'tool/call' && e.data && e.data.name === VERIFY_TOOL);
  assert.ok(call && call.data && typeof call.data.callId === 'string' && call.data.callId.length > 0, 'missing tool/call event for ' + VERIFY_TOOL);

  const resultEvent = result.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId);
  assert.ok(resultEvent && resultEvent.data && resultEvent.data.message, 'missing tool/result event for callId ' + call.data.callId);

  const message = resultEvent.data.message;
  assert.notEqual(message.isError, true, 'tool call returned an error envelope');
  const payload = decodeToolPayload(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload must be an object');

  assert.equal(payload.hasRejected, true);
  assert.equal(payload.unknownCount, 1);
  assert.equal(payload.acceptedCount, 1);
  assert.equal(payload.unknown.length, 1);
  assert.equal(payload.unknown[0], rejectedField);
  assert.equal(payload.confirmationRequests.length, 1);
  assert.equal(payload.confirmationRequests[0].field, lowField);
  assert.equal(payload.confirmationRequests[0].threshold, 0.9);
  assert.equal(payload.confirmationRequests[0].reason, 'decision_critical_low_confidence');

  const rejectedEntry = payload.fields.find(f => f.field === rejectedField);
  assert.ok(rejectedEntry, 'missing rejected entry in integration payload');
  assert.equal(rejectedEntry.status, 'unknown');
  assert.equal(rejectedEntry.accepted, false);
  assert.equal(rejectedEntry.rejected, true);
  assert.equal(rejectedEntry.unknown, true);
  assert.equal(rejectedEntry.value, null);
  assert.equal(rejectedEntry.unit, null);
  assert.equal(rejectedEntry.requiresConfirmation, false);
  assert.equal(rejectedEntry.reason, 'quote_mismatch');

  const lowEntry = payload.fields.find(f => f.field === lowField);
  assert.ok(lowEntry, 'missing low-confidence entry in integration payload');
  assert.equal(lowEntry.status, 'present');
  assert.equal(lowEntry.accepted, true);
  assert.equal(lowEntry.rejected, false);
  assert.equal(lowEntry.unknown, false);
  assert.equal(lowEntry.value, 12);
  assert.equal(lowEntry.unit, 'tasks');
  assert.equal(lowEntry.requiresConfirmation, true);
}
