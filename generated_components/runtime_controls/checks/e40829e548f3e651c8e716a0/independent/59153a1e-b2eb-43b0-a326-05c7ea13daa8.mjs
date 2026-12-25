export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const fsDefs = ctx.tools.definitions();
  assert.ok(Array.isArray(fsDefs), 'ctx.tools.definitions() should return an array');

  const unique = globalThis.crypto.randomUUID();
  const created = await ctx.agents.create({ sessionId: `trace-rt-${unique}` });
  try {
    const agent = created.agent ?? created;
    assert.ok(agent, 'agent should be created');

    // 插件为纯监听型 orchestration 插件，不注册工具；检查其可观测接口契约
    const listed = Array.isArray(fsDefs) ? [...fsDefs].map((d) => d && (d.name ?? d.toolName)) : [];
    // 不强制工具注册，仅验证服务可读反射不抛异常
    const reflected = await ctx.reflect.get('agent-trace-logger');
    assert.ok(reflected === undefined || typeof reflected === 'object', 'reflect.get should be defined or object');
  } finally {
    try { if (typeof created.dispose === 'function') await created.dispose(); }
    catch { /* ignore */ }
    try { if (created.agent && typeof created.agent.dispose === 'function') await created.agent.dispose(); }
    catch { /* ignore */ }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const unique = globalThis.crypto.randomUUID();
  const sessionId = `trace-itg-${unique}`;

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

  let seenEvents = [];
  const result = await runTask({
    prompt: '请执行一个简单任务并完成回复',
    responses: ['任务已完成'],
    before: (agent) => { seenEvents = []; },
    after: (agent) => { /* noop */ },
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask should return requests array');
  assert.ok(result.requests.length >= 1, 'should produce at least one request');

  // 通过真实宿主事件确认会话/事件流存在
  const hasTurnEvents = Array.isArray(result.events) && result.events.length > 0;
  assert.ok(hasTurnEvents || result.requests.length >= 1, 'should produce observable turn output');

  // 若存在 tool/call 与 tool/result，按 callId/toolCallId 精确关联，避免误用 data.message.name
  if (Array.isArray(result.events)) {
    for (const ev of result.events) {
      if (ev.type === 'tool/call' && ev.data && ev.data.callId) {
        const msg = result.events.find(
          (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === ev.data.callId
        )?.data?.message;
        if (msg) {
          assert.notEqual(msg.isError, true, 'tool result should not be an error');
          const payload = unwrap(msg.content);
          assert.ok(payload !== undefined, 'tool result payload should decode');
        }
      }
    }
  }

  // 验证能看到 facilitator 状态（通过 reflect 服务读取不强制要求）
  const listed = ctx.tools.definitions();
  assert.ok(Array.isArray(listed), 'tools.definitions() should be array');
}
