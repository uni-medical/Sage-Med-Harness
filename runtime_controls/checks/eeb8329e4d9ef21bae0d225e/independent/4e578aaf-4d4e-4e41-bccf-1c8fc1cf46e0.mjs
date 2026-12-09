// LOCKED: false
/**
 * 独立验收：PerTurboAgent 每轮有界单动作决策循环（orchestration 扩展服务，不替换 AgentFactory）。
 *
 * 论文依据（第 3.2 节）：每步只选一个动作，动作-结果对写入本轮动作记忆，达到 maxSteps（默认 20）
 * 或选择 finish 时结束本轮并返回最终预测；编排状态（当前轮次、步索引、剩余步数、动作记忆、可用动作）
 * 必须真实进入模型可见 prompt，使模型可据以决定下一步动作。
 *
 * 本文件不导入插件源码或自测，只通过当前 Profile 内已安装的真实服务与真实 Agent 回合验证。
 */
const SERVICE_KEY = 'perturbo:loop'

function sectionTexts(assembled) {
  return (assembled?.sections ?? []).map((section) => ({
    name: String(section?.name),
    text: typeof section?.text === 'string' ? section.text : String(section?.text ?? ''),
  }))
}

/** 只读取真实 DSH 请求 messages[].content 中的文本块，不递归收集整个对象的字符串。 */
function requestText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') { parts.push(content); continue }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function countOccurrences(haystack, needle) {
  let total = 0
  let from = 0
  while ((from = haystack.indexOf(needle, from)) !== -1) { total += 1; from += needle.length }
  return total
}

/** 数据：当前 Profile 的真实 perturbo:loop 服务。算法：核对有界单动作循环、动作记忆、终止与反例。 */
export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'orchestration')
  const service = ctx.reflect.get(SERVICE_KEY)
  assert.ok(service && typeof service.start === 'function' && typeof service.record === 'function' && typeof service.select === 'function',
    `${SERVICE_KEY} orchestration service must be registered by the installed plugin`)

  const phenotype = 'phenotype-' + globalThis.crypto.randomUUID()
  // 声明的默认预算：20 步，且每次 start 的显式预算生效。
  const defaultState = service.start({phenotype, actionPool: ['predict', 'reflect']})
  assert.equal(defaultState.maxSteps, 20, 'default maxSteps must be 20')
  const state = service.start({phenotype, actionPool: ['predict', 'reflect', 'refine'], round: 0, maxSteps: 3})
  assert.equal(state.maxSteps, 3, 'explicit maxSteps must bound the round')

  // 每步只选一个动作：选择本身不推进步索引。
  const selection = service.select(state, 'predict')
  assert.equal(selection.stepIndex, 0, 'selection must report the current step index')
  assert.equal(selection.action.name, 'predict')
  assert.equal(state.stepIndex, 0, 'selecting one action must not itself advance the round')

  // 动作-结果对写入动作记忆并推进步索引。
  service.record(state, 'predict', {genes: ['RPL34']})
  assert.equal(state.stepIndex, 1)
  assert.equal(service.finished(state), false)
  assert.equal(state.memory.length, 1, 'one executed action must produce exactly one memory entry')
  assert.equal(state.memory[0].stepIndex, 0)
  assert.equal(state.memory[0].action, 'predict')
  assert.deepEqual(state.memory[0].result, {genes: ['RPL34']}, 'the action result must be stored with its action')

  // 反例：未知动作被拒绝，且不推进步索引、不写入记忆。
  assert.throws(() => service.select(state, 'not-an-action'), /unknown action/)
  assert.throws(() => service.record(state, 'not-an-action', null), /unknown action/)
  assert.equal(state.stepIndex, 1, 'a rejected action must not advance the round')
  assert.equal(state.memory.length, 1, 'a rejected action must not enter action memory')
  const summary = service.summarize(state, 5)
  assert.equal(summary.total, 1)
  assert.equal(summary.remainingSteps, 2, 'remaining steps must be derived from maxSteps and step index')

  // 边界：空动作池与非整数 maxSteps 显式抛错。
  assert.throws(() => service.start({phenotype, actionPool: []}), /actionPool/)
  assert.throws(() => service.start({phenotype, actionPool: ['predict'], maxSteps: 2.5}), /maxSteps/)

  // 终止条件一：达到 maxSteps 结束本轮。
  const bounded = service.start({phenotype, actionPool: ['predict', 'reflect'], round: 1, maxSteps: 2})
  service.record(bounded, 'predict', null)
  assert.equal(service.finished(bounded), false)
  service.record(bounded, 'reflect', null)
  assert.equal(service.finished(bounded), true, 'reaching maxSteps must end the round')
  assert.throws(() => service.record(bounded, 'reflect', null), /finished/)

  // 终止条件二：finish 动作结束本轮并返回最终预测集；重复 finish 被拒绝。
  const finishing = service.start({phenotype, actionPool: ['predict'], round: 2, maxSteps: 5})
  service.record(finishing, 'finish', {genes: ['RPL34', 'EIF4B']})
  assert.equal(service.finished(finishing), true, 'the finish action must end the round')
  assert.deepEqual(finishing.finalPrediction, {genes: ['RPL34', 'EIF4B']}, 'finish must return the final prediction set')
  assert.throws(() => service.record(finishing, 'finish', {genes: []}), /finished/, 'a second finish must be rejected')

  // 声明的上下文通道：编排状态必须真实进入模型可见 prompt。
  const assembled = await ctx.systemPrompt.assemble({})
  const sections = sectionTexts(assembled)
  const rendered = sections.filter((section) => section.text.includes(phenotype))
  assert.equal(rendered.length, 1,
    'exactly one system-prompt contribution must render the live loop state; sections present: '
    + JSON.stringify(sections.map((section) => section.name)))
  const text = rendered[0].text
  assert.match(text, /Step: 1\/3/, 'rendered loop context must expose the current step index and budget')
  assert.match(text, /Remaining steps: 2/, 'rendered loop context must expose remaining steps')
  assert.match(text, /Available actions:.*finish/, 'rendered loop context must expose the available action list')
  assert.equal(countOccurrences(text, phenotype), 1, 'loop state must be injected once per assembly, not duplicated')

  // 动态：真实状态变化后重新装配，prompt 必须重新渲染而不是缓存旧快照。
  service.record(state, 'reflect', null)
  const reassembled = sectionTexts(await ctx.systemPrompt.assemble({}))
  const updated = reassembled.filter((section) => section.text.includes(phenotype))
  assert.equal(updated.length, 1, 'exactly one system-prompt contribution must render the live loop state after mutation')
  assert.match(updated[0].text, /Step: 2\/3/, 'rendered loop context must follow the live step index')
  assert.match(updated[0].text, /Remaining steps: 1/, 'rendered loop context must follow live remaining steps')
  assert.match(updated[0].text, /Recorded action-result pairs: 2/, 'rendered loop context must summarize action memory')

  return {service: SERVICE_KEY, renderedSection: rendered[0].name}
}

