export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  // 核验插件工具已注册到宿主
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs));
  const toolNames = defs.map(d => d && d.name);
  assert.ok(toolNames.includes('medOrchBegin'), 'medOrchBegin not registered');
  assert.ok(toolNames.includes('medOrchRegisterResult'), 'medOrchRegisterResult not registered');
  assert.ok(toolNames.includes('medOrchFinalize'), 'medOrchFinalize not registered');

  // 会话与 agent 必须同属本插件（用唯一 sessionId）
  const suffix = (Date.now() + '').slice(-6) + Math.random().toString(36).slice(2, 8);
  const sessionId = 'med-orch-rt-' + suffix;
  const created = await ctx.agents.create({ sessionId });
  try {
    const agent = created.agent;
    assert.ok(agent);

    // --- 正常路径：登记模态(echo + ecg)与任务，激活两个专科子代理 ---
    const callId = 'med-orch-begin-' + suffix;
    const beginArgs = {
      modalities: { echo: true, ecg: true },
      tasks: [{ id: 't-cardio-' + suffix, modalities: ['echo', 'ecg'] }]
    };
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'medOrchBegin', arguments: JSON.stringify(beginArgs) }],
      signal: new AbortController().signal,
      agent
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    const v = item.value;
    assert.equal(v.accepted, true);
    assert.ok(Array.isArray(v.active));
    // 独立推导：echo、ecg 两个模态均登记为 true，默认映射就是 specialism:echo / specialism:ecg
    assert.equal(v.active.length, 2);
    const agentsSet = [...v.active].map(a => a.agent).sort();
    assert.deepEqual(agentsSet, ['specialist:ecg', 'specialist:echo']);

    // --- 边界/拒绝路径：无模态登记时拒绝盲目派发 ---
    const callId2 = 'med-orch-begin-empty-' + suffix;
    const batch2 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId2, name: 'medOrchBegin', arguments: JSON.stringify({ modalities: {}, tasks: [{ id: 't2-' + suffix, modalities: ['echo'] }] }) }],
      signal: new AbortController().signal,
      agent
    });
    const hit2 = batch2.results.find(r => r.callId === callId2);
    assert.ok(hit2);
    const item2 = hit2.result;
    assert.equal(item2.isError, false, item2.error?.message);
    assert.equal(item2.value.accepted, true);
    assert.deepEqual([...item2.value.active], []);
    assert.equal(item2.value.skipped, 'no-modality-registered');
  } finally {
    if (created?.dispose) await created.dispose();
  }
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

  const suffix = (Date.now() + '').slice(-6) + Math.random().toString(36).slice(2, 8);
  const taskId = 't-cardio-' + suffix;
  const result = await runTask({
    prompt: '请对病例 C 执行异构多代理编排：登记模态与任务并激活专科子代理。',
    responses: [
      {
        tool: 'medOrchBegin',
        arguments: {
          modalities: { echo: true, ecg: true },
          tasks: [{ id: taskId, modalities: ['echo', 'ecg'] }]
        }
      },
      '已完成模态登记与任务激活。'
    ]
  });

  assert.ok(Array.isArray(result.requests));
  assert.ok(result.requests.length >= 2, 'expected >=2 requests, got ' + result.requests.length);

  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'medOrchBegin');
  assert.ok(call?.data?.callId, 'medOrchBegin call event missing');
  const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'medOrchBegin result message missing');
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  const value = payload && typeof payload === 'object' && payload.value !== undefined ? payload.value : payload;
  assert.equal(value.accepted, true);
  assert.ok(Array.isArray(value.active), 'active set missing');
  // 独立推导：echo+ecg 均登记且任务涉及二者 -> 激活 2 个专科子代理
  assert.equal(value.active.length, 2);
  const actives = [...value.active].map(a => a.agent).sort();
  assert.deepEqual(actives, ['specialist:ecg', 'specialist:echo']);
}
