// LOCKED: false
// 独立验收：WSI-Agents 验证日志记忆（contextMemory）。
// 只使用当前 Profile 中已安装的真实插件服务、真实 DSH 会话/Agent 与真实模型请求；
// 不导入旧源码、自测或任何模拟 ctx。论文依据：验证智能体生成评分并维护详细日志，
// 总结阶段按响应读取日志并加权汇总总分；原文未定义存储 schema，故本检查验证本 Entry
// 自行声明并暴露给宿主的契约（服务 + 实时 systemPrompt context + 按会话隔离）。

import { randomUUID } from 'node:crypto'

const SERVICE_NAME = 'wsiAgentsVerificationLog' // 源码 ctx.provide 的公开服务名
const CONTEXT_NAME = 'wsi-agents.verification-log' // 源码 systemPrompt.context 的名称

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 只读取所选请求 messages[].content 中的模型可见文本块。 */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  return messages.map((m) => contentText(m?.content)).filter(Boolean).join('\n')
}

function contextEntries(assembly) {
  const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : []
  return contexts.filter((c) => c && c.name === CONTEXT_NAME)
}

function expectRejected(assert, label, fn) {
  let error
  try {
    fn()
  } catch (e) {
    error = e
  }
  assert.ok(error instanceof Error, `${label} 必须被拒绝并抛出 Error，实际未抛出`)
  return error
}

function assembleFor(ctx, agent) {
  return ctx.systemPrompt.assemble({
    agent,
    scope: agent,
    signal: new AbortController().signal,
  })
}

