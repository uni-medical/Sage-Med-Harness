// LOCKED: false
/**
 * 独立验收：Virtual Biotech 的上下文/记忆容器（role: contextMemory）。
 *
 * 数据：本文件只使用本次检查自己的固定数据（标记、摘要、来源、工作区名）、
 * 宿主公开的 ctx 服务（systemPrompt、sessions、agents、reflect、sessionQuery）
 * 和真实的确定性 runTask；不导入 Entry 源码、tests.mjs 或任何模拟 DSH 服务。
 * 算法：先验证"记忆容器"这一被声明能力在真实服务上的行为（子会话注册/摘要回传/
 * 来源追踪/工作区隔离），再验证真实 Agent 的提示装配与模型请求确实带上了当前
 * 会话的记忆状态；集成层用真实 Agent 回合、真实会话日志（readSession）复核宿主
 * 物化与持久化，而不是断言接口字段存在。
 *
 * 边界：本检查不要求插件替换 ReAct 循环或提供 Agent 工厂；它接受"原生 Agent 的
 * 上下文/记忆扩展"这一申报范围，也不把确定性模型响应伪装成真实模型实验。
 */
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const FIXTURES = {
  role: 'contextMemory',
  protocolKeywords: ['child', 'summary', 'source', 'workspace'],
  runtime: {
    sessionAWorkspace: 'check-ws-alpha-one',
    sessionBWorkspace: 'check-ws-alpha-two',
    agentWorkspace: 'check-ws-alpha-agent',
    changedAgentWorkspace: 'check-ws-alpha-agent-next',
    summary: 'runtime-summary: phase-3 trial result accepted; only high-level summary returns',
    itemKey: 'NCT-CHECK-0001',
    primarySource: 'ClinicalTrials.gov',
    pubmedId: '40000001',
    emptySourceError: /provenance|at least one|non-empty/i,
    alreadyClosedError: /already closed|closed/i,
    unknownChildError: /unknown|missing/i,
  },
  integration: {
    prompt: '请基于当前会话的上下文记忆，给出下一步结论。',
    response: '已按上下文记忆完成下一步。',
    runs: [
      { tag: 'CHECK-TAG-ONE-7f31', workspace: 'check-ws-bravo-one', itemKey: 'NCT-CHECK-0101', primarySource: 'ClinicalTrials.gov', pubmedId: '40000011' },
      { tag: 'CHECK-TAG-TWO-91c2', workspace: 'check-ws-bravo-two', itemKey: 'NCT-CHECK-0202', primarySource: 'PubMed', pubmedId: '40000022' },
    ],
  },
}

const ROLE = FIXTURES.role

/** 只读取模型可见的 text 内容块，避免把工具参数或结构体误当正文。 */
export function contentBlocksText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

export function messageText(message) {
  if (!message || typeof message !== 'object') return ''
  return contentBlocksText(message.content)
}

/** 会话事件的 data 形状随事件类型不同：user/message 的 data 即消息，assistant/message 在 data.message。 */
export function eventText(event) {
  if (!event || typeof event !== 'object') return ''
  const data = event.data
  if (event.type === 'assistant/message') return messageText(data && data.message)
  if (event.type === 'user/message') return messageText(data && data.message ? data.message : data)
  return ''
}

/** 单次真实模型请求里模型可见的正文（只拼接 messages[].content 的 text 块）。 */
export function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map(messageText).filter(Boolean).join('\n\n')
}

function mustThrow(assert, fn, pattern, label) {
  let thrown
  try {
    fn()
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, label + '：必须抛出错误')
  assert.match(String(thrown && thrown.message ? thrown.message : thrown), pattern, label)
}

function lookupService(ctx, name) {
  const errors = []
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') {
      const value = ctx.reflect.get(name)
      if (value) return value
    }
  } catch (error) {
    errors.push('reflect.get(' + name + '): ' + String(error))
  }
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value) return value
    }
  } catch (error) {
    errors.push('get(' + name + '): ' + String(error))
  }
  return undefined
}

function findService(ctx, prefix) {
  const names = [
    prefix + ':service',
    prefix,
    prefix + '-service',
    prefix + ':memory',
    'vbiotech-memory:service',
    'vbiotech-context-memory:service',
    'context-memory:service',
  ]
  const tried = []
  for (const name of names) {
    if (tried.includes(name)) continue
    tried.push(name)
    const service = lookupService(ctx, name)
    if (service) return { name, service, tried }
  }
  return { name: null, service: null, tried }
}

