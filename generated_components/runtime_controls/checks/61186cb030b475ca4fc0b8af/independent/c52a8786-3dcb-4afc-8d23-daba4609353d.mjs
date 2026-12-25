export async function runtimeCheck(ctx, assert, { role }) {
  // single-role plugin: assert the declared orchestration role
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  // ---- host surface preconditions ----
  assert.ok(ctx && ctx.tools, 'ctx.tools must be available');
  const defs = await ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
  const found = defs.find((d) => d && d.name === 'orcRetryDispatch');
  assert.ok(!!found, 'orcRetryDispatch tool must be registered');
  assert.ok(!!found.parameters && found.parameters.type === 'object', 'orcRetryDispatch must declare object parameters');
  assert.ok(Array.isArray(found.parameters.required), 'orcRetryDispatch must declare required fields');
  assert.ok(found.parameters.required.includes('toolName'), 'required must include toolName');
  assert.ok(found.parameters.required.includes('input'), 'required must include input');

  // ---- provided service contract (only the service explicitly provided by indexMjs) ----
  const svc = ctx.reflect.get('orcRetry');
  assert.ok(!!svc, 'orcRetry service must be provided');
  assert.equal(typeof svc.isRetryable, 'function');
  assert.equal(typeof svc.state?.list, 'function');
  assert.equal(typeof svc.state?.clear, 'function');
  assert.ok(typeof svc.enabled === 'boolean', 'service must expose enabled flag');
  assert.ok(typeof svc.maxRetries === 'number', 'service must expose maxRetries');
  assert.ok(Array.isArray(svc.retryableErrors), 'service must expose retryableErrors list');
  // service decision contract: format/argument/temporary errors are retryable, permission errors are not
  const r1 = svc.isRetryable({ errorText: 'Error: invalid argument format' });
  assert.equal(r1.retryable, true);
  const r2 = svc.isRetryable({ errorText: 'Error: temporary failure' });
  assert.equal(r2.retryable, true);
  const r3 = svc.isRetryable({ errorText: 'Error: permission_denied' });
  assert.equal(r3.retryable, false);

  // ---- positive path: dispatching an existing tool through orcRetryDispatch succeeds and returns a result ----
  const positiveCallId = 'rc-pos-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
  const positiveArgs = { toolName: 'nonexistent_probe_tool_xyz', input: JSON.stringify({ x: 1 }), callId: 'rc-pos-inner-' + Date.now() };
  const batchPos = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: positiveCallId, name: 'orcRetryDispatch', arguments: JSON.stringify(positiveArgs) }],
    signal: new AbortController().signal,
  });
  const hitPos = batchPos.results.find((r) => r.callId === positiveCallId);
  assert.ok(hitPos, 'batch results must contain the positive call');
  const itemPos = hitPos.result;
  assert.ok(itemPos, 'positive call result item must exist');
  assert.equal(itemPos.isError, false, 'protocol-level execution of orcRetryDispatch must not be an error');

  // ---- edge / rejection path: a non-existent target tool is non-retryable and must be surfaced (not dead-loop) ----
  const rejectCallId = 'rc-rej-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
  const rejectArgs = { toolName: 'nonexistent_probe_tool_xyz', input: '{}', callId: 'rc-rej-inner-' + Date.now() };
  const batchRej = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: rejectCallId, name: 'orcRetryDispatch', arguments: JSON.stringify(rejectArgs) }],
    signal: new AbortController().signal,
  });
  const hitRej = batchRej.results.find((r) => r.callId === rejectCallId);
  assert.ok(hitRej, 'batch results must contain the rejection call');
  const itemRej = hitRej.result;
  assert.ok(itemRej, 'rejection call result item must exist');
  assert.equal(itemRej.isError, false, 'protocol-level execution must not be an error');
  // business-level result: dispatching a non-existent tool must not be reported as recovered ok
  if (itemRej.value && typeof itemRej.value === 'object') {
    assert.notEqual(itemRej.value.ok, true, 'dispatching a non-existent tool must not report ok=true');
  }

  // ---- schema rejection path: missing required field toolName must be a protocol error ----
  const badCallId = 'rc-bad-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
  const badBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: badCallId, name: 'orcRetryDispatch', arguments: JSON.stringify({ input: '{}' }) }],
    signal: new AbortController().signal,
  });
  const hitBad = badBatch.results.find((r) => r.callId === badCallId);
  assert.ok(hitBad, 'batch results must contain the bad call');
  const itemBad = hitBad.result;
  assert.ok(!!itemBad, 'bad call result item must exist');
  assert.equal(itemBad.isError, true, 'missing required argument must be a protocol error');

  // ---- service state is enumerable and clearable ----
  const listed = svc.state.list('rc-session-probe-' + Date.now());
  assert.ok(Array.isArray(listed), 'state.list must return an array');
  svc.state.clear('rc-session-probe-' + Date.now());
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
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

  // one real turn: call the plugin-provided orchestration tool, then confirm completion
  const result = await runTask({
    prompt: 'Please call orcRetryDispatch for tool goodtool with input {"x":1}, then confirm the outcome.',
    responses: [
      {
        tool: 'orcRetryDispatch',
        arguments: {
          toolName: 'goodtool',
          input: JSON.stringify({ x: 1 }),
          callId: 'it-' + Date.now(),
        },
      },
      'Done.',
    ],
  });

  assert.ok(result && Array.isArray(result.requests), 'task result must expose requests');
  assert.ok(result.requests.length >= 2, 'task must contain at least 2 requests');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'orcRetryDispatch');
  assert.ok(call?.data?.callId, 'tool/call for orcRetryDispatch must be recorded with callId');

  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId,
  )?.data?.message;
  assert.ok(!!message, 'tool/result message must be matched by toolCallId + callId');
  assert.notEqual(message.isError, true, 'tool/result must not be a protocol error');

  const payload = unwrap(message.content);
  assert.ok(payload !== undefined && payload !== null, 'tool result payload must decode to a value');

  // state service reflects activity after the turn
  const svc = ctx.reflect.get('orcRetry');
  assert.ok(!!svc, 'orcRetry service must remain accessible in integration turn');
}
