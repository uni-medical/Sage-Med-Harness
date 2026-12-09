// LOCKED: false
// 独立验收：ctxbudget-summarizer（role=contextMemory）。
//
// 论文依据（MedicalHarness §5 "Context management"、§6.4、Table 12）：
//   - 把历史摘要作为上下文管理机制：当估算输入达到“扣除 5% 估算误差预留后的
//     有效输入预算”的 80% 时，对较早的轮次做摘要，同时保留最近轮次原文；
//   - 摘要调用计入 episode 预算；关断该机制时保留完整累积历史；
//   - 摘要是对 Ch（上下文构造）的改变，不决定下一次模型/工具调用、重试或终止。
//
// Entry 声明的集成方式（能力说明）：
//   - 注册唯一前缀的 systemPrompt context，向模型输出可读的预算状态与管理指令；
//   - 通过唯一命名服务暴露预算、溢出、摘要事件与 token 记账；
//   - 摘要文本由宿主提供，插件不自行调用模型，也不替换原生 Agent。
//
// 因此本检查验证“扩展”而非“循环替换”：prompt context 必须真实进入模型请求，
// 服务状态变化必须改变下一次真实请求的模型可见正文；插件不负责自动摘要，
// 由宿主用 observe/commit 驱动，并必须拒绝缺失摘要而不静默丢弃历史。
//
// 不导入插件源码或自测；不依赖旧 Entry 版本 ID；服务名/context 名是机制接入名。

const PLUGIN_NAME = 'ctxbudget-summarizer'
const SERVICE_NAME = `${PLUGIN_NAME}Service`
const CONTEXT_NAME = `${PLUGIN_NAME}:context`
const CONTEXT_PREFIX = `${PLUGIN_NAME}:`
const CONTEXT_MARKER = 'Context budget: window='
const RESERVE_RATIO = 0.05
const TRIGGER_RATIO = 0.8

// 只读取 content 的文本块，不递归收集对象上的其他字符串元数据。
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

