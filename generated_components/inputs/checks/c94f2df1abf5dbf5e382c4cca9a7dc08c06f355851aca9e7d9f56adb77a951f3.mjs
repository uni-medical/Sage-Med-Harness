const GATE_MARKER = 'submit-tool-gating';

function makeUniqueSuffix() {
  return globalThis.crypto.randomUUID().replace(/-/g, '');
}

function registerCounterTool(ctx, toolName, counter, key, description) {
  ctx.tools.register({
    name: toolName,
    description,
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async () => {
      counter[key] += 1;
      return { ok: true, toolName };
    }
  });
}

async function invokeHostTool(ctx, assert, agent, toolName, args) {
  const callId = globalThis.crypto.randomUUID();
  const request = {
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args || {})
      }
    ],
    signal: new AbortController().signal
  };
  if (agent) {
    request.agent = agent;
  }
  const batch = await ctx.tools.execute(request);
  const hit = batch.results.find(entry => entry.callId === callId);
  assert.ok(hit, 'host did not return a result for call ' + callId);
  return hit.result;
}

function unwrapToolContent(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_error) { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  const service = ctx.reflect.get('submitToolGatingByStageTypes');
  assert.ok(service && typeof service.setStage === 'function', 'submitToolGatingByStageTypes service must be registered');
  assert.equal(typeof service.clearStage, 'function');
  assert.equal(typeof service.snapshot, 'function');

  const unique = makeUniqueSuffix();
  const alphaType = 'alpha_' + unique;
  const gammaType = 'gamma_' + unique;
  const betaType = 'beta_' + unique;
  const alphaTool = 'submit_' + alphaType;
  const gammaTool = 'submit_' + gammaType;
  const betaTool = 'submit_' + betaType;
  const probeTool = 'probe_' + unique;
  const toolRuns = { alpha: 0, gamma: 0, beta: 0, probe: 0 };

  registerCounterTool(ctx, alphaTool, toolRuns, 'alpha', 'Synthetic present submit tool for alpha type.');
  registerCounterTool(ctx, gammaTool, toolRuns, 'gamma', 'Synthetic present submit tool for gamma type.');
  registerCounterTool(ctx, betaTool, toolRuns, 'beta', 'Synthetic absent submit tool for beta type.');
  registerCounterTool(ctx, probeTool, toolRuns, 'probe', 'Synthetic non-submit tool.');

  let createdA = null;
  let createdB = null;
  let sessionA = null;
  let sessionB = null;
  try {
    createdA = await ctx.agents.create({ sessionId: 'accept-' + unique + '-a' });
    createdB = await ctx.agents.create({ sessionId: 'accept-' + unique + '-b' });
    assert.ok(createdA && createdA.agent && typeof createdA.agent.id === 'string', 'agent A must be created');
    assert.ok(createdB && createdB.agent && typeof createdB.agent.id === 'string', 'agent B must be created');
    sessionA = createdA.agent.id;
    sessionB = createdB.agent.id;
    assert.notEqual(sessionA, sessionB, 'independent sessions must have distinct ids');

    // G_k(A) has two alpha entries and one gamma entry, so exact counts are alpha=2 and gamma=1; beta is absent.
    const setResultA = service.setStage({
      groundTruth: [{ type: alphaType }, { type: alphaType }, { type: gammaType }],
      sessionId: sessionA
    });
    assert.equal(setResultA.ready, true);
    assert.equal(setResultA.requiredCounts[alphaType], 2);
    assert.equal(setResultA.requiredCounts[gammaType], 1);
    assert.equal(setResultA.requiredCounts[betaType], undefined);
    assert.ok(setResultA.presentTypes.includes(alphaType));
    assert.ok(setResultA.presentTypes.includes(gammaType));
    assert.ok(!setResultA.presentTypes.includes(betaType));

    const snapA = service.snapshot(sessionA);
    assert.equal(snapA.ready, true);
    assert.equal(snapA.requiredCounts[alphaType], 2);
    assert.equal(snapA.requiredCounts[gammaType], 1);

    const statusItemA = await invokeHostTool(ctx, assert, createdA.agent, 'stage_submit_tool_requirements', {});
    assert.equal(statusItemA.isError, false, statusItemA.error ? statusItemA.error.message : 'status tool failed');
    const statusA = statusItemA.value;
    assert.equal(statusA.ready, true);
    assert.equal(statusA.requiredCounts[alphaType], 2);
    assert.equal(statusA.requiredCounts[gammaType], 1);
    assert.equal(statusA.requiredCounts[betaType], undefined);
    assert.equal(statusA.exposedSubmitTools.length, 2);
    const alphaMeta = statusA.exposedSubmitTools.find(entry => entry.type === alphaType);
    assert.ok(alphaMeta, 'alpha metadata missing');
    assert.equal(alphaMeta.toolName, alphaTool);
    assert.equal(alphaMeta.requiredCount, 2);
    const gammaMeta = statusA.exposedSubmitTools.find(entry => entry.type === gammaType);
    assert.ok(gammaMeta, 'gamma metadata missing');
    assert.equal(gammaMeta.toolName, gammaTool);
    assert.equal(gammaMeta.requiredCount, 1);
    assert.ok(!statusA.exposedSubmitTools.some(entry => entry.type === betaType), 'beta must not be exposed in session A');

    const alphaItem = await invokeHostTool(ctx, assert, createdA.agent, alphaTool, {});
    assert.equal(alphaItem.isError, false, alphaItem.error ? alphaItem.error.message : 'alpha submit tool must run');
    assert.equal(alphaItem.value && alphaItem.value.ok, true);
    assert.equal(toolRuns.alpha, 1);

    const betaItem = await invokeHostTool(ctx, assert, createdA.agent, betaTool, {});
    assert.equal(toolRuns.beta, 0, 'absent beta submit tool must not execute');
    const betaSerialized = JSON.stringify(betaItem);
    assert.ok(betaSerialized.includes(GATE_MARKER), 'denial must carry gating marker: ' + betaSerialized);
    assert.ok(betaSerialized.includes(alphaType + '=2'), 'denial must show alpha exact count: ' + betaSerialized);
    assert.ok(betaSerialized.includes(gammaType + '=1'), 'denial must show gamma exact count: ' + betaSerialized);
    assert.ok(!betaSerialized.includes(betaType + '='), 'absent beta type must not receive a required count');

    const probeItem = await invokeHostTool(ctx, assert, createdA.agent, probeTool, {});
    assert.equal(probeItem.isError, false, probeItem.error ? probeItem.error.message : 'non-submit probe tool must run');
    assert.equal(toolRuns.probe, 1, 'non-submit tool must remain executable');

    const gammaItem = await invokeHostTool(ctx, assert, createdA.agent, gammaTool, {});
    assert.equal(gammaItem.isError, false, gammaItem.error ? gammaItem.error.message : 'gamma submit tool must run');
    assert.equal(toolRuns.gamma, 1);

    // G_k(B) has only one gamma entry, so alpha must be withheld while gamma remains available.
    const setResultB = service.setStage({
      groundTruth: [{ type: gammaType }],
      sessionId: sessionB
    });
    assert.equal(setResultB.ready, true);
    assert.equal(setResultB.requiredCounts[gammaType], 1);
    assert.equal(setResultB.requiredCounts[alphaType], undefined);

    const bAlpha = await invokeHostTool(ctx, assert, createdB.agent, alphaTool, {});
    assert.equal(toolRuns.alpha, 1, 'alpha must not execute in session B where alpha is absent');
    const bAlphaSerialized = JSON.stringify(bAlpha);
    assert.ok(bAlphaSerialized.includes(GATE_MARKER), 'session B denial must carry gating marker');
    assert.ok(bAlphaSerialized.includes(gammaType + '=1'), 'session B denial must expose its own gamma count');

    const bGamma = await invokeHostTool(ctx, assert, createdB.agent, gammaTool, {});
    assert.equal(bGamma.isError, false, bGamma.error ? bGamma.error.message : 'session B gamma submit tool must run');
    assert.equal(toolRuns.gamma, 2);

    const unconfiguredItem = await invokeHostTool(ctx, assert, null, alphaTool, {});
    assert.equal(toolRuns.alpha, 1, 'unconfigured session must not execute submit tools');
    assert.ok(JSON.stringify(unconfiguredItem).includes('not configured'));

    // Empty G_k must withhold every submit tool.
    const emptyResultB = service.setStage({ groundTruth: [], sessionId: sessionB });
    assert.equal(emptyResultB.ready, true);
    assert.equal(emptyResultB.presentTypes.length, 0);
    const emptyGammaItem = await invokeHostTool(ctx, assert, createdB.agent, gammaTool, {});
    assert.equal(toolRuns.gamma, 2, 'empty G_k must withhold gamma');
    assert.ok(JSON.stringify(emptyGammaItem).includes('(none)'));

    service.clearStage(sessionA);
    const clearedItem = await invokeHostTool(ctx, assert, createdA.agent, alphaTool, {});
    assert.equal(toolRuns.alpha, 1, 'cleared session must not execute submit tools');
    assert.ok(JSON.stringify(clearedItem).includes('not configured'));

    assert.throws(
      () => service.setStage({ groundTruth: 'invalid', sessionId: sessionB }),
      /groundTruth must be an array/
    );
  } finally {
    try { if (sessionA !== null) service.clearStage(sessionA); } catch (_error) {}
    try { if (sessionB !== null) service.clearStage(sessionB); } catch (_error) {}
    try { service.clearStage(null); } catch (_error) {}
    try { if (createdA && typeof createdA.dispose === 'function') await createdA.dispose(); } catch (_error) {}
    try { if (createdB && typeof createdB.dispose === 'function') await createdB.dispose(); } catch (_error) {}
  }
}

