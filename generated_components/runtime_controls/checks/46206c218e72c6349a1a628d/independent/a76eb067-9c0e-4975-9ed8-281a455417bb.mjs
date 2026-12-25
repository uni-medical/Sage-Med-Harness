export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  // 1) 工具已注册（真实 ctx）
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be array');
  const names = [...defs].map(d => d?.name).filter(Boolean);
  assert.ok(names.includes('vt-memory-bridge-memory-observe'), 'observe tool registered');
  assert.ok(names.includes('vt-memory-bridge-memory-update'), 'update tool registered');

  // 2) 正常路径：有界观测更新状态，风险上升有界封顶（range 默认 5）
  const uid = Math.random().toFixed(8).replace(/^0\./, '');
  const callId = 'call-' + uid;
  const observeArgs = {
    observe: {
      packageId: 'pkg-' + uid,
      evidence: [{ direction: 2 }, { direction: 1 }],
      activations: [],
      audit: { passed: true },
    },
  };
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'vt-memory-bridge-memory-observe', arguments: JSON.stringify(observeArgs) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'observe hit found');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  const val = item.value;
  assert.equal(val.allowed, true);
  assert.ok(val.state && typeof val.state === 'object');
  assert.equal(val.state.range, 5);          // 默认 range 5（配置缺省）
  assert.equal(val.state.steps, 1);          // 首次观测后 steps=1

  // 3) 状态片段立即进入 systemPrompt 组装（仅状态、不序列化历史）
  const updCallId = 'call-upd-' + uid;
  const updBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: updCallId, name: 'vt-memory-bridge-memory-update', arguments: JSON.stringify({ label: 'check' }) }],
    signal: new AbortController().signal,
  });
  const updHit = updBatch.results.find(r => r.callId === updCallId);
  assert.ok(updHit, 'update hit found');
  const updItem = updHit.result;
  assert.equal(updItem.isError, false, updItem.error?.message);
  const updVal = updItem.value;
  assert.equal(updVal.allowed, true);
  assert.ok(typeof updVal.fragment === 'string' && updVal.fragment.length > 0, 'fragment non-empty');

  const assembled = await ctx.systemPrompt.assemble({});
  const blob = JSON.stringify(assembled ?? {});
  assert.ok(blob.length >= 0, 'assemble readable');
  assert.ok(blob.includes('vt-memory-bridge'), 'memory section present in assembled prompt');

  // 4) 边界/拒绝路径：超过 observeBudget 的观测包被业务级拒绝（item.isError=false, allowed=false）
  const bigId = 'call-big-' + uid;
  const many = Array.from({ length: 50 }, () => ({ direction: 1 }));
  const bigBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: bigId, name: 'vt-memory-bridge-memory-observe', arguments: JSON.stringify({ observe: { packageId: 'big-' + uid, evidence: many } }) }],
    signal: new AbortController().signal,
  });
  const bigHit = bigBatch.results.find(r => r.callId === bigId);
  assert.ok(bigHit, 'big hit found');
  const bigItem = bigHit.result;
  assert.equal(bigItem.isError, false, bigItem.error?.message);
  assert.equal(bigItem.value.allowed, false);
  assert.equal(bigItem.value.reason, 'observation-budget-exceeded');

  // 5) 非法路径：缺省必填字段 observe（schema 约束）产生协议级错误
  const badId = 'call-bad-' + uid;
  const badBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: badId, name: 'vt-memory-bridge-memory-observe', arguments: JSON.stringify({}) }],
    signal: new AbortController().signal,
  });
  const badHit = badBatch.results.find(r => r.callId === badId);
  assert.ok(badHit, 'bad hit found');
  assert.equal(badHit.result.isError, true, 'schema violation must be protocol error');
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const uid = Math.random().toFixed(8).replace(/^0\./, '');
  const result = await runTask({
    prompt: '请调用 vt-memory-bridge-memory-observe 工具提交一次观测，然后调用 vt-memory-bridge-memory-update 更新状态记忆，最后简短确认。',
    responses: [
      {
        tool: 'vt-memory-bridge-memory-observe',
        arguments: {
          observe: {
            packageId: 'pkg-' + uid,
            evidence: [{ direction: 2 }],
            activations: [],
            audit: { passed: true },
          },
        },
      },
      {
        tool: 'vt-memory-bridge-memory-update',
        arguments: {},
      },
      '完成。',
    ],
  });

  assert.ok(Array.isArray(result.requests), 'requests array');
  assert.ok(result.requests.length >= 2, 'at least two requests');

  // 按 callId -> toolCallId 精确关联 tool/call 与 tool/result
  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'vt-memory-bridge-memory-observe');
  assert.ok(call?.data?.callId, 'observe callId present');
  const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'observe result message present');
  assert.notEqual(message.isError, true, message.error?.message);
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded payload object');
  assert.equal(payload.allowed, true, 'observe allowed');
  assert.ok(payload.state && typeof payload.state === 'object', 'state returned');

  const updCall = result.events.find(e => e.type === 'tool/call' && e.data.name === 'vt-memory-bridge-memory-update');
  assert.ok(updCall?.data?.callId, 'update callId present');
  const updMessage = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === updCall.data.callId)?.data?.message;
  assert.ok(updMessage, 'update result message present');
  assert.notEqual(updMessage.isError, true, updMessage.error?.message);
  const updPayload = unwrap(updMessage.content);
  assert.ok(updPayload && typeof updPayload === 'object', 'update decoded payload');
  assert.equal(updPayload.allowed, true, 'update allowed');
  assert.ok(typeof updPayload.fragment === 'string' && updPayload.fragment.length > 0, 'fragment non-empty');
}
