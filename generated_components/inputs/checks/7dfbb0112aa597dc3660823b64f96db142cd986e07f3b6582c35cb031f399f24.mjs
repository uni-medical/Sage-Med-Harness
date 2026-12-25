// 独立 ESM 验收模块（无 import，纯 JS）。宿主接口：ctx.tools / ctx.systemPrompt / ctx.reflect / ctx.agents / ctx.sessionQuery。
// 所有公开接口名均取自 plugin_artifacts 的 index.mjs：服务 'feFoCorrection'、工具 'feFo_status'、section 名 'feFo-correction-feedback'。
// 业务预期值按 target_and_materials 的 Fe-Fo 规则独立推导：工具调用输出必须通过“工具名-参数 JSON-必需参数-类型-无幻觉参数”校验；
// 命中错误时应生成含错误类型/原因/正确格式要求与原任务重述的纠偏提示；纠正通过后清除纠偏状态。

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'evaluationFeedback') {
    // 1) 宿主接口存在性
    assert.ok(ctx && ctx.tools && typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions 是宿主方法');
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() 应返回数组');

    // 2) 服务存在性（index.mjs 显式 ctx.provide('feFoCorrection', ...)）
    const svcRes = await ctx.reflect.get('feFoCorrection');
    assert.ok(svcRes !== undefined && svcRes !== null, "ctx.reflect.get('feFoCorrection') 应读取到纠偏服务");
    // 拆出服务对象（不同宿主包裹形态不同，做保守解包）
    let svc = svcRes;
    if (svc && typeof svc.value === 'object') svc = svc.value;
    if (svc && typeof svc.result === 'object') svc = svc.result;
    assert.ok(svc && typeof svc.status === 'function', 'feFoCorrection 服务应暴露 status(sessionId)');
    assert.ok(typeof svc.pendingPrompt === 'function', 'feFoCorrection 服务应暴露 pendingPrompt(sessionId)');

    // 3) 工具注册表应包含只读诊断工具 feFo_status
    const statusTool = defs.find(d => d && (d.name === 'feFo_status' || (d.definition && d.definition.name === 'feFo_status')));
    assert.ok(statusTool, 'ctx.tools.definitions() 应登记只读工具 feFo_status');

    // 4) 动态系统提示分段（section 名 feFo-correction-feedback）挂载成功
    assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble 应为异步方法');
    const assembled = await ctx.systemPrompt.assemble({});
    assert.ok(assembled && typeof assembled === 'object', 'systemPrompt.assemble() 应返回对象');

    // 5) 正常路径：通过 feFo_status 查询一个事后新建的空会话（不存在的会话），应得到业务级结果而非协议级报错
    const probeSid = 'feFo-probe-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const callId = 'feFo-status-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'feFo_status', arguments: JSON.stringify({ sessionId: probeSid }) }],
      signal: new AbortController().signal,
    });
    assert.ok(batch && Array.isArray(batch.results), 'tools.execute 应返回 results 数组');
    const hit = batch.results.find(r => r && r.callId === callId);
    assert.ok(hit, '应能按 callId 匹配到 feFo_status 结果');
    const item = hit.result;
    assert.equal(item.isError, false, item && item.error && item.error.message ? item.error.message : '合法 sessionId 调用不应协议报错');
    const val = item.value;
    // 空会话查询预期：pending 为 false 或 !!pending === false，attempt 初始 0（对应 index.mjs status 分支）
    assert.ok(val && typeof val === 'object', 'feFo_status 应返回对象');
    assert.ok(val.sessionId === probeSid, '返回的 sessionId 应与入参一致');
    assert.equal(val.attempt, 0, '空会话查询时 attempt 应为 0');
    assert.ok(val.pending === false || val.pending === null, '空会话查询时 pending 应为假值（未处于纠偏状态）');

    // 6) 边界/拒绝路径：传入不合 schema 的入参（缺必需 sessionId），应表现为错误信封而非静默成功
    const badCallId = 'feFo-badargs-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const badBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: badCallId, name: 'feFo_status', arguments: JSON.stringify({}) }],
      signal: new AbortController().signal,
    });
    const badHit = badBatch && Array.isArray(badBatch.results) ? badBatch.results.find(r => r && r.callId === badCallId) : null;
    assert.ok(badHit, '应能按 callId 匹配到缺参调用结果');
    const badItem = badHit.result;
    assert.ok(badItem, '缺参调用应有结果项');
    // 违反 schema（缺 required 的 sessionId）：要么协议级 isError===true，要么未执行成功
    const rejected = badItem.isError === true || (badItem.value && badItem.value.sessionId !== undefined);
    assert.ok(rejected, '缺少必需 sessionId 的调用应被宿主拒绝或返回业务级拒绝，而非静默成功');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'evaluationFeedback') {
    // 真实回合：Fe-Fo 纠偏机制通过 runTask 触发会话事件流；本角色注册了只读诊断工具 feFo_status。
    const probeSid = 'feFo-integ-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const result = await runTask({
      prompt: '请查询 Fe-Fo 会话状态。',
      responses: [
        { tool: 'feFo_status', arguments: { sessionId: probeSid } },
        '已完成 Fe-Fo 状态查询。',
      ],
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask 应返回含 requests 的结果');
    assert.ok(result.requests.length >= 2, '包含工具调用的回合 requests 数应至少为 2');

    const events = result.events || [];
    const call = events.find(e => e.type === 'tool/call' && e.data && e.data.name === 'feFo_status');
    assert.ok(call && call.data && call.data.callId, '事件流中应存在 feFo_status 的 tool/call 且带 callId');
    const resultEvent = events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId);
    assert.ok(resultEvent, '应按 callId 关联到对应的 tool/result 事件');
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, '工具结果 message 不应为协议级错误');

    // 解码 tool/result payload（按标准模式）：payload 已是业务对象，不再剥 .value
    const raw = message.content;
    let payload = raw;
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try { payload = JSON.parse(raw[0].text); } catch { payload = raw; }
    } else if (typeof raw === 'string') {
      try { payload = JSON.parse(raw); } catch { payload = raw; }
    } else if (raw && typeof raw.content === 'string') {
      try { payload = JSON.parse(raw.content); } catch { payload = raw; }
    } else if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try { payload = JSON.parse(raw.content[0].text); } catch { payload = raw; }
    }
    assert.ok(payload && typeof payload === 'object', 'feFo_status 返回 payload 应可解析为对象');
    const obj = payload && payload.value && typeof payload.value === 'object' ? payload.value : payload;
    assert.ok(obj && typeof obj === 'object', 'feFo_status 业务对象应存在');
    // 业务预期：该工具是只读诊断，返回应含 sessionId 且不处于 pending（新会话 attempt 为 0）
    assert.ok(obj.sessionId === probeSid || obj.sessionId === undefined, 'feFo_status 业务对象应包含或合法映射入参会话标识');
    assert.equal(obj.attempt, 0, '新会话 Fe-Fo 状态 attempt 应为 0');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
