// LOCKED: false
/**
 * 独立验收：DeepRare 会话级 memory bank（contextMemory）。
 *
 * 论文依据（Nature 651:775, 2026, Methods「Problem formulation」/「Main workflow」）：
 * - central host 带一个 memory bank，初始为空，增量写入 agent server 收集的
 *   证据 (E) 与诊断/分析结果 (Y)：M ← M ∪ (E_HPO, Y_HPO)，再 M ← M ∪ D''；
 * - knowledge searcher / case searcher 在检索前检查 memory bank，避免重复检索；
 * - memory bank 作为 central host 的上下文参与后续推理。
 *
 * 本文件不导入插件的 tests.mjs，也不复制其断言。runtimeCheck 在已加载 Entry 的
 * 真实 Profile 中通过 ctx.reflect 取服务、用 ctx.sessions / ctx.agents 建真实
 * session/agent 并调用 ctx.systemPrompt.assemble；integrationCheck 在另一全新
 * Profile 中用 runTask 跑真实 Agent 回合，核对模型请求正文。
 */

const SERVICE = 'deeprare-memory-bank'

/** 只读取一条消息 content 内的文本块；不递归收集整个对象，避免把 source 元数据当成正文。 */
function messageText(message) {
  if (!message || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && typeof block === 'object' && typeof block.text === 'string'
      && (block.type === undefined || block.type === 'text')) {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** 单个请求的实际正文（messages[].content 文本块）。 */
function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return ''
  return request.messages.map(messageText).join('\n')
}

function countOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string' || needle.length === 0) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

/** 在真实装配结果中定位插件注册的 memory section（名称前缀固定，选项名不作为契约）。 */
function memorySection(assembly) {
  const sections = assembly && Array.isArray(assembly.sections) ? assembly.sections : []
  return sections.find((section) => section && typeof section.name === 'string'
    && section.name.startsWith(SERVICE))
}

function makeSession(ctx) {
  return ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
}

async function disposeSession(session) {
  if (session && typeof session.dispose === 'function') {
    try { await session.dispose() } catch { /* 会话清理失败不覆盖主要断言 */ }
  }
}

/**
 * 真实 Profile 检查：初始为空、按 (E, Y) 增量写入、规范化去重、kind 敏感、
 * filterNew 跳过已记录条目、会话隔离、容量上界与优先级淘汰，以及真实 Agent
 * 装配阶段把该会话的记忆摘要注入 system prompt。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory')
  assert.ok(entryId, 'entryId 不能为空')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', `宿主未注册 ${SERVICE} 服务`)
  for (const method of ['add', 'has', 'filterNew', 'list', 'render']) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} 必须是函数`)
  }

  const sessionA = makeSession(ctx)
  const sessionB = makeSession(ctx)
  const capSession = makeSession(ctx)
  let handle = null
  try {
    // 1. 每个会话初始为空。
    assert.equal(service.list(sessionA).length, 0, '新会话记忆库必须初始为空')
    const emptyText = service.render(sessionA)
    assert.equal(typeof emptyText, 'string')
    assert.doesNotMatch(emptyText, /MMA|methylmalonic/, '空记忆库不得包含证据内容')

    // 2. 增量写入 E（检索文档）后立即可读。
    const evidence = {
      kind: 'evidence',
      source: 'pubmed',
      content: 'Case report: methylmalonic acidemia with hyperammonemia',
    }
    const first = service.add(sessionA, evidence)
    assert.equal(first.added, true, '首次写入证据必须成功')
    assert.equal(service.list(sessionA).length, 1)
    assert.match(service.render(sessionA), /methylmalonic acidemia/)
    assert.match(service.render(sessionA), /pubmed/)

    // 3. 去重键 = 来源 + 规范化内容：空白/大小写位置变化不算新条目。
    const duplicate = service.add(sessionA, {
      kind: 'evidence',
      source: '  pubmed  ',
      content: 'Case report:  methylmalonic acidemia\nwith   hyperammonemia',
    })
    assert.equal(duplicate.added, false, '规范化后相同的条目必须判重')
    assert.equal(service.list(sessionA).length, 1, '判重后不得增加条目')
    assert.equal(service.has(sessionA, { ...evidence, content: 'Case report: methylmalonic   acidemia with hyperammonemia' }), true)
    // kind 是键的一部分：同来源同内容的不同类别不互相吞掉。
    assert.equal(service.has(sessionA, { ...evidence, kind: 'case' }), false)

    // 4. 检索前过滤：已记录条目进入 skipped，只返回真正的新条目。
    const caseEntry = { kind: 'case', source: 'casebank', content: 'Similar case 1: MMA cblA type' }
    const filtered = service.filterNew(sessionA, [evidence, caseEntry])
    assert.equal(filtered.skipped.length, 1, '已记录证据必须被跳过')
    assert.equal(filtered.fresh.length, 1, '未记录病例必须保留')
    assert.equal(filtered.fresh[0].content, caseEntry.content)
    service.add(sessionA, filtered.fresh[0])

    // 5. 增量写入 Y（诊断结果），摘要同时包含 E 与 Y。
    service.add(sessionA, { kind: 'diagnosis', source: 'host', content: 'Rank 1: Vitamin B12-responsive MMA' })
    const summary = service.render(sessionA)
    assert.match(summary, /Similar case 1: MMA cblA type/)
    assert.match(summary, /Rank 1: Vitamin B12-responsive MMA/)
    assert.equal(service.list(sessionA).length, 3)

    // 6. 会话隔离：另一会话写入不得污染本会话，反之亦然。
    service.add(sessionB, { kind: 'case', source: 'casebank', content: 'OTHER-SESSION-CASE: propionic acidemia' })
    assert.equal(service.list(sessionB).length, 1)
    assert.equal(service.list(sessionA).length, 3)
    assert.doesNotMatch(service.render(sessionA), /OTHER-SESSION-CASE/)
    assert.doesNotMatch(service.render(sessionB), /methylmalonic acidemia/)

    // 7. 容量上界与按优先级淘汰：实测阈值，不假设配置常量；
    //    高优先级 diagnosis 必须存活，最早的低优先级 evidence 必须被淘汰。
    service.add(capSession, { kind: 'diagnosis', source: 'host', content: 'PRIORITY-KEEP diagnosis: MMA' })
    let previous = 1
    let capacity = 0
    for (let i = 0; i < 400; i += 1) {
      service.add(capSession, { kind: 'evidence', source: 'cap', content: `EVID-${i}` })
      const size = service.list(capSession).length
      if (i >= 2 && size === previous) { capacity = size; break }
      previous = size
    }
    assert.ok(capacity >= 2 && capacity < 400, `未观察到记忆库容量上界（实测 ${capacity}）`)
    const cappedContents = service.list(capSession).map((entry) => entry.content)
    assert.ok(cappedContents.includes('PRIORITY-KEEP diagnosis: MMA'), '高优先级诊断条目必须保留')
    assert.ok(!cappedContents.includes('EVID-0'), '最早的低优先级证据条目必须被淘汰')
    for (let i = 0; i < 3; i += 1) {
      service.add(capSession, { kind: 'evidence', source: 'cap', content: `EVID-extra-${i}` })
      assert.equal(service.list(capSession).length, capacity, '达到容量后继续写入不得突破上界')
    }
    assert.ok(service.list(capSession).some((entry) => entry.content === 'PRIORITY-KEEP diagnosis: MMA'))

    // 8. 真实 Agent 装配：该 Agent 会话的记忆摘要必须进入 system prompt，
    //    且只包含本会话条目（不能把 sessionA 的病例带进来）。
    handle = await ctx.agents.create({
      sessionId: `ctxmem-${Date.now().toString(36)}-${process.pid}`,
      meta: { cwd: process.cwd() },
    })
    assert.ok(handle && handle.agent && handle.agent.session, 'agents.create 必须返回真实 Agent 句柄')
    const agentSession = handle.agent.session
    assert.equal(service.list(agentSession).length, 0, 'Agent 会话记忆库必须初始为空')
    service.add(agentSession, {
      kind: 'tool',
      source: 'phenobrain',
      content: 'AGENT-ONLY-TOOL-SUGGESTION: Methylmalonic acidemia',
    })
    const assembly = await ctx.systemPrompt.assemble({ agent: handle.agent, scope: handle.agent })
    const section = memorySection(assembly)
    assert.ok(section, 'system prompt 中必须存在 memory bank 段落')
    assert.match(section.text, /AGENT-ONLY-TOOL-SUGGESTION/, '本会话记忆必须注入真实 system prompt')
    assert.doesNotMatch(section.text, /Similar case 1: MMA cblA type/, '不得注入其他会话的记忆')
  } finally {
    if (handle && typeof handle.dispose === 'function') {
      try { await handle.dispose() } catch { /* 句柄释放失败不覆盖主要断言 */ }
    }
    await disposeSession(sessionA)
    await disposeSession(sessionB)
    await disposeSession(capSession)
  }
}

