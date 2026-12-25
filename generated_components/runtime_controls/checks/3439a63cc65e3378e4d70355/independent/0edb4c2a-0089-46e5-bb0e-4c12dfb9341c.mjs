function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_err) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_err) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_err) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_err) { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') assert.fail('unexpected role: ' + role);

  const suffix = globalThis.crypto.randomUUID();
  const clinicalName = 'ctxmem_clinical_' + suffix;
  const billingName = 'ctxmem_billing_' + suffix;
  const wrongRoleName = 'ctxmem_wrongrole_' + suffix;
  const roleName = 'Clinical Orchestrator';

  const executePluginRaw = async (payload) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'medToolsFilter_publish', arguments: JSON.stringify(payload) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'plugin tool result missing');
    return hit.result;
  };

  const callPluginTool = async (payload) => {
    const item = await executePluginRaw(payload);
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const clearState = async () => {
    try {
      await callPluginTool({ action: 'clear', serverLists: [] });
    } catch (_err) {
      // cleanup must not mask the real assertion result
    }
  };

  const clinicalTool = {
    name: clinicalName,
    description: 'Read synthetic clinical records',
    roles: [roleName],
    scopes: ['clinical_data:read']
  };
  const billingTool = {
    name: billingName,
    description: 'Read synthetic billing records',
    roles: [roleName],
    scopes: ['billing_data:read']
  };
  const wrongRoleTool = {
    name: wrongRoleName,
    description: 'Clinical-scoped but wrong role',
    roles: ['Billing Orchestrator'],
    scopes: ['clinical_data:read']
  };

  try {
    await clearState();
    const before = await ctx.systemPrompt.assemble({});
    const beforeText = JSON.stringify(before);
    assert.ok(!beforeText.includes(clinicalName), 'context must stay unchanged before server lists are received');
    assert.ok(!beforeText.includes(billingName), 'baseline must not contain billing tool');

    const published = await callPluginTool({
      action: 'publish',
      roles: [roleName],
      scopes: ['clinical_data:read'],
      serverLists: [
        { server: 'clinical-mcp', tools: clinicalTool },
        { server: 'billing-mcp', tools: billingTool },
        { server: 'other-role-mcp', tools: wrongRoleTool }
      ]
    });

    // Independent expectation: agent scopes = {clinical_data:read}, roles = {Clinical Orchestrator};
    // only clinicalTool satisfies both roles and scopes. billingTool fails scope, wrongRoleTool fails role.
    assert.equal(published.action, 'publish');
    assert.equal(published.receivedToolCount, 3);
    assert.equal(published.availableToolCount, 1);
    assert.ok(published.contextText.includes(clinicalName), 'matching clinical tool must be in filtered list');
    assert.ok(!published.contextText.includes(billingName), 'out-of-scope billing tool must be filtered out');
    assert.ok(!published.contextText.includes(wrongRoleName), 'out-of-role tool must be filtered out');

    const after = await ctx.systemPrompt.assemble({});
    const afterText = JSON.stringify(after);
    assert.ok(afterText.includes(clinicalName), 'matching clinical tool description must be injected in context');
    assert.ok(!afterText.includes(billingName), 'out-of-scope billing tool must not enter context');
    assert.ok(!afterText.includes(wrongRoleName), 'out-of-role tool must not enter context');

    // Boundary path: server returns only an out-of-scope tool; filtered list must be empty and state replaced.
    const empty = await callPluginTool({
      action: 'publish',
      roles: [roleName],
      scopes: ['clinical_data:read'],
      serverLists: [{ server: 'billing-mcp', tools: billingTool }]
    });
    assert.equal(empty.availableToolCount, 0);
    assert.ok(empty.contextText.includes('[]'), 'empty filtered tool list must be present');
    assert.ok(!empty.contextText.includes(clinicalName), 'previous server list must be replaced by current pass');
    assert.ok(!empty.contextText.includes(billingName), 'out-of-scope billing tool must remain filtered out');

    const emptyAssembled = await ctx.systemPrompt.assemble({});
    const emptyText = JSON.stringify(emptyAssembled);
    assert.ok(!emptyText.includes(clinicalName), 'stale clinical tool must not remain in context');
    assert.ok(!emptyText.includes(billingName), 'out-of-scope billing tool must not appear in context');
    assert.ok(emptyText.includes('[]'), 'empty available tool list should be injected');

    // Invalid path: unsupported action must be reported as a tool error, not a business success.
    const invalidItem = await executePluginRaw({ action: 'invalid-action', serverLists: [] });
    assert.equal(invalidItem.isError, true, 'invalid action must produce a tool error');
  } finally {
    await clearState();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') assert.fail('unexpected role: ' + role);

  const suffix = globalThis.crypto.randomUUID();
  const clinicalName = 'ctxmem_int_clinical_' + suffix;
  const billingName = 'ctxmem_int_billing_' + suffix;
  const roleName = 'Clinical Orchestrator';

  const serverLists = [
    {
      server: 'clinical-mcp',
      tools: [{
        name: clinicalName,
        description: 'Read synthetic integration clinical records',
        roles: [roleName],
        scopes: ['clinical_data:read']
      }]
    },
    {
      server: 'billing-mcp',
      tools: [{
        name: billingName,
        description: 'Read synthetic integration billing records',
        roles: [roleName],
        scopes: ['billing_data:read']
      }]
    }
  ];

  const result = await runTask({
    prompt: 'Publish the connected MCP server tool lists for this availability pass.',
    responses: [
      {
        tool: 'medToolsFilter_publish',
        arguments: {
          action: 'publish',
          roles: [roleName],
          scopes: ['clinical_data:read'],
          serverLists
        }
      },
      '已完成工具清单发布与过滤。'
    ]
  });

  assert.ok(result, 'runTask result missing');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests for the tool round');
  assert.ok(Array.isArray(result.events), 'runTask events missing');

  const call = result.events.find((event) => event.type === 'tool/call' && event.data.name === 'medToolsFilter_publish');
  assert.ok(call?.data?.callId, 'tool/call event for medToolsFilter_publish missing');

  const message = result.events.find(
    (event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool/result event matching toolCallId missing');
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);

  // Independent expectation: agent has role Clinical Orchestrator and scope clinical_data:read;
  // listening servers return one clinical tool and one billing tool -> only the clinical tool survives.
  assert.ok(payload && typeof payload === 'object', 'tool result payload must be an object');
  assert.equal(payload.availableToolCount, 1);
  assert.ok(typeof payload.contextText === 'string' && payload.contextText.includes(clinicalName), 'filtered context must include clinical tool');
  assert.ok(typeof payload.contextText === 'string' && !payload.contextText.includes(billingName), 'filtered context must exclude billing tool');
}
