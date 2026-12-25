export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
    const names = defs.map(d => d && (d.name || (d.function && d.function.name)));
    assert.ok(names.length > 0, 'at least one tool definition expected');

    const srv = ctx.reflect.get('medGatePermissions');
    assert.ok(srv && typeof srv.evaluate === 'function', 'medGatePermissions service with evaluate() expected');

    const suffix = '__' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const callId = 'call_perm_' + suffix;
    const toolName = names.includes('pbpk_run') ? 'pbpk_run' : names[0];
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify({ __probe: suffix }) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'batch.results expected');
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'result for callId expected');
    const item = hit.result;
    assert.ok(item, 'hit.result expected');
    // protocol error or business-level deny both acceptable; ensure structured response
    if (item.isError === true) {
      assert.ok(item.error, 'protocol error must carry error');
    } else {
      assert.equal(item.isError, false, item.error && item.error.message);
      assert.ok(item.value !== undefined && item.value !== null, 'business value expected');
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

// helper: decode host tool result payload
function unrap(raw) {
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
    const names = defs.map(d => d && (d.name || (d.function && d.function.name)));
    assert.ok(names.length > 0, 'at least one tool definition expected');
    const toolName = names[0];

    const result = await runTask({
      prompt: 'Evaluate tool permission policy gate and report outcome.',
      responses: [
        { tool: toolName, arguments: {} },
        'Done.'
      ]
    });
    assert.ok(result && Array.isArray(result.requests), 'requests expected');
    assert.ok(result.requests.length >= 2, 'expected at least two requests');
    assert.ok(Array.isArray(result.events), 'events expected');

    const call = result.events.find(e => e.type === 'tool/call' && e.data && e.data.name === toolName);
    assert.ok(call && call.data && call.data.callId, 'tool/call with callId expected');

    const msg = result.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
    assert.ok(msg, 'tool/result matching toolCallId expected');
    assert.notEqual(msg.isError, true);
    const payload = unrap(msg.content);
    assert.ok(payload !== undefined && payload !== null, 'decoded payload expected');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
