export async function runtimeCheck(ctx, assert, { role }) {
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(definitions.some((d) => d && d.name === 'metatool_call_timing_control'), 'metatool_call_timing_control must be registered');
  assert.ok(definitions.some((d) => d && d.name === 'metatool_read_timing_state'), 'metatool_read_timing_state must be registered');

  const suffix = globalThis.crypto.randomUUID();

  async function callTool(toolName, args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain results');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for call ' + callId);
    const item = hit.result;
    assert.ok(item, 'tool result item must exist');
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const baselineState = await callTool('metatool_read_timing_state', {});
  assert.equal(baselineState.scope, 'default');
  assert.ok(Array.isArray(baselineState.records), 'state records must be an array');
  const baselineCount = baselineState.records.length;

  const negativeHostId = 'rc-neg-host-' + suffix;
  const negativeHost = await callTool('metatool_call_timing_control', {
    event: {
      id: negativeHostId,
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'synthetic unmarked inquiry ' + suffix }] }
    }
  });
  assert.equal(negativeHost.triggered, false);
  assert.equal(negativeHost.record, undefined);

  const negativeOffId = 'rc-neg-off-' + suffix;
  const negativeOff = await callTool('metatool_call_timing_control', {
    event: {
      id: negativeOffId,
      type: 'user-request',
      neesToolAssessment: false
    }
  });
  assert.equal(negativeOff.triggered, false);
  assert.equal(negativeOff.record, undefined);

  const afterNegativeState = await callTool('metatool_read_timing_state', {});
  assert.equal(afterNegativeState.records.length, baselineCount, 'non-trigger events must not create records');

  const positiveIds = [];

  const userReqId = 'rc-user-req-' + suffix;
  positiveIds.push(userReqId);
  const userReq = await callTool('metatool_call_timing_control', {
    event: { id: userReqId, type: 'user-request' }
  });
  assert.equal(userReq.triggered, true);
  assert.equal(userReq.accepted, true);
  assert.equal(userReq.scope, 'default');
  assert.equal(userReq.record.eventId, userReqId);
  assert.equal(userReq.record.trigger, 'user-request');
  assert.equal(userReq.record.decisionSource, 'meta-tool');
  assert.equal(userReq.record.shouldCallTool, true);
  assert.equal(userReq.record.callTiming, 'now');

  const hostMsgId = 'rc-host-msg-' + suffix;
  positiveIds.push(hostMsgId);
  const hostMsg = await callTool('metatool_call_timing_control', {
    event: {
      id: hostMsgId,
      type: 'user/message',
      data: {
        neesToolAssessment: true,
        content: [{ type: 'text', text: 'synthetic marked inquiry ' + suffix }]
      }
    }
  });
  assert.equal(hostMsg.triggered, true);
  assert.equal(hostMsg.accepted, true);
  assert.equal(hostMsg.record.eventId, hostMsgId);
  assert.equal(hostMsg.record.decisionSource, 'meta-tool');
  assert.equal(hostMsg.record.shouldCallTool, true);
  assert.equal(hostMsg.record.callTiming, 'now');

  const nestedMarkerId = 'rc-host-meta-' + suffix;
  positiveIds.push(nestedMarkerId);
  const nestedMarker = await callTool('metatool_call_timing_control', {
    event: {
      id: nestedMarkerId,
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: 'synthetic nested marked inquiry ' + suffix }],
        metatoolCallTiming: { neesToolAssessment: true }
      }
    }
  });
  assert.equal(nestedMarker.triggered, true);
  assert.equal(nestedMarker.accepted, true);
  assert.equal(nestedMarker.record.eventId, nestedMarkerId);
  assert.equal(nestedMarker.record.decisionSource, 'meta-tool');
  assert.equal(nestedMarker.record.shouldCallTool, true);
  assert.equal(nestedMarker.record.callTiming, 'now');

  const capA = 'rc-cap-a-' + suffix;
  const capB = 'rc-cap-b-' + suffix;
  const capC = 'rc-cap-c-' + suffix;
  const missingCap = 'rc-cap-missing-' + suffix;
  const toolA = { name: 'rc_tool_a_' + suffix, capabilities: [capA] };
  const toolB = { name: 'rc_tool_b_' + suffix, capabilities: [capA, capB] };
  const toolC = { name: 'rc_tool_c_' + suffix, capabilities: [capB] };
  const toolD = { name: 'rc_tool_d_' + suffix, capabilities: [capC] };
  const syntheticTools = [toolA, toolB, toolC];

  const capSelectedId = 'rc-gap-cap-' + suffix;
  positiveIds.push(capSelectedId);
  const capSelected = await callTool('metatool_call_timing_control', {
    event: {
      id: capSelectedId,
      type: 'capability-gap',
      requirment: { requiredCapabilities: [capA, capB] }
    },
    tools: syntheticTools
  });
  assert.equal(capSelected.triggered, true);
  assert.equal(capSelected.accepted, true);
  assert.equal(capSelected.record.eventId, capSelectedId);
  assert.equal(capSelected.record.trigger, 'capability-gap');
  assert.equal(capSelected.record.decisionSource, 'meta-tool');
  assert.equal(capSelected.record.shouldCallTool, true);
  assert.equal(capSelected.record.callTiming, 'now');
  assert.ok(Array.isArray(capSelected.record.requirement.requiredCapabilities), 'normalized capabilities must be recorded');
  assert.equal(capSelected.record.requirement.requiredCapabilities.indexOf(capA) !== -1, true);
  assert.equal(capSelected.record.requirement.requiredCapabilities.indexOf(capB) !== -1, true);
  assert.equal(capSelected.record.demandMatch.status, 'selected');
  assert.equal(capSelected.record.demandMatch.selectedTool.name, toolB.name);
  assert.equal(capSelected.record.demandMatch.candidates.length, 1);

  const nameSelectedId = 'rc-gap-name-' + suffix;
  positiveIds.push(nameSelectedId);
  const nameSelected = await callTool('metatool_call_timing_control', {
    event: {
      id: nameSelectedId,
      type: 'capability-gap',
      requirment: { requiredToolName: toolA.name }
    },
    tools: syntheticTools
  });
  assert.equal(nameSelected.triggered, true);
  assert.equal(nameSelected.record.requirement.requiredToolName, toolA.name);
  assert.equal(nameSelected.record.demandMatch.status, 'selected');
  assert.equal(nameSelected.record.demandMatch.selectedTool.name, toolA.name);
  assert.equal(nameSelected.record.demandMatch.candidates.length, 1);

  const ambiguousId = 'rc-gap-ambiguous-' + suffix;
  positiveIds.push(ambiguousId);
  const ambiguous = await callTool('metatool_call_timing_control', {
    event: {
      id: ambiguousId,
      type: 'capability-gap',
      requirment: { requiredCapabilities: [capA] }
    },
    tools: syntheticTools
  });
  assert.equal(ambiguous.triggered, true);
  assert.equal(ambiguous.accepted, true);
  assert.equal(ambiguous.record.shouldCallTool, true);
  assert.equal(ambiguous.record.callTiming, 'now');
  assert.equal(ambiguous.record.demandMatch.status, 'ambiguous');
  assert.equal(ambiguous.record.demandMatch.selectedTool, null);
  assert.equal(ambiguous.record.demandMatch.candidates.length, 2);
  const ambiguousNames = ambiguous.record.demandMatch.candidates.map((t) => t.name);
  assert.notEqual(ambiguousNames.indexOf(toolA.name), -1);
  assert.notEqual(ambiguousNames.indexOf(toolB.name), -1);
  assert.equal(ambiguousNames.indexOf(toolC.name), -1);

  const unmatchedId = 'rc-gap-unmatched-' + suffix;
  positiveIds.push(unmatchedId);
  const unmatched = await callTool('metatool_call_timing_control', {
    event: {
      id: unmatchedId,
      type: 'capability-gap',
      requirment: { requiredCapabilities: [missingCap] }
    },
    tools: syntheticTools
  });
  assert.equal(unmatched.triggered, true);
  assert.equal(unmatched.accepted, true);
  assert.equal(unmatched.record.shouldCallTool, true);
  assert.equal(unmatched.record.callTiming, 'now');
  assert.equal(unmatched.record.demandMatch.status, 'unmatched');
  assert.equal(unmatched.record.demandMatch.selectedTool, null);
  assert.equal(unmatched.record.demandMatch.candidates.length, 0);

  const invalidId = 'rc-gap-invalid-' + suffix;
  positiveIds.push(invalidId);
  const invalid = await callTool('metatool_call_timing_control', {
    event: {
      id: invalidId,
      type: 'capability-gap',
      requirment: { requiredCapabilities: [] }
    },
    tools: syntheticTools
  });
  assert.equal(invalid.triggered, true);
  assert.equal(invalid.accepted, false);
  assert.equal(invalid.record.eventId, invalidId);
  assert.equal(invalid.record.decisionSource, 'meta-tool');
  assert.equal(invalid.record.shouldCallTool, false);
  assert.equal(invalid.record.callTiming, 'blocked');
  assert.equal(invalid.record.demandMatch.status, 'invalid-requirement');
  assert.equal(invalid.record.demandMatch.selectedTool, null);
  assert.equal(invalid.record.demandMatch.candidates.length, 0);

  const eventToolSetId = 'rc-gap-event-toolset-' + suffix;
  positiveIds.push(eventToolSetId);
  const eventToolSet = await callTool('metatool_call_timing_control', {
    event: {
      id: eventToolSetId,
      type: 'capability-gap-event',
      requirment: { requiredCapabilities: [capC] },
      toolSet: [toolD]
    }
  });
  assert.equal(eventToolSet.triggered, true);
  assert.equal(eventToolSet.record.eventId, eventToolSetId);
  assert.equal(eventToolSet.record.trigger, 'capability-gap');
  assert.equal(eventToolSet.record.demandMatch.status, 'selected');
  assert.equal(eventToolSet.record.demandMatch.selectedTool.name, toolD.name);
  assert.equal(eventToolSet.record.demandMatch.candidates.length, 1);

  const hostFallbackId = 'rc-gap-host-fallback-' + suffix;
  positiveIds.push(hostFallbackId);
  const hostFallback = await callTool('metatool_call_timing_control', {
    event: {
      id: hostFallbackId,
      type: 'capability-gap-event',
      requirment: { requiredToolName: 'metatool_read_timing_state' }
    }
  });
  assert.equal(hostFallback.triggered, true);
  assert.equal(hostFallback.record.eventId, hostFallbackId);
  assert.equal(hostFallback.record.trigger, 'capability-gap');
  assert.equal(hostFallback.record.demandMatch.status, 'selected');
  assert.equal(hostFallback.record.demandMatch.selectedTool.name, 'metatool_read_timing_state');
  assert.equal(hostFallback.record.demandMatch.candidates.length, 1);

  const finalState = await callTool('metatool_read_timing_state', {});
  assert.equal(finalState.records.length, baselineCount + positiveIds.length, 'each triggered event must append exactly one record');
  const storedIds = finalState.records.map((r) => r.eventId);
  for (const id of positiveIds) {
    assert.notEqual(storedIds.indexOf(id), -1, 'triggered event must be traceable in state: ' + id);
  }
  assert.equal(storedIds.indexOf(negativeHostId), -1, 'unmarked host message must not be recorded');
  assert.equal(storedIds.indexOf(negativeOffId), -1, 'explicitly disabled user request must not be recorded');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  function unwrap(raw) {
    if (Array.isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (raw && Array.isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
    return raw;
  }

  const suffix = globalThis.crypto.randomUUID();
  const cap = 'rc-integration-cap-' + suffix;
  const syntheticTool = 'rc_integration_tool_' + suffix;
  const eventId = 'rc-integration-gap-' + suffix;

  const result = await runTask({
    prompt: 'Run the synthetic meta-tool capability-gap check for ' + suffix,
    responses: [
      {
        tool: 'metatool_call_timing_control',
        arguments: {
          event: {
            id: eventId,
            type: 'capability-gap',
            requirment: { requiredCapabilities: [cap] }
          },
          tools: [{ name: syntheticTool, capabilities: [cap] }]
        }
      },
      { tool: 'metatool_read_timing_state', arguments: {} },
      'Synthetic meta-tool check complete.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 2, 'agent turn must issue the tool request and finish');
  assert.ok(Array.isArray(result.events), 'turn events must be available');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'metatool_call_timing_control');
  assert.ok(call && call.data && call.data.callId, 'tool call event must exist');
  const message = result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool result message must exist');
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);

  assert.equal(payload.triggered, true);
  assert.equal(payload.accepted, true);
  assert.equal(payload.scope, 'session');
  assert.equal(payload.eventId, eventId);
  assert.equal(payload.record.eventId, eventId);
  assert.equal(payload.record.trigger, 'capability-gap');
  assert.equal(payload.record.decisionSource, 'meta-tool');
  assert.equal(payload.record.shouldCallTool, true);
  assert.equal(payload.record.callTiming, 'now');
  assert.equal(payload.record.demandMatch.status, 'selected');
  assert.equal(payload.record.demandMatch.selectedTool.name, syntheticTool);

  const sameSessionStateCall = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'metatool_read_timing_state');
  assert.ok(sameSessionStateCall && sameSessionStateCall.data && sameSessionStateCall.data.callId, 'same-session state tool call event must exist');
  const sameSessionStateMessage = result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === sameSessionStateCall.data.callId)?.data?.message;
  assert.ok(sameSessionStateMessage, 'same-session state tool result message must exist');
  assert.notEqual(sameSessionStateMessage.isError, true);

  const sameSessionStatePayload = unwrap(sameSessionStateMessage.content);
  assert.equal(sameSessionStatePayload.scope, 'session');
  assert.ok(Array.isArray(sameSessionStatePayload.records), 'same-session state records must be an array');
  const sameSessionStateIds = sameSessionStatePayload.records.map((r) => r.eventId);
  assert.notEqual(sameSessionStateIds.indexOf(eventId), -1, 'triggered event must be observable in the same session state');

  const stateResult = await runTask({
    prompt: 'Read the isolated meta-tool timing state for ' + suffix,
    responses: [
      { tool: 'metatool_read_timing_state', arguments: {} },
      'Synthetic meta-tool state read complete.'
    ]
  });

  assert.ok(stateResult && Array.isArray(stateResult.requests) && stateResult.requests.length >= 2, 'state-reading turn must issue the tool request and finish');
  assert.ok(Array.isArray(stateResult.events), 'state turn events must be available');

  const stateCall = stateResult.events.find((e) => e.type === 'tool/call' && e.data.name === 'metatool_read_timing_state');
  assert.ok(stateCall && stateCall.data && stateCall.data.callId, 'state tool call event must exist');
  const stateMessage = stateResult.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === stateCall.data.callId)?.data?.message;
  assert.ok(stateMessage, 'state tool result message must exist');
  assert.notEqual(stateMessage.isError, true);
  const statePayload = unwrap(stateMessage.content);

  assert.equal(statePayload.scope, 'session');
  assert.ok(Array.isArray(statePayload.records), 'state records must be an array');
  const stateIds = statePayload.records.map((r) => r.eventId);
  assert.equal(stateIds.indexOf(eventId), -1, 'another session must not observe the prior session record');
}
