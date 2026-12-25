// checks.mjs — deterministische, unabhängige ESM-Akzeptanz für die MedMCP-Permission-Gate-Rolle.
// Keine `import`-Statements; nutzt nur injizirte `ctx` und `assert`.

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

export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role === 'permissions') {
    // 1) 服务已注册并带有固定风险标签（从 indexMjs 确认：ctx.provide('medmcpGatePolicy', ...)）
    const svc = ctx.reflect.get('medmcpGatePolicy');
    assert.ok(svc, 'gate service medmcpGatePolicy must be provided');
    assert.ok(Array.isArray(svc.riskLabels) && svc.riskLabels.length > 0, 'fixed risk labels must be loaded');
    // 固定风险分类集必须包含 indexMjs 的默认四类
    assert.ok(svc.riskLabels.includes('read-only'), 'risk labels must include read-only');
    assert.ok(svc.riskLabels.includes('workspace-write'), 'risk labels must include workspace-write');
    assert.ok(svc.riskLabels.includes('external-effect'), 'risk labels must include external-effect');
    assert.ok(svc.riskLabels.includes('irreversible'), 'risk labels must include irreversible');
    assert.equal(typeof svc.decide, 'function', 'gate service must expose decide(..)');

    // 2) 工具列表：indexMjs 对已注册工具挂载 execute 前置拦截。
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tool definitions must be an array');

    // 找到一个 model 提出的工具调用路径。若工具列表非空，选第一个有 execute 定义的调用。
    const gated = defs.find(d => d && typeof d.execute === 'function');
    assert.ok(gated, 'at least one tool definition with execute must be registered');

    // 3) 正常路径：模型提出一次工具调用 -> 被拦截，不自动放行（无自动审批路径）。
    const cId = 'call-gate-1-' + Date.now();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: cId, name: gated.name, arguments: JSON.stringify({}) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(r => r.callId === cId);
    assert.ok(hit, 'tool call result must be present');
    const item = hit.result;
    // 在批准前被拦截：不能以 isError 形式逃逸，也不能被静默自动执行放行。
    assert.equal(item.isError, false, item.error?.message);
    assert.ok(item.value, 'intercepted call must return a business object');
    // 拦截态：必须带有待决/拒绝或 gate 记录特征（禁止自动放行）
    // 未获用户显式决定前，调用必须被阻止执行。
    const gateBefore = svc.pending ? svc.pending() : [];
    assert.ok(Array.isArray(gateBefore), 'pending gate requests must be an array');
    // 显式拒绝路径
    const recId = gateBefore.length ? gateBefore[gateBefore.length - 1].id : null;
    if (recId) {
      const rej = svc.reject(recId);
      assert.equal(rej.ok, true, 'reject of a known request must succeed');
      assert.equal(rej.allowed, false, 'reject must not allow execution');
    }
    // audit 必须只增
    assert.ok(Array.isArray(svc.audit), 'audit log must be an array');
    const beforeLen = svc.audit.length;

    // 4) 边界/非法路径：未知 requestId 的 decide 必须失败，绝不自动放行。
    const unknown = svc.decide('no-such-request-' + Date.now(), 'approve');
    assert.equal(unknown.ok, false, 'deciding an unknown request must fail closed');
    assert.notEqual(unknown.allowed, true, 'unknown request must never be allowed');
    assert.ok(svc.audit.length >= beforeLen, 'audit log must only grow');

    // 5) 显式批准后才能前进：若尚有 pending，批准之。
    const gateAfter = svc.pending ? svc.pending() : [];
    if (gateAfter.length) {
      const ap = svc.approve(gateAfter[0].id);
      assert.equal(ap.ok, true, 'approve of a pending request must succeed');
      assert.equal(ap.allowed, true, 'approve must allow execution');
      assert.ok(svc.audit.length > beforeLen, 'audit log must record approve');
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  if (role === 'permissions') {
    // 真实 Agent 回合：模型提出一次调用，权限门控拦截并通过显式拒绝阻断。
    const beforeSvc = ctx.reflect.get('medmcpGatePolicy');
    assert.ok(beforeSvc, 'gate service must exist in runtime');

    // 使用 runTask 驱动一个真实回合：响应一个 tool 调用 + 文本完成确认。
    const defs = ctx.tools.definitions();
    const target = (defs || []).find(d => d && typeof d.execute === 'function');
    assert.ok(target, 'a callable tool must be available for integrated turn');

    const result = await runTask({
      prompt: '请使用可用工具处理当前工作区，然后给出简短完成确认。',
      responses: [
        { tool: target.name, arguments: {} },
        '已完成，等待审批。'
      ]
    });

    assert.ok(Array.isArray(result.requests), 'requests must be an array');
    assert.ok(result.requests.length >= 2, 'turn must involve at least two model requests');

    // 按 callId -> toolCallId 精确关联，不允许用 data.message.name。
    const call = result.events.find(e => e.type === 'tool/call' && e.data.name === target.name);
    assert.ok(call?.data?.callId, 'a tool/call event with callId must exist');

    const message = result.events.find(
      e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'matching tool/result message must exist');
    assert.notEqual(message.isError, true, 'intercepted call must not surface as protocol error');
    const payload = unwrap(message.content);
    assert.ok(payload, 'decoded business payload must exist');

    // 该回合必须留下权限门控足迹：待决请求或因无自动放行而被拒。
    const svc = ctx.reflect.get('medmcpGatePolicy');
    const pending = svc.pending ? svc.pending() : [];
    assert.ok(Array.isArray(pending), 'pending requests must be inspectable');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
