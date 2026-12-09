// LOCKED: false
/**
 * 独立验收：CRISPR-GPT 风格的中央状态与记忆上下文组件。
 * 只通过当前 ctx 中已安装的真实服务（ctx.reflect / ctx.systemPrompt / ctx.tools / ctx.agents 驱动的
 * runTask）验证机制，不导入原插件源码，不构造假 ctx，不复制安装自测。
 *
 * 覆盖的声明机制：
 * 1. 中央状态容器：current state、任务队列、每状态结构化输出（status/reasoning/response）、执行历史；
 * 2. 通过 ctx.systemPrompt.section/context 把状态摘要与记忆摘要注入真实 prompt，并随真实服务写入变化；
 * 3. 跨任务持续累积（集成阶段第二个真实 Agent 回合仍能看到第一个回合写入的记忆）；
 * 4. User-proxy 提示合并状态指令、用户请求、会话历史、工具结果；
 * 5. 多源答案先写入记忆再汇总（来源顺序保留，并进入真实 prompt）。
 */

const SERVICE = 'crisprGptStateMemory'
const SERVICE_METHODS = [
  'setCurrentState',
  'getCurrentState',
  'enqueueTask',
  'dequeueTask',
  'completeTask',
  'getQueue',
  'recordStateOutput',
  'addMemory',
  'getMemory',
  'getHistory',
  'summarize',
]