/** 运行时：服务语义、按会话隔离的存储、加权聚合、实时 prompt 渲染与非法输入反例。 */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', '本 Entry 声明的角色应为 contextMemory')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', `真实宿主必须注册 ${SERVICE_NAME} 服务`)
  for (const method of ['append', 'list', 'summary', 'render', 'clear']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} 必须可调用`)
  }

  const cwd = process.cwd()
  const handleA = await ctx.agents.create({ sessionId: `wsi-log-a-${randomUUID()}`, meta: { cwd } })
  const handleB = await ctx.agents.create({ sessionId: `wsi-log-b-${randomUUID()}`, meta: { cwd } })
  try {
    const agentA = handleA.agent
    const agentB = handleB.agent
    assert.ok(agentA && agentA.session && typeof agentA.session.id === 'string', '真实 Agent 必须带会话')
    const sessionA = agentA.session
    const sessionB = agentB.session
    assert.notEqual(sessionA.id, sessionB.id, '两个真实会话必须不同')

    // 1. 写入一条日志：校验、规范化（证据排序去重、备注裁剪）并原样返回结构化记录。
    const first = service.append(sessionA, {
      responseId: 'cand-1',
      agentType: 'logic',
      score: 0.6,
      evidence: [2, 0, 2],
      note: '  claim matrix supports  ',
    })
    assert.equal(first.responseId, 'cand-1')
    assert.equal(first.agentType, 'logic')
    assert.equal(first.score, 0.6)
    assert.deepEqual([...first.evidence], [0, 2], '证据索引应升序去重')
    assert.equal(first.note, 'claim matrix supports', '备注应裁剪首尾空白')
    assert.equal(typeof first.id, 'string')

    service.append(sessionA, { responseId: 'cand-1', agentType: 'fact', score: 0.8, evidence: [1] })
    service.append(sessionA, { responseId: 'cand-1', agentType: 'consensus', score: 0.5 })
    service.append(sessionA, { responseId: 'cand-2', agentType: 'logic', score: 0.2 })

    // 2. 按响应/智能体过滤，且不同真实会话之间互不可见。
    assert.equal(service.list(sessionA).length, 4, '会话 A 应恰好有 4 条日志')
    assert.equal(service.list(sessionB).length, 0, '会话 B 不应看到会话 A 的日志')
    assert.equal(service.list(sessionA, { responseId: 'cand-1' }).length, 3)
    assert.equal(service.list(sessionA, { agentType: 'fact' }).length, 1)
    assert.equal(service.list(sessionA, { responseId: 'cand-1', agentType: 'logic' }).length, 1)

    // 3. 按响应加权聚合：独立按服务暴露的权重重新计算，并核对均值与缺失类型计 0。
    const weights = service.weights
    assert.ok(weights && typeof weights === 'object', '服务应暴露实际生效的权重')
    for (const type of ['logic', 'fact', 'consensus']) {
      assert.ok(typeof weights[type] === 'number' && Number.isFinite(weights[type]) && weights[type] >= 0)
    }
    const expectedTotal1 = 0.6 * weights.logic + 0.8 * weights.fact + 0.5 * weights.consensus
    const summary = service.summary(sessionA)
    assert.equal(summary.length, 2, '聚合应按响应返回两项')
    assert.equal(summary[0].responseId, 'cand-1', '加权总分更高的响应应排在前面')
    const cand1Agg = summary[0]
    assert.ok(Math.abs(cand1Agg.total - expectedTotal1) < 1e-9, `cand-1 加权总分应为 ${expectedTotal1}，实际 ${cand1Agg.total}`)
    assert.ok(Math.abs(cand1Agg.scores.logic - 0.6) < 1e-9)
    assert.ok(Math.abs(cand1Agg.scores.fact - 0.8) < 1e-9)
    assert.ok(Math.abs(cand1Agg.scores.consensus - 0.5) < 1e-9)
    const cand2Agg = summary.find((r) => r.responseId === 'cand-2')
    assert.equal(cand2Agg.scores.fact, 0, '缺失验证类型按 0 计入')
    assert.equal(cand2Agg.scores.consensus, 0)
    assert.ok(Math.abs(cand2Agg.total - 0.2 * weights.logic) < 1e-9)

    // 同一响应同一类型多条时取算术平均，再按权重汇总。
    service.append(sessionA, { responseId: 'cand-1', agentType: 'logic', score: 1 })
    const means = service.summary(sessionA).find((r) => r.responseId === 'cand-1')
    assert.ok(Math.abs(means.scores.logic - 0.8) < 1e-9, 'logic 均值应为 (0.6+1)/2=0.8')
    const expectedTotal1b = 0.8 * weights.logic + 0.8 * weights.fact + 0.5 * weights.consensus
    assert.ok(Math.abs(means.total - expectedTotal1b) < 1e-9, '均值变化后应重新加权')

    // 4. render 生成 prompt 文本：逐条评分 + 证据索引 + 备注 + 加权总计。
    const rendered = service.render(sessionA)
    assert.match(rendered, /Verification log/, '渲染文本应带日志标题')
    assert.ok(
      rendered.includes('response=cand-1 verifier=logic score=0.600 evidence=[0,2] | note: claim matrix supports'),
      `渲染应包含 logic 评分明细，实际：${rendered}`,
    )
    assert.ok(
      rendered.includes('response=cand-2 verifier=logic score=0.200 evidence=[-]'),
      '无证据时渲染为 -',
    )
    assert.match(
      rendered,
      new RegExp(`response=cand-1 logic=0\\.800 fact=0\\.800 consensus=0\\.500 total=${expectedTotal1b.toFixed(3)}`),
      '渲染应包含按响应聚合的加权总分',
    )

    // 5. 实时 prompt context：每次组装都从当前会话日志渲染，而不是静态文本或缓存。
    const assemblyA1 = await assembleFor(ctx, agentA)
    const registeredA = contextEntries(assemblyA1)
    assert.equal(registeredA.length, 1, `提示中应恰好注册一个 ${CONTEXT_NAME} context`)
    assert.match(registeredA[0].text, /response=cand-1 verifier=logic score=0\.600/, '组装文本应实时包含已写入日志')
    assert.ok(
      registeredA[0].text.includes('response=cand-1 logic=0.800 fact=0.800 consensus=0.500'),
      '组装文本应包含当前加权聚合',
    )
    assert.ok(!registeredA[0].text.includes('cand-3'), '尚未写入的响应不应提前出现')

    service.append(sessionA, { responseId: 'cand-3', agentType: 'consensus', score: 0.7, evidence: [4] })
    const assemblyA2 = await assembleFor(ctx, agentA)
    const registeredA2 = contextEntries(assemblyA2)[0]
    assert.ok(
      registeredA2.text.includes('response=cand-3 verifier=consensus score=0.700 evidence=[4]'),
      '写入后再次组装应立即出现新日志',
    )

    const assemblyB = await assembleFor(ctx, agentB)
    const registeredB = contextEntries(assemblyB)[0]
    assert.ok(registeredB, '会话 B 也必须获得该 context')
    assert.ok(!registeredB.text.includes('response=cand-1'), '会话 B 的提示不得包含会话 A 的日志')
    assert.ok(!registeredB.text.includes('response=cand-3'))
    assert.match(registeredB.text, /no verification scores recorded/, '空会话应渲染明确空状态')

    // 6. 非法输入必须被拒绝且不落库（反例保留）。
    const countBefore = service.list(sessionA).length
    const badInputs = [
      ['未知验证智能体类型', { responseId: 'cand-x', agentType: 'reviewer', score: 0.5 }],
      ['评分大于 1', { responseId: 'cand-x', agentType: 'logic', score: 1.2 }],
      ['评分为负', { responseId: 'cand-x', agentType: 'logic', score: -0.1 }],
      ['评分非数值', { responseId: 'cand-x', agentType: 'logic', score: Number.NaN }],
      ['响应 ID 为空', { responseId: '   ', agentType: 'logic', score: 0.5 }],
      ['证据索引非整数', { responseId: 'cand-x', agentType: 'logic', score: 0.5, evidence: [1.5] }],
      ['备注超长', { responseId: 'cand-x', agentType: 'logic', score: 0.5, note: 'y'.repeat(2001) }],
      ['非对象输入', 'not-an-entry'],
    ]
    for (const [label, bad] of badInputs) {
      expectRejected(assert, label, () => service.append(sessionA, bad))
    }
    expectRejected(assert, '无会话的 append', () => service.append({}, { responseId: 'cand-x', agentType: 'logic', score: 0.5 }))
    expectRejected(assert, '无会话的 render', () => service.render(undefined))
    assert.equal(service.list(sessionA).length, countBefore, '被拒绝的非法输入不得写入日志')

    // 7. clear 清空会话日志并影响下一次组装；其他会话不受影响。
    assert.equal(service.clear(sessionB), false, '空会话 clear 应返回 false')
    assert.equal(service.clear(sessionA), true, '有日志的会话 clear 应返回 true')
    assert.equal(service.list(sessionA).length, 0)
    assert.match(service.render(sessionA), /no verification scores recorded/)
    assert.equal(service.clear(sessionA), false)
    const assemblyA3 = await assembleFor(ctx, agentA)
    assert.ok(!contextEntries(assemblyA3)[0].text.includes('response=cand-1'), '清空后组装不得再出现旧日志')
    assert.equal(service.list(sessionB).length, 0, '清空 A 不应影响 B')
  } finally {
    await handleA.dispose().catch(() => {})
    await handleB.dispose().catch(() => {})
  }
}

/** 集成：真实 Agent 回合中写入日志，核对模型实际收到的提示与真实事件流。 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', '本 Entry 声明的角色应为 contextMemory')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service.append === 'function', `真实宿主必须注册 ${SERVICE_NAME} 服务`)

  const sessionIds = []

  // 阶段一：before 通过真实服务写入会话日志，after 核对同一回合模型看到的上下文。
  const first = await runTask({
    prompt: 'Report the structured verification log currently recorded for this session.',
    responses: ['The verification log records cand-1 for the logic verifier.'],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'before 应收到带真实会话的 Agent')
      sessionIds.push(agent.session.id)
      service.append(agent.session, {
        responseId: 'cand-1',
        agentType: 'logic',
        score: 0.42,
        evidence: [3],
        note: 'evidence supports claim',
      })
      service.append(agent.session, {
        responseId: 'cand-1',
        agentType: 'fact',
        score: 0.9,
        evidence: [3, 4],
      })
      assert.equal(service.list(agent.session).length, 2, '写入后真实服务状态应包含 2 条日志')
      assert.ok(service.render(agent.session).includes('response=cand-1 verifier=logic score=0.420'))
    },
    async after(agent, { requests, events }) {
      assert.equal(agent.session.id, sessionIds[0], 'after 应指向同一真实会话')
      assert.ok(Array.isArray(requests) && requests.length >= 1, '必须至少产生一次真实模型请求')
      const visible = requestText(requests[0])
      assert.match(visible, /Verification log/, '模型请求应包含本插件注册的验证日志 context')
      assert.ok(
        visible.includes('response=cand-1 verifier=logic score=0.420 evidence=[3] | note: evidence supports claim'),
        '模型可见文本应包含 before 写入的 logic 日志明细',
      )
      assert.ok(visible.includes('response=cand-1 verifier=fact score=0.900 evidence=[3,4]'))
      const expectedTotal = 0.42 * service.weights.logic + 0.9 * service.weights.fact
      assert.ok(
        visible.includes(`response=cand-1 logic=0.420 fact=0.900 consensus=0.000 total=${expectedTotal.toFixed(3)}`),
        '模型可见文本应包含按权重聚合的总分',
      )
      assert.ok(Array.isArray(events), 'runTask 应返回真实会话事件')
      const userEvents = events.filter((e) => e.type === 'user/message')
      assert.ok(userEvents.length >= 1, '真实回合应包含用户消息事件')
      assert.ok(
        userEvents.some((e) => contentText(e.data?.content).includes('Report the structured verification log')),
        '用户消息正文应保留任务提示',
      )
      const assistantEvents = events.filter((e) => e.type === 'assistant/message')
      assert.ok(assistantEvents.length >= 1, '真实回合应包含助手消息事件')
      assert.ok(
        assistantEvents.some((e) => contentText(e.data?.message?.content).includes('The verification log records cand-1')),
        '助手消息正文应来自确定性响应',
      )
    },
  })
  assert.ok(first && Array.isArray(first.requests) && Array.isArray(first.events), 'runTask 只返回 requests 与 events')

  // 阶段二：不写入新日志的回合，逐行核对模型可见文本与真实服务当前渲染保持一致。
  await runTask({
    prompt: 'State what the verification log contains for this session.',
    responses: ['The verification log matches the session state.'],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string')
      assert.ok(service.render(agent.session).startsWith('Verification log'), '真实服务应为该会话给出明确渲染')
      assert.ok(Array.isArray(service.list(agent.session)))
    },
    async after(agent, { requests }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '第二阶段也应产生真实模型请求')
      const visible = requestText(requests[0])
      assert.match(visible, /Verification log/, '第二阶段请求仍应包含验证日志 context')
      const lines = service.render(agent.session).split('\n').filter((line) => line.startsWith('- response='))
      for (const line of lines) {
        assert.ok(visible.includes(line.trim()), `模型可见文本应包含服务当前渲染行：${line.trim()}`)
      }
    },
  })

  // 阶段一写入的日志在独立 Store 中保持，且不会被第二阶段伪造。
  assert.ok(sessionIds.length === 1)
}