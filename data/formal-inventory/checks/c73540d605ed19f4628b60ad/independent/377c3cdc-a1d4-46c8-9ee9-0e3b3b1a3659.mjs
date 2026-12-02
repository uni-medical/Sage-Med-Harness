// LOCKED: false
/**
 * 独立验收 RhoAgent 式上下文/记忆扩展的真实宿主行为。
 *
 * 论文依据（Methods, "Agent orchestration with the planner module"）：planner 在接收设计
 * 提示前从 memory module 载入潜在对话历史与 workflow 模板，并从 few-shot example bank
 * 检索相关工具用法；这些材料进入提示。对应本 Entry 的声明机制：
 *  1) 注册唯一前缀的 systemPrompt section（常驻约束）与动态 context；
 *  2) 可持久化设计会话记忆：每轮目标/约束/候选/湿实验反馈，assemble 时读取最近历史；
 *  3) 当前任务模板按 goal 渲染进提示；
 *  4) 按关键词检索 few-shot 工具使用示例，且只拼入命中项；
 *  5) 历史裁剪、示例负输入拒绝、超长上下文截断等边界。
 *
 * 标记词均为不含分隔符的单个 token，避免示例与 goal 在分词后偶然共享片段（如 rt/16）
 * 而制造假命中；不导入插件源码或自测，全部通过当前 Profile 已加载服务与真实 Agent 回合验证。
 */

const SECTION = 'rhoagentContextMemory:instructions'
const CONTEXT = 'rhoagentContextMemory:session'
const SERVICE = 'rhoagentContextMemoryService'
const INTERFACES = ['setGoal', 'setTemplate', 'addExample', 'recordRound', 'getHistory', 'getExamples', 'render']

/** 只读取消息 content 中的文本块，绝不递归收集来源元数据，避免把元数据重复当正文。 */
function messageText(message) {
  const content = message && message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map(messageText).join('\n')
}

function occurrenceCount(haystack, needle) {
  if (!needle) return 0
  return haystack.split(needle).length - 1
}

function contextText(assembly, assert, label) {
  const contexts = assembly && Array.isArray(assembly.contexts) ? assembly.contexts : []
  const entry = contexts.find((item) => item && item.name === CONTEXT)
  assert.ok(entry, `${label}: assemble 结果缺少动态 context ${CONTEXT}`)
  assert.equal(typeof entry.text, 'string', `${label}: context ${CONTEXT} 的 text 不是字符串`)
  return entry.text
}

