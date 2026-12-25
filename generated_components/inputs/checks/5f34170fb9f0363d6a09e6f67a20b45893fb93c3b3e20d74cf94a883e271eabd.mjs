const PLUGIN = 'orchestration-fact-checker';
const SUBMIT_TOOL = 'orchestrationFactCheckerSubmit';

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

function extractAgent(payload) {
  const candidate = payload && typeof payload === 'object' && 'agent' in payload ? payload.agent : payload;
  return candidate && typeof candidate.id === 'string' ? candidate : null;
}

function releaseSubscription(off) {
  if (typeof off === 'function') {
    try { off(); } catch {}
  }
}

async function executeTool(ctx, toolName, args, agent) {
  const callId = 'chk-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {})
  });
  const hit = batch.results.find((r) => r.callId === callId);
  if (!hit || !hit.result) throw new Error('missing tool result for ' + toolName);
  return hit.result;
}

async function executeToolOk(ctx, assert, toolName, args, agent) {
  const item = await executeTool(ctx, toolName, args, agent);
  assert.equal(item.isError, false, (item.error && item.error.message) || ('tool failed: ' + toolName));
  return item.value;
}

async function cancelQuietly(ctx, handoffId) {
  if (typeof handoffId !== 'string' || handoffId === '') return;
  try { await executeTool(ctx, 'orchestrationFactCheckerCancel', { handoffId }); } catch {}
}