/** 数据：真实 DSH Profile 的确定性模型回合。算法：由真实服务设定轮内状态，核对模型请求与实际事件。 */
export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'orchestration')
  const service = ctx.reflect.get(SERVICE_KEY)
  assert.ok(service && typeof service.start === 'function', `${SERVICE_KEY} must be registered in the integration profile`)

  const phenotypeA = 'phenotype-' + globalThis.crypto.randomUUID()
  const phenotypeB = 'phenotype-' + globalThis.crypto.randomUUID()
  const actionA = phenotypeA + '-predict'
  const actionB = phenotypeB + '-predict'

  // 第 1 个真实回合：轮内状态由真实服务设定，模型请求必须包含该状态。
  await runTask({
    prompt: 'Report the current orchestration step of the running round.',
    responses: ['Recorded.'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && typeof agent.whenIdle === 'function', 'before must receive a real SDK agent')
      const state = service.start({phenotype: phenotypeA, actionPool: [actionA, phenotypeA + '-reflect'], round: 0, maxSteps: 3})
      service.record(state, actionA, {genes: ['RPL34']})
    },
    after(agent, {requests, events}) {
      assert.equal(requests.length, 1, 'the declared deterministic response sequence must produce exactly one model request')
      const text = requestText(requests[0])
      assert.match(text, new RegExp(phenotypeA), 'the model-visible prompt must carry the live loop phenotype, not a static placeholder')
      assert.match(text, new RegExp(actionA), 'the model-visible prompt must carry the action names of the live loop')
      assert.match(text, /Step: 1\/3/, 'the model-visible prompt must expose the step index and budget')
      assert.match(text, /Remaining steps: 2/, 'the model-visible prompt must expose remaining steps')
      assert.equal(countOccurrences(text, phenotypeA), 1, 'loop state must be injected once into a single request body')
      assert.equal(events.filter((event) => event.type === 'turn/start').length, 1, 'the task must contain exactly one real turn start')
      assert.equal(events.filter((event) => event.type === 'turn/end').length, 1, 'the task must contain exactly one real turn end')
    },
  })

  // 第 2 个真实回合：同一轮状态被替换并 finish，prompt 必须反映新状态与终止。
  await runTask({
    prompt: 'Report the updated orchestration step of the running round.',
    responses: ['Recorded.'],
    before() {
      const state = service.start({phenotype: phenotypeB, actionPool: [actionB], round: 0, maxSteps: 4})
      service.record(state, actionB, null)
      service.record(state, 'finish', {genes: ['EIF4B']})
    },
    after(agent, {requests, events}) {
      const text = requestText(requests[0])
      assert.match(text, new RegExp(phenotypeB), 'the model-visible prompt must follow the replaced round state')
      assert.match(text, new RegExp(actionB), 'the model-visible prompt must follow the replaced action pool')
      assert.match(text, /Step: 2\/4/, 'the model-visible prompt must follow the live step index of the replaced round')
      assert.match(text, /Loop finished \(finish-action\)/, 'the model-visible prompt must expose the finish decision of the round')
      assert.equal(countOccurrences(text, phenotypeA), 0, 'replaced round state must not linger in the model-visible prompt')
      assert.equal(events.filter((event) => event.type === 'turn/end').length, 1, 'the second task must contain exactly one real turn end')
    },
  })

  return {service: SERVICE_KEY, loops: 2}
}