function loadService(context, assert, label) {
  const service = context.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object',
    `${label}: 未从当前 Profile 取到真实服务 ${SERVICE}（插件未加载或加载失败）`)
  for (const method of INTERFACES) {
    assert.equal(typeof service[method], 'function', `${label}: 服务缺少声明接口 ${method}`)
  }
  return service
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory', '本 Entry 的声明角色应为 contextMemory')
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'runtime: 当前 Profile 缺少真实 systemPrompt 服务')
  const service = loadService(ctx, assert, 'runtime')

  // ---- 注册面：常驻 section 与动态 context ----
  const baseline = await ctx.systemPrompt.assemble({})
  const sections = Array.isArray(baseline.sections) ? baseline.sections : []
  const instruction = sections.find((item) => item && item.name === SECTION)
  assert.ok(instruction, `runtime: 未注册带唯一前缀的 section ${SECTION}`)
  assert.equal(typeof instruction.text, 'string', 'runtime: instructions section 的 text 不是字符串')
  assert.match(instruction.text, /persistent design-session memory/i,
    'runtime: section 未表达设计会话记忆机制')
  assert.match(instruction.text, /prior rounds|wet-lab feedback/i,
    'runtime: section 未要求模型参考历史轮次/湿实验反馈')

  const baselineText = contextText(baseline, assert, 'runtime-baseline')
  assert.ok(!baselineText.includes('CANDRT31'),
    'runtime: 变更前 assemble 已出现本轮唯一候选标记，基线不可信')

  // ---- 记忆写入 + 模板渲染 + few-shot 检索 ----
  const goal1 = 'design a ribozyme GOALRIBO31'
  service.setGoal(goal1)
  service.setTemplate('workflow for {{goal}} then prioritize candidates')
  assert.equal(
    service.addExample({
      title: 'ribozyme design',
      task: 'design ribozyme with catalytic core',
      tools: 'rdiff',
      notes: 'RELRIBO31',
    }),
    true,
    'runtime: 合法示例应被接受',
  )
  assert.equal(
    service.addExample({
      title: 'aptamer scaffold',
      task: 'scaffold fluorogenic aptamer',
      tools: 'rdiff',
      notes: 'IRRAPT31',
    }),
    true,
    'runtime: 合法示例应被接受',
  )
  assert.equal(
    service.recordRound({
      round: 1,
      goal: goal1,
      constraints: 'preserve catalytic core CONSTRT31',
      candidates: 'CANDRT31',
      feedback: 'FEEDRT31 cleavage fraction 0.42',
    }),
    1,
    'runtime: recordRound 应返回写入后的轮次数 1',
  )

  const afterWrite = await ctx.systemPrompt.assemble({})
  const written = contextText(afterWrite, assert, 'runtime-after-write')
  for (const marker of ['CANDRT31', 'CONSTRT31', 'FEEDRT31']) {
    assert.ok(written.includes(marker), `runtime: assemble 未拼入本轮记忆 ${marker}`)
  }
  assert.match(written, /Current design goal: design a ribozyme GOALRIBO31/,
    'runtime: assemble 未拼入当前设计目标')
  assert.match(written, /Workflow template: workflow for design a ribozyme GOALRIBO31 then prioritize candidates/,
    'runtime: 任务模板未按 {{goal}} 渲染进提示')
  assert.match(written, /Prior rounds \(oldest first\)/,
    'runtime: 历史未按轮次顺序呈现')
  assert.ok(written.includes('RELRIBO31'),
    'runtime: 关键词命中的 few-shot 示例未拼入提示')
  assert.ok(!written.includes('IRRAPT31'),
    'runtime: 与 goal 无关键词交集的示例被错误拼入提示（检索退化为全量注入）')

  // ---- 输入变化必须改变提示：换 goal 后检索结果随之变化 ----
  const goal2 = 'aptamer scaffold GOALAPT32'
  service.setGoal(goal2)
  service.addExample({
    title: 'aptamer scaffold design',
    task: 'scaffold fluorogenic aptamer',
    notes: 'APTEXAMPLE32',
  })
  service.recordRound({
    round: 2,
    goal: goal2,
    constraints: 'retain fluorophore-binding motif',
    candidates: 'CANDRT32',
    feedback: 'FEEDRT32 fluorescence 1.9x',
  })
  const switchedAssembly = await ctx.systemPrompt.assemble({})
  const switched = contextText(switchedAssembly, assert, 'runtime-switched-goal')
  assert.ok(switched.includes('CANDRT32') && switched.includes('FEEDRT32'),
    'runtime: 第二轮记忆未进入 assemble 结果')
  assert.ok(switched.indexOf('CANDRT31') < switched.indexOf('CANDRT32'),
    'runtime: 历史未按 oldest-first 顺序保留两轮候选')
  assert.ok(switched.includes('APTEXAMPLE32'),
    'runtime: goal 变化后未检索到新的相关示例')
  assert.ok(!switched.includes('RELRIBO31'),
    'runtime: goal 变化后仍注入旧 goal 的不相关示例，检索未随输入变化')

  // ---- 反例：非法输入不得污染记忆 ----
  assert.equal(service.addExample(null), false, 'runtime: null 示例必须被拒绝')
  assert.equal(service.addExample('not-an-object'), false, 'runtime: 非对象示例必须被拒绝')
  const historyBeforeInvalid = service.getHistory().length
  service.recordRound(null)
  assert.equal(service.getHistory().length, historyBeforeInvalid,
    'runtime: 非法轮次不得写入历史')

  // ---- 边界：历史必须有界（最近历史而非无限累积） ----
  for (let i = 0; i < 100; i += 1) {
    service.recordRound({round: 100 + i, goal: `bulk ${i}`, candidates: `BOUNDN${i}`})
  }
  const history = service.getHistory()
  assert.ok(history.length >= 1 && history.length < 100,
    `runtime: 历史未裁剪，写入 102 轮后仍保留 ${history.length} 条（声明为最近历史窗口）`)
  assert.equal(history[history.length - 1].round, 199,
    'runtime: 裁剪后必须仍保留最新一轮')
  assert.ok(!history.some((item) => item.round === 1),
    'runtime: 最旧轮次应被窗口裁掉')

  // ---- 边界：超长上下文不得无限进入提示 ----
  service.recordRound({round: 500, goal: 'oversize', candidates: `LONGRT${'x'.repeat(9000)}`})
  const rendered = service.render()
  assert.ok(rendered.length <= 6012,
    `runtime: 超长上下文未按默认 maxChars=6000 截断（实际 ${rendered.length} 字符）`)
  assert.ok(rendered.endsWith('[truncated]'),
    'runtime: 超长上下文截断后缺少明确截断标记')
  const truncatedAssembly = await ctx.systemPrompt.assemble({})
  assert.equal(contextText(truncatedAssembly, assert, 'runtime-truncated'), rendered,
    'runtime: assemble 的 context 必须反映服务当前渲染结果（而非首轮缓存）')

  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'runtime: entryId 不应为空')
  return {ok: true, entryId, assertions: 'section/context 注册、记忆写入、模板渲染、关键词检索、输入变化、反例、历史裁剪、截断'}
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory', '本 Entry 的声明角色应为 contextMemory')
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'integration: 当前 Profile 缺少真实 systemPrompt 服务')
  assert.equal(typeof runTask, 'function', 'integration: 需要真实 runTask')

  // 真实 Profile 中插件已由宿主加载并注册 section。
  const profileAssembly = await ctx.systemPrompt.assemble({})
  const profileSections = Array.isArray(profileAssembly.sections) ? profileAssembly.sections : []
  assert.ok(profileSections.some((item) => item && item.name === SECTION),
    `integration: 真实 Profile 未装配 section ${SECTION}`)

  const firstMarkers = {
    goal: 'design a ribozyme GOALRIBO41',
    candidate: 'CANDRT41',
    constraint: 'CONSTRT41',
    feedback: 'FEEDRT41',
    relevant: 'RELRIBO41',
    irrelevant: 'IRRAPT41',
  }
  let beforeText = ''
  let afterText = ''

  const first = await runTask({
    prompt: '请依据已记录的上一轮设计目标与湿实验反馈，给出下一轮核酶候选。',
    responses: ['下一轮候选已结合会话记忆给出。'],
    before: async (agent) => {
      assert.ok(agent && agent.ctx && agent.ctx.systemPrompt,
        'integration: 真实 Agent 未暴露可用的 systemPrompt 作用域')
      const service = loadService(agent.ctx, assert, 'integration-before-1')
      const baseline = await agent.ctx.systemPrompt.assemble({})
      beforeText = contextText(baseline, assert, 'integration-baseline-1')
      assert.ok(!beforeText.includes(firstMarkers.candidate),
        'integration: 真实 Agent 首轮上下文在写入前已含候选标记')

      service.setGoal(firstMarkers.goal)
      service.setTemplate('workflow for {{goal}} then critique candidates')
      service.addExample({
        title: 'ribozyme design',
        task: 'design ribozyme preserving catalytic core',
        tools: 'rdiff',
        notes: firstMarkers.relevant,
      })
      service.addExample({
        title: 'aptamer scaffold',
        task: 'scaffold fluorogenic aptamer',
        tools: 'rdiff',
        notes: firstMarkers.irrelevant,
      })
      assert.equal(service.recordRound({
        round: 1,
        goal: firstMarkers.goal,
        constraints: firstMarkers.constraint,
        candidates: firstMarkers.candidate,
        feedback: `${firstMarkers.feedback} cleavage fraction 0.51`,
      }), 1, 'integration: 真实服务未接受本轮记忆')

      const mutated = await agent.ctx.systemPrompt.assemble({})
      afterText = contextText(mutated, assert, 'integration-after-write-1')
      assert.ok(afterText.includes(firstMarkers.candidate),
        'integration: 真实服务写入后 assemble 未包含候选')
      assert.ok(afterText.includes(firstMarkers.feedback),
        'integration: 真实服务写入后 assemble 未包含湿实验反馈')
      assert.ok(afterText.includes(firstMarkers.relevant) && !afterText.includes(firstMarkers.irrelevant),
        'integration: 真实 Agent 作用域内的关键词示例检索不正确')
    },
    after: async (_agent, {requests, events}) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1,
        'integration: 真实 Agent 未产生模型请求')
      assert.ok(Array.isArray(events) && events.some((event) => event && event.type === 'turn/end'),
        'integration: 真实 Agent 未完成回合')
      const body = requestText(requests[0])
      for (const marker of [firstMarkers.candidate, firstMarkers.constraint, firstMarkers.feedback]) {
        assert.ok(body.includes(marker),
          `integration: 模型实际请求正文缺少已记录的 ${marker}`)
      }
      assert.match(body, /persistent design-session memory/i,
        'integration: 模型实际请求未包含插件常驻 section')
      assert.match(body, /Workflow template: workflow for design a ribozyme GOALRIBO41 then critique candidates/,
        'integration: 模型实际请求未包含按 goal 渲染的任务模板')
      assert.ok(body.includes(firstMarkers.relevant),
        'integration: 模型实际请求未包含检索到的 few-shot 示例')
      assert.ok(!body.includes(firstMarkers.irrelevant),
        'integration: 模型实际请求包含了与当前 goal 无关的示例')
      // 去重只在单个请求的实际正文中计数；不读取 source 等元数据。
      assert.equal(occurrenceCount(body, firstMarkers.candidate), 1,
        'integration: 单个模型请求正文中候选记忆被重复注入')
      assert.equal(occurrenceCount(body, `wet-lab feedback: ${firstMarkers.feedback} cleavage fraction 0.51`), 1,
        'integration: 单次请求中湿实验反馈行被重复注入')
    },
  })
  assert.ok(first && Array.isArray(first.requests), 'integration: runTask 未返回真实请求记录')

  // 第二次真实回合：改变任务输入（goal/示例）必须改变模型可见上下文。
  const secondMarkers = {
    goal: 'aptamer scaffold GOALAPT42',
    candidate: 'CANDRT42',
    example: 'APTEXAMPLE42',
    oldRelevant: firstMarkers.relevant,
  }
  const second = await runTask({
    prompt: '按当前会话目标设计荧光适配体支架候选。',
    responses: ['已按当前适配体目标给出候选。'],
    before: async (agent) => {
      const service = loadService(agent.ctx, assert, 'integration-before-2')
      service.setGoal(secondMarkers.goal)
      service.setTemplate('workflow for {{goal}} with motif scaffolding')
      service.addExample({
        title: 'aptamer scaffold design',
        task: 'scaffold fluorogenic aptamer',
        notes: secondMarkers.example,
      })
      service.recordRound({
        round: 2,
        goal: secondMarkers.goal,
        constraints: 'retain fluorophore-binding motif',
        candidates: secondMarkers.candidate,
        feedback: 'FEEDRT42 fluorescence 2.1x',
      })
      const mutated = await agent.ctx.systemPrompt.assemble({})
      const text = contextText(mutated, assert, 'integration-after-write-2')
      assert.ok(text.includes(secondMarkers.candidate) && text.includes(secondMarkers.example),
        'integration: 第二次真实服务写入未反映到上下文')
      assert.ok(!text.includes(secondMarkers.oldRelevant),
        'integration: 第二次 goal 变化后仍注入旧 goal 的示例')
    },
    after: async (_agent, {requests}) => {
      const body = requestText(requests[0])
      assert.ok(body.includes(secondMarkers.candidate),
        'integration: 第二个真实回合的模型请求缺少新候选记忆')
      assert.ok(body.includes(secondMarkers.example),
        'integration: 第二个真实回合的模型请求缺少新 goal 命中的示例')
      assert.match(body, /Workflow template: workflow for aptamer scaffold GOALAPT42 with motif scaffolding/,
        'integration: 第二个真实回合的模型请求未反映新任务模板')
      assert.ok(!body.includes(secondMarkers.oldRelevant),
        'integration: 第二个真实回合仍向模型注入旧 goal 的示例')
      assert.equal(occurrenceCount(body, secondMarkers.candidate), 1,
        'integration: 第二个请求正文中候选记忆被重复注入')
    },
  })
  assert.ok(second && Array.isArray(second.requests) && second.requests.length >= 1,
    'integration: 第二个真实回合未产生模型请求')

  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'integration: entryId 不应为空')
  return {
    ok: true,
    entryId,
    assertions: '真实服务写入→assemble 变化→模型请求正文包含记忆/模板/检索示例；goal 变化改变检索；单请求去重',
  }
}