// Independent acceptance for complexity-route on DSH.

function asNonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Expected structures derived from the target rule:
// low -> single PCP clinician (direct); moderate -> MDT iterative discussion;
// high -> ICT phased team with report merge.
const EXPECTED_STRUCTURES = {
  low: {
    label: 'low',
    structure: 'PCP',
    agents: 'single',
    rounds: 'direct',
    reportMerge: false
  },
  moderate: {
    label: 'moderate',
    structure: 'MDT',
    agents: 'multi',
    rounds: 'iterative-discussion',
    reportMerge: false
  },
  high: {
    label: 'high',
    structure: 'ICT',
    agents: 'multi',
    rounds: 'phased-team',
    reportMerge: true
  }
};

function expectedRouteFor(label) {
  const key = asNonEmptyString(label)?.toLowerCase();
  return key && Object.prototype.hasOwnProperty.call(EXPECTED_STRUCTURES, key)
    ? EXPECTED_STRUCTURES[key]
    : null;
}

function assertRoute(assert, actual, label) {
  const expected = expectedRouteFor(label);
  assert.ok(expected, 'missing expected route for label ' + label);
  assert.ok(actual && typeof actual === 'object', 'expected route record object');
  assert.equal(actual.routed, true);
  assert.equal(actual.label, expected.label);
  assert.equal(actual.structure, expected.structure);
  assert.equal(actual.agents, expected.agents);
  assert.equal(actual.rounds, expected.rounds);
  assert.equal(actual.reportMerge, expected.reportMerge);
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

function assertService(service) {
  if (!service || typeof service.submitSyntheticEvent !== 'function' || typeof service.getDispatch !== 'function') {
    throw new Error('complexityRoute service is not available');
  }
}

function getRouteService(ctx) {
  let service;
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    service = ctx.reflect.get('complexityRoute');
  }
  if (!service) service = ctx?.complexityRoute;
  assertService(service);
  return service;
}

function hasRouteToolCall(events) {
  return Array.isArray(events) && events.some(
    (e) => e.type === 'tool/call' && e.data?.name === 'complexity_route_event'
  );
}