async function verifyDisabledBaseline(assert, runBaselineTask) {
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask missing');
  const value = 'baseline-' + makeUniqueSuffix();
  const prompt = 'Call the probe tool once and confirm.';
  const responses = [{ tool: '__med_probe__', arguments: { value, fail: false } }, 'Baseline done.'];
  const result = await runBaselineTask({ prompt, responses });
  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'baseline must return requests and events');
  assert.ok(typeof result.probeTool === 'string' && result.probeTool.length > 1, 'baseline probe tool name missing');
  assert.ok(result.requests.length >= 2, 'baseline probe round must produce multiple model requests');
  const call = result.events.find(e => e.type === 'tool/call' && e.data?.name === result.probeTool);
  assert.ok(call?.data?.callId, 'baseline probe call missing');
  const message = result.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message && message.isError !== true, 'baseline probe must succeed');
  const payload = unwrapToolContent(message.content);
  assert.ok(payload && typeof payload === 'object', 'baseline probe must return its observation payload');
  assert.equal(payload.observation, value, 'disabled plugin must execute the probe tool that the enabled control treats as a missing submit type');
  const baselineSerialized = JSON.stringify(message);
  assert.ok(!baselineSerialized.includes(GATE_MARKER), 'disabled plugin must not apply submit gating: ' + baselineSerialized);
  assert.ok(!baselineSerialized.includes('requiredCount'), 'disabled plugin must not constrain required counts: ' + baselineSerialized);
  assert.ok(!baselineSerialized.includes('exposedSubmitTools'), 'disabled plugin must not inject submit-tool requirement metadata: ' + baselineSerialized);
  return { probeTool: result.probeTool, value, result };
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  const service = ctx.reflect.get('submitToolGatingByStageTypes');
  assert.ok(service && typeof service.setStage === 'function', 'submitToolGatingByStageTypes service must be registered');

  const unique = makeUniqueSuffix();
  const alphaType = 'alpha_' + unique;
  const gammaType = 'gamma_' + unique;
  const betaType = 'beta_' + unique;
  const alphaTool = 'submit_' + alphaType;
  const gammaTool = 'submit_' + gammaType;
  const betaTool = 'submit_' + betaType;
  const toolRuns = { alpha: 0, gamma: 0, beta: 0 };

  registerCounterTool(ctx, alphaTool, toolRuns, 'alpha', 'Synthetic integration submit tool for alpha.');
  registerCounterTool(ctx, gammaTool, toolRuns, 'gamma', 'Synthetic integration submit tool for gamma.');
  registerCounterTool(ctx, betaTool, toolRuns, 'beta', 'Synthetic integration submit tool for beta.');

  let configuredSessionId = null;
  try {
    const result = await runTask({
      prompt: 'Invoke the scripted synthetic stage tools and then confirm completion.',
      responses: [
        { tool: alphaTool, arguments: {} },
        { tool: betaTool, arguments: {} },
        { tool: 'stage_submit_tool_requirements', arguments: {} },
        'Synthetic stage integration check complete.'
      ],
      before: (agent) => {
        assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'runTask must provide a real agent');
        configuredSessionId = agent.id;
        const snapshot = service.setStage({
          groundTruth: [{ type: alphaType }, { type: alphaType }, { type: gammaType }],
          sessionId: agent.id
        });
        assert.equal(snapshot.ready, true);
      }
    });

    assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return requests and events');
    assert.ok(result.requests.length >= 2, 'scripted tool sequence must produce multiple model requests');

    const alphaCall = result.events.find(event => event.type === 'tool/call' && event.data && event.data.name === alphaTool);
    assert.ok(alphaCall, 'alpha tool/call event missing');
    assert.ok(alphaCall.data.callId, 'alpha tool call id missing');
    const alphaResultEvent = result.events.find(event => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === alphaCall.data.callId);
    assert.ok(alphaResultEvent && alphaResultEvent.data && alphaResultEvent.data.message, 'alpha tool/result event missing');
    const alphaResultMessage = alphaResultEvent.data.message;
    assert.notEqual(alphaResultMessage.isError, true, 'present alpha submit tool must succeed');
    const alphaPayload = unwrapToolContent(alphaResultMessage.content);
    assert.equal(alphaPayload && alphaPayload.ok, true);
    assert.equal(toolRuns.alpha, 1);

    const betaCall = result.events.find(event => event.type === 'tool/call' && event.data && event.data.name === betaTool);
    assert.ok(betaCall, 'beta tool/call event missing');
    assert.ok(betaCall.data.callId, 'beta tool call id missing');
    const betaResultEvent = result.events.find(event => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === betaCall.data.callId);
    assert.ok(betaResultEvent && betaResultEvent.data && betaResultEvent.data.message, 'beta tool/result event missing');
    const betaResultMessage = betaResultEvent.data.message;
    assert.equal(toolRuns.beta, 0, 'absent beta submit tool must not execute');
    const betaSerialized = JSON.stringify(betaResultMessage);
    assert.ok(betaSerialized.includes(GATE_MARKER), 'gating reason missing: ' + betaSerialized);
    assert.ok(betaSerialized.includes(alphaType + '=2'), 'gating reason must expose alpha=2: ' + betaSerialized);
    assert.ok(betaSerialized.includes(gammaType + '=1'), 'gating reason must expose gamma=1: ' + betaSerialized);
    assert.ok(!betaSerialized.includes(betaType + '='), 'absent beta type must not receive a required count');

    const statusCall = result.events.find(event => event.type === 'tool/call' && event.data && event.data.name === 'stage_submit_tool_requirements');
    assert.ok(statusCall, 'status tool/call event missing');
    assert.ok(statusCall.data.callId, 'status tool call id missing');
    const statusResultEvent = result.events.find(event => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === statusCall.data.callId);
    assert.ok(statusResultEvent && statusResultEvent.data && statusResultEvent.data.message, 'status tool/result event missing');
    const statusResultMessage = statusResultEvent.data.message;
    assert.notEqual(statusResultMessage.isError, true, 'status tool must succeed');
    const statusPayload = unwrapToolContent(statusResultMessage.content);
    assert.equal(statusPayload && statusPayload.ready, true);
    assert.equal(statusPayload.requiredCounts[alphaType], 2);
    assert.equal(statusPayload.requiredCounts[gammaType], 1);
    assert.equal(statusPayload.requiredCounts[betaType], undefined);
    assert.equal(statusPayload.exposedSubmitTools.length, 2);
    const alphaEntry = statusPayload.exposedSubmitTools.find(entry => entry.type === alphaType);
    assert.ok(alphaEntry, 'alpha exposed metadata missing');
    assert.equal(alphaEntry.toolName, alphaTool);
    assert.equal(alphaEntry.requiredCount, 2);
    const gammaEntry = statusPayload.exposedSubmitTools.find(entry => entry.type === gammaType);
    assert.ok(gammaEntry, 'gamma exposed metadata missing');
    assert.equal(gammaEntry.toolName, gammaTool);
    assert.equal(gammaEntry.requiredCount, 1);
    assert.ok(!statusPayload.exposedSubmitTools.some(entry => entry.type === betaType), 'absent beta must not be exposed');
  } finally {
    try {
      if (configuredSessionId !== null) {
        service.clearStage(configuredSessionId);
      }
    } catch (_error) {}
  }

  const disabledProbe = await verifyDisabledBaseline(assert, runBaselineTask);
  const probeRuns = { count: 0 };
  let pSession = null;
  let pName = disabledProbe.probeTool;
  registerCounterTool(ctx, pName, probeRuns, 'count', 'Synthetic tool mirroring the disabled-profile probe name for the enabled missing-type submit control.');
  try {
    const r = await runTask({
      prompt: 'Call the probe tool once and confirm.',
      responses: [{ tool: pName, arguments: { value: disabledProbe.value, fail: false } }, 'Probe done.'],
      before: (agent) => {
        assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0);
        pSession = agent.id;
        const pt = 'present_' + unique;
        const snap = service.setStage({ groundTruth: [{ type: pt }], sessionId: agent.id, submitToolPrefix: pName.slice(0, -1) });
        assert.equal(snap.ready, true);
        assert.equal(snap.requiredCounts[pt], 1);
        assert.equal(snap.requiredCounts[pName.slice(-1)], undefined);
        assert.ok(!snap.presentTypes.includes(pName.slice(-1)), 'the same probe tool name must be a missing submit type while the plugin is enabled');
      }
    });
    const probeCall = r.events.find(e => e.type === 'tool/call' && e.data?.name === pName);
    assert.ok(probeCall?.data?.callId);
    const probeMessage = r.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === probeCall.data.callId)?.data?.message;
    const probeText = JSON.stringify(probeMessage);
    assert.ok(probeText.includes(GATE_MARKER), probeText);
    assert.ok(probeText.includes('present_' + unique + '=1'), probeText);
    assert.equal(probeRuns.count, 0, 'the missing-type submit probe must not execute while the plugin is enabled');
    assert.ok(!probeText.includes('observation'), probeText);
  } finally {
    try { if (pSession !== null) service.clearStage(pSession); } catch (_error) {}
  }
  assert.equal(disabledProbe.result.probeTool, pName, 'enabled and disabled controls must share the same synthetic probe tool name');
}