// 单个请求的模型可见正文（全部消息的文本块，用于单请求内计数）。
function requestBody(request) {
  if (!request || !Array.isArray(request.messages)) return ''
  return request.messages.map((message) => textOf(message && message.content)).join('\n')
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

// 每条消息约 253 个估算 token（1000 个非空白字符 + 标记），用于阈值两侧探测。
function sampleMessages(count, size = 1000) {
  const messages = []
  for (let index = 0; index < count; index += 1) {
    messages.push({ role: 'user', content: `MSG-${index} ` + 'x'.repeat(size) })
  }
  return messages
}

// 前缀消息带可识别标记，提交摘要后应消失；尾部原文应逐字保留。
function markedMessages(count, size = 1000) {
  const messages = []
  for (let index = 0; index < count; index += 1) {
    messages.push({ role: 'user', content: `PREFIX-${index} clinical note ` + 'y'.repeat(size) })
  }
  return messages
}

function assertReadableContext(assert, assembly) {
  assert.ok(assembly && Array.isArray(assembly.contexts), 'systemPrompt.assemble must return contexts')
  const names = assembly.contexts.map((entry) => entry.name)
  assert.equal(new Set(names).size, names.length, 'assembled contexts must be uniquely named')
  const mine = assembly.contexts.filter((entry) => entry.name === CONTEXT_NAME)
  assert.equal(mine.length, 1, `the plugin must register exactly one context named ${CONTEXT_NAME}`)
  assert.ok(
    mine[0].name.startsWith(CONTEXT_PREFIX),
    `the context must use the plugin-specific prefix ${CONTEXT_PREFIX}`,
  )
  assert.equal(
    assembly.contexts.filter((entry) => String(entry.name).startsWith(CONTEXT_PREFIX)).length,
    1,
    'exactly one context may carry the plugin prefix',
  )
  return String(mine[0].text)
}

// 独立验算预算：先读声明的比例，再按窗口逐项重算，不沿用插件给出的派生值。
function assertBudget(assert, service, label) {
  const stats = service.stats()
  assert.ok(stats && typeof stats === 'object', `${label}: stats() must return an object`)
  const budget = stats.budget
  assert.ok(budget && typeof budget === 'object', `${label}: stats().budget must expose the budget`)
  assert.ok(
    Number.isInteger(budget.windowTokens) && budget.windowTokens > 0,
    `${label}: windowTokens must be a positive integer`,
  )
  assert.ok(
    Math.abs(budget.reserveRatio - RESERVE_RATIO) < 1e-12,
    `${label}: reserveRatio must be the declared 5% reserve`,
  )
  assert.ok(
    Math.abs(budget.triggerRatio - TRIGGER_RATIO) < 1e-12,
    `${label}: triggerRatio must be the declared 80% trigger`,
  )
  const reserveTokens = Math.ceil(budget.windowTokens * RESERVE_RATIO)
  const effectiveInputBudget = budget.windowTokens - reserveTokens
  const triggerTokens = Math.ceil(effectiveInputBudget * TRIGGER_RATIO)
  assert.equal(budget.reserveTokens, reserveTokens, `${label}: reserve = ceil(window * 5%)`)
  assert.equal(budget.effectiveInputBudget, effectiveInputBudget, `${label}: effective = window - reserve`)
  assert.equal(budget.triggerTokens, triggerTokens, `${label}: trigger = ceil(effective * 80%)`)
  assert.ok(budget.triggerTokens < budget.effectiveInputBudget, `${label}: trigger must sit inside the budget`)
  return budget
}

function assertPromptState(assert, text, budget, stats, label) {
  assert.ok(text.includes(CONTEXT_MARKER), `${label}: context must render the budget marker`)
  assert.ok(text.includes(`window=${budget.windowTokens} tokens`), `${label}: prompt must state the live window`)
  assert.ok(
    text.includes(`effective input budget=${budget.effectiveInputBudget}`),
    `${label}: prompt must state the live effective input budget`,
  )
  assert.ok(
    text.includes(`summarize trigger=${budget.triggerTokens}`),
    `${label}: prompt must state the live trigger`,
  )
  assert.ok(
    text.includes(`Last estimated input: ${stats.lastEstimatedTokens} tokens`),
    `${label}: prompt must read the live token estimate`,
  )
  assert.ok(
    text.includes(`Recorded summary events: ${stats.summaryCount}`),
    `${label}: prompt must read the live summary-event count`,
  )
  assert.ok(
    text.includes(`recorded overflows: ${stats.overflowCount}`),
    `${label}: prompt must read the live overflow count`,
  )
  assert.match(text, /preserv/i, `${label}: the instruction must require preserving clinical evidence`)
  assert.match(text, /summar/i, `${label}: the instruction must describe summarization`)
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', 'this Entry must keep the declared contextMemory role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the check must receive a real Entry id')
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context')
  assert.ok(
    ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'ctx.systemPrompt.assemble must exist',
  )
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must exist')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(
    service && typeof service === 'object',
    `the installed plugin must expose its state at reflect.get(${JSON.stringify(SERVICE_NAME)})`,
  )
  for (const method of ['observe', 'commit', 'stats', 'isEnabled', 'setEnabled']) {
    assert.equal(typeof service[method], 'function', `the registered service must provide ${method}()`)
  }
  assert.equal(service.setEnabled(true), true, 'the runtime check starts from the enabled state')

  const budget = assertBudget(assert, service, 'registered service')
  const readPrompt = async () => assertReadableContext(assert, await ctx.systemPrompt.assemble({}))
  assertPromptState(assert, await readPrompt(), budget, service.stats(), 'initial prompt')
  assert.match(await readPrompt(), /Summarization is enabled/, 'summarization must be enabled by default')

  // ---- 确定性估算：空输入为 0，同输入同结果，更长输入更大，短历史不触发 ----
  const emptyPlan = service.observe([])
  assert.equal(emptyPlan.estimatedTokens, 0, 'an empty history must estimate zero tokens')
  assert.equal(emptyPlan.triggered, false, 'an empty history must not trigger')
  assert.equal(emptyPlan.summaryRequest, null, 'an empty history must not request a summary')

  const shortMessages = [{ role: 'user', content: 'abcd' }]
  const shortPlanA = service.observe(shortMessages)
  const shortPlanB = service.observe(shortMessages)
  assert.ok(
    Number.isInteger(shortPlanA.estimatedTokens) && shortPlanA.estimatedTokens > 0,
    'a non-empty history must estimate a positive integer token count',
  )
  assert.equal(shortPlanA.estimatedTokens, shortPlanB.estimatedTokens, 'token estimation must be deterministic')

  const longerPlan = service.observe([{ role: 'user', content: 'x'.repeat(4000) }])
  assert.ok(
    longerPlan.estimatedTokens > shortPlanA.estimatedTokens,
    'a longer input must estimate more tokens',
  )
  assert.ok(
    longerPlan.estimatedTokens < budget.triggerTokens,
    'a short clinical history must stay below the trigger instead of summarizing unconditionally',
  )
  assert.equal(longerPlan.triggered, false, 'a below-trigger history must not trigger')
  assert.equal(longerPlan.summaryRequest, null, 'a below-trigger history must not request a summary')

  // ---- 阈值边界：实际计数，按配置阈值独立判定两侧 ----
  let belowCount = 0
  let aboveCount = 1
  while (service.observe(sampleMessages(aboveCount)).triggered === false) {
    belowCount = aboveCount
    aboveCount *= 2
    assert.ok(aboveCount <= 131072, 'the summarization trigger must be reachable inside the configured window')
  }
  while (aboveCount - belowCount > 1) {
    const middle = Math.floor((aboveCount + belowCount) / 2)
    if (service.observe(sampleMessages(middle)).triggered) aboveCount = middle
    else belowCount = middle
  }
  assert.equal(aboveCount - belowCount, 1, 'the boundary search must converge on adjacent message counts')
  const aboveMessages = sampleMessages(aboveCount)
  const belowPlan = service.observe(sampleMessages(belowCount))
  const abovePlan = service.observe(aboveMessages)
  assert.ok(
    belowPlan.estimatedTokens < budget.triggerTokens,
    'the largest non-triggering history must estimate below the trigger',
  )
  assert.ok(
    abovePlan.estimatedTokens >= budget.triggerTokens,
    'the smallest triggering history must estimate at or above the trigger',
  )
  assert.equal(belowPlan.triggered, false, 'one step below the boundary must not trigger')
  assert.equal(abovePlan.triggered, true, 'the boundary history must trigger')
  assert.equal(
    abovePlan.triggered,
    abovePlan.estimatedTokens >= budget.triggerTokens,
    'the trigger decision must follow the configured threshold',
  )
  assert.ok(
    abovePlan.summaryRequest && typeof abovePlan.summaryRequest === 'object',
    'a triggered plan must describe the summary request',
  )
  assert.equal(
    abovePlan.summaryRequest.messageCount,
    abovePlan.prefix.length,
    'the summary request must describe exactly the prefix',
  )
  assert.ok(
    typeof abovePlan.summaryRequest.instruction === 'string' &&
      /summar/i.test(abovePlan.summaryRequest.instruction) &&
      /preserv/i.test(abovePlan.summaryRequest.instruction),
    'the summary request must carry a readable, evidence-preserving instruction for the external summarizer',
  )

  // ---- 切分：前缀与 keepRecent 尾部按原顺序完整覆盖，token 记账自洽 ----
  assert.equal(
    abovePlan.prefix.length + abovePlan.recent.length,
    aboveCount,
    'the split must cover every message exactly once',
  )
  assert.deepEqual(
    abovePlan.prefix.concat(abovePlan.recent),
    aboveMessages,
    'the split must preserve order and content',
  )
  assert.equal(abovePlan.splitAt, abovePlan.prefix.length, 'splitAt must equal the prefix length')
  assert.equal(
    abovePlan.recent.length,
    aboveCount - abovePlan.splitAt,
    'the kept tail must run from splitAt to the end',
  )
  const keepRecent = aboveCount - abovePlan.splitAt
  assert.ok(keepRecent >= 1, 'the kept tail must contain at least one message')
  assert.ok(keepRecent < aboveCount, 'the plan must not keep the entire history as recent')
  assert.ok(abovePlan.splitAt >= 1, 'the prefix must contain at least one message')
  assert.equal(
    abovePlan.prefixTokens + abovePlan.recentTokens,
    abovePlan.estimatedTokens,
    'prefix and tail token counts must add up to the total estimate',
  )

  // ---- 关断开关：禁用时不触发，prompt 明确说明保留完整历史 ----
  assert.equal(service.setEnabled(false), false, 'setEnabled(false) must report the disabled state')
  assert.equal(service.isEnabled(), false, 'the service must report the disabled state')
  const disabledPlan = service.observe(aboveMessages)
  assert.equal(disabledPlan.triggered, false, 'disabled summarization must not trigger even above threshold')
  assert.equal(disabledPlan.summaryRequest, null, 'disabled summarization must not request a summary')
  const disabledText = await readPrompt()
  assert.match(disabledText, /Summarization is disabled/, 'the prompt must show the disabled switch')
  assert.match(disabledText, /full accumulated history/i, 'the disabled text must state that history is retained')
  assert.equal(
    disabledText.includes('Summarization is enabled'),
    false,
    'the disabled prompt must not still advertise summarization as enabled',
  )
  assert.equal(service.setEnabled(true), true, 'setEnabled(true) must restore the enabled state')
  assert.match(await readPrompt(), /Summarization is enabled/, 'the prompt must show the restored state')

  // ---- 提交：缺失摘要必须拒绝，合法摘要替换前缀并记账 ----
  const marked = markedMessages(aboveCount)
  const plan = service.observe(marked)
  assert.equal(plan.triggered, true, 'the marked history must cross the trigger')
  const eventsBefore = service.stats().summaryCount
  const tokensBefore = service.stats().lastEstimatedTokens
  assert.equal(tokensBefore, plan.estimatedTokens, 'observe must book the current estimate')

  assert.throws(() => service.commit(plan, '   '), TypeError, 'a blank external summary must be rejected')
  assert.throws(() => service.commit(plan, undefined), TypeError, 'a missing external summary must be rejected')
  assert.equal(service.stats().summaryCount, eventsBefore, 'a rejected summary must not record an event')
  assert.equal(
    service.stats().lastEstimatedTokens,
    tokensBefore,
    'a rejected summary must not disturb token state',
  )

  const summaryText =
    'Earlier clinical turns: metformin 500 mg started 2026-01-04 and still ongoing; source note 2026-01-04.'
  const result = service.commit(plan, summaryText, { model: 'host-summary-model' })
  assert.equal(result.compacted, true, 'a triggered plan with an external summary must compact')
  assert.equal(
    result.messages.length,
    plan.recent.length + 1,
    'compaction must add exactly one summary message',
  )
  assert.deepEqual(
    result.messages.slice(1),
    plan.recent,
    'the kept tail must be carried through verbatim and in order',
  )
  assert.equal(result.messages[0].role, 'system', 'the inserted summary must be a system message')
  const resultBody = result.messages.map((message) => textOf(message.content)).join('\n')
  assert.ok(resultBody.includes(summaryText), 'the host-provided summary text must appear in the new history')
  assert.equal(
    resultBody.includes('PREFIX-0 '),
    false,
    'the summarized prefix must no longer appear as raw messages',
  )
  assert.ok(result.estimatedTokens < plan.estimatedTokens, 'compaction must reduce the estimated input size')

  const afterStats = service.stats()
  assert.equal(afterStats.summaryCount, eventsBefore + 1, 'exactly one summary event must be recorded')
  assert.equal(
    afterStats.lastEstimatedTokens,
    result.estimatedTokens,
    'the service must book the post-compaction estimate',
  )
  assert.equal(afterStats.lastCompacted, true, 'the service must report the last compaction')
  const lastEvent = afterStats.summaryEvents[afterStats.summaryEvents.length - 1]
  assert.ok(lastEvent && typeof lastEvent === 'object', 'the recorded summary event must be readable')
  assert.equal(
    lastEvent.summarizedMessages,
    plan.prefix.length,
    'the summary event must record how many messages it replaced',
  )
  assert.equal(lastEvent.prefixTokens, plan.prefixTokens, 'the event must book the replaced prefix tokens')
  assert.equal(lastEvent.recentTokens, plan.recentTokens, 'the event must book the retained tail tokens')
  assert.equal(
    lastEvent.estimatedTokensBefore,
    plan.estimatedTokens,
    'the event must record the pre-compaction estimate',
  )
  assert.equal(
    lastEvent.estimatedTokensAfter,
    result.estimatedTokens,
    'the event must record the post-compaction estimate',
  )
  assert.ok(lastEvent.summaryTokens > 0, 'the event must book the summary tokens')
  assert.equal(lastEvent.model, 'host-summary-model', 'the event must record the host-supplied summary model when given')
  assert.ok(
    (await readPrompt()).includes(`Recorded summary events: ${afterStats.summaryCount}`),
    'the prompt must reflect the recorded summary event',
  )

  // ---- 未触发时提交是透传，不得破坏历史 ----
  const smallMessages = [{ role: 'user', content: 'short clinical question' }]
  const passthroughPlan = service.observe(smallMessages)
  assert.equal(passthroughPlan.triggered, false, 'a short question must not trigger')
  const passthrough = service.commit(passthroughPlan, '')
  assert.equal(passthrough.compacted, false, 'an untriggered plan must not compact')
  assert.deepEqual(passthrough.messages, smallMessages, 'an untriggered plan must return the history unchanged')
  assert.equal(passthrough.summaryEvent, null, 'an untriggered plan must not record a summary event')

  // ---- 溢出记账：超过有效预算的观察计数一次并进入 prompt ----
  const overflowBefore = service.stats().overflowCount
  const oversize = [{ role: 'user', content: 'z'.repeat((budget.effectiveInputBudget + 100) * 4) }]
  const overflowPlan = service.observe(oversize)
  assert.ok(
    overflowPlan.estimatedTokens > budget.effectiveInputBudget,
    'the oversize fixture must exceed the effective input budget',
  )
  const overflowAfter = service.stats().overflowCount
  assert.equal(overflowAfter, overflowBefore + 1, 'an over-budget observation must increment overflowCount once')
  assert.ok(
    (await readPrompt()).includes(`recorded overflows: ${overflowAfter}`),
    'the prompt must read the live overflow count',
  )

  assert.equal(service.setEnabled(true), true, 'the runtime check must leave summarization enabled')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'the integration profile must run this Entry as contextMemory')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the check must receive a real Entry id')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask helper')
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck requires the real DSH context')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(
    service && typeof service.observe === 'function',
    `the integration profile must register ${SERVICE_NAME}`,
  )
  assert.equal(service.setEnabled(true), true, 'the integration task starts with summarization enabled')
  const budget = assertBudget(assert, service, 'integration profile')
  const readPrompt = async () => assertReadableContext(assert, await ctx.systemPrompt.assemble({}))
  const initialText = await readPrompt()
  assertPromptState(assert, initialText, budget, service.stats(), 'integration initial prompt')
  assert.match(initialText, /Summarization is enabled/, 'the integration prompt must show the enabled state')
  const estimateBefore = service.stats().lastEstimatedTokens

  // ---- 任务 A：真实短回合；插件 context 必须进入模型请求，且只出现一次 ----
  const promptA = 'CTXMEM-A: review the short clinical note and reply with the acknowledgment only.'
  const responseA = 'CTXMEM-ACK-A'
  let observedA = null
  const taskA = await runTask({
    prompt: promptA,
    responses: [responseA],
    before(agent) {
      assert.ok(agent, 'before() must receive the real Agent handle')
      assert.equal(service.isEnabled(), true, 'task A must start enabled')
      assert.equal(
        service.stats().budget.triggerTokens,
        budget.triggerTokens,
        'before() must observe the same registered budget',
      )
    },
    after(agent, { requests, events }) {
      assert.ok(agent, 'after() must receive the real Agent handle')
      assert.equal(requests.length, 1, 'one deterministic response must produce exactly one model request')
      const body = requestBody(requests[0])
      assert.equal(
        countOccurrences(body, CONTEXT_MARKER),
        1,
        'the plugin context must appear exactly once in the single request body',
      )
      assert.ok(
        body.includes(`window=${budget.windowTokens} tokens`),
        'the model-visible context must carry the real window',
      )
      assert.ok(
        body.includes(`effective input budget=${budget.effectiveInputBudget}`),
        'the model-visible context must carry the real effective input budget',
      )
      assert.ok(
        body.includes(`summarize trigger=${budget.triggerTokens}`),
        'the model-visible context must carry the real trigger',
      )
      assert.match(body, /Summarization is enabled/, 'the model-visible context must carry the enabled switch state')
      assert.ok(
        body.includes(`Last estimated input: ${estimateBefore} tokens`),
        'the model-visible context must carry the live estimate captured before the turn',
      )

      const turnStarts = events.filter((event) => event.type === 'turn/start').length
      const turnEnds = events.filter((event) => event.type === 'turn/end').length
      assert.ok(turnStarts >= 1, 'the real task must record a turn/start event')
      assert.equal(turnStarts, turnEnds, 'every turn/start must be matched by one turn/end')

      const userEvents = events.filter((event) => event.type === 'user/message')
      const userEvent = userEvents.find((event) =>
        textOf(event.data && event.data.content).includes(promptA),
      )
      assert.ok(userEvent, 'the declared user prompt must appear as a real user/message event')
      assert.equal(
        userEvents.filter((event) => textOf(event.data && event.data.content).includes(promptA)).length,
        1,
        'the declared user prompt must be appended exactly once',
      )

      const assistantEvents = events.filter((event) => event.type === 'assistant/message')
      assert.ok(assistantEvents.length >= 1, 'the task must record a real assistant message')
      const finalAssistant = assistantEvents[assistantEvents.length - 1]
      assert.equal(
        textOf(finalAssistant.data && finalAssistant.data.message && finalAssistant.data.message.content),
        responseA,
        'the final answer must be the declared deterministic response',
      )

      // 真实请求正文就是模型实际看到的上下文；用它驱动插件的估算与切分。
      const plan = service.observe(requests[0].messages)
      observedA = plan
      assert.ok(plan.estimatedTokens > 0, 'observing the real model-visible request must estimate a positive count')
      assert.equal(
        plan.estimatedTokens,
        service.stats().lastEstimatedTokens,
        'the service must book the estimate from the real request history',
      )
      assert.ok(
        plan.estimatedTokens < budget.triggerTokens,
        'a short single-turn task must stay below the summarization trigger',
      )
      assert.equal(plan.triggered, false, 'a short single-turn task must not trigger summarization')
      assert.equal(plan.summaryRequest, null, 'a short single-turn task must not request a summary')
    },
  })
  assert.equal(taskA.requests.length, 1, 'task A must expose its real model request')
  assert.ok(observedA && observedA.estimatedTokens > 0, 'the after() phase must have observed the real request')
  const observedTokens = observedA.estimatedTokens
  assert.ok(
    (await readPrompt()).includes(`Last estimated input: ${observedTokens} tokens`),
    'prompt assembly after task A must reflect the observed real-request estimate',
  )

  // ---- 任务 B：通过真实服务关断；下一次真实请求必须反映 disabled，恢复后再次 enabled ----
  const promptB = 'CTXMEM-B: summarization is switched off for this turn; reply with the acknowledgment only.'
  const responseB = 'CTXMEM-ACK-B'
  const taskB = await runTask({
    prompt: promptB,
    responses: [responseB],
    before(agent) {
      assert.ok(agent, 'before() must receive the real Agent handle')
      assert.equal(
        service.setEnabled(false),
        false,
        'before() must be able to switch summarization off through the real service',
      )
      assert.equal(service.isEnabled(), false, 'the service must report the disabled state before the turn')
      assert.equal(service.stats().enabled, false, 'stats() must report the disabled state before the turn')
    },
    after(agent, { requests, events }) {
      assert.ok(agent, 'after() must receive the real Agent handle')
      assert.equal(requests.length, 1, 'task B must issue exactly one model request')
      const body = requestBody(requests[0])
      assert.equal(
        countOccurrences(body, CONTEXT_MARKER),
        1,
        'the plugin context must appear exactly once in the task B body',
      )
      assert.match(body, /Summarization is disabled/, 'task B must see the switched-off state')
      assert.equal(
        body.includes('Summarization is enabled'),
        false,
        'task B must not still advertise summarization as enabled',
      )
      assert.match(body, /full accumulated history/i, 'task B must state that full history is retained')
      assert.ok(
        body.includes(`Last estimated input: ${observedTokens} tokens`),
        'the estimate observed on the real task A request must reach the task B prompt',
      )
      assert.ok(
        body.includes(`Recorded summary events: ${service.stats().summaryCount}`),
        'task B must read the live summary-event count',
      )

      const assistantEvents = events.filter((event) => event.type === 'assistant/message')
      assert.ok(assistantEvents.length >= 1, 'task B must record a real assistant message')
      const finalAssistant = assistantEvents[assistantEvents.length - 1]
      assert.equal(
        textOf(finalAssistant.data && finalAssistant.data.message && finalAssistant.data.message.content),
        responseB,
        'task B final answer must be the declared deterministic response',
      )
      assert.equal(service.isEnabled(), false, 'the service must still report disabled after the turn')
      assert.equal(service.setEnabled(true), true, 'the check must restore summarization after task B')
    },
  })
  assert.equal(taskB.requests.length, 1, 'task B must expose its real model request')
  const restoredText = await readPrompt()
  assert.match(restoredText, /Summarization is enabled/, 'the restored state must be visible to prompt assembly')
  assert.ok(
    restoredText.includes(`Last estimated input: ${observedTokens} tokens`),
    'restoring the switch must not lose the booked real-request estimate',
  )

  // ---- 任务 C：宿主提供摘要并提交；服务记账必须进入下一次真实请求 ----
  const promptC = 'CTXMEM-C: the host has filed a summary; reply with the acknowledgment only.'
  const responseC = 'CTXMEM-ACK-C'
  const summaryText =
    'Earlier clinical turns: metformin 500 mg started 2026-01-04 and still ongoing; source note 2026-01-04.'
  let committed = null
  const taskC = await runTask({
    prompt: promptC,
    responses: [responseC],
    before(agent) {
      assert.ok(agent, 'before() must receive the real Agent handle')
      assert.equal(service.isEnabled(), true, 'task C must start enabled')
      // 宿主提供的摘要：插件只做确定性估算、切分与记账，不自行调用模型。
      const count = Math.ceil(budget.triggerTokens / 200) + 20
      const messages = []
      for (let index = 0; index < count; index += 1) {
        messages.push({ role: 'user', content: `HOST-${index} clinical note ` + 'q'.repeat(1000) })
      }
      const plan = service.observe(messages)
      assert.equal(plan.triggered, true, 'the host history must cross the configured trigger')
      const result = service.commit(plan, summaryText, { model: 'host-summary-model' })
      assert.equal(result.compacted, true, 'the host summary must compact the triggered plan')
      committed = { plan, result }
    },
    after(agent, { requests, events }) {
      assert.ok(agent, 'after() must receive the real Agent handle')
      assert.equal(requests.length, 1, 'task C must issue exactly one model request')
      const body = requestBody(requests[0])
      assert.equal(
        countOccurrences(body, CONTEXT_MARKER),
        1,
        'the plugin context must appear exactly once in the task C body',
      )
      assert.ok(committed, 'task C must have committed a host summary before the request')
      const stats = service.stats()
      assert.ok(stats.summaryCount >= 1, 'the committed host summary must be booked before the request')
      assert.ok(
        body.includes(`Recorded summary events: ${stats.summaryCount}`),
        'the model-visible context must carry the committed summary-event count',
      )
      assert.ok(
        body.includes(`Last estimated input: ${committed.result.estimatedTokens} tokens`),
        'the model-visible context must carry the post-compaction token estimate',
      )
      assert.ok(
        body.includes(`summarize trigger=${budget.triggerTokens}`),
        'the model-visible context must keep the configured trigger after commit',
      )

      const assistantEvents = events.filter((event) => event.type === 'assistant/message')
      assert.ok(assistantEvents.length >= 1, 'task C must record a real assistant message')
      const finalAssistant = assistantEvents[assistantEvents.length - 1]
      assert.equal(
        textOf(finalAssistant.data && finalAssistant.data.message && finalAssistant.data.message.content),
        responseC,
        'task C final answer must be the declared deterministic response',
      )
    },
  })
  assert.equal(taskC.requests.length, 1, 'task C must expose its real model request')
  assert.ok(committed && committed.result.compacted, 'the host summary must have been applied')
  assert.equal(service.isEnabled(), true, 'the integration profile must end enabled for later turns')
}