/** 从真实提示装配的贡献名推导插件唯一前缀，不硬编码 Entry 哈希或旧名字。 */
async function discoverPrefix(ctx, assert) {
  const assembly = await ctx.systemPrompt.assemble({})
  const entries = [...(assembly.sections || []), ...(assembly.contexts || [])]
  const names = entries.map((entry) => String(entry.name))
  const vbiotech = names.filter((name) => /vbiotech/i.test(name))
  const memoryNames = vbiotech.length > 0 ? vbiotech : names.filter((name) => /memory/i.test(name))
  assert.ok(memoryNames.length > 0, '真实提示装配中未发现记忆插件贡献；实际贡献: ' + JSON.stringify(names))
  const prefixes = [...new Set(memoryNames.map((name) => name.split(':')[0]))]
  assert.equal(prefixes.length, 1, '记忆插件贡献必须共享唯一前缀；实际: ' + JSON.stringify(memoryNames))
  const prefix = prefixes[0]
  for (const name of memoryNames) assert.ok(name.startsWith(prefix + ':'), '贡献名必须使用唯一前缀 ' + prefix + '；实际: ' + name)
  const protocolText = (assembly.sections || [])
    .filter((entry) => String(entry.name).startsWith(prefix + ':'))
    .map((entry) => String(entry.text || ''))
    .join('\n')
  return { prefix, assembly, protocolText }
}

async function liveContextText(ctx, prefix, agent) {
  const attempts = []
  for (const [label, context] of [['agent', { agent }], ['global', {}]]) {
    try {
      const assembly = await ctx.systemPrompt.assemble(context)
      const entries = (assembly.contexts || []).filter((entry) => String(entry.name).startsWith(prefix + ':'))
      attempts.push({ label, entries: entries.map((entry) => String(entry.name)), text: entries.map((entry) => String(entry.text || '')).join('\n') })
    } catch (error) {
      attempts.push({ label, entries: [], text: '', error: String(error) })
    }
  }
  return {
    text: attempts.map((attempt) => attempt.text).filter(Boolean).join('\n'),
    attempts,
  }
}

function liveEvidence(live) {
  return JSON.stringify(live.attempts.map((attempt) => ({ label: attempt.label, contexts: attempt.entries, error: attempt.error, text: String(attempt.text || '').slice(0, 1200) })))
}

