// LOCKED: false
// 独立 DSH 验收：CopilotJ 式跨会话经验知识库上下文机制（contextMemory）。
// 验证真实宿主中的经验记录（显式结构化字段）、可复现词项加权检索、workflow 序列化，
// 以及每次 assemble 按当前查询重新计算的动态 prompt 上下文注入。
// 不导入插件自测、不创建假 ctx、不调用外部模型。

const SERVICE = 'copilotj-kb-service'
const Q_NUCLEI = 'nuclei fluorescence count'
const Q_GEL = 'gel electrophoresis lane'

const A_TASK = 'Count nuclei and fluorescence per image'
const B_TASK = 'nuclei fluorescence image quality check'
const C_TASK = 'Measure gel electrophoresis lane intensity'
const W_NUCLEI = 'Nuclei counting pipeline'
const W_GEL = 'Gel lane profiling'

/** 只读取消息 content 中的文本块；不递归收集整个请求对象。 */
function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** 组装结果中实际产生的非空上下文文本。 */
function assembledText(assembly, assert) {
  assert.ok(assembly && Array.isArray(assembly.contexts), 'systemPrompt.assemble must return a contexts array')
  return assembly.contexts
    .filter((context) => context && typeof context.text === 'string' && context.text.length > 0)
    .map((context) => context.text)
    .join('\n')
}

