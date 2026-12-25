// 独立验收模块 checks.mjs（纯 JS ESM，无 import，无外部依赖）
// 针对 orchester-plan-guard 插件，按 FastOMOP 原文规则独立推导预期值。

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

const TOOL_NAME = 'orchester-plan-guard'
const SERVICE_NAME = 'orchesterPlanGuard'

function uniqueId() {
  return 'acc-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36)
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    // ---- 服务可读 ----
    const guard = ctx.reflect.get(SERVICE_NAME)
    assert.ok(guard, 'orchesterPlanGuard service must be provided')

    // ---- 边界路径：越界输入在早期终止 ----
    const oosId = uniqueId()
    try {
      const oosState = guard.init(oosId, { query: 'tell me the weather tomorrow', conceptMap: {} })
      // 原文：FastOMOP 对不可回答/越界问题返回错误消息（OBR=1.0）
      assert.equal(oosState.outOfScope, true)
      const oosDecision = guard.next(oosId)
      assert.equal(oosDecision.kind, 'terminate')
      assert.equal(oosDecision.stop, true)
      assert.ok(typeof oosDecision.reason === 'string' && oosDecision.reason.length > 0)
    } finally {
      guard.clear(oosId)
    }

    // ---- 正常有效路径：多步请求，护栏强制语义解析先于 SQL ----
    const sid = uniqueId()
    try {
      const q = 'How many diabetic patients were diagnosed last year?'
      guard.init(sid, { query: q, conceptMap: {} })
      // 原文：semantic concept resolution before SQL generation
      const first = guard.next(sid)
      assert.equal(first.kind, 'step')
      assert.equal(first.role, 'semantic')

      // 记录语义解析结构化上下文对象（diabetic -> Type 2 Diabetes Mellitus）
      guard.record(sid, {
        role: 'semantic',
        status: 'ok',
        output: { concepts: [{ type: 'concept', term: 'diabetic', norm: 'diabetic', conceptId: 'Type 2 Diabetes Mellitus', candidates: [], ambiguous: false, vocab: 'OMOP' }] },
      })
      const found = guard.concept(sid, 'diabetic')
      assert.ok(found)
      assert.equal(found.conceptId, 'Type 2 Diabetes Mellitus')

      // 语义解析完成后允许 SQL 步骤
      const second = guard.next(sid)
      assert.equal(second.kind, 'step')
      assert.equal(second.role, 'sql')

      // 失败步触发带错误信息的重试（maxRetries 默认 2）
      guard.record(sid, { role: 'sql', status: 'error', error: 'MCP timeout' })
      const retry = guard.next(sid)
      assert.equal(retry.kind, 'retry')
      assert.equal(retry.role, 'sql')
      assert.match(retry.reason, /MCP timeout/)
    } finally {
      guard.clear(sid)
    }

    // ---- 工具列表包含已注册工具 ----
    const defs = ctx.tools.definitions()
    assert.ok(Array.isArray(defs) && defs.some(d => d?.name === TOOL_NAME), 'tool ' + TOOL_NAME + ' should be registered')

    // ---- 工具执行：正常 action 与非法 action ----
    const callId = uniqueId()
    const tSid = uniqueId()
    try {
      guard.init(tSid, { query: 'How many diabetic patients were diagnosed last year?', conceptMap: {} })
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify({ sessionId: tSid, action: 'next' }) }],
        signal: new AbortController().signal,
      })
      const hit = batch.results.find(r => r.callId === callId)
      assert.ok(hit)
      const item = hit.result
      assert.equal(item.isError, false, item.error?.message)
      assert.equal(item.value.kind, 'step')
      assert.equal(item.value.role, 'semantic')

      // 非法 action 属于协议级报错
      const badId = uniqueId()
      const badBatch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: badId, name: TOOL_NAME, arguments: JSON.stringify({ sessionId: tSid, action: 'not-an-action' }) }],
        signal: new AbortController().signal,
      })
      const badHit = badBatch.results.find(r => r.callId === badId)
      assert.ok(badHit)
      // Schema enum 违反 -> isError true，或业务返回 error 字段
      assert.ok(badHit.result.isError === true || typeof badHit.result.value?.error === 'string')
    } finally {
      guard.clear(tSid)
    }

    // ---- 越界通过工具观测：terminate ----
    const oosToolId = uniqueId()
    const oosSid = uniqueId()
    try {
      guard.init(oosSid, { query: 'discuss the weather', conceptMap: {} })
      const cid = uniqueId()
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: cid, name: TOOL_NAME, arguments: JSON.stringify({ sessionId: oosSid, action: 'next' }) }],
        signal: new AbortController().signal,
      })
      const hit = batch.results.find(r => r.callId === cid)
      assert.ok(hit)
      assert.equal(hit.result.isError, false, hit.result.error?.message)
      assert.equal(hit.result.value.kind, 'terminate')
    } finally {
      guard.clear(oosSid)
    }
  } else {
    assert.fail('unexpected role: ' + role)
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const sid = uniqueId()
    // 真实回合：工具调用 orchester-plan-guard 初始化并读取下一步
    const result = await runTask({
      prompt: '检查或chest计划护栏：对多步问题初始化编排状态并获取下一步应调用的子代理。',
      responses: [
        { tool: TOOL_NAME, arguments: { sessionId: sid, action: 'state', query: 'How many diabetic patients were diagnosed last year?', conceptMap: {} } },
        { tool: TOOL_NAME, arguments: { sessionId: sid, action: 'next' } },
        '完成确认',
      ],
    })
    assert.ok(result.requests.length >= 2, 'expected at least 2 requests')

    // 通过 callId -> toolCallId 精确关联
    const calls = result.events.filter(e => e.type === 'tool/call' && e.data.name === TOOL_NAME)
    assert.ok(calls.length >= 2, 'expected at least 2 tool calls')

    const call1 = calls[0]
    const msg1 = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call1.data.callId)?.data?.message
    assert.ok(msg1, 'first tool/result must be matched by toolCallId')
    assert.notEqual(msg1.isError, true)
    const payload1 = unwrap(msg1.content)
    assert.ok(payload1 && typeof payload1 === 'object', 'state payload should be an object')
    assert.ok(Array.isArray(payload1.done) === true)

    const call2 = calls[1]
    const msg2 = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call2.data.callId)?.data?.message
    assert.ok(msg2, 'second tool/result must be matched by toolCallId')
    assert.notEqual(msg2.isError, true)
    const payload2 = unwrap(msg2.content)
    // 原文：结构性护栏要求先语义解析再 SQL
    assert.equal(payload2.kind, 'step')
    assert.equal(payload2.role, 'semantic')

    // 释放会话状态
    const guard = ctx.reflect.get(SERVICE_NAME)
    if (guard) guard.clear(sid)
  } else {
    assert.fail('unexpected role: ' + role)
  }
}
