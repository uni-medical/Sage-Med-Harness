// LOCKED: false
/**
 * 独立验收：robin-stage-context-memory（contextMemory 扩展，保留原生 Agent）。
 *
 * 数据：真实 DSH Profile 中已加载插件提供的 robinStageCtxMemory 服务与
 * systemPrompt 注册表；确定性模型响应（不由本文件发起任何外部模型请求）。
 * 算法：runtimeCheck 直接调用服务验证存储/去重/排序/裁剪与 assemble 渲染；
 * integrationCheck 用 runTask 跑真实 Agent 回合，确认服务状态变化进入模型实际
 * 收到的首个请求正文，并按单个请求文本块计数，区分配置内重复与注入重复。
 */

const SERVICE_CANDIDATES = ['robinStageCtxMemory']
const PREFIX = 'robinStageCtx'
const STAGE_ORDER = ['crow_review', 'mechanism', 'falcon_eval', 'experiment_data', 'finch_insight']

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  return String(haystack).split(needle).length - 1
}

function entryText(entry) {
  return entry && typeof entry.text === 'string' ? entry.text : ''
}

/** 只读取 messages[].content 中的文本块，不递归收集对象字符串。 */
function requestBodyText(request) {
  if (!request || !Array.isArray(request.messages)) return ''
  const parts = []
  for (const message of request.messages) {
    const content = message && message.content
    if (typeof content === 'string') parts.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

function presentationText(assembly) {
  const sections = Array.isArray(assembly && assembly.sections) ? assembly.sections : []
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : []
  return {
    sections,
    contexts,
    all: [
      ...sections.map(s => (typeof s.text === 'string' ? s.text : '')),
      ...contexts.map(c => (typeof c.text === 'string' ? c.text : '')),
    ].join('\n'),
  }
}

/** 从真实 ctx 取插件提供的服务；同时调用 ctx.get 以便宿主记录真实服务访问。 */
function requireService(ctx, assert) {
  for (const name of SERVICE_CANDIDATES) {
    let value
    if (typeof ctx.get === 'function') {
      try {
        value = ctx.get(name)
      } catch {
        value = undefined
      }
    }
    if (!value) {
      try {
        value = ctx[name]
      } catch {
        value = undefined
      }
    }
    if (value && typeof value.add === 'function' && typeof value.addInsight === 'function' && typeof value.list === 'function' && typeof value.summary === 'function') {
      for (const method of ['snapshot', 'render', 'clear', 'subscribe']) {
        assert.equal(typeof value[method], 'function', `provided service must expose ${method}()`)
      }
      return value
    }
  }
  assert.fail(`contextMemory plugin must provide the real "${SERVICE_CANDIDATES[0]}" service on ctx`)
}

function assertAssembledSections(assembly, assert) {
  assert.ok(assembly && typeof assembly === 'object', 'systemPrompt.assemble must return an assembly')
  assert.ok(Array.isArray(assembly.sections), 'assemble must return sections')
  assert.ok(Array.isArray(assembly.contexts), 'assemble must return contexts')
  for (const section of assembly.sections) {
    assert.equal(typeof section.name, 'string', 'each assembled section must be named')
    assert.equal(typeof section.text, 'string', 'each assembled section must resolve text')
  }
  for (const context of assembly.contexts) {
    assert.equal(typeof context.name, 'string', 'each assembled context must be named')
    assert.equal(typeof context.text, 'string', 'each assembled context must resolve text')
  }
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory')
  assert.ok(ctx && ctx.systemPrompt, 'real DSH systemPrompt service is required')
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'systemPrompt.assemble must exist')

  const service = requireService(ctx, assert)

  // 空状态基线：插件已加载但尚无阶段上下文。
  service.clear()
  assert.equal(service.summary().total, 0, 'cleared stage memory must be empty')
  const emptyAssembly = await ctx.systemPrompt.assemble({})
  assertAssembledSections(emptyAssembly, assert)
  const empty = presentationText(emptyAssembly)

  const tag = 'CTX-' + globalThis.crypto.randomUUID()
  const crowId = 'crow-' + tag
  assert.ok(!empty.all.includes(tag), 'baseline prompt must not contain the check marker')

  // 阶段输入：故意按非阶段顺序加入，验证存储排序而非加入顺序。
  const crow = service.add({ id: crowId, stage: 'crow_review', text: `crow ${tag} literature review`, round: 0 })
  assert.equal(crow.stage, 'crow_review')
  assert.equal(crow.round, 0)
  const mechanism = service.add({ id: 'mech-' + tag, stage: 'mechanism', text: `mechanism ${tag} assay choice`, round: 1 })
  assert.equal(mechanism.stage, 'mechanism')
  const insight = service.addInsight({
    dataInterpretation: `finch ${tag} ROCK inhibition raises phagocytosis`,
    mechanisticInsights: ['actin remodeling'],
    questionsRaised: ['does ABCA1 matter'],
    followUpAssays: ['RNA-seq'],
  }, { round: 2 })
  assert.equal(insight.stage, 'finch_insight')
  assert.equal(insight.round, 2)
  assert.match(entryText(insight), /interpretation: finch .* ROCK inhibition raises phagocytosis/)
  assert.match(entryText(insight), /mechanisms: actin remodeling/)
  assert.match(entryText(insight), /questions: does ABCA1 matter/)
  assert.match(entryText(insight), /followUp: RNA-seq/)

  const summary = service.summary()
  assert.equal(summary.total, 3, 'three stage entries must be stored')
  assert.equal(summary.counts.crow_review, 1)
  assert.equal(summary.counts.mechanism, 1)
  assert.equal(summary.counts.finch_insight, 1)
  assert.equal(summary.counts.falcon_eval, 0)

  // 去重：同 id 后写入覆盖前值，且只保留一条。
  service.add({ id: crowId, stage: 'crow_review', text: `crow ${tag} deduped review`, round: 0 })
  assert.equal(service.summary().total, 3, 'duplicate id must not grow the store')
  const crowEntries = service.list({ stage: 'crow_review' })
  assert.equal(crowEntries.length, 1, 'duplicate id must keep exactly one entry')
  assert.match(entryText(crowEntries[0]), /deduped review/)
  assert.ok(!entryText(crowEntries[0]).includes('literature review'), 'duplicate id must keep the last value')

  // 每次 assemble 都把当前状态渲染为真实 prompt 文本。
  const afterAdd = presentationText(await ctx.systemPrompt.assemble({}))
  assert.notEqual(afterAdd.all, empty.all, 'assembled prompt must change after stage context is added')

  const sections = afterAdd.sections.filter(section => section.text.includes(tag))
  assert.equal(sections.length, 1, 'exactly one registered section must render the stage memory')
  const section = sections[0]
  assert.equal(afterAdd.sections.filter(s => s.name === section.name).length, 1, 'section name must be unique')
  assert.match(section.name, new RegExp('^' + PREFIX), `section name must keep the ${PREFIX} prefix`)

  const posCrow = section.text.indexOf(`crow ${tag} deduped review`)
  const posMechanism = section.text.indexOf(`mechanism ${tag} assay choice`)
  const posFinch = section.text.indexOf(`finch ${tag} ROCK inhibition raises phagocytosis`)
  assert.ok(posCrow >= 0 && posMechanism >= 0 && posFinch >= 0, 'all three stages must be rendered')
  assert.ok(posCrow < posMechanism && posMechanism < posFinch,
    'rendered stages must follow crow_review -> mechanism -> finch_insight order')
  assert.equal(countOccurrences(section.text, `crow ${tag} deduped review`), 1, 'one entry must render once in the section')
  assert.equal(countOccurrences(section.text, `finch ${tag} ROCK inhibition raises phagocytosis`), 1, 'one insight must render once in the section')

  // 上下文表面（context）独立注册并携带 Finch 洞见。
  const contextHits = afterAdd.contexts.filter(context => context.text.includes(tag))
  assert.equal(contextHits.length, 1, 'exactly one registered context must render the stage memory')
  assert.match(contextHits[0].name, new RegExp('^' + PREFIX), `context name must keep the ${PREFIX} prefix`)
  assert.match(contextHits[0].text, /finch_insight/, 'context must expose the Finch stage')
  assert.ok(contextHits[0].text.includes(`finch ${tag} ROCK inhibition raises phagocytosis`), 'context must include the Finch insight text')

  // 反例/边界：未知阶段、空文本、空洞见载荷都被拒绝，坏输入不得进入 prompt。
  assert.throws(() => service.add({ stage: 'not_a_stage', text: 'x' }), RangeError)
  assert.throws(() => service.add({ stage: 'crow_review', text: '   ' }), TypeError)
  assert.throws(() => service.addInsight({}), TypeError)
  const afterRejects = presentationText(await ctx.systemPrompt.assemble({}))
  assert.ok(!afterRejects.all.includes('not_a_stage'), 'rejected stage must not be rendered')

  // 裁剪：超长单条文本按 4000 字符截断，随后 render 仍受 maxChars 约束。
  const longText = 'y'.repeat(5000)
  service.add({ id: 'long-' + tag, stage: 'experiment_data', text: longText })
  const longEntry = service.list({ stage: 'experiment_data' })[0]
  assert.equal(entryText(longEntry), 'y'.repeat(4000) + '…[truncated 1000 chars]',
    'long entry text must be clamped to 4000 characters with an explicit truncation marker')
  const rendered = service.render({ maxChars: 120 })
  assert.ok(rendered.length <= 120, 'render must respect maxChars')
  assert.ok(rendered.startsWith('[crow_review r0]'), 'render starts from the earliest stage in stage order')

  // 容量：per-stage 上限 64，保留排序后的最新 64 条。
  service.clear()
  for (let i = 0; i < 65; i += 1) {
    service.add({ id: `cap-${tag}-${i}`, stage: 'crow_review', text: `cap ${tag} ${i}`, round: 0 })
  }
  const capped = service.list({ stage: 'crow_review' })
  assert.equal(service.summary().total, 64, 'per-stage capacity must cap the store at 64')
  assert.equal(capped.length, 64, 'crow_review must keep exactly 64 entries')

  // 清理即从 prompt 中消失。
  service.clear()
  assert.equal(service.summary().total, 0)
  const cleared = presentationText(await ctx.systemPrompt.assemble({}))
  assert.ok(!cleared.all.includes(tag), 'cleared stage memory must disappear from the next assembled prompt')
  assert.ok(!cleared.all.includes('y'.repeat(4000)), 'cleared long entry must disappear from the next assembled prompt')
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof runTask, 'function', 'integration check requires the real runTask helper')
  const service = requireService(ctx, assert)
  service.clear()

  const tag = 'INT-' + globalThis.crypto.randomUUID()
  const firstPrompt = '为干性AMD列出下一轮候选方向。'
  const baseline = await runTask({
    prompt: firstPrompt,
    responses: ['先基于文献给出候选方向。'],
  })
  assert.ok(Array.isArray(baseline.requests) && baseline.requests.length >= 1, 'baseline turn must make a real model request')
  const baselineBody = requestBodyText(baseline.requests[0])
  assert.ok(baselineBody.length > 0, 'first request must carry model-visible text')
  assert.ok(!baselineBody.includes(tag), 'stage insight must not exist before it is recorded')
  assert.ok(baseline.events.some(event => event.type === 'turn/end'), 'baseline must finish a real Agent turn')

  // 在真实回合开始前通过真实服务写入 Finch 结构化洞见。
  let addedEntry
  const second = await runTask({
    prompt: '结合上一轮RNA-seq实验洞见，生成下一轮候选。',
    responses: ['已根据实验洞见生成下一轮候选。'],
    before: () => {
      addedEntry = service.addInsight({
        dataInterpretation: `${tag} ROCK inhibition upregulates ABCA1`,
        mechanisticInsights: ['actin filament remodeling'],
        questionsRaised: ['does ABCA1 mediate clearance'],
        followUpAssays: ['RNA-seq in RPE cells'],
      }, { round: 1 })
    },
    after: (agent, { requests, events }) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before/after must observe the real Agent handle')
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'after must observe the real model requests')
      assert.ok(events.some(event => event.type === 'turn/start') && events.some(event => event.type === 'turn/end'),
        'after must observe a complete real Agent turn')
    },
  })
  assert.ok(addedEntry && addedEntry.stage === 'finch_insight', 'the insight must be recorded through the real service')
  assert.equal(service.list({ stage: 'finch_insight' }).length, 1, 'exactly one Finch insight must be stored')

  const body = requestBodyText(second.requests[0])
  const injected = countOccurrences(body, tag)
  assert.ok(injected >= 1, 'recorded Finch insight must reach the next model request body')

  // 单请求内计数应与真实机制状态一致：section 与 context 是两个已声明表面，
  // 同一表面不得重复注入；状态里也只有一个洞见。
  const assembly = await ctx.systemPrompt.assemble({})
  const presentation = presentationText(assembly)
  const sectionCount = countOccurrences(presentation.sections.map(s => s.text).join('\n'), tag)
  const contextCount = countOccurrences(presentation.contexts.map(c => c.text).join('\n'), tag)
  assert.equal(sectionCount, 1, 'the Finch insight must render once in the registered section')
  assert.equal(contextCount, 1, 'the Finch insight must render once in the registered context')
  assert.equal(injected, sectionCount + contextCount,
    'the first request must project each declared prompt surface exactly once (no duplicate injection)')
  assert.equal(countOccurrences(service.snapshot().map(entryText).join('\n'), tag), 1,
    'the real store must hold exactly one copy of the insight')

  service.clear()
  const cleared = await ctx.systemPrompt.assemble({})
  assert.ok(!presentationText(cleared).all.includes(tag), 'cleared insight must leave the assembled prompt')
}