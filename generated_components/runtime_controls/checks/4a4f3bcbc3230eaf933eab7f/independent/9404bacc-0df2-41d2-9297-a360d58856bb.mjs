export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const toolName = 'medWallTimeoutArtifactEval';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions array');
  const definition = definitions.find((item) => item?.name === toolName);
  assert.ok(definition, 'medWallTimeoutArtifactEval tool is registered');

  const id = globalThis.crypto.randomUUID();
  const createdList = [];

  async function callTool(agent, input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify(input)
        }
      ],
      signal: new AbortController().signal,
      agent
    });
    const hit = batch.results.find((result) => result.callId === callId);
    assert.ok(hit, 'tool result exists');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  try {
    // Positive path: a run that reaches its explicit wall-time cap is cancelled through
    // the host agent, and evaluation counts only artifacts written at/before termination.
    const positiveCreated = await ctx.agents.create({
      sessionId: 'med-wt-pos-' + id,
      signal: new AbortController().signal
    });
    createdList.push(positiveCreated);
    const positiveAgent = positiveCreated.agent;
    assert.ok(positiveAgent, 'positive agent created');

    let cancelCalls = 0;
    const originalCancel = positiveAgent.cancel;
    if (typeof originalCancel === 'function') {
      positiveAgent.cancel = function () {
        cancelCalls += 1;
        return originalCancel.apply(this, arguments);
      };
    }

    const positiveCaseA = 'case-a-' + id;
    const positiveCaseB = 'case-b-' + id;
    const positiveOutA = 'out/' + id + '/a.mask';
    const positiveOutB = 'out/' + id + '/b.mask';
    let value = await callTool(positiveAgent, {
      action: 'start',
      wallTimeLimitMs: 500,
      terminalPriority: 'timeout',
      expectedOutputs: [
        { caseId: positiveCaseA, path: positiveOutA },
        { caseId: positiveCaseB, path: positiveOutB }
      ]
    });
    assert.equal(value.ok, true, value.error);
    assert.equal(value.state.status, 'running');

    value = await callTool(positiveAgent, {
      action: 'artifacts',
      artifacts: [{ path: positiveOutA, writtenAtMs: Date.now() }]
    });
    assert.equal(value.ok, true, value.error);
    assert.equal(value.state.evaluation, null);

    await new Promise((resolve) => globalThis.setTimeout(resolve, 650));

    value = await callTool(positiveAgent, { action: 'state' });
    assert.equal(value.ok, true, value.error);
    assert.equal(value.state.status, 'timedout');
    assert.equal(value.state.cancelRequested, true);
    assert.ok(cancelCalls >= 1, 'host agent.cancel was actually invoked on timeout');
    assert.equal(value.state.evaluation.timeBoundaryApplied, true);
    assert.equal(
      JSON.stringify(value.state.evaluation.includedArtifacts),
      JSON.stringify([positiveOutA])
    );
    assert.equal(
      JSON.stringify(value.state.evaluation.excludedArtifacts),
      JSON.stringify([])
    );
    assert.equal(
      JSON.stringify(value.state.evaluation.missingOutputs),
      JSON.stringify([positiveOutB])
    );
    assert.equal(
      JSON.stringify(value.state.evaluation.zeroCases),
      JSON.stringify([positiveCaseB])
    );
    assert.equal(value.state.evaluation.caseScores[positiveCaseB], 0);
    assert.equal(value.state.evaluation.caseScores[positiveCaseA], undefined);

    // Negative path: successful submission before the cap prevents timeout handling and
    // produces no missing-output zeroing under the timeout rule.
    const negativeCreated = await ctx.agents.create({
      sessionId: 'med-wt-neg-' + id,
      signal: new AbortController().signal
    });
    createdList.push(negativeCreated);
    const negativeAgent = negativeCreated.agent;
    assert.ok(negativeAgent, 'negative agent created');

    let negativeCancelCalls = 0;
    const negativeOriginalCancel = negativeAgent.cancel;
    if (typeof negativeOriginalCancel === 'function') {
      negativeAgent.cancel = function () {
        negativeCancelCalls += 1;
        return negativeOriginalCancel.apply(this, arguments);
      };
    }

    const negativeCaseA = 'case-a-' + id;
    const negativeCaseB = 'case-b-' + id;
    const negativeOutA = 'out/' + id + '/na.mask';
    const negativeOutB = 'out/' + id + '/nb.mask';
    value = await callTool(negativeAgent, {
      action: 'start',
      wallTimeLimitMs: 500,
      terminalPriority: 'timeout',
      expectedOutputs: [
        { caseId: negativeCaseA, path: negativeOutA },
        { caseId: negativeCaseB, path: negativeOutB }
      ]
    });
    assert.equal(value.ok, true, value.error);

    value = await callTool(negativeAgent, {
      action: 'artifacts',
      artifacts: [{ path: negativeOutA, writtenAtMs: Date.now() }]
    });
    assert.equal(value.ok, true, value.error);

    value = await callTool(negativeAgent, { action: 'submitted' });
    assert.equal(value.ok, true, value.error);
    assert.equal(value.state.status, 'submitted');

    await new Promise((resolve) => globalThis.setTimeout(resolve, 650));

    value = await callTool(negativeAgent, { action: 'state' });
    assert.equal(value.ok, true, value.error);
    assert.equal(value.state.status, 'submitted');
    assert.equal(negativeCancelCalls, 0, 'submitted run is not cancelled by timeout');
    assert.equal(value.state.evaluation.timeBoundaryApplied, false);
    assert.equal(
      JSON.stringify(value.state.evaluation.zeroCases),
      JSON.stringify([])
    );

    // Boundary/rejection path: start without an explicit positive cap or priority is rejected.
    const missingCreated = await ctx.agents.create({
      sessionId: 'med-wt-miss-' + id,
      signal: new AbortController().signal
    });
    createdList.push(missingCreated);
    const missingAgent = missingCreated.agent;
    value = await callTool(missingAgent, {
      action: 'start',
      terminalPriority: 'timeout',
      expectedOutputs: [{ caseId: 'case-a-' + id, path: 'out/' + id + '/m.mask' }]
    });
    assert.equal(value.ok, false);
    assert.equal(typeof value.error, 'string');

    value = await callTool(missingAgent, {
      action: 'start',
      wallTimeLimitMs: 0,
      terminalPriority: 'timeout',
      expectedOutputs: [{ caseId: 'case-a-' + id, path: 'out/' + id + '/m.mask' }]
    });
    assert.equal(value.ok, false);

    value = await callTool(missingAgent, {
      action: 'start',
      wallTimeLimitMs: 500,
      expectedOutputs: [{ caseId: 'case-a-' + id, path: 'out/' + id + '/m.mask' }]
    });
    assert.equal(value.ok, false);

    value = await callTool(missingAgent, { action: 'state' });
    assert.equal(value.ok, false, 'rejected start must not create run state');
  } finally {
    for (const created of createdList) {
      if (created && typeof created.dispose === 'function') {
        await created.dispose();
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const toolName = 'medWallTimeoutArtifactEval';
  const id = globalThis.crypto.randomUUID();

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

  const caseA = 'case-a-' + id;
  const caseB = 'case-b-' + id;
  const outA = 'out/' + id + '/a.mask';
  const outB = 'out/' + id + '/b.mask';

  const result = await runTask({
    prompt: '按显式任务配置记录本次运行的开始与产物。',
    responses: [
      {
        tool: toolName,
        arguments: {
          action: 'start',
          wallTimeLimitMs: 60000,
          terminalPriority: 'timeout',
          expectedOutputs: [
            { caseId: caseA, path: outA },
            { caseId: caseB, path: outB }
          ]
        }
      },
      '已完成记录。'
    ]
  });

  assert.ok(Array.isArray(result.requests), 'requests array');
  assert.ok(result.requests.length >= 2, 'tool call and follow-up model requests occur');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === toolName);
  assert.ok(call?.data?.callId, 'tool/call event exists');
  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool/result event matched by callId');
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool result payload object');
  assert.equal(payload.ok, true, payload.error);
  assert.equal(payload.state.status, 'running');
  assert.equal(payload.state.wallTimeLimitMs, 60000);
  assert.equal(payload.state.terminalPriority, 'timeout');
  assert.equal(
    JSON.stringify(payload.state.expectedOutputs),
    JSON.stringify([
      { caseId: caseA, path: outA },
      { caseId: caseB, path: outB }
    ])
  );

  const callArgs = JSON.parse(call.data.arguments);
  assert.equal(callArgs.action, 'start');
  assert.equal(callArgs.terminalPriority, 'timeout');
}

export async function simulationCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const id = globalThis.crypto.randomUUID();
  const created = await ctx.agents.create({
    sessionId: 'med-wt-sim-' + id,
    signal: new AbortController().signal
  });
  const toolName = 'medWallTimeoutArtifactEval';

  async function callTool(agent, input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify(input)
        }
      ],
      signal: new AbortController().signal,
      agent
    });
    const hit = batch.results.find((result) => result.callId === callId);
    assert.ok(hit, 'tool result exists');
    assert.notEqual(hit.result.isError, true, hit.result.error?.message);
    return hit.result.value;
  }

  try {
    if (typeof ctx.agents.create !== 'function') {
      return;
    }
    // The host has already activated the plugin; this branch only exercises the
    // wall-time/Cancel interaction on a fresh session when supported by the harness.
    if (!created?.agent) {
      return;
    }
    const agent = created.agent;
    let cancelCalls = 0;
    const originalCancel = agent.cancel;
    if (typeof originalCancel === 'function') {
      agent.cancel = function () {
        cancelCalls += 1;
        return originalCancel.apply(this, arguments);
      };
    }

    let value = await callTool(agent, {
      action: 'start',
      wallTimeLimitMs: 200,
      terminalPriority: 'timeout',
      expectedOutputs: [{ caseId: 'case-a-' + id, path: 'out/' + id + '/a.mask' }]
    });
    assert.equal(value.ok, true, value.error);
    await new Promise((resolve) => globalThis.setTimeout(resolve, 320));
    value = await callTool(agent, { action: 'state' });
    assert.equal(value.ok, true, value.error);
    assert.equal(value.state.status, 'timedout');
    assert.equal(value.state.cancelRequested, true);
    assert.ok(cancelCalls >= 1, 'agent.cancel invoked on wall-time timeout');
  } finally {
    if (created && typeof created.dispose === 'function') {
      await created.dispose();
    }
  }
}