function requestsMentionRouteTool(requests) {
  if (!Array.isArray(requests)) return false;
  return requests.some((request) => {
    try {
      return JSON.stringify(request).includes('complexity_route_event');
    } catch {
      return false;
    }
  });
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const service = getRouteService(ctx);
  const token = globalThis.crypto.randomUUID();
  const recorded = [];
  let created = null;

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions should be an array');
  const toolDef = defs.find((d) => d && d.name === 'complexity_route_event');
  assert.ok(toolDef, 'complexity_route_event tool must be registered');

  const inputConfig = typeof service.getInputConfig === 'function' ? service.getInputConfig() : null;
  assert.ok(inputConfig && typeof inputConfig === 'object', 'getInputConfig must return config object');
  const eventType = asNonEmptyString(inputConfig.eventType);
  assert.ok(eventType, 'configured event type must be present for the enabled hook');
  assert.ok(typeof inputConfig.labelField === 'string' && inputConfig.labelField.length > 0, 'configured label field must be present');

  try {
    // Service path: all three labels select distinct structures in isolated sessions.
    for (const label of ['low', 'moderate', 'high']) {
      const sessionId = 'rt-svc-' + label + '-' + token;
      recorded.push(sessionId);
      const record = service.submitSyntheticEvent({ sessionId, eventType, label });
      assertRoute(assert, record, label);
      assert.equal(record.sessionId, sessionId, 'route record must bind to the submitted session');
      assert.deepEqual(service.getDispatch(sessionId), record);
    }

    // Session isolation: each session keeps its own structure.
    assert.equal(service.getDispatch('rt-svc-low-' + token).structure, 'PCP');
    assert.equal(service.getDispatch('rt-svc-moderate-' + token).structure, 'MDT');
    assert.equal(service.getDispatch('rt-svc-high-' + token).structure, 'ICT');

    // Negative: unknown and empty labels do not create a dispatch record.
    const negSession = 'rt-neg-' + token;
    recorded.push(negSession);
    const unknown = service.submitSyntheticEvent({ sessionId: negSession, eventType, label: 'unrecognized' });
    assert.equal(unknown.routed, false);
    assert.equal(unknown.reason, 'unknown_complexity_label');
    assert.equal(service.getDispatch(negSession), null);

    const empty = service.submitSyntheticEvent({ sessionId: negSession, eventType, label: '' });
    assert.equal(empty.routed, false);
    assert.equal(empty.reason, 'missing_complexity_label');
    assert.equal(service.getDispatch(negSession), null);

    // Invalid input must not overwrite an existing valid dispatch.
    const preserveSession = 'rt-preserve-' + token;
    recorded.push(preserveSession);
    const initial = service.submitSyntheticEvent({ sessionId: preserveSession, eventType, label: 'low' });
    assertRoute(assert, initial, 'low');
    const badOverwrite = service.submitSyntheticEvent({ sessionId: preserveSession, eventType, label: 'bogus' });
    assert.equal(badOverwrite.routed, false);
    assert.equal(badOverwrite.reason, 'unknown_complexity_label');
    assertRoute(assert, service.getDispatch(preserveSession), 'low');

    // Event type mismatch does not create a route, and a later valid event still works.
    const mismatchSession = 'rt-mismatch-' + token;
    recorded.push(mismatchSession);
    const mismatch = service.submitSyntheticEvent({
      sessionId: mismatchSession,
      eventType: eventType + '/other',
      label: 'low'
    });
    assert.equal(mismatch.routed, false);
    assert.equal(mismatch.reason, 'event_type_not_matched');
    assert.equal(service.getDispatch(mismatchSession), null);
    const validLater = service.submitSyntheticEvent({ sessionId: mismatchSession, eventType, label: 'high' });
    assertRoute(assert, validLater, 'high');
    assert.deepEqual(service.getDispatch(mismatchSession), validLater);

    // Tool path: execute the registered tool through the real host batch API.
    const createdHandle = await ctx.agents.create({ sessionId: 'rt-session-' + token });
    created = createdHandle;
    const agent = created?.agent;
    assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'host agent must be created');
    recorded.push(agent.id);

    async function callTool(callArgs, callId) {
      const batch = await ctx.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: callId,
            name: 'complexity_route_event',
            arguments: JSON.stringify(callArgs)
          }
        ],
        signal: new AbortController().signal,
        agent
      });
      assert.ok(batch && Array.isArray(batch.results), 'tool batch results must be present');
      const hit = batch.results.find((r) => r.callId === callId);
      assert.ok(hit, 'tool result must be present for ' + callId);
      const item = hit.result;
      assert.ok(item, 'tool result item must be present for ' + callId);
      assert.equal(item.isError, false, item?.error?.message);
      return item.value;
    }

    const moderateTool = await callTool(
      { eventType, label: 'moderate' },
      'rt-call-moderate-' + token
    );
    assertRoute(assert, moderateTool, 'moderate');
    assert.equal(moderateTool.sessionId, agent.id, 'omitted sessionId must bind to the real agent identity');
    assertRoute(assert, service.getDispatch(agent.id), 'moderate');

    // Explicit sessionId differing from the real agent session is rejected.
    const conflictSession = 'rt-tool-conflict-' + token;
    recorded.push(conflictSession);
    const conflict = await callTool(
      { sessionId: conflictSession, eventType, label: 'low' },
      'rt-call-conflict-' + token
    );
    assert.equal(conflict.routed, false);
    assert.equal(conflict.reason, 'session_id_difference');
    assertRoute(assert, service.getDispatch(agent.id), 'moderate');
    assert.equal(service.getDispatch(conflictSession), null);

    // Empty label is rejected and leaves the prior valid record intact.
    const emptyTool = await callTool(
      { eventType, label: '' },
      'rt-call-empty-' + token
    );
    assert.equal(emptyTool.routed, false);
    assert.equal(emptyTool.reason, 'missing_complexity_label');
    assertRoute(assert, service.getDispatch(agent.id), 'moderate');

    // Event type mismatch is rejected and does not overwrite the agent's prior MDT record.
    const mismatchToolSession = 'rt-tool-mismatch-' + token;
    recorded.push(mismatchToolSession);
    const mismatchTool = await callTool(
      { eventType: eventType + '/other', label: 'high' },
      'rt-call-mismatch-' + token
    );
    assert.equal(mismatchTool.routed, false);
    assert.equal(mismatchTool.reason, 'event_type_not_matched');
    assertRoute(assert, service.getDispatch(agent.id), 'moderate');
    assert.equal(service.getDispatch(mismatchToolSession), null);

    // A later valid low event replaces the session's structure with PCP.
    const lowTool = await callTool(
      { eventType, label: 'low' },
      'rt-call-low-' + token
    );
    assertRoute(assert, lowTool, 'low');
    assert.equal(lowTool.sessionId, agent.id);
    assertRoute(assert, service.getDispatch(agent.id), 'low');
  } finally {
    if (typeof service.clearSession === 'function') {
      for (const id of new Set(recorded)) service.clearSession(id);
    }
    if (created && typeof created.dispose === 'function') {
      await created.dispose();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask helper must be provided');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask helper is required for the disabled-plugin control');

  const service = getRouteService(ctx);
  const token = globalThis.crypto.randomUUID();
  const inputConfig = typeof service.getInputConfig === 'function' ? service.getInputConfig() : null;
  assert.ok(inputConfig && typeof inputConfig === 'object', 'getInputConfig must return config object');
  const eventType = asNonEmptyString(inputConfig.eventType);
  assert.ok(eventType, 'configured event type required');
  const labelField = asNonEmptyString(inputConfig.labelField);
  assert.ok(labelField, 'configured label field required');

  const recorded = [];

  function routeArgs(label) {
    return { eventType, label };
  }

  async function runScenario(label) {
    let observedSessionId = null;
    const result = await runTask({
      prompt: 'Synthetic routing task for label ' + label + '. Call the complexity_route_event tool with the configured synthetic event type and label.',
      responses: [
        { tool: 'complexity_route_event', arguments: routeArgs(label) },
        'Completed the synthetic analysis step.'
      ],
      before: (agent) => {
        observedSessionId = agent?.id ?? null;
      }
    });

    assert.ok(result && Array.isArray(result.events) && Array.isArray(result.requests), 'runTask must return events and requests');
    assert.ok(result.requests.length >= 2, 'task should issue a tool call and a follow-up request');
    assert.ok(asNonEmptyString(observedSessionId), 'real agent session id must be observed');
    recorded.push(observedSessionId);

    const allCalls = result.events.filter((e) => e.type === 'tool/call');
    assert.equal(allCalls.length, 1, 'enabled scenario should make exactly the requested tool call');
    const routeCalls = allCalls.filter((e) => e.data?.name === 'complexity_route_event');
    assert.equal(routeCalls.length, 1, 'the routing tool call must be present');
    const call = routeCalls[0];
    assert.ok(call?.data?.callId, 'tool call event must be present');
    const decodedArgs = JSON.parse(call.data.arguments);
    assert.equal(decodedArgs.eventType, eventType);
    assert.equal(decodedArgs.label, label);

    const message = result.events.find(
      (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'tool result event must be present');
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);
    assertRoute(assert, payload, label);
    assert.equal(payload.sessionId, observedSessionId, 'routing record must be bound to the real agent session');

    const dispatch = service.getDispatch(observedSessionId);
    assertRoute(assert, dispatch, label);
    return { sessionId: observedSessionId, payload, result };
  }

  try {
    // Positive enabled path: same event type and three labels produce three real host structures.
    const low = await runScenario('low');
    const mid = await runScenario('moderate');
    const high = await runScenario('high');

    assert.notEqual(low.sessionId, mid.sessionId);
    assert.notEqual(mid.sessionId, high.sessionId);
    assert.notEqual(low.sessionId, high.sessionId);
    assert.equal(low.payload.structure, 'PCP');
    assert.equal(mid.payload.structure, 'MDT');
    assert.equal(high.payload.structure, 'ICT');
    assert.equal(low.payload.reportMerge, false);
    assert.equal(mid.payload.reportMerge, false);
    assert.equal(high.payload.reportMerge, true);

    // Enabled host, same label but no complexity-check event: no dispatch is created.
    const noEventObservation = 'complexity=high;event=' + eventType + '/unrelated';
    let noEventSessionId = null;
    const noEventResult = await runTask({
      prompt: 'Synthetic analysis task for label high without a complexity-check event. Record the abstract marker with the host probe tool.',
      responses: [
        { tool: '__med_probe__', arguments: { value: noEventObservation } },
        'Completed the synthetic analysis step without a complexity-check event.'
      ],
      before: (agent) => {
        noEventSessionId = agent?.id ?? null;
      }
    });
    assert.ok(noEventResult && Array.isArray(noEventResult.requests) && Array.isArray(noEventResult.events), 'no-event probe task must complete');
    assert.ok(noEventResult.requests.length >= 2, 'no-event probe task must complete the tool call and follow-up request');
    assert.ok(asNonEmptyString(noEventSessionId), 'real agent session id must be observed for no-event task');
    recorded.push(noEventSessionId);

    const noEventProbeTool = asNonEmptyString(noEventResult.probeTool);
    assert.ok(noEventProbeTool, 'probe tool must be registered for the no-event task');
    const noEventCalls = noEventResult.events.filter((e) => e.type === 'tool/call');
    assert.equal(noEventCalls.length, 1, 'no-event task should execute only the explicit probe tool');
    const noEventCall = noEventCalls[0];
    assert.ok(noEventCall?.data?.callId, 'probe tool call must be present');
    assert.equal(noEventCall.data.name, noEventProbeTool);
    const noEventArgs = JSON.parse(noEventCall.data.arguments);
    assert.equal(noEventArgs.value, noEventObservation);
    const noEventMessage = noEventResult.events.find(
      (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === noEventCall.data.callId
    )?.data?.message;
    assert.ok(noEventMessage, 'probe tool result must be present');
    assert.notEqual(noEventMessage.isError, true);
    const noEventPayload = unwrap(noEventMessage.content);
    assert.equal(noEventPayload?.observation, noEventObservation);
    assert.equal(noEventPayload?.structure, undefined);
    assert.equal(noEventPayload?.routed, undefined);
    assert.equal(hasRouteToolCall(noEventResult.events), false);
    for (const e of noEventResult.events) {
      if (e.type === 'tool/result' && e.data?.message) {
        const p = unwrap(e.data.message.content);
        if (p && typeof p === 'object') {
          assert.notEqual(p.routed, true);
          assert.equal(p.structure, undefined);
        }
      }
    }
    assert.equal(service.getDispatch(noEventSessionId), null, 'no complexity-check event must not trigger a route');

    // Disabled plugin control: same label and same configured event marker, no route is produced.
    const baselineObservation = 'complexity=high;event=' + eventType;
    const baseline = await runBaselineTask({
      prompt: 'Synthetic baseline task for the same complexity label high and configured event ' + eventType + ' with the routing plugin disabled. Record the abstract marker with the host probe tool.',
      responses: [
        { tool: '__med_probe__', arguments: { value: baselineObservation } },
        'Baseline analysis step completed.'
      ]
    });
    assert.ok(baseline && Array.isArray(baseline.requests) && Array.isArray(baseline.events), 'baseline must complete with requests and events');
    assert.ok(baseline.requests.length >= 2, 'baseline must complete the tool call and follow-up request');
    const baselineTool = asNonEmptyString(baseline.probeTool);
    assert.ok(baselineTool, 'baseline probe tool must be registered');

    // Disabled plugin must not expose or invoke the routing tool in host requests or events.
    assert.equal(requestsMentionRouteTool(baseline.requests), false, 'disabled plugin must not expose the routing tool to model requests');
    assert.equal(hasRouteToolCall(baseline.events), false, 'disabled plugin must not execute the routing tool');
    const baselineCalls = baseline.events.filter((e) => e.type === 'tool/call');
    assert.equal(baselineCalls.length, 1, 'disabled plugin must execute only the explicit probe tool call');
    const baselineCall = baselineCalls[0];
    assert.ok(baselineCall?.data?.callId, 'baseline probe tool call must be present');
    assert.equal(baselineCall.data.name, baselineTool);
    const baselineArgs = JSON.parse(baselineCall.data.arguments);
    assert.equal(baselineArgs.value, baselineObservation);
    const baselineMessage = baseline.events.find(
      (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === baselineCall.data.callId
    )?.data?.message;
    assert.ok(baselineMessage, 'baseline probe tool result must be present');
    assert.notEqual(baselineMessage.isError, true);
    const baselinePayload = unwrap(baselineMessage.content);
    assert.equal(baselinePayload?.observation, baselineObservation);
    assert.equal(baselinePayload?.structure, undefined);
    assert.equal(baselinePayload?.routed, undefined);
    assert.equal(baselinePayload?.reportMerge, undefined);
    for (const e of baseline.events) {
      if (e.type === 'tool/result' && e.data?.message) {
        const p = unwrap(e.data.message.content);
        if (p && typeof p === 'object') {
          assert.notEqual(p.routed, true);
          assert.equal(p.structure, undefined);
        }
      }
    }
  } finally {
    if (typeof service.clearSession === 'function') {
      for (const id of new Set(recorded)) service.clearSession(id);
    }
  }
}
