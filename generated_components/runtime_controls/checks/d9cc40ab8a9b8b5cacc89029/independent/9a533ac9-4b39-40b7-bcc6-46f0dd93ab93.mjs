export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const gate = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('permissionsDiscoveryGate')
    : null;
  assert.ok(gate && typeof gate === 'object', 'permissionsDiscoveryGate service must be provided');
  assert.equal(typeof gate.getConfig, 'function', 'permissionsDiscoveryGate must expose getConfig');

  const config = gate.getConfig();
  assert.equal(config.gateActive, true, 'hidden exposure gate must be active by default');
  assert.ok(
    Array.isArray(config.directExposedTools) && config.directExposedTools.includes('update_plan'),
    'update_plan must be directly exposed'
  );
  assert.ok(
    Array.isArray(config.discoveryTools) &&
      config.discoveryTools.includes('tool_search') &&
      config.discoveryTools.includes('tool_describe'),
    'tool_search and tool_describe must be discovery interfaces'
  );
  assert.equal(config.toolCallName, 'tool_call', 'tool_call must be the routed call interface');

  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions must be available');
  assert.ok(typeof ctx.tools.register === 'function', 'ctx.tools.register must be available');
  assert.ok(typeof ctx.tools.execute === 'function', 'ctx.tools.execute must be available');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const existingNames = collectToolNames(definitions);

  const uuid = String(globalThis.crypto.randomUUID());
  const probeName = 'permissionsGateProbe_' + uuid.split('-').join('');
  const makeCallId = () => 'call_' + globalThis.crypto.randomUUID();

  const executeOne = async (toolName, argsObject) => {
    const callId = makeCallId();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(argsObject ?? {})
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'ctx.tools.execute must return a results array');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'ctx.tools.execute must return a result for the requested callId');
    return hit.result;
  };

  let probeRuns = 0;
  let toolCallRuns = 0;
  let planRuns = 0;
  let disposeProbe = null;
  let disposeToolCall = null;
  let disposePlanProbe = null;
  let registeredToolCallProbe = false;

  try {
    assert.equal(
      gate.getDiscovered(undefined).includes(probeName),
      false,
      'the probe tool must not be discovered initially'
    );
    const rejectedBefore = gate.getRejectedCount(undefined);

    disposeProbe = ctx.tools.register({
      name: probeName,
      description: 'permissions discovery gate runtime probe tool',
      parameters: { type: 'object', properties: {}, required: [] },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async () => {
        probeRuns += 1;
        return { ok: true, probe: probeName };
      }
    });

    if (!existingNames.includes('tool_call')) {
      disposeToolCall = ctx.tools.register({
        name: 'tool_call',
        description: 'permissions discovery gate runtime tool_call interface probe',
        parameters: {
          type: 'object',
          properties: {
            tool: { type: 'string' },
            arguments: { type: 'string' }
          },
          required: ['tool']
        },
        output: {
          schema: {},
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        execute: async (args) => {
          toolCallRuns += 1;
          let inner = {};
          if (args && typeof args.arguments === 'string' && args.arguments.trim()) {
            try { inner = JSON.parse(args.arguments); } catch { inner = {}; }
          } else if (args && args.arguments && typeof args.arguments === 'object') {
            inner = args.arguments;
          }
          return {
            ok: true,
            routedTool: args && args.tool,
            innerKeys: Object.keys(inner).length
          };
        }
      });
      registeredToolCallProbe = true;
    }

    const blockedDirect = await executeOne(probeName, {});
    assert.equal(probeRuns, 0, 'hidden undiscovered direct tool call must not execute');
    assert.ok(
      blockedDirect &&
        (blockedDirect.isError === true || !blockedDirect.value || blockedDirect.value.ok !== true),
      'hidden direct call must be rejected by the discovery gate'
    );
    const rejectedAfterDirect = gate.getRejectedCount(undefined);
    assert.equal(
      rejectedAfterDirect,
      rejectedBefore + 1,
      'a rejected hidden direct call must increment the rejected-call counter'
    );

    const blockedToolCall = await executeOne('tool_call', {
      tool: probeName,
      arguments: JSON.stringify({})
    });
    assert.equal(probeRuns, 0, 'tool_call before discovery must not execute the target tool');
    if (registeredToolCallProbe) {
      assert.equal(toolCallRuns, 0, 'tool_call before discovery must not execute the interface tool');
    }
    assert.ok(
      blockedToolCall &&
        (blockedToolCall.isError === true || !blockedToolCall.value || blockedToolCall.value.ok !== true),
      'tool_call before discovery must be rejected'
    );
    const rejectedAfterToolCall = gate.getRejectedCount(undefined);
    assert.equal(
      rejectedAfterToolCall,
      rejectedAfterDirect + 1,
      'the discovery gate rejection must increment the rejected-call counter'
    );

    const discoveredNames = gate.applyDiscoveryResult(
      undefined,
      'tool_search',
      { tools: [{ name: probeName, description: 'x' }] },
      { query: probeName }
    );
    assert.ok(
      Array.isArray(discoveredNames) && discoveredNames.includes(probeName),
      'applyDiscoveryResult must extract and register the discovered tool name'
    );
    assert.equal(
      gate.getDiscovered(undefined).includes(probeName),
      true,
      'the session discovered set must include the discovered tool'
    );

    const blockedAfterDiscovery = await executeOne(probeName, {});
    assert.equal(
      probeRuns,
      0,
      'a discovered hidden tool called directly by name must still not execute'
    );
    assert.ok(
      blockedAfterDiscovery &&
        (blockedAfterDiscovery.isError === true ||
          !blockedAfterDiscovery.value ||
          blockedAfterDiscovery.value.ok !== true),
      'direct call by name after discovery must remain rejected'
    );
    const rejectedAfterDirect2 = gate.getRejectedCount(undefined);
    assert.equal(
      rejectedAfterDirect2,
      rejectedAfterToolCall + 1,
      'wrong-interface direct call after discovery must increment the rejected-call counter'
    );

    const allowed = await executeOne('tool_call', {
      tool: probeName,
      arguments: JSON.stringify({})
    });
    assert.equal(
      allowed && allowed.isError,
      false,
      'tool_call for a discovered target must be allowed by the gate'
    );
    if (registeredToolCallProbe) {
      assert.equal(
        allowed.value && allowed.value.ok,
        true,
        'the allowed tool_call interface must execute'
      );
      assert.equal(
        allowed.value && allowed.value.routedTool,
        probeName,
        'the allowed tool_call interface must route the requested target'
      );
      assert.ok(toolCallRuns >= 1, 'the allowed tool_call interface must produce a side effect');
    }
    assert.equal(
      gate.getRejectedCount(undefined),
      rejectedAfterDirect2,
      'an allowed tool_call must not increase the rejected-call counter'
    );

    if (!existingNames.includes('update_plan')) {
      disposePlanProbe = ctx.tools.register({
        name: 'update_plan',
        description: 'permissions discovery gate runtime direct-exposed planning probe',
        parameters: { type: 'object', properties: {}, required: [] },
        output: {
          schema: {},
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        execute: async () => {
          planRuns += 1;
          return { ok: true, planning: true };
        }
      });
      const planCall = await executeOne('update_plan', {});
      assert.equal(
        planCall && planCall.isError,
        false,
        'direct-exposed update_plan must be allowed without discovery'
      );
      assert.equal(planRuns, 1, 'direct-exposed update_plan must execute exactly once');
    }
  } finally {
    try { gate.resetSession(undefined); } catch {}
    try { if (typeof disposeProbe === 'function') disposeProbe(); } catch {}
    try { if (typeof disposeToolCall === 'function') disposeToolCall(); } catch {}
    try { if (typeof disposePlanProbe === 'function') disposePlanProbe(); } catch {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.equal(typeof runTask, 'function', 'runTask must be provided to integrationCheck');

  const gate = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('permissionsDiscoveryGate')
    : null;
  assert.ok(gate && typeof gate === 'object', 'permissionsDiscoveryGate service must be mounted');
  assert.equal(typeof gate.getConfig, 'function', 'permissionsDiscoveryGate must expose getConfig');

  const config = gate.getConfig();
  assert.equal(config.gateActive, true, 'hidden exposure gate must be active in the host session');
  assert.ok(
    Array.isArray(config.directExposedTools) && config.directExposedTools.includes('update_plan'),
    'update_plan must remain directly exposed'
  );
  assert.ok(
    Array.isArray(config.discoveryTools) &&
      config.discoveryTools.includes('tool_search') &&
      config.discoveryTools.includes('tool_describe'),
    'discovery interfaces must be configured'
  );
  assert.equal(config.toolCallName, 'tool_call', 'tool_call must be the routed call interface');

  let runtimeSessionId = null;
  const captureSession = (agent) => {
    try {
      if (agent && agent.session && typeof agent.session.id === 'string' && agent.session.id) {
        runtimeSessionId = agent.session.id;
      } else if (agent && typeof agent.sessionId === 'string' && agent.sessionId) {
        runtimeSessionId = agent.sessionId;
      }
    } catch {}
  };

  try {
    const result = await runTask({
      prompt: '请简短回复完成确认，不要调用任何工具。',
      responses: ['完成确认。'],
      before: captureSession,
      after: captureSession
    });

    assert.ok(result && typeof result === 'object', 'runTask must return a result object');
    assert.ok(Array.isArray(result.requests), 'runTask must return a requests array');
    assert.ok(result.requests.length >= 1, 'runTask must issue at least one model request');
    assert.ok(Array.isArray(result.events), 'runTask must return an events array');

    const firstRequest = result.requests[0];
    assert.ok(
      firstRequest && Array.isArray(firstRequest.messages) && firstRequest.messages.length > 0,
      'the first model request must carry messages'
    );

    if (runtimeSessionId) {
      assert.equal(
        gate.getRejectedCount(runtimeSessionId),
        0,
        'a plain text turn must not trigger discovery-gate rejections'
      );
      assert.equal(
        gate.getConfig().gateActive,
        true,
        'hidden exposure gate must remain active after the real turn'
      );
    }
  } finally {
    if (runtimeSessionId) {
      try { gate.resetSession(runtimeSessionId); } catch {}
    }
  }
}

function collectToolNames(definitions) {
  const names = [];
  if (!Array.isArray(definitions)) return names;
  for (const def of definitions) {
    if (typeof def === 'string') {
      names.push(def);
    } else if (def && typeof def === 'object') {
      if (typeof def.name === 'string') names.push(def.name);
      else if (typeof def.toolName === 'string') names.push(def.toolName);
      else if (typeof def.tool_name === 'string') names.push(def.tool_name);
    }
  }
  return names;
}