/** 只读取消息 content 中的文本块（真实 DSH 消息结构）。 */
function textOfMessage(message) {
  const content = message && message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 单个真实模型请求的正文：requests[].messages[].content 文本块。 */
function requestBody(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map(textOfMessage).join('\n')
}

function countIn(text, token) {
  return token ? text.split(token).length - 1 : 0
}

function injectionParts(assembly) {
  const sections = Array.isArray(assembly && assembly.sections) ? assembly.sections : []
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : []
  const own = (entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(SERVICE)
  return {
    sections: sections.filter(own),
    contexts: contexts.filter(own),
    sectionText: sections.filter(own).map((s) => (typeof s.text === 'string' ? s.text : '')).join('\n'),
    contextText: contexts.filter(own).map((c) => (typeof c.text === 'string' ? c.text : '')).join('\n'),
  }
}

function serviceOf(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '真实 cordis 上下文（ctx.reflect.get）不可用')
  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', '带唯一前缀的状态/记忆服务未注册：' + SERVICE)
  for (const method of SERVICE_METHODS) {
    assert.equal(typeof svc[method], 'function', '服务缺少声明的状态/记忆入口：' + method)
  }
  return svc
}

function tagOf(prefix) {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

/** 数据：真实已安装服务与真实提示组装；算法：写入状态/队列/输出/记忆后，提示文本必须随之变化。 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory', '本 Entry 声明的角色必须是 contextMemory')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '需要真实 entryId')
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '真实 systemPrompt.assemble 不可用')

  const svc = serviceOf(ctx, assert)

  const tag = tagOf('rc')
  const stateA = 'knockout.StateStep1.' + tag
  const stateB = 'off_target.OffTarget.' + tag
  const completedTask = 'Cas selection ' + tag
  const completedTask2 = 'sgRNA design ' + tag
  const pendingTask = 'protocol drafting ' + tag
  const statusA = 'awaiting_user.' + tag
  const reasoningA = 'need the target exon list ' + tag
  const responseA = 'which exon should be targeted ' + tag
  const memA = 'CRISPR-Llama suggests exon 3-4 ' + tag
  const memB = 'RAG cites primary hepatocyte RNP paper ' + tag

  // 基线：真实 assemble 中必须已经存在带前缀的状态段与记忆段。
  const baseline = await ctx.systemPrompt.assemble({})
  const base = injectionParts(baseline)
  assert.ok(base.sections.length >= 1, '状态摘要必须注册为真实 systemPrompt section（前缀 ' + SERVICE + '）')
  assert.ok(base.contexts.length >= 1, '记忆摘要必须注册为真实 systemPrompt context（前缀 ' + SERVICE + '）')
  const baseSectionText = base.sectionText
  const baseContextText = base.contextText

  // 1) 中央状态：当前状态与任务队列。
  assert.equal(svc.getCurrentState(), null, '初始当前状态应为空')
  assert.equal(svc.setCurrentState(stateA), stateA, 'setCurrentState 必须返回写入的当前状态')
  assert.equal(svc.getCurrentState(), stateA, '当前状态必须可读回')
  const t1 = svc.enqueueTask(completedTask)
  const t2 = svc.enqueueTask({ name: completedTask2 })
  assert.equal(t1.name, completedTask)
  assert.equal(svc.getQueue().length, 2, '任务队列必须按入队顺序累积（实际入队 2 项）')
  const dequeued = svc.dequeueTask()
  assert.equal(dequeued.name, completedTask, 'dequeue 必须按 FIFO 返回第一个任务')
  assert.equal(svc.getQueue().length, 1, '出队后队列必须只剩 1 项（实际计数）')
  assert.equal(svc.completeTask(t2.id), true, 'completeTask 必须能标记仍在队列中的任务')
  assert.equal(svc.completeTask('missing-' + tag), false, '未知任务 id 必须返回 false 而不是抛错')
  svc.enqueueTask(pendingTask)

  // 2) 每状态结构化输出：status/reasoning/response 必填并进入执行历史。
  const output = svc.recordStateOutput({ status: statusA, reasoning: reasoningA, response: responseA })
  assert.deepEqual(output, { status: statusA, reasoning: reasoningA, response: responseA })

  // 3) 记忆累积（多源答案写入记忆）。
  const memEntryA = svc.addMemory(memA, 'CRISPR-Llama')
  assert.equal(memEntryA.source, 'CRISPR-Llama')
  const memEntryB = svc.addMemory(memB, 'RAG')
  assert.equal(memEntryB.source, 'RAG')
  assert.deepEqual(
    svc.getMemory().map((m) => m.source),
    ['CRISPR-Llama', 'RAG'],
    '多源答案必须按写入顺序保存在记忆中',
  )

  const summary = svc.summarize()
  assert.equal(summary.currentState, stateA, '摘要必须反映当前状态')
  assert.deepEqual(summary.pendingTasks, [pendingTask], '摘要必须反映待办任务（实际 1 项）')
  assert.deepEqual(summary.completedTasks, [completedTask2], '摘要必须反映已完成任务（实际 1 项）')
  assert.equal(summary.lastStatus, statusA, '摘要必须反映最近一次结构化输出状态')
  assert.equal(summary.memoryCount, 2, '摘要必须反映记忆条数（实际 2 条）')

  const historyText = JSON.stringify(svc.getHistory())
  assert.ok(svc.getHistory().length >= 6, '执行历史必须持续记录状态/队列/输出/记忆动作（实际条数不足）')
  // 历史按设计只保存记忆来源标签与结构化输出，不保存记忆全文；正文由记忆摘要注入。
  for (const token of [stateA, completedTask, statusA, reasoningA, responseA, 'CRISPR-Llama', 'RAG']) {
    assert.ok(historyText.includes(token), '执行历史缺少内容：' + token)
  }

  // 4) 真实 prompt 注入必须跟随服务写入变化。
  const assembled = await ctx.systemPrompt.assemble({})
  const injected = injectionParts(assembled)
  assert.notEqual(injected.sectionText, baseSectionText, '状态摘要必须随真实服务写入而变化，不能是静态提示')
  assert.ok(injected.sectionText.includes(stateA), '真实 prompt 的状态摘要缺少当前状态')
  assert.ok(injected.sectionText.includes(statusA), '真实 prompt 的状态摘要缺少最近输出状态')
  assert.ok(injected.sectionText.includes(pendingTask), '真实 prompt 的状态摘要缺少待办任务')
  assert.ok(injected.sectionText.includes(completedTask2), '真实 prompt 的状态摘要缺少已完成任务')
  assert.notEqual(injected.contextText, baseContextText, '记忆摘要必须随真实服务写入而变化')
  assert.ok(injected.contextText.includes(memA) && injected.contextText.includes(memB), '真实 prompt 的记忆摘要缺少多源记忆')
  assert.ok(injected.contextText.includes('CRISPR-Llama') && injected.contextText.includes('RAG'), '记忆摘要必须保留来源标签')

  // 反例：切换状态只更新当前状态，记忆跨状态继续累积。
  svc.setCurrentState(stateB)
  svc.addMemory('third source note ' + tag, 'general-LLM')
  const afterSwitch = injectionParts(await ctx.systemPrompt.assemble({}))
  assert.ok(afterSwitch.sectionText.includes(stateB), '切换后提示必须反映新的当前状态')
  assert.ok(!afterSwitch.sectionText.includes(stateA), '切换后提示不能仍把旧状态当作当前状态')
  assert.ok(afterSwitch.sectionText.includes(statusA), '结构化输出历史仍必须在提示中可见')
  assert.ok(
    afterSwitch.contextText.includes(memA) && afterSwitch.contextText.includes(memB),
    '记忆必须跨状态持续累积，而不是被当前状态切换清空',
  )
  assert.equal(svc.getMemory().length, 3, '记忆条数必须按实际写入计数')

  // 5) 边界/错误输入必须被拒绝（真实服务调用）。
  assert.throws(() => svc.recordStateOutput({ reasoning: 'no status' }), TypeError, '缺少 status 的结构化输出必须被拒绝')
  assert.throws(() => svc.recordStateOutput({ status: '' }), TypeError, '空 status 必须被拒绝')
  assert.throws(() => svc.recordStateOutput(null), TypeError, '非对象结构化输出必须被拒绝')
  assert.throws(() => svc.setCurrentState(''), TypeError, '空状态名必须被拒绝')
  assert.throws(() => svc.enqueueTask(''), TypeError, '空任务名必须被拒绝')
  assert.throws(() => svc.addMemory(''), TypeError, '空记忆文本必须被拒绝')
  assert.equal(svc.dequeueTask().name, completedTask2, '队列中剩余任务必须按 FIFO 出队')
  assert.equal(svc.dequeueTask().name, pendingTask, '队列必须保持入队顺序')
  assert.equal(svc.dequeueTask(), null, '空队列出队必须返回 null')
  assert.equal(svc.getCurrentState(), stateB, '边界调用不能破坏当前状态')

  // 6) User-proxy 提示必须合并四个来源；多源汇总必须保留来源顺序。
  assert.equal(typeof svc.buildUserProxyPrompt, 'function', '服务必须为宿主暴露 User-proxy 提示构造入口')
  assert.equal(typeof svc.mergeSourceAnswers, 'function', '服务必须为宿主暴露多源汇总入口')
  const proxy = svc.buildUserProxyPrompt({
    stateInstruction: 'Select the Cas enzyme for ' + tag,
    userRequest: 'knockout TGFBR1 ' + tag,
    sessionHistory: ['user asked about exon 3 ' + tag],
    toolResults: ['CRISPRitz query returned 2 sites ' + tag],
  })
  for (const token of ['Select the Cas enzyme for ' + tag, 'knockout TGFBR1 ' + tag, 'exon 3 ' + tag, 'CRISPRitz query returned 2 sites ' + tag]) {
    assert.ok(proxy.includes(token), 'User-proxy 提示缺少来源内容：' + token)
  }
  assert.throws(() => svc.buildUserProxyPrompt(null), TypeError, '非法 User-proxy 输入必须被拒绝')
  const merged = svc.mergeSourceAnswers([
    { name: 'CRISPR-Llama', answer: 'exon 3-4 ' + tag },
    { name: 'RAG', answer: 'RNP delivery preferred ' + tag },
  ])
  assert.ok(merged.includes('exon 3-4 ' + tag) && merged.includes('RNP delivery preferred ' + tag), '多源汇总缺少任一来源答案')
  assert.ok(merged.indexOf('CRISPR-Llama') < merged.indexOf('RAG'), '多源汇总必须保持来源顺序')
  assert.throws(() => svc.mergeSourceAnswers([]), RangeError, '空来源汇总必须被拒绝')
}

/** 真实工具定义中声明为必填的参数（工具契约自身声明，不是外部猜测）。 */
function requiresParam(definition, key) {
  const parameters = definition && definition.parameters
  if (!parameters || typeof parameters !== 'object') return false
  if (Array.isArray(parameters.required) && parameters.required.includes(key)) return true
  const property = parameters.properties && parameters.properties[key]
  if (!property || typeof property !== 'object') return false
  return property.required === true
}

function findDefinition(ctx, agent, name) {
  const seen = []
  for (const argument of [agent, undefined]) {
    try {
      const definitions = ctx.tools.definitions(argument)
      if (Array.isArray(definitions)) {
        seen.push(...definitions)
        const hit = definitions.find((definition) => definition && definition.name === name)
        if (hit) return hit
      }
    } catch {
      // 换一种真实调用方式再核对，不伪造定义。
    }
  }
  return seen.find((definition) => definition && definition.name === name)
}

function eventText(event) {
  return JSON.stringify(event && event.data)
}

/**
 * 数据：真实 Profile 中两个连续 Agent 回合（确定性模型响应）；算法：由真实服务写入状态/记忆，
 * 断言这些写入改变模型实际收到的上下文，并在第二个任务继续累积。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory', '本 Entry 声明的角色必须是 contextMemory')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '需要真实 entryId')
  assert.equal(typeof runTask, 'function', '需要真实 runTask')
  const svc = serviceOf(ctx, assert)

  const tag = tagOf('it')
  const stateAlpha = 'knockout.StateStep1.' + tag
  const stateBeta = 'off_target.OffTarget.' + tag
  const statusAlpha = 'awaiting_user.' + tag
  const pendingAlpha = 'Cas selection ' + tag
  const memLlama = 'CRISPR-Llama answer about exon 3-4 ' + tag
  const memRag = 'RAG answer about RNP delivery ' + tag
  const memBeta = 'second task source note ' + tag
  const promptOne = '请依据当前基因编辑状态继续设计 TGFBR1 的 sgRNA。' + tag
  const promptTwo = '请继续预测脱靶并汇总两个任务的来源记忆。' + tag
  const marker = 'crispr-gpt-tool-ok-' + tag

  const bashDefinition = findDefinition(ctx, null, 'bash')
  assert.ok(bashDefinition, '真实工具集合中缺少 bash，无法产生真实工具结果')
  assert.ok(requiresParam(bashDefinition, 'command'), '真实 bash 契约要求 command 参数')
  assert.ok(requiresParam(bashDefinition, 'description'), '真实 bash 契约要求 description 参数')

  const first = await runTask({
    prompt: promptOne,
    responses: [
      { tool: 'bash', arguments: { command: `printf '${marker}'`, description: 'Print state memory marker' } },
      '任务一完成，已记录状态与来源记忆。',
    ],
    before: async () => {
      svc.setCurrentState(stateAlpha)
      svc.enqueueTask(pendingAlpha)
      svc.recordStateOutput({ status: statusAlpha, reasoning: 'select Cas for TGFBR1 ' + tag, response: 'choose enCas12a ' + tag })
      svc.addMemory(memLlama, 'CRISPR-Llama')
      svc.addMemory(memRag, 'RAG')
      const beforeAssembly = await ctx.systemPrompt.assemble({})
      const beforeParts = injectionParts(beforeAssembly)
      assert.ok(beforeParts.sectionText.includes(stateAlpha), '任务开始前的真实提示必须包含刚写入的当前状态')
      assert.ok(beforeParts.contextText.includes(memLlama), '任务开始前的真实提示必须包含刚写入的记忆')
    },
    after: async (agent, { requests, events }) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, '真实 Agent 句柄必须存在')
      assert.equal(requests.length, 2, '第一次任务应按声明响应序列产生 2 次模型请求（实际计数）')

      const body0 = requestBody(requests[0])
      for (const token of [promptOne, stateAlpha, statusAlpha, pendingAlpha, memLlama, memRag]) {
        assert.ok(body0.includes(token), '第一个任务的首个模型请求缺少机制内容：' + token)
      }
      assert.equal(countIn(body0, stateAlpha), 1, '单个请求正文中当前状态只能出现一次（实际计数去重）')
      assert.equal(countIn(body0, memLlama), 1, '单个请求正文中同一条记忆只能出现一次（实际计数去重）')
      assert.equal(countIn(body0, memRag), 1, '单个请求正文中第二条记忆只能出现一次（实际计数去重）')

      const body1 = requestBody(requests[1])
      assert.ok(body1.includes(marker), '真实 bash 工具的输出必须进入后续模型上下文')

      assert.equal(events.filter((e) => e.type === 'turn/start').length, 1, '真实回合必须恰好开始 1 次（实际计数）')
      assert.equal(events.filter((e) => e.type === 'turn/end').length, 1, '真实回合必须恰好结束 1 次（实际计数）')
      assert.equal(events.filter((e) => e.type === 'tool/call').length, 1, '真实工具调用必须恰好 1 次（实际计数）')
      assert.equal(events.filter((e) => e.type === 'tool/result').length, 1, '真实工具结果必须恰好 1 次（实际计数）')
      const toolResult = events.find((e) => e.type === 'tool/result')
      assert.ok(toolResult, '缺少真实 tool/result 事件')
      const toolResultText = eventText(toolResult)
      assert.ok(toolResultText.includes(marker), '真实工具结果正文未包含命令输出，不能用环境/参数错误冒充机制成功')
      const toolCall = events.find((e) => e.type === 'tool/call')
      assert.ok(toolCall, '缺少真实 tool/call 事件')
      const toolCallText = eventText(toolCall)
      assert.ok(
        toolCallText.includes(marker) && toolCallText.includes('Print state memory marker'),
        '真实工具调用必须携带契约要求的 command 与 description 参数',
      )

      const persisted = svc.getMemory()
      assert.deepEqual(
        persisted.map((m) => m.source),
        ['CRISPR-Llama', 'RAG'],
        '多源答案必须按来源顺序保存在记忆中',
      )
      const historyText = JSON.stringify(svc.getHistory())
      assert.ok(historyText.includes(statusAlpha) && historyText.includes('select Cas for TGFBR1 ' + tag), '执行历史缺少本回合的结构化输出')

      // User-proxy 提示使用真实会话历史与真实工具结果作为来源。
      const userEvent = events.find((e) => e.type === 'user/message')
      assert.ok(userEvent && userEvent.data && Array.isArray(userEvent.data.content), '缺少真实 user/message 事件')
      const historyItem = textOfMessage(userEvent.data)
      assert.ok(historyItem.includes(tag), '真实用户消息正文必须可读')
      const proxy = svc.buildUserProxyPrompt({
        stateInstruction: 'current state: ' + stateAlpha,
        userRequest: promptOne,
        sessionHistory: [historyItem],
        toolResults: [toolResultText],
      })
      for (const token of [stateAlpha, promptOne, marker]) {
        assert.ok(proxy.includes(token), 'User-proxy 提示未合并真实来源：' + token)
      }
      const merged = svc.mergeSourceAnswers([
        { name: 'CRISPR-Llama', answer: memLlama },
        { name: 'RAG', answer: memRag },
      ])
      assert.ok(merged.includes(memLlama) && merged.includes(memRag), '多源汇总缺少真实记忆来源')
      assert.ok(merged.indexOf('CRISPR-Llama') < merged.indexOf('RAG'), '多源汇总必须保持来源顺序')
    },
  })
  assert.ok(first.requests.length > 0, '第一个任务没有真实模型请求')

  const second = await runTask({
    prompt: promptTwo,
    responses: ['任务二完成，已基于累积记忆继续。'],
    before: async () => {
      svc.setCurrentState(stateBeta)
      svc.addMemory(memBeta, 'general-LLM')
      const beforeAssembly = await ctx.systemPrompt.assemble({})
      const beforeParts = injectionParts(beforeAssembly)
      assert.ok(beforeParts.sectionText.includes(stateBeta), '第二个任务前真实提示必须反映新的当前状态')
      assert.ok(beforeParts.contextText.includes(memLlama), '第二个任务前真实提示必须仍包含上一任务的记忆')
      assert.ok(beforeParts.contextText.includes(memBeta), '第二个任务前真实提示必须包含本任务新写入的记忆')
    },
    after: async (agent, { requests, events }) => {
      assert.equal(requests.length, 1, '第二个任务应按声明响应序列产生 1 次模型请求（实际计数）')
      const body = requestBody(requests[0])
      assert.ok(body.includes(promptTwo), '第二个任务的模型请求缺少真实用户请求正文')
      assert.ok(body.includes(stateBeta), '第二个任务的模型请求缺少当前状态注入')
      assert.ok(body.includes(memLlama) && body.includes(memRag), '跨任务记忆未继续注入：上一任务的来源答案丢失')
      assert.ok(body.includes(memBeta), '第二个任务的新记忆未注入真实请求')
      assert.ok(!body.includes(stateAlpha), '上一任务的旧状态不能继续冒充当前状态')
      assert.equal(countIn(body, memLlama), 1, '单个请求正文中跨任务记忆只能出现一次（实际计数去重）')
      assert.equal(countIn(body, stateBeta), 1, '单个请求正文中当前状态只能出现一次（实际计数去重）')

      assert.equal(events.filter((e) => e.type === 'turn/start').length, 1, '第二个真实回合必须恰好开始 1 次（实际计数）')
      assert.equal(events.filter((e) => e.type === 'turn/end').length, 1, '第二个真实回合必须恰好结束 1 次（实际计数）')
      assert.equal(events.filter((e) => e.type === 'tool/call').length, 0, '第二个任务不应产生未声明的工具调用（实际计数）')

      assert.deepEqual(
        svc.getMemory().map((m) => m.source),
        ['CRISPR-Llama', 'RAG', 'general-LLM'],
        '跨任务记忆必须按来源顺序持续累积（实际计数 3 条）',
      )
      assert.equal(svc.getCurrentState(), stateBeta, '当前状态必须保持为第二个任务写入的状态')
      const summary = svc.summarize()
      assert.equal(summary.memoryCount, 3, '记忆摘要计数必须与实际写入一致（实际 3 条）')
      assert.equal(summary.lastStatus, statusAlpha, '结构化输出状态必须跨任务保留')
    },
  })
  assert.ok(second.requests.length > 0, '第二个任务没有真实模型请求')
}