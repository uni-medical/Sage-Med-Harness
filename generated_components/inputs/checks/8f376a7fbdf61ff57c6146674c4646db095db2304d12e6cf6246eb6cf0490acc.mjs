export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const probeName = 'shared-tool-cache-accept-' + suffix;
  const probeId = globalThis.crypto.randomUUID();
  let callCount = 0;

  ctx.tools.register({
    name: probeName,
    description: 'Synthetic probe for shared-tool-cache acceptance.',
    parameters: {
      type: 'object',
      properties: {
        slot: { type: 'string' },
        panel: { type: 'object' }
      },
      required: ['slot']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      callCount += 1;
      return { probeId, slot: args.slot, panel: args.panel, ordinal: callCount };
    }
  });

  const signal = new AbortController().signal;
  const runId = 'shared-tool-cache-run-' + suffix;
  const otherRunId = 'shared-tool-cache-other-run-' + suffix;

  const executeProbe = async (callId, argumentsText, requestRunId) => {
    return await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: probeName, arguments: argumentsText }],
      signal,
      runId: requestRunId
    });
  };

  const firstId = globalThis.crypto.randomUUID();
  const firstBatch = await executeProbe(
    firstId,
    JSON.stringify({ slot: 'same', panel: { a: 1, b: 2 } }),
    runId
  );
  const firstHit = firstBatch.results.find((r) => r.callId === firstId);
  assert.ok(firstHit);
  assert.equal(firstHit.result.isError, false, firstHit.result.error?.message);
  assert.equal(callCount, 1, 'first call must execute the underlying tool once');
  assert.deepEqual(firstHit.result.value, {
    probeId,
    slot: 'same',
    panel: { a: 1, b: 2 },
    ordinal: 1
  });

  const secondId = globalThis.crypto.randomUUID();
  const secondBatch = await executeProbe(
    secondId,
    JSON.stringify({ panel: { b: 2, a: 1 }, slot: 'same' }),
    runId
  );
  const secondHit = secondBatch.results.find((r) => r.callId === secondId);
  assert.ok(secondHit);
  assert.equal(secondHit.result.isError, false, secondHit.result.error?.message);
  assert.equal(callCount, 1, 'equivalent canonicalized call must hit the shared cache');
  assert.deepEqual(secondHit.result.value, firstHit.result.value);

  const typedId = globalThis.crypto.randomUUID();
  const typedBatch = await executeProbe(
    typedId,
    JSON.stringify({ slot: 'same', panel: { a: '1', b: 2 } }),
    runId
  );
  const typedHit = typedBatch.results.find((r) => r.callId === typedId);
  assert.ok(typedHit);
  assert.equal(typedHit.result.isError, false, typedHit.result.error?.message);
  assert.equal(callCount, 2, 'different argument types must miss the cache and execute again');
  assert.equal(typedHit.result.value.ordinal, 2);
  assert.equal(typedHit.result.value.panel.a, '1');
  assert.notEqual(typedHit.result.value.ordinal, firstHit.result.value.ordinal);

  const scopedId = globalThis.crypto.randomUUID();
  const scopedBatch = await executeProbe(
    scopedId,
    JSON.stringify({ slot: 'same', panel: { a: 1, b: 2 } }),
    otherRunId
  );
  const scopedHit = scopedBatch.results.find((r) => r.callId === scopedId);
  assert.ok(scopedHit);
  assert.equal(scopedHit.result.isError, false, scopedHit.result.error?.message);
  assert.equal(callCount, 3, 'another run scope must not reuse this run cache entry');
  assert.equal(scopedHit.result.value.ordinal, 3);

  const invalidId = globalThis.crypto.randomUUID();
  const invalidBatch = await executeProbe(
    invalidId,
    JSON.stringify({ panel: { a: 1, b: 2 } }),
    runId
  );
  const invalidHit = invalidBatch.results.find((r) => r.callId === invalidId);
  assert.ok(invalidHit);
  assert.equal(invalidHit.result.isError, true);
  assert.ok(invalidHit.result.error);
  assert.equal(callCount, 3, 'schema-rejected call must not execute or enter the cache');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const probeName = 'shared-tool-cache-task-probe-' + suffix;
  const probeId = globalThis.crypto.randomUUID();
  let callCount = 0;

  ctx.tools.register({
    name: probeName,
    description: 'Synthetic probe for shared-tool-cache integration acceptance.',
    parameters: {
      type: 'object',
      properties: {
        slot: { type: 'string' },
        panel: { type: 'object' }
      },
      required: ['slot']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      callCount += 1;
      return { probeId, slot: args.slot, panel: args.panel, ordinal: callCount };
    }
  });

  const result = await runTask({
    prompt: '依次对同一工具发起两次等价调用，第二次仅改变对象键顺序，完成后给出简短确认。',
    responses: [
      { tool: probeName, arguments: { slot: 'agent-shared', panel: { a: 1, b: 2 } } },
      { tool: probeName, arguments: { slot: 'agent-shared', panel: { b: 2, a: 1 } } },
      '已完成共享工具缓存调用验证。'
    ]
  });

  assert.ok(result);
  assert.ok(result.requests.length >= 2);
  assert.ok(result.events);

  const toolCalls = result.events.filter(
    (e) => e.type === 'tool/call' && e.data.name === probeName
  );
  assert.ok(toolCalls.length >= 2, 'expected two agent tool calls');

  const payloads = [];
  for (const call of toolCalls.slice(0, 2)) {
    assert.ok(call?.data?.callId);
    const message = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message);
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object');
    payloads.push(payload);
  }

  assert.equal(callCount, 1, 'identical agent tool calls must execute the underlying tool once');
  assert.equal(payloads[0].probeId, probeId);
  assert.equal(payloads[0].slot, 'agent-shared');
  assert.equal(payloads[0].ordinal, 1);
  assert.deepEqual(payloads[1], payloads[0]);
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