/** 第一层：真实服务与真实提示装配上的机制行为。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, ROLE)
  assert.ok(typeof entryId === 'string' && entryId.trim() !== '', '宿主必须提供 entryId')

  const { prefix, protocolText } = await discoverPrefix(ctx, assert)
  const found = findService(ctx, prefix)
  assert.ok(found.service, '未找到真实插件服务；尝试过: ' + JSON.stringify(found.tried))
  const service = found.service
  for (const method of ['setWorkspace', 'getWorkspace', 'spawnChild', 'closeChild', 'recordSource', 'getSources']) {
    assert.equal(typeof service[method], 'function', '真实插件服务必须提供 ' + method)
  }

  const here = path.dirname(fileURLToPath(import.meta.url))
  const wsA = path.join(here, FIXTURES.runtime.sessionAWorkspace)
  const wsB = path.join(here, FIXTURES.runtime.sessionBWorkspace)
  const wsAgent = path.join(here, FIXTURES.runtime.agentWorkspace)
  const wsAgentNext = path.join(here, FIXTURES.runtime.changedAgentWorkspace)
  for (const dir of [wsA, wsB, wsAgent, wsAgentNext]) await mkdir(dir, { recursive: true })

  const sessionA = await ctx.sessions.create(undefined, { meta: { cwd: wsA } })
  const sessionB = await ctx.sessions.create(undefined, { meta: { cwd: wsB } })
  assert.ok(sessionA && sessionA.id, '必须能创建真实会话 A')
  assert.ok(sessionB && sessionB.id, '必须能创建真实会话 B')
  assert.notEqual(sessionA.id, sessionB.id)
  assert.equal(sessionA.header && sessionA.header.cwd, wsA, '真实会话 A 的 cwd 必须来自宿主')
  assert.equal(sessionB.header && sessionB.header.cwd, wsB, '真实会话 B 的 cwd 必须来自宿主')

  // 工作区：每个会话独立，写 A 不影响 B。
  assert.equal(service.setWorkspace(sessionA.id, wsA), wsA)
  assert.equal(service.getWorkspace(sessionA.id), wsA)
  assert.ok(service.getWorkspace(sessionB.id) == null, '未设置工作区的会话必须为空')
  service.setWorkspace(sessionB.id, wsB)
  assert.equal(service.getWorkspace(sessionA.id), wsA, '设置 B 的工作区不得改变 A')
  assert.equal(service.getWorkspace(sessionB.id), wsB)

  // 子会话：登记、只回传高层摘要、重复关闭与未知子会话必须失败。
  const child = service.spawnChild(sessionA.id, { label: 'trial-alpha', itemKey: FIXTURES.runtime.itemKey })
  assert.ok(child && typeof child.childId === 'string' && child.childId.length > 0, 'spawnChild 必须返回真实 childId')
  assert.equal(child.status, 'open')
  const closed = service.closeChild(sessionA.id, child.childId, FIXTURES.runtime.summary)
  assert.equal(closed.status, 'closed')
  assert.equal(closed.summary, FIXTURES.runtime.summary, 'closeChild 必须把摘要回传给父会话')
  mustThrow(assert, () => service.closeChild(sessionA.id, child.childId, 'second summary'), FIXTURES.runtime.alreadyClosedError, '已关闭子会话再次关闭')
  mustThrow(assert, () => service.closeChild(sessionA.id, 'no-such-child', 'x'), FIXTURES.runtime.unknownChildError, '关闭未知子会话')

  // 来源追踪：真实记录、按会话隔离、空来源拒绝。
  mustThrow(assert, () => service.recordSource(sessionA.id, FIXTURES.runtime.itemKey, {}), FIXTURES.runtime.emptySourceError, '空来源记录')
  assert.equal(service.recordSource(sessionA.id, FIXTURES.runtime.itemKey, { primarySource: FIXTURES.runtime.primarySource, pubmedIds: [FIXTURES.runtime.pubmedId] }), 1)
  const sourcesA = service.getSources(sessionA.id, FIXTURES.runtime.itemKey)
  assert.equal(sourcesA.length, 1)
  assert.equal(sourcesA[0].primarySource, FIXTURES.runtime.primarySource)
  assert.equal(service.getSources(sessionB.id, FIXTURES.runtime.itemKey).length, 0, '来源记录不得跨会话泄漏')

  // 真实 Agent 的提示装配必须显示当前会话的记忆状态（摘要 + 工作区）。
  let handle
  let agentError
  try {
    handle = await ctx.agents.create({
      sessionId: 'check-memory-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
      meta: { cwd: wsAgent },
    })
  } catch (error) {
    agentError = String(error)
  }
  assert.ok(handle && handle.agent, '无法创建真实 Agent 进行提示装配: ' + agentError)
  try {
    const agentId = handle.agent.id
    assert.ok(typeof agentId === 'string' && agentId.length > 0, '真实 Agent 必须暴露会话身份')
    service.setWorkspace(agentId, wsAgent)
    const agentChild = service.spawnChild(agentId, { label: 'agent-child', itemKey: FIXTURES.runtime.itemKey })
    service.closeChild(agentId, agentChild.childId, FIXTURES.runtime.summary)

    const live = await liveContextText(ctx, prefix, handle.agent)
    assert.ok(live.text.includes(FIXTURES.runtime.summary), '真实提示装配必须包含当前会话已回传的摘要；实际: ' + liveEvidence(live))
    assert.ok(live.text.includes(path.basename(wsAgent)), '真实提示装配必须包含当前会话工作区 ' + path.basename(wsAgent) + '；实际: ' + liveEvidence(live))

    service.setWorkspace(agentId, wsAgentNext)
    const liveAfter = await liveContextText(ctx, prefix, handle.agent)
    assert.ok(liveAfter.text.includes(path.basename(wsAgentNext)), '工作区输入变化必须反映到真实提示装配；实际: ' + liveEvidence(liveAfter))

    const protocol = (protocolText + '\n' + liveAfter.text).toLowerCase()
    for (const keyword of FIXTURES.protocolKeywords) {
      assert.ok(protocol.includes(keyword), '真实提示必须包含记忆协议关键词 ' + keyword)
    }
  } finally {
    await handle.dispose()
  }
}

/** 第二层：全新真实 DSH Profile 中由确定性响应驱动真实 Agent 回合。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, ROLE)
  assert.ok(typeof entryId === 'string' && entryId.trim() !== '', '宿主必须提供 entryId')
  assert.ok(typeof runTask === 'function', '宿主必须提供 runTask')

  const { prefix } = await discoverPrefix(ctx, assert)
  const found = findService(ctx, prefix)
  assert.ok(found.service, '未找到真实插件服务；尝试过: ' + JSON.stringify(found.tried))
  const service = found.service
  for (const method of ['setWorkspace', 'spawnChild', 'closeChild', 'recordSource', 'getSources']) {
    assert.equal(typeof service[method], 'function', '真实插件服务必须提供 ' + method)
  }
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function', '真实 sessionQuery.readSession 必须可用')

  const here = path.dirname(fileURLToPath(import.meta.url))
  const observations = []

  for (const fixture of FIXTURES.integration.runs) {
    const workspace = path.join(here, fixture.workspace)
    await mkdir(workspace, { recursive: true })
    const evidence = { tag: fixture.tag, workspace, requestText: '', runtimeContext: false, persisted: false }

    await runTask({
      prompt: FIXTURES.integration.prompt,
      responses: [FIXTURES.integration.response],
      before: async (agent) => {
        const sessionId = agent && agent.id
        assert.ok(typeof sessionId === 'string' && sessionId.length > 0, '真实 Agent 必须暴露会话身份')
        service.setWorkspace(sessionId, workspace)
        const child = service.spawnChild(sessionId, { label: 'trial-' + fixture.tag, itemKey: fixture.itemKey })
        service.closeChild(sessionId, child.childId, fixture.tag + '：高维多组分析已完成，只回传本摘要')
        service.recordSource(sessionId, fixture.itemKey, { primarySource: fixture.primarySource, pubmedIds: [fixture.pubmedId] })
      },
      after: async (agent, result) => {
        assert.ok(result.requests.length >= 1, '真实 Agent 回合必须产生模型请求')
        const body = requestText(result.requests[0])
        evidence.requestText = body
        evidence.modelRequests = result.requests.length
        assert.ok(body.includes(fixture.tag), '模型实际收到的上下文必须包含该会话已回传的摘要 ' + fixture.tag + '；实际模型请求正文: ' + body.slice(0, 2000))
        assert.ok(body.includes(path.basename(workspace)), '模型实际收到的上下文必须包含会话工作区 ' + path.basename(workspace) + '；实际模型请求正文: ' + body.slice(0, 2000))

        const runtimeContextEvent = result.events.find((event) => event && event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context' && eventText(event).includes(fixture.tag))
        assert.ok(runtimeContextEvent, '会话日志必须把记忆状态物化为 source.kind=runtime-context 的用户消息；实际事件类型: ' + JSON.stringify([...new Set(result.events.map((event) => event && event.type))]))
        evidence.runtimeContext = true

        assert.ok(result.events.some((event) => event && event.type === 'user/message' && eventText(event).includes(FIXTURES.integration.prompt)), '会话日志必须记录真实用户输入')
        assert.ok(result.events.some((event) => event && event.type === 'assistant/message' && eventText(event).includes(FIXTURES.integration.response)), '会话日志必须记录真实 assistant 消息')

        assert.equal(service.getSources(agent.id, fixture.itemKey).length, 1, '来源追踪必须绑定到真实 Agent 会话')

        const snapshot = await ctx.sessionQuery.readSession(agent.id)
        assert.ok(snapshot && snapshot.session && snapshot.session.id === agent.id, 'readSession 必须返回同一真实会话头')
        assert.ok(snapshot.events.some((event) => event && event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context' && eventText(event).includes(fixture.tag)), '持久化日志重放必须保留记忆状态快照')
        evidence.persisted = true
      },
    })

    observations.push(evidence)
  }

  assert.equal(observations.length, 2)
  const secondTag = FIXTURES.integration.runs[1].tag
  assert.ok(!observations[0].requestText.includes(secondTag), '第一次回合的模型请求不得包含第二次回合才登记的标记 ' + secondTag)
  assert.ok(observations[1].requestText.includes(secondTag), '第二次回合的模型请求必须包含第二次登记的标记 ' + secondTag)
}