function requireService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'real host ctx is required')
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'host must expose ctx.reflect.get')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', 'plugin must publish its knowledge service as ' + SERVICE)
  for (const method of ['recordExperience', 'recordWorkflow', 'setQuery', 'getQuery', 'searchExperiences', 'searchWorkflows', 'getExperience', 'listExperiences', 'listWorkflows']) {
    assert.equal(typeof service[method], 'function', 'knowledge service must expose ' + method)
  }
  return service
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory', 'Entry harness role must be contextMemory')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'a real Entry id must be provided')
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'host must expose systemPrompt.assemble')
  const kb = requireService(ctx, assert)

  // 1) 空库基线：真实宿主组装中不得出现尚未记录的经验正文。
  const baselineText = assembledText(await ctx.systemPrompt.assemble({}), assert)
  assert.ok(!baselineText.includes(A_TASK), 'baseline prompt must not contain an unrecorded experience')

  // 2) 经验记录保留显式结构化字段（任务、工具序列、参数、结果状态）。
  const experienceA = kb.recordExperience({
    task: A_TASK,
    steps: [],
    tags: [],
    outcome: 'success',
    createdAt: 100
  })
  const experienceB = kb.recordExperience({ task: B_TASK, steps: [], tags: [], outcome: 'success', createdAt: 101 })
  const experienceC = kb.recordExperience({
    task: C_TASK,
    steps: [{ tool: 'plot-profile' }],
    tags: ['electrophoresis'],
    outcome: 'failure',
    notes: 'lane detection failed',
    createdAt: 102
  })
  for (const [label, experience] of [['A', experienceA], ['B', experienceB], ['C', experienceC]]) {
    assert.ok(experience && typeof experience.id === 'string' && experience.id.length > 0, 'recordExperience must return an id for ' + label)
  }
  const storedC = kb.getExperience(experienceC.id)
  assert.ok(storedC, 'recorded experience must be retrievable by id')
  assert.equal(storedC.outcome, 'failure', 'explicit outcome status must be preserved')
  assert.equal(storedC.notes, 'lane detection failed', 'explicit notes must be preserved')
  assert.deepEqual(storedC.steps, [{ tool: 'plot-profile' }], 'explicit tool sequence must be preserved')
  assert.equal(kb.getExperience(experienceA.id).outcome, 'success', 'explicit success outcome must be preserved')

  // 3) workflow 序列化：保留名称、步骤与参数。
  const workflowNuclei = kb.recordWorkflow({
    name: W_NUCLEI,
    description: 'threshold then analyze particles',
    tags: ['segmentation'],
    steps: [{ tool: 'threshold', params: { level: 0.5 } }, { tool: 'analyze-particles' }]
  })
  const workflowGel = kb.recordWorkflow({
    name: W_GEL,
    description: 'plot profile then quantitate lanes',
    tags: ['electrophoresis'],
    steps: [{ tool: 'plot-profile' }, { tool: 'quantitate-lanes' }]
  })
  assert.ok(workflowNuclei && workflowNuclei.id, 'recordWorkflow must return an id')
  assert.ok(workflowGel && workflowGel.id, 'recordWorkflow must return an id')
  assert.deepEqual(
    kb.getWorkflow(workflowNuclei.id).steps,
    [{ tool: 'threshold', params: { level: 0.5 } }, { tool: 'analyze-particles' }],
    'workflow serialization must preserve tool steps and parameters'
  )

  // 4) 可复现词项加权检索：查询变化改变命中集合与排序，无关记录被排除。
  const nucleiHits = kb.searchExperiences(Q_NUCLEI)
  assert.deepEqual(nucleiHits.map((hit) => hit.id), [experienceA.id, experienceB.id], 'lexical retrieval must rank A above B and exclude C')
  assert.ok(nucleiHits[0].score > nucleiHits[1].score && nucleiHits[0].score <= 1 && nucleiHits[0].score > 0, 'overlap scores must be positive, bounded and ordered')
  assert.deepEqual(
    kb.searchExperiences(Q_NUCLEI).map((hit) => ({ id: hit.id, score: hit.score })),
    nucleiHits.map((hit) => ({ id: hit.id, score: hit.score })),
    'the same query must reproduce the same ranking and scores'
  )
  assert.deepEqual(kb.searchExperiences(Q_GEL).map((hit) => hit.id), [experienceC.id], 'gel query must retrieve only the gel experience')
  assert.deepEqual(kb.searchExperiences('', 5), [], 'empty query must retrieve nothing')

  const workflowHits = kb.searchWorkflows(Q_NUCLEI)
  assert.deepEqual(workflowHits.map((hit) => hit.id), [workflowNuclei.id], 'workflow retrieval must follow the current query')

  // 5) 动态 prompt 上下文注入：每次 assemble 按当前查询重新计算。
  kb.setQuery(Q_NUCLEI)
  const nucleiAssembly = await ctx.systemPrompt.assemble({})
  const nucleiText = assembledText(nucleiAssembly, assert)
  assert.ok(nucleiText.includes(A_TASK), 'assembled prompt must include the retrieved nuclei experience')
  assert.ok(nucleiText.includes(W_NUCLEI), 'assembled prompt must include the reusable workflow summary')
  assert.ok(nucleiText.includes('threshold') && nucleiText.includes('analyze-particles'), 'workflow summary must serialize its tool sequence')
  assert.ok(!nucleiText.includes(C_TASK), 'unrelated gel experience must not be injected for the nuclei query')
  assert.ok(nucleiText.indexOf(A_TASK) < nucleiText.indexOf(B_TASK), 'injected experiences must keep retrieval rank order')
  assert.ok(nucleiText.length < 4000, 'fixture context must stay within the declared prompt-context budget')
  const attributed = nucleiAssembly.contexts.find((context) => typeof context.text === 'string' && context.text.includes(A_TASK))
  assert.ok(attributed && typeof attributed.name === 'string' && attributed.name.length > 0, 'retrieved experience must be attributed to a named dynamic prompt context')
  assert.ok(!nucleiAssembly.sections.some((section) => typeof section.text === 'string' && section.text.includes(A_TASK)), 'retrieval must enter the dynamic context snapshot, not the static system section')

  kb.setQuery(Q_GEL)
  const gelText = assembledText(await ctx.systemPrompt.assemble({}), assert)
  assert.ok(gelText.includes(C_TASK), 'gel query must inject the gel experience after the query change')
  assert.ok(gelText.includes(W_GEL), 'gel query must inject the gel workflow summary')
  assert.ok(!gelText.includes(A_TASK) && !gelText.includes(B_TASK), 'nuclei experiences must not survive the query change')
  assert.ok(!gelText.includes(W_NUCLEI), 'nuclei workflow must not survive the query change')

  kb.setQuery('')
  const emptyText = assembledText(await ctx.systemPrompt.assemble({}), assert)
  assert.ok(!emptyText.includes(A_TASK) && !emptyText.includes(C_TASK) && !emptyText.includes(W_GEL), 'empty query must not inject retrieved experience or workflows')

  // 6) 同一查询重复组装必须确定；重复调用不得累积重复注入。
  kb.setQuery(Q_NUCLEI)
  const repeatFirst = assembledText(await ctx.systemPrompt.assemble({}), assert)
  const repeatSecond = assembledText(await ctx.systemPrompt.assemble({}), assert)
  assert.equal(repeatFirst, repeatSecond, 'repeated assembly for one query must be deterministic')
  assert.equal(repeatSecond.split(A_TASK).length - 1, 1, 'one assembled snapshot must contain the experience exactly once')

  // 7) 边界与失败识别：结构化输入校验、未知 id、零上限。
  assert.equal(kb.getExperience('does-not-exist'), null, 'unknown experience id must return null')
  assert.throws(() => kb.recordExperience({ task: '', outcome: 'success' }), TypeError, 'empty task must be rejected')
  assert.throws(() => kb.recordExperience({ task: 'x', outcome: 'maybe' }), TypeError, 'invalid outcome status must be rejected')
  assert.throws(
    () => kb.recordExperience({ task: 'x', outcome: 'success', steps: [{ tool: 't', params: { nested: { a: 1 } } }] }),
    TypeError,
    'non-primitive parameters must be rejected by structured extraction'
  )
  assert.throws(() => kb.recordWorkflow({ name: 'empty', steps: [] }), TypeError, 'workflow without steps must be rejected')
  assert.throws(() => kb.searchExperiences(Q_NUCLEI, -1), TypeError, 'negative retrieval limit must be rejected')
  assert.deepEqual(kb.searchExperiences(Q_NUCLEI, 0), [], 'zero limit must return no records')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory', 'Entry harness role must be contextMemory')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'a real Entry id must be provided')
  assert.equal(typeof runTask, 'function', 'host must provide runTask for a real Agent turn')
  const kb = requireService(ctx, assert)

  const nucleiTask = 'Count nuclei in fluorescence image'
  const gelTask = 'Measure gel electrophoresis lane intensity'
  const prompt = '根据已有经验说明这批凝胶电泳图像的处理步骤。'
  const ids = {}
  let beforeText = ''

  const result = await runTask({
    prompt,
    responses: ['先绘制泳道剖面，再定量各泳道强度。'],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before must receive the real Agent handle')
      // 真实服务写入：两条经验 + 两个可复用 workflow。
      ids.nuclei = kb.recordExperience({
        task: nucleiTask,
        steps: [{ tool: 'threshold', params: { level: 0.5 } }],
        tags: ['segmentation'],
        outcome: 'success'
      }).id
      ids.gel = kb.recordExperience({
        task: gelTask,
        steps: [{ tool: 'plot-profile' }],
        tags: ['electrophoresis'],
        outcome: 'failure'
      }).id
      ids.nucleiWorkflow = kb.recordWorkflow({
        name: W_NUCLEI,
        description: 'threshold then analyze particles',
        tags: ['segmentation'],
        steps: [{ tool: 'threshold', params: { level: 0.5 } }, { tool: 'analyze-particles' }]
      }).id
      ids.gelWorkflow = kb.recordWorkflow({
        name: W_GEL,
        description: 'plot profile then quantitate lanes',
        tags: ['electrophoresis'],
        steps: [{ tool: 'plot-profile' }, { tool: 'quantitate-lanes' }]
      }).id

      // 先按细胞核查询组装，再把当前查询切换为凝胶：回合开始时的上下文必须反映最新查询，
      // 证明 assemble 每次按当前查询重新计算，而不是缓存/静态提示。
      kb.setQuery(Q_NUCLEI)
      beforeText = assembledText(await ctx.systemPrompt.assemble({}), assert)
      assert.ok(beforeText.includes(nucleiTask), 'nuclei query assembly must carry the nuclei experience')
      assert.ok(beforeText.includes(W_NUCLEI), 'nuclei query assembly must carry the nuclei workflow')
      assert.ok(!beforeText.includes(gelTask), 'nuclei query assembly must exclude the gel experience')
      kb.setQuery(Q_GEL)
    },
    after: async (agent, { requests, events }) => {
      assert.ok(agent && typeof agent.id === 'string', 'after must receive the real Agent handle')
      assert.ok(Array.isArray(requests) && requests.length > 0, 'the real Agent turn must make model requests')
      const lastRequest = requests[requests.length - 1]
      const lastText = lastRequest.messages.map((message) => textOfContent(message && message.content)).join('\n')
      assert.ok(lastText.includes(gelTask), 'the model-visible request must include the gel experience selected by the current query')
      assert.ok(lastText.includes(W_GEL) && lastText.includes('quantitate-lanes'), 'the model-visible request must include the serialized gel workflow')
      assert.ok(!lastText.includes(nucleiTask), 'the request must not include the experience excluded by the current query')
      assert.ok(!lastText.includes(W_NUCLEI), 'the request must not include the workflow excluded by the current query')
      assert.equal(lastText.split(gelTask).length - 1, 1, 'one request body must contain the injected experience exactly once')

      // 宿主物化：真实用户输入与 runtime-context 快照按 source.kind 区分，且内容可核对。
      const userMessages = events.filter((event) => event.type === 'user/message' && event.data && event.data.source)
      const realInputs = userMessages.filter((event) => event.data.source.kind === 'user')
      const runtimeContexts = userMessages.filter((event) => event.data.source.kind === 'runtime-context')
      assert.equal(realInputs.length, 1, 'the turn must record exactly one real user input')
      assert.ok(textOfContent(realInputs[0].data.content).includes('凝胶电泳图像'), 'the real user input must keep the submitted prompt text')
      assert.ok(runtimeContexts.length >= 1, 'the host must materialize the knowledge bank as a runtime-context user message')
      const runtimeText = runtimeContexts.map((event) => textOfContent(event.data.content)).join('\n')
      assert.ok(runtimeText.includes(gelTask), 'the durable runtime-context snapshot must carry the retrieved gel experience')
      assert.ok(runtimeText.includes(W_GEL), 'the durable runtime-context snapshot must carry the serialized gel workflow')
      assert.ok(!runtimeText.includes(nucleiTask), 'the runtime-context snapshot must not retain the previous query experience')
      assert.ok(!runtimeText.includes('凝胶电泳图像'), 'runtime-context materialization must stay separate from the real user input')

      // 回合后真实服务状态可核对，且同一查询的组装仍注入该经验。
      assert.deepEqual(kb.listExperiences().map((entry) => entry.id).sort(), [ids.gel, ids.nuclei].sort(), 'the recorded experiences must persist through the real turn')
      assert.deepEqual(kb.listWorkflows().map((workflow) => workflow.id).sort(), [ids.gelWorkflow, ids.nucleiWorkflow].sort(), 'the recorded workflows must persist through the real turn')
      assert.equal(kb.getQuery(), Q_GEL, 'the query set before the turn must remain current')
      assert.equal(kb.searchExperiences(Q_GEL)[0].id, ids.gel, 'retrieval after the turn must still rank the gel experience first')
      const afterTurnText = assembledText(await ctx.systemPrompt.assemble({}), assert)
      assert.ok(afterTurnText.includes(gelTask) && !afterTurnText.includes(nucleiTask), 'assembly after the turn must stay driven by the current query')
    }
  })

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return real requests and events')
  assert.ok(result.events.some((event) => event.type === 'turn/end'), 'the integration task must complete a real Agent turn')
}