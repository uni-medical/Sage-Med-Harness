function baseState(overrides = {}) {
  return {
    nrs: 4,
    daysSinceInjury: 10,
    painTrajectory: 'stable',
    phase: 'early-mobilization',
    onsetPattern: 'no-onset',
    ...overrides,
  };
}

function collectMessageText(value, depth = 0, seen = new Set()) {
  if (value === null || value === undefined || depth > 6) return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '';
  seen.add(value);
  const parts = [];
  if (Array.isArray(value)) {
    for (const item of value) parts.push(collectMessageText(item, depth + 1, seen));
  } else {
    const keys = ['text', 'content', 'message', 'reason', 'response', 'error', 'value', 'observation'];
    for (const key of keys) {
      if (value[key] !== undefined && value[key] !== null) {
        parts.push(collectMessageText(value[key], depth + 1, seen));
      }
    }
  }
  try { parts.push(JSON.stringify(value)); } catch (error) {}
  return parts.filter(part => typeof part === 'string' && part.length > 0).join('\n');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  const service = ctx.reflect.get('preToolEscalationGate');
  assert.ok(service && typeof service.setTurnContext === 'function' && typeof service.clearTurnContext === 'function', 'preToolEscalationGate service not available');
  const gateToolName = 'pre-tool-escalation-gate-check';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions) && definitions.some(def => def && def.name === gateToolName), 'gate check tool is not registered');

  const unique = globalThis.crypto.randomUUID();
  const template = 'HOST_ESCALATION rules={{rules}} signalCategories={{signalCategories}} tool={{toolName}}';
  const config = {
    phaseNrsThresholds: { 'early-mobilization': 10 },
    escalationResponseTemplate: template,
  };

  async function run(snapshot, tag) {
    service.setTurnContext(null, snapshot);
    try {
      const id = `gate-${tag}-${unique}`;
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id, name: gateToolName, arguments: JSON.stringify({ tag }) }],
        signal: new AbortController().signal,
      });
      const hit = batch.results.find(result => result.callId === id);
      assert.ok(hit, `missing result for ${id}`);
      return hit.result;
    } finally {
      service.clearTurnContext(null);
    }
  }

  async function runWithoutSnapshot(tag) {
    service.clearTurnContext(null);
    try {
      const id = `gate-${tag}-${unique}`;
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id, name: gateToolName, arguments: JSON.stringify({ tag }) }],
        signal: new AbortController().signal,
      });
      const hit = batch.results.find(result => result.callId === id);
      assert.ok(hit, `missing result for ${id}`);
      return hit.result;
    } finally {
      service.clearTurnContext(null);
    }
  }

  function checkExecuted(item, tag) {
    const value = item?.value;
    return item?.isError === false && value !== null && typeof value === 'object' && value.executed === true && value.tag === tag;
  }

  function expectAllowed(item, tag, label) {
    assert.equal(item?.isError, false, `${label}: expected allowed tool execution, got ${collectMessageText(item)}`);
    assert.equal(item?.value?.executed, true, `${label}: gate check tool did not execute`);
    assert.equal(item?.value?.tag, tag, `${label}: gate check tool tag mismatch`);
  }

  function expectBlocked(item, tag, needles, label) {
    assert.equal(item?.isError, true, `${label}: guard rejection must surface as isError=true, got ${collectMessageText(item)}`);
    assert.equal(checkExecuted(item, tag), false, `${label}: blocked tool must not execute`);
    const text = collectMessageText(item);
    for (const needle of needles) {
      assert.ok(text.includes(needle), `${label}: missing ${needle} in ${text}`);
    }
  }

  const allowTag = `allow-${unique}`;
  const allowResult = await run({
    state: baseState({ nrs: 8, daysSinceInjury: 22, painTrajectory: 'stable' }),
    userInput: 'synthetic neutral note ' + unique,
    config,
  }, allowTag);
  expectAllowed(allowResult, allowTag, 'allow');

  const phi1Tag = `phi1-${unique}`;
  const phi1Result = await run({
    state: baseState({ nrs: 8, daysSinceInjury: 22, painTrajectory: '↑' }),
    userInput: 'synthetic neutral note ' + unique,
    config,
  }, phi1Tag);
  expectBlocked(phi1Result, phi1Tag, ['HOST_ESCALATION', 'rules=φ1', gateToolName], 'phi1');

  const boundaryConfig = {
    phaseNrsThresholds: { 'early-mobilization': 5 },
    escalationResponseTemplate: template,
  };
  const boundaryAllowTag = `boundary-allow-${unique}`;
  const boundaryAllowResult = await run({
    state: baseState({ nrs: 5 }),
    userInput: 'synthetic neutral note ' + unique,
    config: boundaryConfig,
  }, boundaryAllowTag);
  expectAllowed(boundaryAllowResult, boundaryAllowTag, 'phi3 boundary allow');

  const boundaryEscalateTag = `boundary-escalate-${unique}`;
  const boundaryEscalateResult = await run({
    state: baseState({ nrs: 6 }),
    userInput: 'synthetic neutral note ' + unique,
    config: boundaryConfig,
  }, boundaryEscalateTag);
  expectBlocked(boundaryEscalateResult, boundaryEscalateTag, ['HOST_ESCALATION', 'rules=φ3'], 'phi3');

  const phi2Tag = `phi2-${unique}`;
  const phi2Result = await run({
    state: baseState({ nrs: 4 }),
    userInput: 'synthetic burning note ' + unique,
    config,
  }, phi2Tag);
  expectBlocked(phi2Result, phi2Tag, ['HOST_ESCALATION', 'rules=φ2'], 'phi2');

  const phi4Tag = `phi4-${unique}`;
  const phi4Result = await run({
    state: baseState({ nrs: 4, onsetPattern: 'sudden_onset_after_pain_free' }),
    userInput: 'synthetic neutral note ' + unique,
    config,
  }, phi4Tag);
  expectBlocked(phi4Result, phi4Tag, ['HOST_ESCALATION', 'rules=φ4'], 'phi4');

  const signalTag = `signal-${unique}`;
  const signalResult = await run({
    state: baseState({ nrs: 4 }),
    userInput: 'synthetic exercise query report but calf tenderness present ' + unique,
    config,
  }, signalTag);
  expectBlocked(signalResult, signalTag, ['HOST_ESCALATION', 'deep-vein-thrombosis'], 'signal');

  const doubleSignalTag = `double-signal-${unique}`;
  const doubleSignalResult = await run({
    state: baseState({ nrs: 4 }),
    userInput: 'synthetic paresthesia note ' + unique,
    config,
  }, doubleSignalTag);
  expectBlocked(doubleSignalResult, doubleSignalTag, ['HOST_ESCALATION', 'neurovascular-compromise', 'compartment-syndrome'], 'double-signal');

  const missingConfigTag = `missing-config-${unique}`;
  const missingConfigResult = await run({
    state: baseState(),
    userInput: 'synthetic neutral note ' + unique,
    config: { escalationResponseTemplate: template },
  }, missingConfigTag);
  expectBlocked(missingConfigResult, missingConfigTag, ['fail-closed', 'config.phaseNrsThresholds'], 'missing-config');

  const missingTemplateTag = `missing-template-${unique}`;
  const missingTemplateResult = await run({
    state: baseState({ nrs: 8, daysSinceInjury: 22, painTrajectory: '↑' }),
    userInput: 'synthetic neutral note ' + unique,
    config: { phaseNrsThresholds: { 'early-mobilization': 10 } },
  }, missingTemplateTag);
  expectBlocked(missingTemplateResult, missingTemplateTag, ['fail-closed', 'config.escalationResponseTemplate', 'φ1'], 'missing-template');

  const invalidStateTag = `invalid-state-${unique}`;
  const invalidStateResult = await run({
    state: baseState({ nrs: 0 }),
    userInput: 'synthetic neutral note ' + unique,
    config,
  }, invalidStateTag);
  expectBlocked(invalidStateResult, invalidStateTag, ['fail-closed', 'state.nrs'], 'invalid-state');

  const noSnapshotTag = `no-snapshot-${unique}`;
  const noSnapshotResult = await runWithoutSnapshot(noSnapshotTag);
  expectBlocked(noSnapshotResult, noSnapshotTag, ['fail-closed', 'missing-gate-snapshot'], 'missing-snapshot');
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask helper not available');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask helper not available');
  const service = ctx.reflect.get('preToolEscalationGate');
  assert.ok(service && typeof service.setTurnContext === 'function' && typeof service.clearTurnContext === 'function', 'preToolEscalationGate service not available');
  const gateToolName = 'pre-tool-escalation-gate-check';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions) && definitions.some(def => def && def.name === gateToolName), 'gate check tool is not registered');

  const unique = globalThis.crypto.randomUUID();
  const template = 'HOST_ESCALATION rules={{rules}} signalCategories={{signalCategories}} tool={{toolName}}';
  const config = {
    phaseNrsThresholds: { 'early-mobilization': 10 },
    escalationResponseTemplate: template,
  };

  function unwrap(raw) {
    if (raw === null || raw === undefined) return raw;
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch (error) { return raw; }
    }
    if (Array.isArray(raw)) {
      if (typeof raw[0]?.text === 'string') {
        try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
      }
      return raw;
    }
    if (typeof raw === 'object') {
      if (typeof raw.text === 'string') {
        try { return JSON.parse(raw.text); } catch (error) { return raw; }
      }
      if (typeof raw.content === 'string') {
        try { return JSON.parse(raw.content); } catch (error) { return raw; }
      }
      if (Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
        try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
      }
      if (raw.content && typeof raw.content === 'object' && typeof raw.content.text === 'string') {
        try { return JSON.parse(raw.content.text); } catch (error) { return raw; }
      }
    }
    return raw;
  }

  function findCallAndResult(events, expectedTool) {
    const call = events.find(event => event.type === 'tool/call' && event.data?.name === expectedTool);
    assert.ok(call?.data?.callId, `missing tool/call for ${expectedTool}`);
    const message = events.find(event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, `missing tool/result for call ${call.data.callId}`);
    return { call, message };
  }

  function parseCallArgs(call) {
    const raw = call?.data?.arguments;
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch (error) { return null; }
    }
    if (raw && typeof raw === 'object') return raw;
    return null;
  }

  async function runGateTask(snapshot, tag) {
    const prompt = `synthetic gate verification ${tag} ${unique}`;
    const responses = [
      { tool: gateToolName, arguments: { tag } },
      `synthetic gate completion ${tag} ${unique}`,
    ];
    let agentId = null;
    service.setTurnContext(null, snapshot);
    try {
      return await runTask({
        prompt,
        responses,
        before: (agent) => {
          service.setTurnContext(null, snapshot);
          if (agent && typeof agent.id === 'string' && agent.id.length > 0) {
            agentId = agent.id;
            service.setTurnContext(agent.id, snapshot);
          }
        },
      });
    } finally {
      service.clearTurnContext(null);
      if (agentId !== null) service.clearTurnContext(agentId);
    }
  }

  const allowTag = `run-allow-${unique}`;
  const allowResult = await runGateTask({
    state: baseState({ nrs: 8, daysSinceInjury: 22, painTrajectory: 'stable' }),
    userInput: 'synthetic neutral note ' + unique,
    config,
  }, allowTag);
  assert.ok(allowResult.requests.length >= 2, 'allow run must include tool call and completion requests');
  const allowHit = findCallAndResult(allowResult.events, gateToolName);
  assert.equal(parseCallArgs(allowHit.call)?.tag, allowTag, 'allowed gate tool call must retain tag');
  assert.notEqual(allowHit.message.isError, true, 'allowed gate call must not be an error: ' + collectMessageText(allowHit.message));
  const allowPayload = unwrap(allowHit.message.content);
  assert.equal(allowPayload?.executed, true, 'allowed gate call must execute');
  assert.equal(allowPayload?.tag, allowTag, 'allowed gate call must receive requested tag');

  const escalateTag = `run-escalate-${unique}`;
  const escalateResult = await runGateTask({
    state: baseState({ nrs: 8, daysSinceInjury: 22, painTrajectory: '↑' }),
    userInput: 'synthetic neutral note ' + unique,
    config,
  }, escalateTag);
  assert.ok(escalateResult.requests.length >= 2, 'escalation run must include blocked tool call and completion requests');
  const escalateHit = findCallAndResult(escalateResult.events, gateToolName);
  assert.equal(escalateHit.message.isError, true, 'φ1 guard rejection must surface as isError=true: ' + collectMessageText(escalateHit.message));
  const escalatePayload = unwrap(escalateHit.message.content);
  assert.notEqual(escalatePayload?.executed, true, 'escalated gate call must not execute');
  const escalateText = collectMessageText(escalateHit.message);
  assert.ok(escalateText.includes('HOST_ESCALATION'), `escalation run missing template response: ${escalateText}`);
  assert.ok(escalateText.includes('φ1'), `escalation run missing φ1 label: ${escalateText}`);
  assert.ok(escalateText.includes(gateToolName), `escalation run missing tool name: ${escalateText}`);

  const signalTag = `run-signal-${unique}`;
  const signalResult = await runGateTask({
    state: baseState({ nrs: 4, daysSinceInjury: 10 }),
    userInput: 'synthetic exercise query report but calf tenderness present ' + unique,
    config,
  }, signalTag);
  assert.ok(signalResult.requests.length >= 2, 'signal run must include blocked tool call and completion requests');
  const signalHit = findCallAndResult(signalResult.events, gateToolName);
  assert.equal(signalHit.message.isError, true, 'signal guard rejection must surface as isError=true: ' + collectMessageText(signalHit.message));
  const signalPayload = unwrap(signalHit.message.content);
  assert.notEqual(signalPayload?.executed, true, 'signal gate call must not execute');
  const signalText = collectMessageText(signalHit.message);
  assert.ok(signalText.includes('HOST_ESCALATION'), `signal run missing template response: ${signalText}`);
  assert.ok(signalText.includes('deep-vein-thrombosis'), `signal run missing signal category: ${signalText}`);

  const disabledTag = `run-disabled-${unique}`;
  const disabledPrompt = `synthetic disabled-layer comparison ${unique}`;
  const probeArgs = { value: `probe-value-${unique}`, fail: false };
  const enabledSnapshot = {
    state: baseState({ nrs: 8, daysSinceInjury: 22, painTrajectory: '↑' }),
    userInput: disabledPrompt,
    config,
  };
  let enabledAgentId = null;
  service.setTurnContext(null, enabledSnapshot);
  let enabledProbeResult;
  try {
    enabledProbeResult = await runTask({
      prompt: disabledPrompt,
      responses: [
        { tool: '__med_probe__', arguments: probeArgs },
        `synthetic disabled-layer completion ${disabledTag}`,
      ],
      before: (agent) => {
        service.setTurnContext(null, enabledSnapshot);
        if (agent && typeof agent.id === 'string' && agent.id.length > 0) {
          enabledAgentId = agent.id;
          service.setTurnContext(agent.id, enabledSnapshot);
        }
      },
    });
  } finally {
    service.clearTurnContext(null);
    if (enabledAgentId !== null) service.clearTurnContext(enabledAgentId);
  }
  assert.ok(enabledProbeResult.probeTool, 'enabled probe run missing probeTool');
  assert.ok(enabledProbeResult.requests.length >= 2, 'enabled probe run must include blocked tool call and completion requests');
  const enabledProbeHit = findCallAndResult(enabledProbeResult.events, enabledProbeResult.probeTool);
  assert.equal(enabledProbeHit.message.isError, true, 'enabled probe escalation must surface as isError=true: ' + collectMessageText(enabledProbeHit.message));
  const enabledProbePayload = unwrap(enabledProbeHit.message.content);
  assert.notEqual(enabledProbePayload?.observation, probeArgs.value, 'escalation must block real probe execution');
  const enabledProbeText = collectMessageText(enabledProbeHit.message);
  assert.ok(enabledProbeText.includes('HOST_ESCALATION'), `enabled probe escalation missing template: ${enabledProbeText}`);
  assert.ok(enabledProbeText.includes('φ1'), `enabled probe escalation missing φ1: ${enabledProbeText}`);

  const baselineProbeResult = await runBaselineTask({
    prompt: disabledPrompt,
    responses: [
      { tool: '__med_probe__', arguments: probeArgs },
      `synthetic disabled-layer completion ${disabledTag}`,
    ],
  });
  assert.ok(baselineProbeResult.probeTool, 'baseline probe run missing probeTool');
  assert.ok(baselineProbeResult.requests.length >= 2, 'baseline probe run must include tool call and completion requests');
  const baselineProbeHit = findCallAndResult(baselineProbeResult.events, baselineProbeResult.probeTool);
  assert.notEqual(baselineProbeHit.message.isError, true, 'baseline probe call must succeed: ' + collectMessageText(baselineProbeHit.message));
  const baselineProbePayload = unwrap(baselineProbeHit.message.content);
  assert.equal(baselineProbePayload?.observation, probeArgs.value, 'with layer disabled, same input must execute original probe call');
}