function findSingleToolResult(result, assert, toolName) {
  const calls = result.events.filter((e) => e.type === 'tool/call' && e.data && e.data.name === toolName);
  assert.equal(calls.length, 1, 'expected exactly one tool call for ' + toolName);
  const call = calls[0];
  assert.ok(typeof call.data.callId === 'string' && call.data.callId.length > 0, 'missing callId for ' + toolName);
  const resultEvent = result.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId);
  assert.ok(resultEvent, 'missing tool result for ' + toolName);
  const message = resultEvent.data.message;
  assert.notEqual(message.isError, true, 'tool error for ' + toolName);
  let args = null;
  try { args = JSON.parse(call.data.arguments); } catch { args = null; }
  return { call, args, message, payload: unwrap(message.content) };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);

  const initial = await executeToolOk(ctx, assert, 'orchestrationFactCheckerSwitch', {});
  assert.equal(typeof initial.enabled, 'boolean');
  const initialEnabled = initial.enabled;
  let activeHandoffId = null;
  let offCreated = null;
  const createdAgents = [];

  try {
    const switchedOff = await executeToolOk(ctx, assert, 'orchestrationFactCheckerSwitch', { enabled: false });
    assert.equal(switchedOff.enabled, false);

    const draftOff = 'Synthetic runtime draft OFF ' + globalThis.crypto.randomUUID();
    const disabled = await executeToolOk(ctx, assert, 'orchestrationFactCheckerHandoff', { draft: draftOff });
    assert.equal(disabled.checkerUsed, false);
    assert.equal(disabled.status, 'disabled');
    assert.equal(disabled.finalRecommendation, draftOff);
    assert.equal(disabled.checkerSessionId ?? null, null);
    assert.equal(disabled.isolationView ?? null, null);

    const badSwitch = await executeTool(ctx, 'orchestrationFactCheckerSwitch', { enabled: 'true' });
    assert.equal(badSwitch.isError, true);
    const badDraft = await executeTool(ctx, 'orchestrationFactCheckerHandoff', { draft: '   ' });
    assert.equal(badDraft.isError, true);

    const switchedOn = await executeToolOk(ctx, assert, 'orchestrationFactCheckerSwitch', { enabled: true });
    assert.equal(switchedOn.enabled, true);

    offCreated = ctx.on('agent/created', (payload) => {
      const agent = extractAgent(payload);
      if (agent) createdAgents.push(agent);
    });

    const priorMarker = 'PRIOR-RUNTIME-TRACE-' + globalThis.crypto.randomUUID();
    const draftOn = 'Synthetic runtime draft ON ' + globalThis.crypto.randomUUID();
    const handoff = await executeToolOk(ctx, assert, 'orchestrationFactCheckerHandoff', {
      draft: draftOn,
      priorToolOutputs: priorMarker,
      reasoningTrace: priorMarker
    });
    activeHandoffId = handoff.handoffId;

    assert.ok(typeof handoff.handoffId === 'string' && handoff.handoffId.length > 0);
    assert.equal(handoff.checkerUsed, true);
    assert.equal(handoff.status, 'checking');
    assert.ok(typeof handoff.checkerSessionId === 'string' && handoff.checkerSessionId.startsWith(PLUGIN + ':checker:'));
    assert.ok(handoff.isolationView, 'missing isolation view');
    assert.equal(handoff.isolationView.checkerSessionId, handoff.checkerSessionId);
    const injected = handoff.isolationView.injectedPrompt;
    assert.ok(typeof injected === 'string' && injected.length > 0);
    assert.ok(injected.includes(draftOn));
    assert.ok(injected.includes(handoff.handoffId));
    assert.ok(!injected.includes(priorMarker));
    assert.match(injected, /factual claims/i);
    assert.match(injected, /inconsistencies/i);
    assert.match(injected, /final version/i);

    const checkerAgent = createdAgents.find((a) => a.id === handoff.checkerSessionId);
    assert.ok(checkerAgent, 'independent fact-checker agent was not created by the handoff');
    assert.equal(checkerAgent.id, handoff.checkerSessionId);

    const beforeSubmit = await executeToolOk(ctx, assert, 'orchestrationFactCheckerCollect', { handoffId: handoff.handoffId });
    assert.equal(beforeSubmit.ok, false);
    assert.equal(beforeSubmit.status, 'checking');
    assert.equal(beforeSubmit.finalRecommendation ?? null, null);

    const finalText = 'Synthetic runtime checked final ' + globalThis.crypto.randomUUID();
    const submitted = await executeToolOk(ctx, assert, SUBMIT_TOOL, {
      handoffId: handoff.handoffId,
      finalRecommendation: finalText
    }, checkerAgent);
    assert.equal(submitted.accepted, true, 'assigned fact-checker agent submission was rejected: ' + (submitted.reason ?? 'no reason'));

    const afterSubmit = await executeToolOk(ctx, assert, 'orchestrationFactCheckerCollect', { handoffId: handoff.handoffId });
    assert.equal(afterSubmit.ok, true);
    assert.equal(afterSubmit.status, 'checked');
    assert.equal(afterSubmit.finalRecommendation, finalText);

    const canceled = await executeToolOk(ctx, assert, 'orchestrationFactCheckerCancel', { handoffId: handoff.handoffId });
    assert.equal(canceled.ok, true);
    assert.equal(canceled.stopped, true);
    activeHandoffId = null;

    const afterCancel = await executeToolOk(ctx, assert, 'orchestrationFactCheckerCollect', { handoffId: handoff.handoffId });
    assert.equal(afterCancel.ok, false);
    assert.equal(afterCancel.status, 'unknown');
  } finally {
    releaseSubscription(offCreated);
    offCreated = null;
    if (activeHandoffId) {
      await cancelQuietly(ctx, activeHandoffId);
      activeHandoffId = null;
    }
    try { await executeTool(ctx, 'orchestrationFactCheckerSwitch', { enabled: initialEnabled }); } catch {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);
  assert.equal(typeof runTask, 'function', 'runTask is required');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask is required for the unmounted baseline');

  const initialSwitch = await executeToolOk(ctx, assert, 'orchestrationFactCheckerSwitch', {});
  assert.equal(typeof initialSwitch.enabled, 'boolean');
  const initialEnabled = initialSwitch.enabled;

  let offCreated = null;
  let offSession = null;
  let activeHandoffId = null;
  const createdAgents = [];
  let mainAgentId = null;
  let enabledMainAgent = null;
  let capturedHandoffPayload = null;
  let checkerAgentRef = null;
  let integrationSubmitPromise = null;
  let integrationSubmitError = null;
  let integrationPreCollectItem = null;
  let integrationSubmitItem = null;

  const enabledFinalText = 'Synthetic checked final ' + globalThis.crypto.randomUUID();
  const priorTrace = 'PRIOR-ORCHESTRATOR-TRACE-' + globalThis.crypto.randomUUID();
  const priorTool = 'PRIOR-TOOL-OUTPUT-' + globalThis.crypto.randomUUID();
  const enabledDraft = 'Synthetic initial draft ENABLED ' + globalThis.crypto.randomUUID();

  try {
    createdAgents.length = 0;
    mainAgentId = null;
    offCreated = ctx.on('agent/created', (payload) => {
      const agent = extractAgent(payload);
      if (agent) createdAgents.push(agent);
    });

    const disabledDraft = 'Synthetic initial draft DISABLED ' + globalThis.crypto.randomUUID();
    const disabledRun = await runTask({
      prompt: 'Set the fact-checker switch off, hand off this synthetic draft, then finish with the draft: ' + disabledDraft,
      responses: [
        { tool: 'orchestrationFactCheckerSwitch', arguments: { enabled: false } },
        { tool: 'orchestrationFactCheckerHandoff', arguments: { draft: disabledDraft } },
        disabledDraft
      ],
      before: (agent) => { mainAgentId = agent.id; }
    });
    assert.ok(disabledRun && Array.isArray(disabledRun.requests) && Array.isArray(disabledRun.events));
    assert.ok(disabledRun.requests.length >= 3, 'disabled workflow did not complete expected model requests');

    const disabledSwitch = findSingleToolResult(disabledRun, assert, 'orchestrationFactCheckerSwitch');
    assert.ok(disabledSwitch.args && disabledSwitch.args.enabled === false);
    assert.equal(disabledSwitch.payload.enabled, false);

    const disabledHandoff = findSingleToolResult(disabledRun, assert, 'orchestrationFactCheckerHandoff');
    assert.ok(disabledHandoff.args && disabledHandoff.args.draft === disabledDraft);
    assert.equal(disabledHandoff.payload.checkerUsed, false);
    assert.equal(disabledHandoff.payload.status, 'disabled');
    assert.equal(disabledHandoff.payload.finalRecommendation, disabledDraft);
    assert.equal(disabledHandoff.payload.checkerSessionId ?? null, null);
    assert.equal(disabledHandoff.payload.isolationView ?? null, null);

    const unexpectedAgents = createdAgents.filter((a) => a.id !== mainAgentId);
    assert.equal(unexpectedAgents.length, 0, 'switch-off handoff created an extra agent: ' + unexpectedAgents.map((a) => a.id).join(','));

    releaseSubscription(offCreated);
    offCreated = null;

    const baselineDraft = 'Synthetic baseline direct draft ' + globalThis.crypto.randomUUID();
    const baselineRun = await runBaselineTask({
      prompt: 'Produce a synthetic initial recommendation directly without tools and without handing off.',
      responses: [baselineDraft]
    });
    assert.ok(baselineRun && Array.isArray(baselineRun.events) && Array.isArray(baselineRun.requests));
    assert.ok(baselineRun.requests.length >= 1, 'baseline workflow did not run');
    const baselineToolCalls = baselineRun.events.filter((e) => e.type === 'tool/call');
    assert.equal(baselineToolCalls.length, 0, 'unmounted baseline must not invoke any handoff or fact-checker tool');
    assert.ok(JSON.stringify(baselineRun.events).includes(baselineDraft), 'unmounted baseline did not directly output the draft');

    createdAgents.length = 0;
    mainAgentId = null;
    enabledMainAgent = null;
    capturedHandoffPayload = null;
    checkerAgentRef = null;
    integrationSubmitPromise = null;
    integrationSubmitError = null;
    integrationPreCollectItem = null;
    integrationSubmitItem = null;

    offCreated = ctx.on('agent/created', (payload) => {
      const agent = extractAgent(payload);
      if (agent) createdAgents.push(agent);
    });
    offSession = ctx.on('session/event', (session, event) => {
      if (!event || event.type !== 'tool/result') return;
      const message = event.data && event.data.message;
      if (!message || message.isError === true) return;
      const payload = unwrap(message.content);
      if (!payload || payload.checkerUsed !== true || typeof payload.handoffId !== 'string' || !payload.isolationView) return;
      const injected = payload.isolationView.injectedPrompt;
      if (typeof injected !== 'string' || !injected.includes(enabledDraft)) return;
      if (capturedHandoffPayload) return;
      capturedHandoffPayload = payload;
      activeHandoffId = payload.handoffId;
      const checker = createdAgents.find((a) => a.id === payload.checkerSessionId);
      if (!checker) return;
      checkerAgentRef = checker;
      integrationSubmitPromise = (async () => {
        integrationPreCollectItem = await executeTool(ctx, 'orchestrationFactCheckerCollect', { handoffId: payload.handoffId });
        integrationSubmitItem = await executeTool(ctx, SUBMIT_TOOL, {
          handoffId: payload.handoffId,
          finalRecommendation: enabledFinalText
        }, checker);
      })().catch((err) => {
        integrationSubmitError = err;
      });
    });

    const enabledRun = await runTask({
      prompt: 'Keep this prior orchestrator reasoning trace in mind: ' + priorTrace + '. Turn the fact-checker switch on, run the harmless observation tool, hand off the synthetic draft, and finish: ' + enabledDraft,
      responses: [
        { tool: 'orchestrationFactCheckerSwitch', arguments: { enabled: true } },
        { tool: '__med_probe__', arguments: { value: priorTool, fail: false } },
        { tool: 'orchestrationFactCheckerHandoff', arguments: { draft: enabledDraft } },
        { tool: '__med_probe__', arguments: { value: 'POST-HANDOFF-A-' + globalThis.crypto.randomUUID(), fail: false } },
        { tool: '__med_probe__', arguments: { value: 'POST-HANDOFF-B-' + globalThis.crypto.randomUUID(), fail: false } },
        'Synthetic enabled orchestrator completed.',
        'Synthetic checker completed.'
      ],
      before: (agent) => {
        enabledMainAgent = agent;
        mainAgentId = agent.id;
      }
    });

    releaseSubscription(offSession);
    offSession = null;
    releaseSubscription(offCreated);
    offCreated = null;

    assert.ok(enabledRun && Array.isArray(enabledRun.requests) && Array.isArray(enabledRun.events));
    assert.ok(enabledRun.requests.length >= 3, 'enabled workflow did not complete expected model requests');
    assert.ok(typeof mainAgentId === 'string' && mainAgentId.length > 0, 'missing main agent identity');
    assert.ok(enabledMainAgent && enabledMainAgent.id === mainAgentId, 'missing real main agent handle');

    const enabledSwitch = findSingleToolResult(enabledRun, assert, 'orchestrationFactCheckerSwitch');
    assert.ok(enabledSwitch.args && enabledSwitch.args.enabled === true);
    assert.equal(enabledSwitch.payload.enabled, true);

    const enabledHandoff = findSingleToolResult(enabledRun, assert, 'orchestrationFactCheckerHandoff');
    assert.ok(enabledHandoff.args && enabledHandoff.args.draft === enabledDraft);
    const enabledPayload = enabledHandoff.payload;
    assert.equal(enabledPayload.checkerUsed, true);
    assert.equal(enabledPayload.status, 'checking');
    assert.equal(enabledPayload.finalRecommendation ?? null, null);
    assert.ok(typeof enabledPayload.handoffId === 'string' && enabledPayload.handoffId.length > 0);
    assert.ok(typeof enabledPayload.checkerSessionId === 'string');
    assert.ok(enabledPayload.checkerSessionId.startsWith(PLUGIN + ':checker:'));
    assert.ok(enabledPayload.isolationView, 'missing isolation view');
    assert.equal(enabledPayload.isolationView.checkerSessionId, enabledPayload.checkerSessionId);
    const injected = enabledPayload.isolationView.injectedPrompt;
    assert.ok(typeof injected === 'string' && injected.length > 0);
    assert.ok(injected.includes(enabledDraft));
    assert.ok(injected.includes(enabledPayload.handoffId));
    assert.ok(!injected.includes(priorTrace));
    assert.ok(!injected.includes(priorTool));
    assert.match(injected, /factual claims/i);
    assert.match(injected, /inconsistencies/i);
    assert.match(injected, /final version/i);

    assert.ok(capturedHandoffPayload, 'handoff result event was not observed');
    assert.equal(capturedHandoffPayload.handoffId, enabledPayload.handoffId);
    assert.equal(activeHandoffId, enabledPayload.handoffId);

    const checkerAgent = checkerAgentRef ?? createdAgents.find((a) => a.id === enabledPayload.checkerSessionId);
    assert.ok(checkerAgent, 'independent fact-checker agent was not created');
    assert.equal(checkerAgent.id, enabledPayload.checkerSessionId);
    assert.notEqual(checkerAgent.id, mainAgentId);

    const priorProbeCall = enabledRun.events.find((e) => {
      if (e.type !== 'tool/call' || !e.data) return false;
      try {
        const args = JSON.parse(e.data.arguments);
        return args && args.value === priorTool;
      } catch { return false; }
    });
    assert.ok(priorProbeCall, 'prior orchestrator tool output was not produced');
    if (enabledRun.probeTool) assert.equal(priorProbeCall.data.name, enabledRun.probeTool);
    const priorProbeResult = enabledRun.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === priorProbeCall.data.callId);
    assert.ok(priorProbeResult, 'prior probe tool result was not observed');
    const priorResultText = JSON.stringify(priorProbeResult.data.message.content) || '';
    assert.ok(priorResultText.includes(priorTool), 'prior tool output did not contain the marker');

    assert.ok(integrationSubmitPromise, 'fact-checker submission was not initiated through the created agent');
    await integrationSubmitPromise;
    assert.ok(!integrationSubmitError, integrationSubmitError ? String(integrationSubmitError.message || integrationSubmitError) : '');

    assert.ok(integrationPreCollectItem, 'missing pre-submit collect result');
    assert.equal(integrationPreCollectItem.isError, false, (integrationPreCollectItem.error && integrationPreCollectItem.error.message) || 'pre-submit collect failed');
    assert.equal(integrationPreCollectItem.value.ok, false);
    assert.equal(integrationPreCollectItem.value.status, 'checking');
    assert.equal(integrationPreCollectItem.value.finalRecommendation ?? null, null);

    assert.ok(integrationSubmitItem, 'missing fact-checker submit tool result');
    assert.equal(integrationSubmitItem.isError, false, (integrationSubmitItem.error && integrationSubmitItem.error.message) || 'fact-checker submit failed');
    assert.equal(integrationSubmitItem.value.accepted, true, 'fact-checker submission was rejected: ' + (integrationSubmitItem.value.reason ?? 'no reason'));

    const afterSubmit = await executeToolOk(ctx, assert, 'orchestrationFactCheckerCollect', { handoffId: enabledPayload.handoffId });
    assert.equal(afterSubmit.ok, true);
    assert.equal(afterSubmit.status, 'checked');
    assert.equal(afterSubmit.finalRecommendation, enabledFinalText);

    const checkerSession = await ctx.sessionQuery.readSession(checkerAgent.id);
    assert.ok(checkerSession, 'checker session was not created');
    const checkerSessionText = JSON.stringify(checkerSession) || '';
    assert.ok(checkerSessionText.includes(enabledDraft), 'checker visible context does not include the initial draft');
    assert.ok(checkerSessionText.includes(enabledPayload.handoffId), 'checker visible context does not include the handoff id');
    assert.ok(!checkerSessionText.includes(priorTrace), 'checker visible context leaked orchestrator reasoning trace');
    assert.ok(!checkerSessionText.includes(priorTool), 'checker visible context leaked prior tool output');

    const canceled = await executeToolOk(ctx, assert, 'orchestrationFactCheckerCancel', { handoffId: enabledPayload.handoffId });
    assert.equal(canceled.ok, true);
    assert.equal(canceled.stopped, true);
    activeHandoffId = null;

    const afterCancel = await executeToolOk(ctx, assert, 'orchestrationFactCheckerCollect', { handoffId: enabledPayload.handoffId });
    assert.equal(afterCancel.ok, false);
    assert.equal(afterCancel.status, 'unknown');
  } finally {
    releaseSubscription(offSession);
    offSession = null;
    releaseSubscription(offCreated);
    offCreated = null;
    if (activeHandoffId) {
      await cancelQuietly(ctx, activeHandoffId);
      activeHandoffId = null;
    }
    try { await executeTool(ctx, 'orchestrationFactCheckerSwitch', { enabled: initialEnabled }); } catch {}
  }
}
