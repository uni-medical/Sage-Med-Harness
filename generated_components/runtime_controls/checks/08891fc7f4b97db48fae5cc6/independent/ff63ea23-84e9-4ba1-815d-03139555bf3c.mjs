// LOCKED: false

function makeId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

async function executeTool(ctx, assert, toolName, input) {
  const callId = makeId('call');
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results are missing');
  const hit = batch.results.find((item) => item.callId === callId);
  assert.ok(hit, 'tool result for ' + toolName + ' was not found');
  return hit.result;
}

function decodeToolContent(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch { return raw; }
  }
  return raw;
}

function readToolPayload(result, assert, callEvent) {
  const matches = result.events.filter((event) =>
    event.type === 'tool/result' &&
    event.data &&
    event.data.message &&
    event.data.message.toolCallId === callEvent.data.callId
  );
  assert.equal(matches.length, 1, 'exactly one tool result must match callId');
  const message = matches[0].data.message;
  assert.ok(message.isError !== true, message.error?.message || 'tool result must not be an error');
  const payload = decodeToolContent(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload is missing');
  return payload;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('medDoctorProviderLoop');
    assert.ok(service && typeof service.requestDoctorQuery === 'function', 'medDoctorProviderLoop service is not provided');
    assert.ok(typeof service.onProviderResponse === 'function', 'onProviderResponse is missing');
    assert.ok(typeof service.getState === 'function', 'getState is missing');
    assert.ok(typeof service.configureSession === 'function', 'configureSession is missing');
    assert.ok(typeof service.deleteSession === 'function', 'deleteSession is missing');

    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
    const toolNames = definitions.map((definition) => definition && definition.name);
    assert.ok(toolNames.includes('med-dpl-request-query'), 'med-dpl-request-query is not registered');
    assert.ok(toolNames.includes('med-dpl-provider-response'), 'med-dpl-provider-response is not registered');

    const createdSessionIds = [];
    const trackSession = (prefix) => {
      const sessionId = makeId(prefix);
      createdSessionIds.push(sessionId);
      return sessionId;
    };

    let offTerminatedSignals = null;
    try {
      const capSessionId = trackSession('cap');
      const terminatedSignals = [];
      offTerminatedSignals = ctx.on('medDoctorProviderLoop/loop-terminated', (...args) => {
        terminatedSignals.push(args);
      }, { global: true });
      for (let round = 1; round <= 50; round += 1) {
        const result = service.requestDoctorQuery(capSessionId);
        assert.equal(result.decision, 'allow', 'round ' + round + ' must be allowed below the cap');
        assert.equal(result.allowed, true);
        assert.equal(result.roundCount, round);
        assert.equal(result.terminated, false);
      }
      assert.equal(terminatedSignals.length, 0, 'no loop-terminated event may be emitted while below the cap');
      const blockedAtCap = service.requestDoctorQuery(capSessionId);
      assert.equal(blockedAtCap.decision, 'terminate');
      assert.equal(blockedAtCap.allowed, false);
      assert.equal(blockedAtCap.roundCount, 50);
      assert.equal(blockedAtCap.reason, 'round-cap');
      assert.equal(blockedAtCap.terminated, true);
      assert.equal(blockedAtCap.loopTerminated, true);
      await Promise.resolve();
      assert.equal(terminatedSignals.length, 1, 'triggering the round cap must emit exactly one loop-terminated event');
      const signalPayloads = terminatedSignals.map((args) => {
        for (const arg of args) {
          if (arg && typeof arg === 'object') {
            if (arg.sessionId === capSessionId) return arg;
            if (arg.data && arg.data.sessionId === capSessionId) return arg.data;
          }
        }
        return null;
      }).filter((payload) => payload !== null);
      assert.equal(signalPayloads.length, 1);
      assert.equal(signalPayloads[0].sessionId, capSessionId);
      assert.equal(signalPayloads[0].roundCount, 50); // 50 allowed rounds reached the cap; no 51st round
      assert.equal(signalPayloads[0].reason, 'round-cap');
      const cappedState = service.getState(capSessionId);
      assert.equal(cappedState.roundCount, 50);
      assert.equal(cappedState.status, 'terminated');
      const blockedAgain = service.requestDoctorQuery(capSessionId);
      assert.equal(blockedAgain.decision, 'terminate');
      assert.equal(blockedAgain.allowed, false);
      assert.equal(blockedAgain.roundCount, 50);
      assert.equal(blockedAgain.reason, 'already-terminated');
      assert.equal(blockedAgain.loopTerminated, false);
      assert.equal(terminatedSignals.length, 1, 'already-terminated query must not emit a duplicate loop-terminated event');

      const isolatedSessionId = trackSession('isolated');
      const isolatedResult = service.requestDoctorQuery(isolatedSessionId);
      assert.equal(isolatedResult.decision, 'allow');
      assert.equal(isolatedResult.roundCount, 1);

      const capDisabledSessionId = trackSession('capdisabled');
      const capDisabledPolicy = service.configureSession(capDisabledSessionId, { roundCapEnabled: false });
      assert.equal(capDisabledPolicy.roundCapEnabled, false);
      for (let round = 1; round <= 51; round += 1) {
        const result = service.requestDoctorQuery(capDisabledSessionId);
        assert.equal(result.decision, 'allow');
        assert.equal(result.allowed, true);
        assert.equal(result.roundCount, round);
      }
      assert.equal(service.getState(capDisabledSessionId).status, 'active');

      const smallCapSessionId = trackSession('smallcap');
      const smallCapPolicy = service.configureSession(smallCapSessionId, { roundCap: 2 });
      assert.equal(smallCapPolicy.roundCap, 2);
      assert.equal(service.requestDoctorQuery(smallCapSessionId).roundCount, 1);
      assert.equal(service.requestDoctorQuery(smallCapSessionId).roundCount, 2);
      const smallBlocked = service.requestDoctorQuery(smallCapSessionId);
      assert.equal(smallBlocked.decision, 'terminate');
      assert.equal(smallBlocked.allowed, false);
      assert.equal(smallBlocked.reason, 'round-cap');
      assert.equal(smallBlocked.roundCount, 2);

      const continueSessionId = trackSession('continuenext');
      const continueGate = service.onProviderResponse(continueSessionId, true);
      assert.equal(continueGate.nextStep, 'next-query');
      assert.equal(continueGate.gated, true);
      const continueState = service.getState(continueSessionId);
      assert.equal(continueState.status, 'active');
      assert.equal(continueState.nextStep, 'next-query');
      assert.equal(continueState.roundCount, 0);
      const afterContinue = service.requestDoctorQuery(continueSessionId);
      assert.equal(afterContinue.decision, 'allow');
      assert.equal(afterContinue.roundCount, 1);

      const reportSessionId = trackSession('report');
      const reportGate = service.onProviderResponse(reportSessionId, false);
      assert.equal(reportGate.nextStep, 'stage-report');
      assert.equal(reportGate.gated, true);
      const reportState = service.getState(reportSessionId);
      assert.equal(reportState.status, 'stage-report');
      assert.equal(reportState.nextStep, 'stage-report');
      assert.equal(reportState.roundCount, 0);
      const afterReport = service.requestDoctorQuery(reportSessionId);
      assert.equal(afterReport.decision, 'terminate');
      assert.equal(afterReport.allowed, false);
      assert.equal(afterReport.reason, 'stage-report');
      assert.equal(afterReport.roundCount, 0);
      assert.equal(afterReport.loopTerminated, false);

      const gateDisabledSessionId = trackSession('gatedisabled');
      const gateDisabledPolicy = service.configureSession(gateDisabledSessionId, { loopGateEnabled: false });
      assert.equal(gateDisabledPolicy.loopGateEnabled, false);
      const offContinue = service.onProviderResponse(gateDisabledSessionId, true);
      assert.equal(offContinue.nextStep, null);
      assert.equal(offContinue.gated, false);
      const offReport = service.onProviderResponse(gateDisabledSessionId, false);
      assert.equal(offReport.nextStep, null);
      assert.equal(offReport.gated, false);
      const offState = service.getState(gateDisabledSessionId);
      assert.equal(offState.status, 'active');
      assert.equal(offState.nextStep, null);
      assert.equal(offState.roundCount, 0);
      const offQuery = service.requestDoctorQuery(gateDisabledSessionId);
      assert.equal(offQuery.decision, 'allow');
      assert.equal(offQuery.roundCount, 1);

      assert.throws(() => service.requestDoctorQuery(''), TypeError);
      assert.throws(() => service.onProviderResponse(gateDisabledSessionId, 'true'), TypeError);
      assert.throws(() => service.configureSession(gateDisabledSessionId, { unknownOption: true }), TypeError);
      assert.throws(() => service.configureSession(gateDisabledSessionId, { roundCap: 0 }), TypeError);
      assert.throws(() => service.configureSession(gateDisabledSessionId, { loopGateEnabled: 1 }), TypeError);

      const requestToolSessionId = trackSession('toolrequest');
      const requestItem = await executeTool(ctx, assert, 'med-dpl-request-query', { sessionId: requestToolSessionId });
      assert.ok(requestItem && typeof requestItem === 'object', 'tool request item is missing');
      assert.equal(requestItem.isError, false, requestItem.error?.message);
      assert.equal(requestItem.value.decision, 'allow');
      assert.equal(requestItem.value.allowed, true);
      assert.equal(requestItem.value.roundCount, 1);

      const responseToolSessionId = trackSession('toolresponse');
      const responseItem = await executeTool(ctx, assert, 'med-dpl-provider-response', {
        sessionId: responseToolSessionId,
        continueQuery: false
      });
      assert.ok(responseItem && typeof responseItem === 'object', 'tool response item is missing');
      assert.equal(responseItem.isError, false, responseItem.error?.message);
      assert.equal(responseItem.value.nextStep, 'stage-report');
      assert.equal(responseItem.value.gated, true);

      const toolGateDisabledSessionId = trackSession('toolgatedisabled');
      service.configureSession(toolGateDisabledSessionId, { loopGateEnabled: false });
      const offToolItem = await executeTool(ctx, assert, 'med-dpl-provider-response', {
        sessionId: toolGateDisabledSessionId,
        continueQuery: true
      });
      assert.equal(offToolItem.isError, false, offToolItem.error?.message);
      assert.equal(offToolItem.value.nextStep, null);
      assert.equal(offToolItem.value.gated, false);

      const invalidToolItem = await executeTool(ctx, assert, 'med-dpl-provider-response', {
        sessionId: toolGateDisabledSessionId,
        continueQuery: 'yes'
      });
      assert.ok(invalidToolItem && typeof invalidToolItem === 'object', 'invalid tool result item is missing');
      assert.equal(invalidToolItem.isError, true, 'a non-boolean continueQuery must be rejected');
    } finally {
      if (typeof offTerminatedSignals === 'function') {
        try { offTerminatedSignals(); } catch {}
      }
      for (const sessionId of createdSessionIds) {
        try { service.deleteSession(sessionId); } catch {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const placeholderSessionId = makeId('integration-loop');
    const responses = [
      { tool: 'med-dpl-request-query', arguments: { sessionId: placeholderSessionId } },
      { tool: 'med-dpl-provider-response', arguments: { sessionId: placeholderSessionId, continueQuery: true } },
      { tool: 'med-dpl-request-query', arguments: { sessionId: placeholderSessionId } },
      { tool: 'med-dpl-provider-response', arguments: { sessionId: placeholderSessionId, continueQuery: false } },
      { tool: 'med-dpl-request-query', arguments: { sessionId: placeholderSessionId } },
      '简短完成确认'
    ];
    const result = await runTask({
      prompt: '按顺序执行医生-提供者循环控制工具调用，覆盖继续问询、进入阶段报告和拒绝后续问询。',
      responses
    });
    assert.ok(result && Array.isArray(result.events), 'runTask events are missing');
    assert.ok(Array.isArray(result.requests), 'runTask requests are missing');
    assert.ok(result.requests.length >= 2, 'runTask must issue multiple model requests for a tool scenario');

    const allCalls = result.events.filter((event) => event.type === 'tool/call');
    const requestCalls = allCalls.filter((event) => event.data && event.data.name === 'med-dpl-request-query');
    const responseCalls = allCalls.filter((event) => event.data && event.data.name === 'med-dpl-provider-response');
    assert.equal(requestCalls.length, 3, 'three doctor query tool calls must be recorded');
    assert.equal(responseCalls.length, 2, 'two provider response tool calls must be recorded');

    const firstQuery = readToolPayload(result, assert, requestCalls[0]);
    assert.equal(firstQuery.decision, 'allow');
    assert.equal(firstQuery.allowed, true);
    assert.equal(firstQuery.roundCount, 1);
    assert.equal(firstQuery.terminated, false);

    const continueResponse = readToolPayload(result, assert, responseCalls[0]);
    assert.equal(continueResponse.nextStep, 'next-query');
    assert.equal(continueResponse.gated, true);

    const secondQuery = readToolPayload(result, assert, requestCalls[1]);
    assert.equal(secondQuery.decision, 'allow');
    assert.equal(secondQuery.allowed, true);
    assert.equal(secondQuery.roundCount, 2);
    assert.equal(secondQuery.terminated, false);

    const reportResponse = readToolPayload(result, assert, responseCalls[1]);
    assert.equal(reportResponse.nextStep, 'stage-report');
    assert.equal(reportResponse.gated, true);

    const blockedQuery = readToolPayload(result, assert, requestCalls[2]);
    assert.equal(blockedQuery.decision, 'terminate');
    assert.equal(blockedQuery.allowed, false);
    assert.equal(blockedQuery.roundCount, 2);
    assert.equal(blockedQuery.reason, 'stage-report');
    assert.equal(blockedQuery.terminated, false);
    assert.equal(blockedQuery.loopTerminated, false);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
