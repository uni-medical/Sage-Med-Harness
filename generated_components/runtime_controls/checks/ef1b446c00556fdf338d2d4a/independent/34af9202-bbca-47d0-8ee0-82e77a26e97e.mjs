export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'tool-loop-retry-budget-control';
  const suffix = globalThis.crypto.randomUUID();

  async function executeRaw(args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch missing results');
    const hit = batch.results.find((entry) => entry && entry.callId === callId);
    assert.ok(hit, 'tool result missing for call ' + callId);
    assert.ok(hit.result, 'tool result item missing');
    return hit.result;
  }

  async function executeValue(args) {
    const item = await executeRaw(args);
    assert.equal(item.isError, false);
    assert.ok(item.value && typeof item.value === 'object', 'tool value must be an object');
    return item.value;
  }

  const mainSid = 'tlrbc-rt-' + suffix + '-main';
  const status0 = await executeValue({ action: 'status', sessionId: mainSid });
  assert.equal(status0.ok, true);
  assert.equal(status0.active, true);
  assert.equal(status0.usedRounds, 0);
  assert.ok(Number.isInteger(status0.tmax) && status0.tmax > 0, 'tmax must be a positive integer');
  assert.ok(Array.isArray(status0.validEvidence) && status0.validEvidence.length === 0, 'initial evidence must be empty');
  const tmax = status0.tmax;

  const before0 = await executeValue({ action: 'before-call', sessionId: mainSid });
  assert.equal(before0.ok, true);
  assert.equal(before0.allow, true);
  assert.equal(before0.action, 'continue');
  assert.equal(before0.state.usedRounds, 0);

  const parseSid = 'tlrbc-rt-' + suffix + '-parse';
  const parseFailId = 'parse-fail-' + globalThis.crypto.randomUUID();
  const parseSentinel = 'PARSE-FAILURE-SENTINEL-' + suffix;
  const parseRecorded = await executeValue({
    action: 'record-result',
    sessionId: parseSid,
    failureKind: 'parse',
    result: parseSentinel,
    call: { id: parseFailId, name: toolName, arguments: { action: 'status', sessionId: parseSid } }
  });
  assert.equal(parseRecorded.ok, true);
  if (tmax >= 2) {
    assert.equal(parseRecorded.retried, 1);
    assert.equal(parseRecorded.state.usedRounds, 2);
    assert.equal(parseRecorded.state.validEvidence.length, 1);
    assert.equal(parseRecorded.state.validEvidence.some((entry) => entry.result === parseSentinel), false);
    assert.equal(parseRecorded.state.validEvidence.some((entry) => entry.callId === parseFailId), false);
    assert.equal(parseRecorded.state.validEvidence[0].tool, toolName);
    const retryEvidence = parseRecorded.state.validEvidence[0];
    assert.ok(retryEvidence.result && typeof retryEvidence.result === 'object', 'retry result not observed');
    assert.equal(retryEvidence.result.ok, true);
    assert.equal(retryEvidence.result.active, true);
    assert.equal(retryEvidence.result.usedRounds, 1);
    assert.equal(retryEvidence.result.tmax, tmax);
    assert.equal(retryEvidence.result.validEvidence.length, 0);
    assert.equal(parseRecorded.state.active, tmax > 2);
    assert.equal(parseRecorded.action, tmax > 2 ? 'continue' : 'stop_exploration');
  } else {
    assert.equal(parseRecorded.retried, 0);
    assert.equal(parseRecorded.state.usedRounds, 1);
    assert.equal(parseRecorded.state.validEvidence.length, 0);
    assert.equal(parseRecorded.state.active, false);
    assert.equal(parseRecorded.action, 'stop_exploration');
  }

  const formatSid = 'tlrbc-rt-' + suffix + '-format';
  const formatFailId = 'format-fail-' + globalThis.crypto.randomUUID();
  const formatSentinel = 'FORMAT-FAILURE-SENTINEL-' + suffix;
  const formatRecorded = await executeValue({
    action: 'record-result',
    sessionId: formatSid,
    failureKind: 'format',
    result: formatSentinel,
    call: { id: formatFailId, name: toolName, arguments: { action: 'status', sessionId: formatSid } }
  });
  assert.equal(formatRecorded.ok, true);
  if (tmax >= 2) {
    assert.equal(formatRecorded.retried, 1);
    assert.equal(formatRecorded.state.usedRounds, 2);
    assert.equal(formatRecorded.state.validEvidence.length, 1);
    assert.equal(formatRecorded.state.validEvidence.some((entry) => entry.result === formatSentinel), false);
    assert.equal(formatRecorded.state.validEvidence.some((entry) => entry.callId === formatFailId), false);
    assert.equal(formatRecorded.state.validEvidence[0].tool, toolName);
    const formatRetryEvidence = formatRecorded.state.validEvidence[0];
    assert.ok(formatRetryEvidence.result && typeof formatRetryEvidence.result === 'object', 'format retry result not observed');
    assert.equal(formatRetryEvidence.result.ok, true);
    assert.equal(formatRetryEvidence.result.active, true);
    assert.equal(formatRetryEvidence.result.usedRounds, 1);
    assert.equal(formatRetryEvidence.result.tmax, tmax);
    assert.equal(formatRetryEvidence.result.validEvidence.length, 0);
    assert.equal(formatRecorded.state.active, tmax > 2);
    assert.equal(formatRecorded.action, tmax > 2 ? 'continue' : 'stop_exploration');
  } else {
    assert.equal(formatRecorded.retried, 0);
    assert.equal(formatRecorded.state.usedRounds, 1);
    assert.equal(formatRecorded.state.validEvidence.length, 0);
    assert.equal(formatRecorded.state.active, false);
    assert.equal(formatRecorded.action, 'stop_exploration');
  }

  const otherSid = 'tlrbc-rt-' + suffix + '-other';
  const otherSentinel = 'TOOL-ERROR-SENTINEL-' + suffix;
  const otherRecorded = await executeValue({
    action: 'record-result',
    sessionId: otherSid,
    failureKind: 'other',
    result: otherSentinel,
    call: { id: 'other-fail-' + globalThis.crypto.randomUUID(), name: toolName, arguments: { action: 'status', sessionId: otherSid } }
  });
  assert.equal(otherRecorded.ok, true);
  assert.equal(otherRecorded.retried, 0);
  assert.equal(otherRecorded.state.usedRounds, 1);
  assert.equal(otherRecorded.state.validEvidence.length, 0);
  assert.equal(otherRecorded.state.validEvidence.some((entry) => entry.result === otherSentinel), false);
  assert.equal(otherRecorded.state.active, tmax > 1);
  assert.equal(otherRecorded.action, tmax > 1 ? 'continue' : 'stop_exploration');

  const capSid = 'tlrbc-rt-' + suffix + '-cap';
  let capRecorded = null;
  for (let index = 0; index < tmax; index += 1) {
    capRecorded = await executeValue({
      action: 'record-result',
      sessionId: capSid,
      failureKind: 'none',
      result: { marker: 'cap-' + suffix, index },
      call: { id: 'cap-' + index + '-' + globalThis.crypto.randomUUID(), name: toolName, arguments: { action: 'status', sessionId: capSid } }
    });
    assert.equal(capRecorded.ok, true);
    assert.equal(capRecorded.retried, 0);
    assert.equal(capRecorded.state.usedRounds, index + 1);
  }
  assert.equal(capRecorded.state.usedRounds, tmax);
  assert.equal(capRecorded.state.active, false);
  assert.equal(capRecorded.action, 'stop_exploration');
  assert.equal(capRecorded.state.validEvidence.length, tmax);
  const capGate = await executeValue({ action: 'before-call', sessionId: capSid });
  assert.equal(capGate.ok, true);
  assert.equal(capGate.allow, false);
  assert.equal(capGate.action, 'stop_exploration');

  const capFailSid = 'tlrbc-rt-' + suffix + '-capfail';
  for (let index = 0; index < tmax - 1; index += 1) {
    const filled = await executeValue({
      action: 'record-result',
      sessionId: capFailSid,
      failureKind: 'none',
      result: { marker: 'capfill-' + suffix, index },
      call: { id: 'capfill-' + index + '-' + globalThis.crypto.randomUUID(), name: toolName, arguments: { action: 'status', sessionId: capFailSid } }
    });
    assert.equal(filled.ok, true);
  }
  const capFailSentinel = 'CAP-FORMAT-FAILURE-' + suffix;
  const capFail = await executeValue({
    action: 'record-result',
    sessionId: capFailSid,
    failureKind: 'format',
    result: capFailSentinel,
    call: { id: 'capfail-' + globalThis.crypto.randomUUID(), name: toolName, arguments: { action: 'status', sessionId: capFailSid } }
  });
  assert.equal(capFail.ok, true);
  assert.equal(capFail.retried, 0);
  assert.equal(capFail.state.usedRounds, tmax);
  assert.equal(capFail.state.active, false);
  assert.equal(capFail.action, 'stop_exploration');
  assert.equal(capFail.state.validEvidence.some((entry) => entry.result === capFailSentinel), false);
  const capFailGate = await executeValue({ action: 'before-call', sessionId: capFailSid });
  assert.equal(capFailGate.ok, true);
  assert.equal(capFailGate.allow, false);
  assert.equal(capFailGate.action, 'stop_exploration');

  const invalidSid = 'tlrbc-rt-' + suffix + '-invalid';
  const invalidStatusBefore = await executeValue({ action: 'status', sessionId: invalidSid });
  assert.equal(invalidStatusBefore.usedRounds, 0);
  const invalidActionItem = await executeRaw({ action: 'not-a-valid-action', sessionId: invalidSid });
  assert.equal(invalidActionItem.isError, true);
  const invalidStatusAfter = await executeValue({ action: 'status', sessionId: invalidSid });
  assert.equal(invalidStatusAfter.usedRounds, 0);
  assert.equal(invalidStatusAfter.active, true);

  const invalidKindItem = await executeRaw({
    action: 'record-result',
    sessionId: invalidSid,
    failureKind: 'hallucinating',
    result: 'x',
    call: { id: 'invalid-kind-' + globalThis.crypto.randomUUID(), name: toolName, arguments: { action: 'status', sessionId: invalidSid } }
  });
  assert.equal(invalidKindItem.isError, true);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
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
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try {
        return JSON.parse(raw.content[0].text);
      } catch (error) {
        return raw;
      }
    }
    return raw;
  }

  const toolName = 'tool-loop-retry-budget-control';
  const suffix = globalThis.crypto.randomUUID();
  const sessionId = 'tlrbc-int-' + suffix;
  const sentinel = 'INTEGRATION-OUTCOME-SENTINEL-' + suffix;
  const result = await runTask({
    prompt: 'Exercise the tool-loop retry budget controller with one synthetic tool failure.',
    responses: [
      {
        tool: toolName,
        arguments: {
          action: 'record-result',
          sessionId,
          failureKind: 'other',
          result: sentinel,
          call: {
            id: 'tlrbc-int-call-' + globalThis.crypto.randomUUID(),
            name: toolName,
            arguments: { action: 'status', sessionId }
          }
        }
      },
      'Completed.'
    ]
  });
  assert.ok(result && typeof result === 'object', 'runTask result missing');
  assert.ok(Array.isArray(result.requests), 'runTask requests missing');
  assert.ok(result.requests.length >= 2, 'expected tool call and final response');
  assert.ok(Array.isArray(result.events), 'runTask events missing');

  const call = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === toolName);
  assert.ok(call && call.data && typeof call.data.callId === 'string' && call.data.callId.length > 0, 'tool/call event for controller not found');
  const resultEvent = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
  assert.ok(resultEvent, 'tool/result event for controller not found');
  const message = resultEvent.data.message;
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload missing');
  assert.equal(payload.ok, true);
  assert.equal(payload.retried, 0);
  const state = payload.state;
  assert.ok(state && typeof state === 'object', 'tool payload state missing');
  const tmax = state.tmax;
  assert.ok(Number.isInteger(tmax) && tmax > 0, 'tmax must be positive integer');
  assert.equal(state.usedRounds, 1);
  assert.equal(state.validEvidence.length, 0);
  assert.equal(state.validEvidence.some((entry) => entry.result === sentinel), false);
  assert.equal(state.active, tmax > 1);
  assert.equal(payload.action, tmax > 1 ? 'continue' : 'stop_exploration');
}
