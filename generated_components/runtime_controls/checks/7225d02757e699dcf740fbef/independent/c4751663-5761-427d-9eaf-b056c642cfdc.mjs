function makeSyntheticWords(count) {
  const parts = [];
  for (let i = 0; i < count; i += 1) {
    parts.push('word');
  }
  return parts.join(' ');
}

async function invokeRouteRecovery(ctx, assert, toolName, callId, args) {
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }
    ],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch contains results');
  const hit = batch.results.find((result) => result.callId === callId);
  assert.ok(hit, 'tool batch contains result for callId');
  const item = hit.result;
  assert.ok(item, 'tool result item exists');
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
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

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const toolName = 'orchesstrator_json_recover';
    const suffix = globalThis.crypto.randomUUID().split('-').join('_');
    const agentName = 'synth_agent_' + suffix;
    const unknownAgentName = 'unknown_agent_' + suffix;

    const defs = ctx.tools.definitions();
    assert.ok(
      Array.isArray(defs) && defs.some((def) => def && def.name === toolName),
      'orchesstrator_json_recover is registered'
    );

    const route = {
      next: [agentName],
      why: 'clear synthetic signal',
      evidence: ['synthetic quote']
    };
    const embeddedMalformed = 'orchestrator route: {“next”: [“' + agentName + '”], “why”: “clear synthetic signal”, “evidence”: [“synthetic quote”],} trailing';
    const baseState = {
      pendingAgents: ['pending_' + suffix],
      completedAgents: []
    };

    const value1 = await invokeRouteRecovery(
      ctx,
      assert,
      toolName,
      globalThis.crypto.randomUUID(),
      {
        rawOutput: embeddedMalformed,
        existingState: baseState,
        allowedAgents: [agentName]
      }
    );
    assert.equal(value1.recovered, true);
    assert.deepEqual(value1.routingState, { ...baseState, routingDecision: route });
    assert.ok(
      typeof value1.via === 'string' && value1.via.length > 0 && value1.via !== 'direct',
      'malformed embedded output recovered through a non-direct strategy'
    );
    assert.deepEqual(value1.route, route);
    assert.deepEqual(value1.routingState.routingDecision, route);
    assert.deepEqual(value1.routingState.pendingAgents, ['pending_' + suffix]);
    assert.deepEqual(value1.routingState.completedAgents, []);

    const words30 = makeSyntheticWords(30);
    const route30 = {
      next: [agentName],
      why: words30,
      evidence: ['quote thirty']
    };
    const stringState = {
      pendingAgents: ['keep_' + suffix],
      completedAgents: ['done_' + suffix],
      routingDecision: { next: [], why: 'old route', evidence: [] }
    };
    const value2 = await invokeRouteRecovery(
      ctx,
      assert,
      toolName,
      globalThis.crypto.randomUUID(),
      {
        rawOutput: JSON.stringify(route30),
        existingState: JSON.stringify(stringState),
        allowedAgents: [agentName]
      }
    );
    assert.equal(value2.recovered, true);
    assert.deepEqual(value2.routingState, { ...stringState, routingDecision: route30 });
    assert.deepEqual(value2.route, route30);
    assert.deepEqual(value2.routingState.routingDecision, route30);
    assert.deepEqual(value2.routingState.pendingAgents, stringState.pendingAgents);
    assert.deepEqual(value2.routingState.completedAgents, stringState.completedAgents);

    const badRouteUnknown = {
      next: [unknownAgentName],
      why: 'clear synthetic signal',
      evidence: ['synthetic quote']
    };
    const unknownState = {
      pendingAgents: ['pending_unknown_' + suffix],
      completedAgents: []
    };
    const value3 = await invokeRouteRecovery(
      ctx,
      assert,
      toolName,
      globalThis.crypto.randomUUID(),
      {
        rawOutput: 'route: ' + JSON.stringify(badRouteUnknown) + ' end',
        existingState: unknownState,
        allowedAgents: [agentName]
      }
    );
    assert.equal(value3.recovered, false);
    assert.equal(value3.route, null);
    assert.deepEqual(value3.routingState, unknownState);
    assert.equal(value3.routingState.routingDecision, undefined);

    const badRouteLongWhy = {
      next: [agentName],
      why: makeSyntheticWords(31),
      evidence: ['synthetic quote']
    };
    const longWhyState = {
      pendingAgents: [],
      completedAgents: ['done_long_' + suffix]
    };
    const value4 = await invokeRouteRecovery(
      ctx,
      assert,
      toolName,
      globalThis.crypto.randomUUID(),
      {
        rawOutput: 'wrapped route: ' + JSON.stringify(badRouteLongWhy) + ' end',
        existingState: longWhyState,
        allowedAgents: [agentName]
      }
    );
    assert.equal(value4.recovered, false);
    assert.equal(value4.route, null);
    assert.deepEqual(value4.routingState, longWhyState);

    const garbageState = {
      pendingAgents: ['pending_garbage_' + suffix],
      completedAgents: []
    };
    const value5 = await invokeRouteRecovery(
      ctx,
      assert,
      toolName,
      globalThis.crypto.randomUUID(),
      {
        rawOutput: 'no json payload in this ' + suffix,
        existingState: garbageState,
        allowedAgents: [agentName]
      }
    );
    assert.equal(value5.recovered, false);
    assert.equal(value5.route, null);
    assert.deepEqual(value5.routingState, garbageState);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const toolName = 'orchesstrator_json_recover';
    const suffix = globalThis.crypto.randomUUID().split('-').join('_');
    const agentName = 'turn_agent_' + suffix;
    const unknownAgentName = 'unknown_agent_' + suffix;
    const route = {
      next: [agentName],
      why: 'clear synthetic signal',
      evidence: ['synthetic quote']
    };
    const rawOutput = 'turn route: {“next”: [“' + agentName + '”], “why”: “clear synthetic signal”, “evidence”: [“synthetic quote”],} end';
    const blockedRawOutput = 'turn route: ' + JSON.stringify({ next: [unknownAgentName], why: 'clear synthetic signal', evidence: ['synthetic quote'] }) + ' end';
    const existingState = {
      pendingAgents: ['pending_turn_' + suffix],
      completedAgents: []
    };

    const result = await runTask({
      prompt: 'Synthetic turn: call ' + toolName + ' with the malformed orchestrator route, then call it with a blocked route and confirm completion.',
      responses: [
        {
          tool: toolName,
          arguments: {
            rawOutput,
            existingState,
            allowedAgents: [agentName]
          }
        },
        {
          tool: toolName,
          arguments: {
            rawOutput: blockedRawOutput,
            allowedAgents: [agentName]
          }
        },
        'Synthetic turn complete.'
      ]
    });

    assert.ok(
      result && Array.isArray(result.requests) && result.requests.length >= 3,
      'real turn issued both tool calls and completed'
    );

    const calls = result.events.filter(
      (event) => event.type === 'tool/call' && event.data.name === toolName
    );
    assert.equal(calls.length, 2, 'real turn issued both tool calls');
    const call = calls[0];
    const blockedCall = calls[1];
    assert.ok(call?.data?.callId, 'first tool/call event carries callId');
    assert.ok(blockedCall?.data?.callId, 'second tool/call event carries callId');

    const message = result.events.find(
      (event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'tool/result event relates to tool call');
    assert.notEqual(message.isError, true);

    const blockedMessage = result.events.find(
      (event) => event.type === 'tool/result' && event.data.message?.toolCallId === blockedCall.data.callId
    )?.data?.message;
    assert.ok(blockedMessage, 'tool/result event relates to second tool call');
    assert.notEqual(blockedMessage.isError, true);

    const payload = unwrap(message.content);
    assert.equal(payload.recovered, true);
    assert.deepEqual(payload.route, route);
    assert.deepEqual(payload.routingState.routingDecision, route);
    assert.deepEqual(payload.routingState.pendingAgents, existingState.pendingAgents);

    const blockedPayload = unwrap(blockedMessage.content);
    assert.equal(blockedPayload.recovered, false);
    assert.equal(blockedPayload.route, null);
    assert.deepEqual(blockedPayload.routingState.routingDecision, route);
    assert.deepEqual(blockedPayload.routingState.pendingAgents, existingState.pendingAgents);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
