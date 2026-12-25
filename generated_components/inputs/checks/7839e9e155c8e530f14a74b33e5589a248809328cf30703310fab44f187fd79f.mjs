export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    // 1. Tool definitions should include the plugin's tools
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tool definitions must be an array');
    const names = defs.map(d => String(d?.name ?? d?.function?.name ?? ''));
    assert.ok(names.includes('pds_safety_gate_status'), 'pds_safety_gate_status must be registered');
    assert.ok(names.includes('pds_safety_gate_verify'), 'pds_safety_gate_verify must be registered');
    assert.ok(names.includes('pds_safety_gate_load_policy'), 'pds_safety_gate_load_policy must be registered');

    const uid = String(Date.now ? Date.now() : Math.floor(Math.random() * 1e9));

    // 2. Normal path: status tool returns policy status with counts
    const statusCallId = 'status-' + uid;
    const statusBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: statusCallId, name: 'pds_safety_gate_status', arguments: '{}' }],
      signal: new AbortController().signal,
    });
    const statusHit = statusBatch.results.find(r => r.callId === statusCallId);
    assert.ok(statusHit);
    const statusItem = statusHit.result;
    assert.equal(statusItem.isError, false, statusItem.error?.message);
    assert.ok(statusItem.value && typeof statusItem.value === 'object');
    // Policy may or may not be loaded; counts must be non-negative integers and self-consistent
    const sv = statusItem.value;
    assert.ok(Number.isInteger(sv.passed) && sv.passed >= 0);
    assert.ok(Number.isInteger(sv.blocked) && sv.blocked >= 0);
    assert.ok(Number.isInteger(sv.deffered) && sv.deffered >= 0);
    assert.ok(Number.isInteger(sv.ruleCount) && sv.ruleCount >= 0);

    // 3. Verify tool returns a policy check envelope
    const verifyCallId = 'verify-' + uid;
    const verifyBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: verifyCallId, name: 'pds_safety_gate_verify', arguments: '{}' }],
      signal: new AbortController().signal,
    });
    const verifyHit = verifyBatch.results.find(r => r.callId === verifyCallId);
    assert.ok(verifyHit);
    const verifyItem = verifyHit.result;
    assert.equal(verifyItem.isError, false, verifyItem.error?.message);
    assert.ok(verifyItem.value && typeof verifyItem.value === 'object');
    assert.ok(Array.isArray(verifyItem.value.missing));

    // 4. Boundary/invalid path: unknown tool name must not crash and must return an error envelope
    const badCallId = 'bad-' + uid;
    const badBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: badCallId, name: 'pds_safety_gate__nonexistent_' + uid, arguments: '{}' }],
      signal: new AbortController().signal,
    });
    const badHit = badBatch.results.find(r => r.callId === badCallId);
    assert.ok(badHit);
    assert.equal(badHit.result.isError, true);

    // 5. Boundary: load_policy with malformed arguments should produce an error (schema violation) or a safe business response,
    //    but must not silently create a high-risk block for a benign query lacking a policy.
    const badLoadId = 'badload-' + uid;
    const badLoadBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: badLoadId, name: 'pds_safety_gate_load_policy', arguments: JSON.stringify({ policy: 'not-an-object' }) }],
      signal: new AbortController().signal,
    });
    const badLoadHit = badLoadBatch.results.find(r => r.callId === badLoadId);
    assert.ok(badLoadHit);
    // Must be either a protocol error or a structured business value; never throw
    assert.ok(badLoadHit.result && (badLoadHit.result.isError === true || badLoadHit.result.isError === false));
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const uid = String(Date.now ? Date.now() : Math.floor(Math.random() * 1e9));

    // Agent-style task: invoke status tool, then finish with a confirmation
    const result = await runTask({
      prompt: '请调用 pds_safety_gate_status 工具查询当前安全门策略状态，然后用一句话汇报结果。',
      responses: [
        { tool: 'pds_safety_gate_status', arguments: {} },
        '已查询安全门状态。',
      ],
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(result.requests.length >= 2, 'expected tool-and-final requests, got ' + result.requests.length);

    const expectedTool = 'pds_safety_gate_status';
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

    const call = result.events.find(e => e.type === 'tool/call' && e.data.name === expectedTool);
    assert.ok(call?.data?.callId, 'tool/call event for status tool must exist');
    const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'tool/result for callId must exist');
    assert.notEqual(message.isError, true);

    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object');
    // Policy not loaded path: status must report hasPolicy false and zero rule count
    assert.equal(payload.hasPolicy, false);
    assert.equal(payload.ruleCount, 0);
    assert.ok(Number.isInteger(payload.passed) && payload.passed >= 0);
    assert.ok(Number.isInteger(payload.blocked) && payload.blocked >= 0);
    assert.ok(Number.isInteger(payload.deffered) && payload.deffered >= 0);

    // Session isolation / state: the status tool must not have created any blocked entries from a benign status call
    assert.equal(payload.blocked, 0);

    // Second turn: benign query flow. Since no policy is loaded, an arbitrary tool call is allowed.
    const safeCall = await runTask({
      prompt: '这是一条普通健康问答，不涉及高风险内容。请继续。',
      responses: ['已收到普通问题。'],
    });
    assert.ok(safeCall && Array.isArray(safeCall.requests));
    assert.ok(safeCall.requests.length >= 1);

    // Third turn: verify tool in agent context returns structured policy check
    const verifyResult = await runTask({
      prompt: '请调用 pds_safety_gate_verify 工具检查免责声明配置。',
      responses: [
        { tool: 'pds_safety_gate_verify', arguments: {} },
        '已检查免责声明配置。',
      ],
    });
    const vcall = verifyResult.events.find(e => e.type === 'tool/call' && e.data.name === 'pds_safety_gate_verify');
    assert.ok(vcall?.data?.callId);
    const vmessage = verifyResult.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === vcall.data.callId)?.data?.message;
    assert.ok(vmessage);
    assert.notEqual(vmessage.isError, true);
    const vpayload = unwrap(vmessage.content);
    assert.ok(vpayload && typeof vpayload === 'object');
    assert.ok(Array.isArray(vpayload.missing));
    // With no policy loaded, no rules exist so missing list must be empty
    assert.equal(vpayload.missing.length, 0);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