/**
 * 全新真实 Profile 的集成检查：两个真实 Agent 回合。
 * 阶段一记忆库为空；阶段二通过真实服务写入证据与诊断结果后，模型请求的系统
 * 提示必须包含该摘要（单请求正文内恰好一次），会话状态与注入内容一致。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory')
  assert.ok(entryId, 'entryId 不能为空')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要 runTask')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service.add === 'function' && typeof service.list === 'function',
    `宿主未注册可用的 ${SERVICE} 服务`)

  const marker = 'CTXMEM-EVIDENCE-4F7A: Case report: methylmalonic acidemia'
  const diagnosis = 'CTXMEM-DX-8C1: Rank 1 Vitamin B12-responsive MMA'

  // 阶段一：空记忆库的对照回合。
  const emptyTurn = await runTask({
    prompt: '开始检索前先检查会话记忆库；若为空，说明需要发起检索。',
    responses: ['记忆库为空，需要发起检索。'],
    before: async (agent) => {
      assert.ok(agent && agent.session, 'runTask.before 必须收到真实 Agent')
      assert.equal(service.list(agent.session).length, 0, '新 Agent 会话记忆库必须初始为空')
      const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent })
      const section = memorySection(assembly)
      assert.ok(section, 'system prompt 中必须存在 memory bank 段落')
      assert.doesNotMatch(section.text, /CTXMEM-EVIDENCE-4F7A/, '写入前不得出现证据')
    },
    after: (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '必须产生真实模型请求')
      assert.ok(Array.isArray(events) && events.length >= 1, '必须产生真实会话事件')
      assert.equal(service.list(agent.session).length, 0, '空回合不得凭空产生记忆条目')
      for (const request of requests) {
        assert.doesNotMatch(requestText(request), /CTXMEM-EVIDENCE-4F7A/, '未写入的证据不得出现在请求正文')
      }
    },
  })
  // 阶段二：写入 E + Y 后，真实模型请求必须携带该会话的紧凑摘要。
  let expectedEntries = 0
  const filledTurn = await runTask({
    prompt: '复用会话记忆库中已记录的证据，避免重复检索，并给出下一步。',
    responses: ['已复用记忆库中的证据，跳过重复检索。'],
    before: async (agent) => {
      assert.ok(agent && agent.session, 'runTask.before 必须收到真实 Agent')
      const session = agent.session
      const first = service.add(session, { kind: 'evidence', source: 'pubmed', content: marker })
      assert.equal(first.added, true, '证据写入必须成功')
      const duplicate = service.add(session, {
        kind: 'evidence',
        source: ' pubmed ',
        content: 'CTXMEM-EVIDENCE-4F7A:  Case report: methylmalonic   acidemia',
      })
      assert.equal(duplicate.added, false, '规范化后相同的证据必须判重')
      service.add(session, { kind: 'diagnosis', source: 'host', content: diagnosis })
      expectedEntries = service.list(session).length
      assert.equal(expectedEntries, 2, '只应记录一条证据与一条诊断结果')

      const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent })
      const section = memorySection(assembly)
      assert.ok(section, 'system prompt 中必须存在 memory bank 段落')
      assert.match(section.text, /CTXMEM-EVIDENCE-4F7A/, '本会话证据必须注入真实 system prompt')
      assert.match(section.text, /CTXMEM-DX-8C1/, '本会话诊断结果必须注入真实 system prompt')
    },
    after: (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '必须产生真实模型请求')
      assert.ok(Array.isArray(events) && events.length >= 1, '必须产生真实会话事件')
      assert.equal(service.list(agent.session).length, expectedEntries, 'Agent 回合不得改写记忆库条目数')
      const counts = requests.map((request) => countOccurrences(requestText(request), 'CTXMEM-EVIDENCE-4F7A'))
      assert.ok(counts.some((count) => count === 1), `证据必须在某个真实请求正文中恰好出现一次，实际 ${JSON.stringify(counts)}`)
      assert.ok(counts.every((count) => count <= 1), '单个请求正文内不得重复注入同一记忆条目')
      const lastText = requestText(requests[requests.length - 1])
      assert.match(lastText, /CTXMEM-EVIDENCE-4F7A/, '最后一个请求必须可见已记录证据')
      assert.match(lastText, /CTXMEM-DX-8C1/, '最后一个请求必须可见已记录诊断结果')
    },
  })

  // 阶段一/阶段二对照：输入变化确实改变了模型可见上下文。
  assert.doesNotMatch(requestText(emptyTurn.requests[emptyTurn.requests.length - 1]), /CTXMEM-EVIDENCE-4F7A/)
  assert.match(requestText(filledTurn.requests[filledTurn.requests.length - 1]), /CTXMEM-EVIDENCE-4F7A/)
}