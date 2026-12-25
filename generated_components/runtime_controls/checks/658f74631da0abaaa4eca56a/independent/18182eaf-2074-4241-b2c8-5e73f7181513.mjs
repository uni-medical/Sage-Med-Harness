export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'debate-round-gate';
  const serviceName = 'debateConsensusRoundControl';

  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(
    definitions.some((entry) => entry && entry.name === toolName),
    'gate tool must be registered'
  );

  const signal = new AbortController().signal;
  const runId = globalThis.crypto.randomUUID();

  const consensusSample = 'consensus-' + runId;
  let out = await callGate(ctx, assert, toolName, signal, {
    sampleId: consensusSample,
    round: 1,
    consensus: false,
    maxRounds: 2
  });
  assert.equal(out.ok, true);
  assert.equal(out.action, 'continue');
  assert.equal(out.stop, false);
  assert.equal(out.finalResult, null);
  assert.equal(out.nextRound, 2);
  assert.ok(out.record && typeof out.record === 'object', 'round record must be returned');
  assert.equal(out.record.sampleId, consensusSample);
  assert.equal(out.record.maxRounds, 2);
  assert.equal(out.record.lastRound, 1);
  assert.equal(out.record.stopped, false);
  assert.equal(out.record.stopRound, null);
  assert.equal(out.record.stopReason, null);
  assert.equal(out.record.finalResult, null);

  out = await callGate(ctx, assert, toolName, signal, {
    sampleId: consensusSample,
    round: 2,
    consensus: true,
    consensusValue: 0.73,
    agentScores: { a: 0.1, b: 0.9 }
  });
  assert.equal(out.ok, true);
  assert.equal(out.action, 'stop-consensus');
  assert.equal(out.stop, true);
  assert.equal(out.finalResult, 0.73);
  assert.equal(out.nextRound, null);
  assert.equal(out.record.stopRound, 2);
  assert.equal(out.record.stopReason, 'consensus');
  assert.equal(out.record.maxRounds, 2);
  assert.equal(out.record.stopped, true);
  assert.equal(out.record.finalResult, 0.73);

  out = await callGate(ctx, assert, toolName, signal, {
    sampleId: consensusSample,
    round: 3,
    consensus: false,
    agentScores: { a: 0.2, b: 0.8 }
  });
  assert.equal(out.ok, true);
  assert.equal(out.action, 'already-stopped');
  assert.equal(out.stop, true);
  assert.equal(out.finalResult, 0.73);
  assert.equal(out.nextRound, null);
  assert.equal(out.record.stopRound, 2);
  assert.equal(out.record.stopReason, 'consensus');
  assert.equal(out.record.finalResult, 0.73);

  const maxSample = 'max-' + runId;
  let maxOut = await callGate(ctx, assert, toolName, signal, {
    sampleId: maxSample,
    round: 1,
    consensus: false,
    maxRounds: 2,
    agentScores: { a: 0.25, b: 0.5, c: 0.75 }
  });
  assert.equal(maxOut.ok, true);
  assert.equal(maxOut.action, 'continue');
  assert.equal(maxOut.stop, false);
  assert.equal(maxOut.nextRound, 2);

  maxOut = await callGate(ctx, assert, toolName, signal, {
    sampleId: maxSample,
    round: 2,
    consensus: false,
    agentScores: { a: 0.25, b: 0.5, c: 0.75 }
  });
  const expectedMean = (0.25 + 0.5 + 0.75) / 3; // 1.5 / 3 = 0.5
  assert.equal(maxOut.ok, true);
  assert.equal(maxOut.action, 'stop-max-average');
  assert.equal(maxOut.stop, true);
  assert.equal(maxOut.finalResult, expectedMean);
  assert.equal(maxOut.nextRound, null);
  assert.equal(maxOut.record.maxRounds, 2);
  assert.equal(maxOut.record.lastRound, 2);
  assert.equal(maxOut.record.stopped, true);
  assert.equal(maxOut.record.stopRound, 2);
  assert.equal(maxOut.record.stopReason, 'max-rounds');
  assert.equal(maxOut.record.finalResult, expectedMean);

  const missingMaxSample = 'missing-max-' + runId;
  out = await callGate(ctx, assert, toolName, signal, {
    sampleId: missingMaxSample,
    round: 1,
    consensus: false
  });
  assert.equal(out.ok, false);
  assert.equal(out.action, 'rejected');
  assert.equal(out.reason, 'missing-max-rounds');
  assert.ok(Array.isArray(out.missing), 'missing config names must be reported');
  assert.equal(out.missing[0], 'maxRounds');
  assert.equal(out.stop, null);
  assert.equal(out.finalResult, null);
  assert.equal(out.nextRound, null);
  assert.equal(out.record, null);

  const invalidScoresSample = 'invalid-scores-' + runId;
  out = await callGate(ctx, assert, toolName, signal, {
    sampleId: invalidScoresSample,
    round: 2,
    consensus: false,
    maxRounds: 2,
    agentScores: {}
  });
  assert.equal(out.ok, false);
  assert.equal(out.action, 'rejected');
  assert.equal(out.reason, 'invalid-agent-scores');
  assert.equal(out.record, null);

  const missingValueSample = 'missing-value-' + runId;
  out = await callGate(ctx, assert, toolName, signal, {
    sampleId: missingValueSample,
    round: 1,
    consensus: true,
    maxRounds: 3
  });
  assert.equal(out.ok, false);
  assert.equal(out.action, 'rejected');
  assert.equal(out.reason, 'missing-consensus-value');
  assert.equal(out.record, null);

  const disabledSample = 'disabled-' + runId;
  out = await callGate(ctx, assert, toolName, signal, {
    sampleId: disabledSample,
    round: 1,
    consensus: true,
    consensusValue: 0.91,
    maxRounds: 3,
    enabled: false
  });
  assert.equal(out.ok, true);
  assert.equal(out.action, 'control-disabled');
  assert.equal(out.stop, false);
  assert.equal(out.finalResult, null);
  assert.equal(out.nextRound, null);
  assert.equal(out.record, null);

  const service = ctx.reflect.get(serviceName);
  assert.ok(
    service &&
      typeof service.processRound === 'function' &&
      typeof service.getRecord === 'function' &&
      typeof service.clearSession === 'function',
    'gate service must expose processRound, getRecord and clearSession'
  );

  assert.equal(service.getRecord('default', disabledSample), null);

  const defaultRecord = service.getRecord('default', maxSample);
  assert.ok(defaultRecord, 'service must expose the recorded max-round state');
  assert.equal(defaultRecord.stopRound, 2);
  assert.equal(defaultRecord.stopReason, 'max-rounds');
  assert.equal(defaultRecord.finalResult, expectedMean);

  const sessionA = 'session-a-' + runId;
  const sessionB = 'session-b-' + runId;
  const sharedSample = 'shared-' + runId;

  const a1 = service.processRound(sessionA, {
    sampleId: sharedSample,
    round: 1,
    consensus: false,
    maxRounds: 2
  });
  assert.equal(a1.ok, true);
  assert.equal(a1.action, 'continue');

  const b1 = service.processRound(sessionB, {
    sampleId: sharedSample,
    round: 1,
    consensus: false,
    maxRounds: 2
  });
  assert.equal(b1.ok, true);
  assert.equal(b1.action, 'continue');

  const a2 = service.processRound(sessionA, {
    sampleId: sharedSample,
    round: 2,
    consensus: true,
    consensusValue: 0.64
  });
  assert.equal(a2.ok, true);
  assert.equal(a2.action, 'stop-consensus');
  assert.equal(a2.finalResult, 0.64);
  assert.equal(a2.record.stopRound, 2);
  assert.equal(a2.record.stopReason, 'consensus');

  const expectedMean2 = (0.25 + 0.75) / 2; // 1.0 / 2 = 0.5
  const b2 = service.processRound(sessionB, {
    sampleId: sharedSample,
    round: 2,
    consensus: false,
    agentScores: { a: 0.25, b: 0.75 }
  });
  assert.equal(b2.ok, true);
  assert.equal(b2.action, 'stop-max-average');
  assert.equal(b2.finalResult, expectedMean2);
  assert.equal(b2.record.stopReason, 'max-rounds');

  const recA = service.getRecord(sessionA, sharedSample);
  const recB = service.getRecord(sessionB, sharedSample);
  assert.ok(recA && recB, 'per-session records must be available');
  assert.equal(recA.stopReason, 'consensus');
  assert.equal(recA.finalResult, 0.64);
  assert.equal(recB.stopReason, 'max-rounds');
  assert.equal(recB.finalResult, expectedMean2);

  const disabledSvcSample = 'disabled-svc-' + runId;
  const d0 = service.processRound(sessionA, {
    sampleId: disabledSvcSample,
    round: 1,
    consensus: true,
    consensusValue: 0.99,
    maxRounds: 3,
    enabled: false
  });
  assert.equal(d0.ok, true);
  assert.equal(d0.action, 'control-disabled');
  assert.equal(d0.stop, false);
  assert.equal(service.getRecord(sessionA, disabledSvcSample), null);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'debate-round-gate';
  const runId = globalThis.crypto.randomUUID();
  const sampleId = 'integration-max-' + runId;
  const expectedMean = (0.25 + 0.75) / 2; // 1.0 / 2 = 0.5

  const result = await runTask({
    prompt: '请调用 debate-round-gate 工具处理本样本的抽象辩论轮次，并在工具返回后简短确认。',
    responses: [
      {
        tool: toolName,
        arguments: {
          sampleId,
          round: 2,
          consensus: false,
          maxRounds: 2,
          agentScores: { a: 0.25, b: 0.75 }
        }
      },
      '已完成。'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');
  assert.ok(result.requests.length >= 2, 'agent turn must execute the tool call and then confirm');

  const calls = result.events.filter(
    (event) => event && event.type === 'tool/call' && event.data && event.data.name === toolName
  );
  assert.equal(calls.length, 1, 'exactly one gate tool call must be recorded');
  const call = calls[0];
  assert.ok(call.data && call.data.callId, 'tool/call must carry a callId');

  const message = result.events.find(
    (event) =>
      event &&
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === call.data.callId
  );
  assert.ok(message && message.data && message.data.message, 'tool/result must match the tool call');

  const toolMessage = message.data.message;
  assert.notEqual(toolMessage.isError, true);
  const payload = unwrap(toolMessage.content);

  assert.equal(payload.ok, true);
  assert.equal(payload.action, 'stop-max-average');
  assert.equal(payload.stop, true);
  assert.equal(payload.finalResult, expectedMean);
  assert.equal(payload.nextRound, null);
  assert.ok(payload.record && typeof payload.record === 'object', 'record must be present');
  assert.equal(payload.record.sampleId, sampleId);
  assert.equal(payload.record.maxRounds, 2);
  assert.equal(payload.record.stopRound, 2);
  assert.equal(payload.record.stopReason, 'max-rounds');
  assert.equal(payload.record.finalResult, expectedMean);
}

async function callGate(ctx, assert, toolName, signal, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }
    ],
    signal
  });

  const hit = batch.results.find((item) => item.callId === callId);
  assert.ok(hit, 'tool call result must exist');
  const result = hit.result;
  assert.equal(result.isError, false, result.error && result.error.message);
  return result.value;
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}
