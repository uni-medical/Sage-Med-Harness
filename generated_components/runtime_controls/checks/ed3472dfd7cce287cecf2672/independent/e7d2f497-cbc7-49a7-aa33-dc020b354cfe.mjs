const CACHE_TOOL_NAME = 'sessionRecordCacheControl';

function containsText(value, text, seen = new WeakSet(), depth = 0) {
  if (typeof value === 'string') return value.includes(text);
  if (depth > 8 || value === null || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => containsText(item, text, seen, depth + 1));
  for (const key of Object.keys(value)) {
    if (containsText(value[key], text, seen, depth + 1)) return true;
  }
  return false;
}

function decodePayload(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_error) { return raw; }
  }
  return raw;
}

async function executeCacheTool(ctx, assert, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: CACHE_TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool execute must return a results array');
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'tool result for the requested callId must exist');
  const item = hit.result;
  assert.ok(item && typeof item === 'object', 'tool result item must exist');
  return item;
}

async function executeValidCacheTool(ctx, assert, args) {
  const item = await executeCacheTool(ctx, assert, args);
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const unique = globalThis.crypto.randomUUID();
  const positiveBatchId = `accept-positive-${unique}`;
  const disabledBatchId = `accept-disabled-${unique}`;
  const emptyBatchId = `accept-empty-${unique}`;
  const positiveRecords = [{ recordId: `synthetic-accept-positive-${unique}`, kind: 'synthetic-record', synthetic: true }];
  const disabledRecords = [{ recordId: `synthetic-accept-disabled-${unique}`, kind: 'synthetic-record', synthetic: true }];

  try {
    let value = await executeValidCacheTool(ctx, assert, { action: 'set-switch', cacheEnabled: true });
    assert.equal(value.cacheEnabled, true);

    value = await executeValidCacheTool(ctx, assert, { action: 'inspect' });
    const baseline = value.externalFetchCalls;

    value = await executeValidCacheTool(ctx, assert, {
      action: 'store-batch',
      batchId: positiveBatchId,
      records: positiveRecords,
    });
    assert.equal(value.cached, true);
    assert.equal(value.externalFetchCalls, baseline);

    const enabledAssembly = await ctx.systemPrompt.assemble({});
    assert.ok(containsText(enabledAssembly, '[sessionRecordCacheControl]'), 'enabled cache prompt marker must be present');
    assert.ok(containsText(enabledAssembly, positiveBatchId), 'cached batch id must be injected into the prompt');
    assert.ok(containsText(enabledAssembly, positiveRecords[0].recordId), 'cached synthetic record must be injected into the prompt');

    value = await executeValidCacheTool(ctx, assert, { action: 'need-records', batchId: positiveBatchId });
    assert.equal(value.hit, true);
    assert.equal(value.injected, true);
    assert.equal(value.calledExternal, false);
    assert.equal(value.externalFetchCalls, baseline);
    assert.deepEqual(value.batch, { batchId: positiveBatchId, records: positiveRecords });

    const secondHit = await executeValidCacheTool(ctx, assert, { action: 'need-records', batchId: positiveBatchId });
    assert.equal(secondHit.hit, true);
    assert.equal(secondHit.injected, true);
    assert.equal(secondHit.calledExternal, false);
    assert.equal(secondHit.externalFetchCalls, baseline);

    value = await executeValidCacheTool(ctx, assert, { action: 'set-switch', cacheEnabled: false });
    assert.equal(value.cacheEnabled, false);
    assert.equal(value.externalFetchCalls, baseline);

    const disabledAssembly = await ctx.systemPrompt.assemble({});
    assert.equal(containsText(disabledAssembly, '[sessionRecordCacheControl]'), false, 'disabled cache must not inject the prompt marker');
    assert.equal(containsText(disabledAssembly, positiveBatchId), false, 'disabled cache must not inject cached batches');

    value = await executeValidCacheTool(ctx, assert, { action: 'need-records', batchId: positiveBatchId });
    assert.equal(value.hit, false);
    assert.equal(value.injected, false);
    assert.equal(value.calledExternal, true);
    assert.equal(value.cached, false);
    assert.equal(value.externalFetchCalls, baseline + 1);

    value = await executeValidCacheTool(ctx, assert, {
      action: 'store-batch',
      batchId: disabledBatchId,
      records: disabledRecords,
    });
    assert.equal(value.cached, false);
    assert.equal(value.externalFetchCalls, baseline + 1);

    value = await executeValidCacheTool(ctx, assert, { action: 'set-switch', cacheEnabled: true });
    assert.equal(value.cacheEnabled, true);

    const assemblyAfterReenable = await ctx.systemPrompt.assemble({});
    assert.ok(containsText(assemblyAfterReenable, positiveBatchId), 'previously cached batch must remain available after re-enabling');
    assert.equal(containsText(assemblyAfterReenable, disabledBatchId), false, 'batch stored while disabled must not appear after re-enabling');
    assert.ok(containsText(assemblyAfterReenable, positiveRecords[0].recordId), 'disabled need-records must not overwrite the previously cached batch records');
    assert.equal(containsText(assemblyAfterReenable, `${positiveBatchId}:synthetic:${value.externalFetchCalls}`), false, 'record fetched while disabled must not be cached');

    value = await executeValidCacheTool(ctx, assert, { action: 'need-records', batchId: emptyBatchId });
    assert.equal(value.hit, false);
    assert.equal(value.injected, false);
    assert.equal(value.calledExternal, true);
    assert.equal(value.cached, true);
    assert.equal(value.externalFetchCalls, baseline + 2);
    assert.deepEqual(value.batch, {
      batchId: emptyBatchId,
      records: [{ recordId: `${emptyBatchId}:synthetic:${baseline + 2}`, kind: 'synthetic-record', synthetic: true }],
    });

    const emptySecond = await executeValidCacheTool(ctx, assert, { action: 'need-records', batchId: emptyBatchId });
    assert.equal(emptySecond.hit, true);
    assert.equal(emptySecond.injected, true);
    assert.equal(emptySecond.calledExternal, false);
    assert.equal(emptySecond.externalFetchCalls, baseline + 2);

    const emptyAssembly = await ctx.systemPrompt.assemble({});
    assert.ok(containsText(emptyAssembly, emptyBatchId), 'miss-retrieved batch must be injected after caching');
    assert.ok(containsText(emptyAssembly, `${emptyBatchId}:synthetic:${baseline + 2}`), 'miss-retrieved synthetic record must be injected after caching');

    const invalid = await executeCacheTool(ctx, assert, { action: 'set-switch' });
    assert.equal(invalid.isError, true, 'set-switch without cacheEnabled must be rejected');
  } finally {
    try {
      await executeValidCacheTool(ctx, assert, { action: 'set-switch', cacheEnabled: true });
    } catch (_error) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const unique = globalThis.crypto.randomUUID();
  const enabledBatchId = `accept-integration-enabled-${unique}`;
  const enabledRecords = [{ recordId: `synthetic-accept-integration-${unique}`, kind: 'synthetic-record', synthetic: true }];

  const result = await runTask({
    prompt: 'Run the synthetic session record cache control sequence for this session.',
    responses: [
      { tool: CACHE_TOOL_NAME, arguments: { action: 'set-switch', cacheEnabled: true } },
      { tool: CACHE_TOOL_NAME, arguments: { action: 'store-batch', batchId: enabledBatchId, records: enabledRecords } },
      { tool: CACHE_TOOL_NAME, arguments: { action: 'need-records', batchId: enabledBatchId } },
      { tool: CACHE_TOOL_NAME, arguments: { action: 'set-switch', cacheEnabled: false } },
      { tool: CACHE_TOOL_NAME, arguments: { action: 'need-records', batchId: enabledBatchId } },
      'Completed the synthetic cache-control check.',
    ],
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return requests and events arrays');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests across the tool round trip');

  const calls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === CACHE_TOOL_NAME);
  assert.ok(calls.length >= 5, 'expected at least five sessionRecordCacheControl tool calls');

  const payloads = [];
  for (let index = 0; index < 5; index += 1) {
    const call = calls[index];
    assert.ok(call?.data?.callId, 'tool/call event must carry a callId');
    const message = result.events.find((event) =>
      event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'matching tool/result event must exist for each callId');
    assert.notEqual(message.isError, true, 'cache tool call must not fail in the integration round');
    const payload = decodePayload(message.content);
    assert.ok(payload && typeof payload === 'object', 'decoded tool payload must be an object');
    assert.equal(payload.ok, true);
    payloads.push(payload);
  }

  const baseline = payloads[0].externalFetchCalls;
  assert.equal(payloads[0].cacheEnabled, true);
  assert.equal(payloads[1].cached, true);
  assert.equal(payloads[1].externalFetchCalls, baseline);

  assert.equal(payloads[2].hit, true);
  assert.equal(payloads[2].injected, true);
  assert.equal(payloads[2].calledExternal, false);
  assert.equal(payloads[2].externalFetchCalls, baseline);
  assert.deepEqual(payloads[2].batch.records, enabledRecords);

  assert.equal(payloads[3].cacheEnabled, false);
  assert.equal(payloads[3].externalFetchCalls, baseline);

  assert.equal(payloads[4].hit, false);
  assert.equal(payloads[4].injected, false);
  assert.equal(payloads[4].calledExternal, true);
  assert.equal(payloads[4].externalFetchCalls, baseline + 1);

  assert.ok(containsText(result.requests, '[sessionRecordCacheControl]'), 'enabled session cache section must be injected during the real turn');
}
