export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'boundsaskOrchestrationStep';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(
    definitions.some((definition) => definition?.name === toolName || definition?.function?.name === toolName),
    'tool not registered: ' + toolName
  );

  async function invoke(args) {
    const callId = 'call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'tool result missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.ok(item.value && typeof item.value === 'object', 'tool value missing');
    return item.value;
  }

  const taskAsk = 'ask-' + globalThis.crypto.randomUUID();
  const askDomain = {
    categories: ['low', 'high'],
    table: [
      { values: { x: 0 }, category: 'low' },
      { values: { x: 1 }, category: 'high' }
    ]
  };
  const asked = await invoke({
    taskId: taskAsk,
    facts: { x: { status: 'unknown' } },
    domain: askDomain,
    askable: ['x'],
    policy: 'abstain'
  });
  assert.equal(asked.action, 'ask');
  assert.equal(asked.question, 'x');
  assert.equal(asked.terminal, false);
  assert.deepEqual(asked.asked, ['x']);

  const allowed = await invoke({
    taskId: taskAsk,
    facts: { x: { status: 'present', value: 0 } },
    domain: {
      categories: ['low', 'high'],
      table: [{ values: {}, category: 'low' }]
    },
    askable: ['x']
  });
  assert.equal(allowed.action, 'allow');
  assert.equal(allowed.category, 'low');
  assert.equal(allowed.terminal, false);

  const taskRelevance = 'relevance-' + globalThis.crypto.randomUUID();
  const relevanceFacts = {
    z: { status: 'unknown' },
    x: { status: 'unknown' }
  };
  const relevanceDomain = {
    categories: ['low', 'high'],
    table: [
      { values: { z: 0, x: 0 }, category: 'low' },
      { values: { z: 1, x: 0 }, category: 'low' },
      { values: { z: 0, x: 1 }, category: 'high' },
      { values: { z: 1, x: 1 }, category: 'high' }
    ]
  };
  const relevanceAsk = await invoke({
    taskId: taskRelevance,
    facts: relevanceFacts,
    domain: relevanceDomain,
    askable: ['z', 'x'],
    policy: 'abstain'
  });
  assert.equal(relevanceAsk.action, 'ask');
  assert.equal(relevanceAsk.question, 'x');
  assert.deepEqual(relevanceAsk.asked, ['x']);

  const stopped = await invoke({
    taskId: taskRelevance,
    facts: relevanceFacts,
    domain: relevanceDomain,
    askable: ['z', 'x']
  });
  assert.equal(stopped.action, 'abstain');
  assert.equal(stopped.terminal, true);

  const taskFallback = 'fallback-' + globalThis.crypto.randomUUID();
  const fallback = await invoke({
    taskId: taskFallback,
    facts: { y: { status: 'unknown' } },
    domain: {
      categories: ['low', 'mid', 'high'],
      table: [
        { values: { y: 2 }, category: 'high' },
        { values: { y: 0 }, category: 'low' },
        { values: { y: 1 }, category: 'mid' }
      ]
    },
    askable: [],
    policy: 'fallback'
  });
  assert.equal(fallback.action, 'fallback');
  assert.equal(fallback.category, 'high');
  assert.equal(fallback.terminal, true);
  assert.deepEqual(fallback.possibleCategories, ['low', 'mid', 'high']);

  const taskInvalid = 'invalid-' + globalThis.crypto.randomUUID();
  const invalid = await invoke({
    taskId: taskInvalid,
    facts: { y: { status: 'unknown' } },
    domain: {
      categories: ['low', 'high'],
      table: [{ values: {}, category: 'low' }]
    },
    askable: ['y']
  });
  assert.equal(invalid.action, 'error');
  assert.ok(invalid.reason.includes('missing unknown input y'), 'domain validation error was not surfaced');

  const taskBadStatus = 'bad-status-' + globalThis.crypto.randomUUID();
  const badStatus = await invoke({
    taskId: taskBadStatus,
    facts: { x: { status: 'maybe' } },
    domain: {
      categories: ['low'],
      table: [{ values: {}, category: 'low' }]
    }
  });
  assert.equal(badStatus.action, 'error');
  assert.ok(badStatus.reason.includes('invalid status'), 'invalid fact status was not rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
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

  const toolName = 'boundsaskOrchestrationStep';
  const taskId = 'integration-' + globalThis.crypto.randomUUID();
  const result = await runTask({
    prompt: '执行一次 bounds 询问控制，并在控制器要求时只询问指定未知项，随后给出简短完成确认。',
    responses: [
      {
        tool: toolName,
        arguments: {
          taskId,
          facts: { x: { status: 'unknown' } },
          domain: {
            categories: ['low', 'high'],
            table: [
              { values: { x: 0 }, category: 'low' },
              { values: { x: 1 }, category: 'high' }
            ]
          },
          askable: ['x'],
          policy: 'abstain'
        }
      },
      '收到，下一回合只询问 x。',
      '完成确认。'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'requests missing');
  assert.ok(Array.isArray(result.events), 'events missing');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests');

  const call = result.events.find((event) => event.type === 'tool/call' && event.data?.name === toolName);
  assert.ok(call?.data?.callId, 'tool call event missing');
  const message = result.events.find((event) =>
    event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool result event missing');
  assert.notEqual(message.isError, true, message.error?.message || 'tool execution failed');

  const payload = unwrap(message.content);
  assert.equal(payload.action, 'ask');
  assert.equal(payload.question, 'x');
  assert.equal(payload.terminal, false);

  const serializedRequests = JSON.stringify(result.requests);
  assert.ok(
    serializedRequests.includes('Controller requires the next action'),
    'controller followup was not observable in model requests'
  );
  assert.ok(
    serializedRequests.includes("unresolved input 'x'"),
    'controller followup did not target the pending question x'
  );
}
