export async function runtimeCheck(ctx, assert, { role }) {
  const suffix = globalThis.crypto.randomUUID();
  const sid = 'polaris-rt-' + suffix;
  const svcName = 'polArisOrchestration';
  const toolName = 'polArisTurn';

  // --- 宿主工具/服务存在性 ---
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  const def = defs.find(d => d && d.name === toolName);
  assert.ok(def, 'tool ' + toolName + ' must be registered');
  assert.ok(def.parameters && def.parameters.properties, 'tool must expose parameters properties');

  // --- 正常路径：一次合法回合，任务保留在 pending，提示生成 ---
  assert.equal(role, 'orchestration');
  const callId = 'rt-' + suffix;
  const taskId = 'task-confirm-' + suffix;
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call', id: callId, name: toolName,
      arguments: JSON.stringify({
        sessionId: sid,
        text: 'hello, this is the patient',
        role: 'user',
        tasks: [{ id: taskId, text: 'confirm date.', expiresAt: 99, priority: 1 }]
      })
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'tool call result must exist');
  const item = hit.result;
  assert.equal(item.isError, false, item.error && item.error.message);
  assert.ok(item.value && typeof item.value === 'object', 'tool must return a business object');
  assert.equal(item.value.turn, 1, 'first turn must be 1'); // initial turn=0 -> 1
  assert.ok(Array.isArray(item.value.pending), 'pending must be an array');
  assert.ok(item.value.pending.includes(taskId), 'incoming task must be pending in active group');
  assert.equal(item.value.identity.verified, false, 'identity must start unverified');
  assert.ok(item.value.prompt && typeof item.value.prompt === 'string', 'prompt must be text');
  assert.ok(item.value.terminated === false, 'call must not terminate with pending tasks');

  // --- 服务一致性 ---
  const svc = ctx.reflect.get(svcName);
  assert.ok(svc, 'service ' + svcName + ' must be available');
  const st1 = svc.getState(sid);
  assert.equal(st1.turn, 1, 'service state turn must match tool');
  assert.ok(st1.tasks.pending.some(t => t.id === taskId), 'service state must track pending task');
  assert.equal(st1.summary, null, 'summary must not exist on short dialogue');

  // --- 边界/拒绝路径：非法 Schema 参数（task 非对象）必须协议级报错 ---
  const badCallId = 'bad-' + suffix;
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call', id: badCallId, name: toolName,
      arguments: JSON.stringify({ sessionId: sid + '-bad', tasks: ['not-an-object'], text: 123 })
    }],
    signal: new AbortController().signal
  });
  const badHit = badBatch.results.find(r => r.callId === badCallId);
  assert.ok(badHit, 'invalid call result must exist');
  assert.equal(badHit.result.isError, true, 'schema-violating arguments must yield protocol error');

  // --- 边界：身份核验失败达到阈值后终止 ---
  const sidId = 'polaris-id-' + suffix;
  const expected = { name: 'Jane Doe', dob: '1990-01-01' };
  const maxRetries = svc.configure().maxIdentityRetries;
  assert.ok(maxRetries >= 1, 'maxIdentityRetries must be positive');
  let lastRes = null;
  for (let i = 0; i < maxRetries; i++) {
    const cid = 'id-' + i + '-' + suffix;
    const b = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: cid, name: toolName,
        arguments: JSON.stringify({
          sessionId: sidId,
          text: 'my name is wrong person',
          role: 'user',
          identity: { name: 'Wrong Person', dob: '1990-01-01' },
          expectedIdentifiers: expected
        })
      }],
      signal: new AbortController().signal
    });
    const h = b.results.find(r => r.callId === cid);
    assert.ok(h && h.result.isError === false, h && h.result.error && h.result.error.message);
    lastRes = h.result.value;
    assert.equal(lastRes.identity.verified, false, 'wrong identifiers must not verify');
    assert.ok(lastRes.identity.retries === i + 1, 'retry count must increment');
    // non-PHI failure response must not contain expected identifier values
    assert.ok(!JSON.stringify(b.results).includes('Jane Doe'), 'non-PHI response must not leak expected id');
  }
  assert.equal(lastRes.identity.terminated, true, 'must terminate after max failed retries');
  assert.equal(lastRes.terminated, true, 'call termination flag must be set');

  // --- 边界：超长对话触发摘要且长度受限 ---
  const sidSum = 'polaris-sum-' + suffix;
  const longText = 'conversation detail '.repeat(80); // 1600 chars > default-like limit? use a limit-crossing input
  const cidS = 'sum-' + suffix;
  const bS = await ctx.tools.execute({
    calls: [{
      type: 'tool-call', id: cidS, name: toolName,
      arguments: JSON.stringify({ sessionId: sidSum, text: longText, role: 'user', sumarize: true })
    }],
    signal: new AbortController().signal
  });
  const hS = bS.results.find(r => r.callId === cidS);
  assert.equal(hS.result.isError, false, hS.result.error && hS.result.error.message);
  const vS = hS.result.value;
  // if limit exceeded summary should exist and be bounded; if not exceeded, summary stays null (both consistent)
  if (vS.summary) {
    const limit = svc.configure().contextLengthLimit;
    assert.ok(vS.summary.text.length <= limit, 'summary must not exceed context limit');
    assert.ok(Array.isArray(vS.summary.followUp), 'summary must carry follow-up list');
  } else {
    assert.ok(longText.length <= svc.configure().contextLengthLimit, 'summary missing although limit exceeded');
  }
  svc.reset(sid);
  svc.reset(sidId);
  svc.reset(sidSum);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration');
  const suffix = globalThis.crypto.randomUUID();
  const toolName = 'polArisTurn';
  const sid = 'polaris-int-' + suffix;
  const taskId = 'task-int-' + suffix;

  const result = await runTask({
    prompt: 'Start the patient call and advance the Polaris orchestration turn using the polArisTurn tool.',
    responses: [
      {
        tool: toolName,
        arguments: {
          sessionId: sid,
          text: 'hello, I am the intended recipient called by the care team',
          role: 'user',
          agentId: 'checklist',
          tasks: [{ id: taskId, text: 'confirm date, time and location of upcoming procedure', expiresAt: 99, priority: 1 }]
        }
      },
      'completed one turn'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(result.requests.length >= 2, 'orchestration tool role must drive at least two requests');

  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === toolName);
  assert.ok(call && call.data.callId, 'tool/call event must carry callId');

  // callId -> toolCallId matching (tool/result message has no name field)
  const message = result.events.find(e => e.type === 'tool/result' && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool/result must match tool/call by toolCallId');
  assert.notEqual(message.isError, true, 'tool must not fail in real turn');

  // unwrap message content to the decoded business payload
  let payload = message.content;
  if (Array.isArray(payload) && payload[0] && typeof payload[0].text === 'string') {
    try { payload = JSON.parse(payload[0].text); } catch { /* payload stays raw */ }
  } else if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { /* payload stays raw */ }
  }
  assert.ok(payload && typeof payload === 'object', 'decoded payload must be object');
  assert.ok(payload.turn >= 1, 'turn must advance in real agent turn');
  assert.ok(Array.isArray(payload.pending), 'pending task list must be returned');
  assert.ok(payload.prompt && typeof payload.prompt === 'string', 'primary prompt must be produced');
  assert.equal(payload.identity.verified, false, 'identity is unverified at start');
  assert.ok(payload.terminated === false, 'call must remain active while task pending');

  const svcName = 'polArisOrchestration';
  const svc = ctx.reflect.get(svcName);
  assert.ok(svc, 'service ' + svcName + ' must be available after real turn');
  const st = svc.getState(sid);
  assert.ok(st && st.turn >= 1, 'service state must persist after real turn');
  assert.ok(st.tasks.pending.some(t => t.id === taskId), 'real turn task must be tracked');
  svc.reset(sid);
}
