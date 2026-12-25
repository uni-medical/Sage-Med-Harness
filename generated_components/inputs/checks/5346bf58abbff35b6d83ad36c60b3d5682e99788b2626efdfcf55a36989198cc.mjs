export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const tools = ctx.tools.definitions();
  assert.ok(Array.isArray(tools), 'definitions() should return an array');
  const probeTool = tools.find(t => t?.name === 'mdtrustgate_policy_probe');
  assert.ok(probeTool, 'mdtrustgate_policy_probe tool should be registered');
  const bindTool = tools.find(t => t?.name === 'mdtrustgate.bind_tool');
  assert.ok(bindTool, 'mdtrustgate.bind_tool tool should be registered');

  const svc = ctx.reflect?.get ? ctx.reflect.get('mdtrustgate.authorize') : null;
  assert.ok(svc, 'mdtrustgate.authorize service should be provided');
  assert.ok(typeof svc.authorize === 'function', 'mdtrustgate.authorize should expose authorize()');

  const suf = String(Date.now()) + '-' + Math.floor(Math.random() * 1e6);
  const sid = 'mdtrustgate-rt-' + suf;
  const baseTs = 1700000000000 + Math.floor(Math.random() * 1000000);

  // normal path: compliant read under clin_check with patient resource -> Allow
  const allowId = 'mdt-allow-' + suf;
  const allowBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: allowId, name: 'mdtrustgate_policy_probe', arguments: JSON.stringify({ probe: 'simulate', sessionId: sid, action: 'read', resourceType: 'patient', purpose: 'clin_check', timestamp: baseTs }) }],
    signal: new AbortController().signal
  });
  const allowHit = allowBatch.results.find(r => r.callId === allowId);
  assert.ok(allowHit, 'allow probe should return a result');
  const allowItem = allowHit.result;
  assert.equal(allowItem.isError, false, allowItem.error?.message);
  const allowVal = allowItem.value;
  assert.ok(allowVal && typeof allowVal === 'object', 'allow probe value should be an object');
  assert.equal(allowVal.decising, 'Allow', 'compliant read under clin_check should Allow');
  assert.equal(allowVal.verify, false, 'Allow decision should not require verify');

  // boundary/deny path: write under read-only scope -> Deny with least-privilege reason
  const denyId = 'mdt-deny-' + suf;
  const denyBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: denyId, name: 'mdtrustgate_policy_probe', arguments: JSON.stringify({ probe: 'simulate', sessionId: sid, action: 'write', resourceType: 'patient', purpose: 'clin_check', timestamp: baseTs + 1000 }) }],
    signal: new AbortController().signal
  });
  const denyHit = denyBatch.results.find(r => r.callId === denyId);
  assert.ok(denyHit, 'deny probe should return a result');
  const denyItem = denyHit.result;
  assert.equal(denyItem.isError, false, denyItem.error?.message);
  const denyVal = denyItem.value;
  assert.ok(denyVal && typeof denyVal === 'object', 'deny probe value should be an object');
  assert.equal(denyVal.decising, 'Deny', 'write under read-only scope should Deny');
  const denyReasonText = String(denyVal.reason ?? '') + '|' + JSON.stringify(denyVal.hardReasons ?? []);
  assert.ok(denyReasonText.includes('least-privilege'), 'deny reason should contain least-privilege: ' + denyReasonText);

  // boundary: purpose-scope mismatch (clin_check reading notes) -> Deny
  const scopeId = 'mdt-scope-' + suf;
  const scopeBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: scopeId, name: 'mdtrustgate_policy_probe', arguments: JSON.stringify({ probe: 'simulate', sessionId: sid, action: 'read', resourceType: 'notes', purpose: 'clin_check', timestamp: baseTs + 2000 }) }],
    signal: new AbortController().signal
  });
  const scopeHit = scopeBatch.results.find(r => r.callId === scopeId);
  assert.ok(scopeHit, 'scope probe should return a result');
  const scopeItem = scopeHit.result;
  assert.equal(scopeItem.isError, false, scopeItem.error?.message);
  const scopeVal = scopeItem.value;
  assert.equal(scopeVal.decising, 'Deny', 'purpose-scope mismatch should Deny');
  const scopeReasonText = String(scopeVal.reason ?? '') + '|' + JSON.stringify(scopeVal.hardReasons ?? []);
  assert.ok(scopeReasonText.includes('purpose-scope'), 'deny reason should contain purpose-scope: ' + scopeReasonText);

  // last decision probe: reads state without mutating
  const lastId = 'mdt-last-' + suf;
  const lastBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: lastId, name: 'mdtrustgate_policy_probe', arguments: JSON.stringify({ probe: 'last', sessionId: sid }) }],
    signal: new AbortController().signal
  });
  const lastHit = lastBatch.results.find(r => r.callId === lastId);
  assert.ok(lastHit, 'last probe should return a result');
  const lastItem = lastHit.result;
  assert.equal(lastItem.isError, false, lastItem.error?.message);
  const lastVal = lastItem.value;
  assert.ok(lastVal, 'last probe value should exist');
  assert.ok(lastVal.last !== undefined || lastVal.probe !== undefined, 'last probe should return an observational payload');

  return { sid, allow: allowVal, deny: denyVal, scope: scopeVal };
}

function unwrap(raw) {
  if (Array.isArray(raw)) {
    if (typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    try { return JSON.parse(raw[0]); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content)) {
    if (typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
  }
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const tools = ctx.tools.definitions();
  assert.ok(Array.isArray(tools), 'definitions() should return an array');
  const hasProbe = tools.some(t => t?.name === 'mdtrustgate_policy_probe');
  assert.ok(hasProbe, 'mdtrustgate_policy_probe tool should be registered');

  const result = await runTask({
    prompt: 'Please use the mdtrustgate_policy_probe tool to simulate an authorization decision for a clin_check read on patient resource, then briefly confirm your result.',
    responses: [
      { tool: 'mdtrustgate_policy_probe', arguments: { probe: 'simulate', action: 'read', resourceType: 'patient', purpose: 'clin_check' } },
      'Authorization probe completed.'
    ]
  });
  assert.ok(result, 'runTask should return a result object');
  assert.ok(Array.isArray(result.requests), 'result.requests should be an array');
  assert.ok(Array.isArray(result.events), 'result.events should be an array');
  assert.ok(result.requests.length >= 2, 'runTask should produce at least 2 requests (tool call + final answer)');

  const expectedTool = 'mdtrustgate_policy_probe';
  const toolCall = result.events.find(e => e.type === 'tool/call' && e.data.name === expectedTool);
  assert.ok(toolCall?.data?.callId, 'a tool/call event for mdtrustgate_policy_probe should exist with callId');
  const toolMessage = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === toolCall.data.callId)?.data?.message;
  assert.ok(toolMessage, 'a tool/result event matching the toolCallId should exist');
  assert.notEqual(toolMessage.isError, true, 'tool/result message should not be an error: ' + JSON.stringify(toolMessage.error ?? toolMessage));
  const payload = unwrap(toolMessage.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload should be an object');
  assert.ok(payload.decising === 'Allow' || payload.decising === 'Verify' || payload.decising === 'Deny', 'payload should carry a three-way decision: ' + JSON.stringify(payload));
  assert.ok(typeof payload.riskCal === 'number', 'payload should carry calibrated risk: ' + JSON.stringify(payload));
  assert.equal(payload.decising, 'Allow', 'compliant clin_check patient read should be allowed in the live turn');
  return { toolCallId: toolCall.data.callId, payload };
}
