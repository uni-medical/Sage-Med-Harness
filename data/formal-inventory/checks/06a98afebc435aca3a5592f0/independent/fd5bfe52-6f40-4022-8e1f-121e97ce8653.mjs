// LOCKED: false
/**
 * 独立验收：Medea 派生的上下文验证 + 分层记忆（role: contextMemory）。
 * 只使用当前 Profile 中已安装插件向真实 DSH 宿主注册的服务与 systemPrompt，不导入插件源码、不构造 fake ctx。
 *
 * 机制覆盖：
 * 1. 上下文验证器：真实工具知识库驱动的允许值通过、非法值拒绝、替代候选建议、计划级聚合、未知工具拒绝；
 * 2. 分层记忆：有界 FIFO 短期轨迹、带模块标签的长期观察、按键/词元检索排序、非法输入拒绝；
 * 3. 系统提示接入：section/context 在真实 assemble 中出现，且记忆与最近一次验证结果在更新后立即反映；
 * 4. 集成：在真实 Agent 回合中，插件注入的轨迹记忆与验证结果进入模型实际可见请求，且不重复注入。
 */

const SERVICE_NAME = 'medeaContextMemoryService'
const SECTION_NAME = 'medeaContextMemory.contextVerification'
const CONTEXT_NAME = 'medeaContextMemory.shortTermTrajectory'

// 论文 Methods 1.1 的全局工具空间名称（用于探测已安装实例的知识库是否可达）。
const PAPER_TOOL_NAMES = [
  'retrieve_disease_targets',
  'load_pinnacle_ppi',
  'load_transcriptformer_embeddings',
  'retrieve_humanbase_ppi',
  'humanbase_coexpression',
  'humanbase_protein_interaction',
  'humanbase_transcription_factor',
  'humanbase_microrna',
  'humanbase_perturbation',
  'enrichr_gene_enrichment',
  'wikipathways_copathway',
  'reactome_copathway',
  'hallmark_copathway',
  'go_molecular_function',
  'go_biological_process',
  'retrieve_depmap_correlations',
  'generate_compass_predictions',
  'search_scientific_literature',
  'hpa_biological_processes',
  'hpa_comparative_expression',
]

// 若实现允许通过服务注册知识库，用这个最小探针确认；同时覆盖“无 checker 的弱校验”分支。
const PROBE_SPACE = {
  probe_context_tool: { contextKeys: { cell_type: ['hepatocyte', 'macrophage'] } },
  probe_name_only: {},
}

// 非法值仍与常见上下文值共享一个词元，以便机制用词元重叠产生替代候选。
const BAD_VALUES = [
  ['cell_type', 'unsupported cell type'],
  ['cell_type', 'unsupported hepatocyte'],
  ['tissue', 'unsupported tissue'],
  ['tissue', 'unsupported liver'],
  ['disease', 'unsupported disease'],
  ['disease', 'unsupported hepatoblastoma'],
]

/** 只读取模型请求 messages[].content 中的文本块，不递归收集整个对象。 */
function requestVisibleText(request) {
  const parts = []
  for (const message of request && Array.isArray(request.messages) ? request.messages : []) {
    const content = message && message.content
    if (typeof content === 'string') parts.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1) { count += 1; index = haystack.indexOf(needle, index + needle.length) }
  return count
}

function getService(ctx, assert) {
  assert.equal(typeof ctx.reflect?.get, 'function', 'real DSH reflection is required')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'installed plugin must provide service ' + SERVICE_NAME)
  for (const method of ['validatePlan', 'validatePlanStep', 'record', 'commit', 'retrieve', 'snapshot']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be a real service method`)
  }
  return service
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory')
  const service = getService(ctx, assert)

  // ---------- 1. 分层记忆：有界短期轨迹 ----------
  const stamp = globalThis.crypto.randomUUID()
  const firstMarker = `trajectory-${stamp}`
  const first = service.record('planning', 'observe', `cell type hepatocyte selected ${firstMarker}`)
  assert.ok(first && typeof first === 'object', 'record must return the appended trajectory entry')
  assert.equal(first.module, 'planning')
  assert.equal(first.phase, 'observe')

  const initial = service.snapshot()
  assert.ok(Array.isArray(initial.shortTerm) && Array.isArray(initial.longTerm), 'snapshot must expose both memory tiers')
  assert.ok(initial.shortTerm.some((entry) => String(entry.content).includes(firstMarker)), 'short-term memory must retain the recorded step')

  const CAPACITY_PROBES = 24
  for (let index = 0; index < CAPACITY_PROBES; index++) {
    service.record('analysis', 'reflect', `fifo probe ${index} ${firstMarker}`)
  }
  const bounded = service.snapshot().shortTerm
  assert.ok(bounded.length < CAPACITY_PROBES + 1, `short-term memory must be bounded, observed ${bounded.length} entries`)
  assert.ok(bounded.length > 0, 'short-term memory must keep recent entries')
  assert.ok(
    String(bounded[bounded.length - 1].content).includes(`fifo probe ${CAPACITY_PROBES - 1}`),
    'FIFO eviction must retain the newest entry',
  )
  assert.ok(
    !bounded.some((entry) => String(entry.content).includes('cell type hepatocyte selected ' + firstMarker)),
    'FIFO eviction must drop the oldest entries',
  )
  for (let index = 1; index < bounded.length; index++) {
    assert.ok(Number(bounded[index - 1].seq) < Number(bounded[index].seq), 'trajectory order must stay chronological')
  }

  // ---------- 2. 分层记忆：长期观察检索排序 ----------
  const hepatoblastomaObservation = `hepatoblastoma cell type embedding ${stamp}`
  const arthritisObservation = `rheumatoid arthritis synovium ${stamp}`
  service.commit('analysis', hepatoblastomaObservation)
  service.commit('analysis', arthritisObservation)
  const hits = service.retrieve(`hepatoblastoma embedding ${stamp}`, 2)
  assert.ok(Array.isArray(hits) && hits.length === 2, 'long-term retrieval must return the overlapping top-k entries')
  assert.equal(hits[0].module, 'analysis', 'retrieved observation must keep its module label')
  assert.ok(String(hits[0].observation).includes('hepatoblastoma'), 'retrieval must rank by token overlap first')
  assert.ok(String(hits[1].observation).includes('rheumatoid'), 'lower-overlap entry must come second')
  const absentQuery = `absent-${globalThis.crypto.randomUUID()}`
  assert.deepEqual(service.retrieve(absentQuery, 2), [], 'no token overlap must return an empty result')

  // 非法输入必须显式失败，而不是静默写入。
  assert.throws(() => service.record('', 'observe', 'x'), 'record must reject an empty module label')
  assert.throws(() => service.record('analysis', '', 'x'), 'record must reject an empty phase')
  assert.throws(() => service.commit(undefined, 'x'), 'commit must reject a missing module label')

  // ---------- 3. 上下文验证：真实拒绝路径 + 最近结果进入真实 assemble ----------
  const failingPlan = service.validatePlan([
    { tool: 'load_pinnacle_ppi', params: { cell_type: 'unsupported cell type' } },
    { tool: 'definitely_not_in_global_tool_space', params: {} },
  ])
  assert.equal(failingPlan.ok, false, 'a plan with an unknown tool must fail validation')
  assert.equal(failingPlan.total, 2, 'validatePlan must report every step')
  assert.equal(failingPlan.failedCount, 2, 'both invalid steps must be counted')
  assert.ok(
    failingPlan.results.some((result) => result.reason === 'unknown-tool'),
    'unknown tools must be reported as unknown-tool',
  )

  const assembled = await ctx.systemPrompt.assemble({})
  const section = (assembled.sections || []).find((item) => item.name === SECTION_NAME)
  assert.ok(section, 'real assembled prompt must contain ' + SECTION_NAME)
  assert.equal(typeof section.text, 'string')
  assert.match(section.text, /Context verification/i, 'verification section must carry the verification instruction')
  assert.ok(section.text.includes('load_pinnacle_ppi'), 'verification section must render the latest plan tools')
  assert.ok(section.text.includes('definitely_not_in_global_tool_space'), 'verification section must render the unknown tool')
  assert.equal(
    (assembled.sections || []).filter((item) => item.name === SECTION_NAME).length,
    1,
    'the verification section must be registered exactly once',
  )

  const trajectory = (assembled.contexts || []).find((item) => item.name === CONTEXT_NAME)
  assert.ok(trajectory, 'real assembled prompt must contain ' + CONTEXT_NAME)
  assert.equal(typeof trajectory.text, 'string')
  assert.ok(
    trajectory.text.includes(`fifo probe ${CAPACITY_PROBES - 1}`),
    'trajectory context must render the current short-term memory',
  )

  const secondMarker = `late-${stamp}`
  service.record('planning', 'reflect', `late observation ${secondMarker}`)
  const reassembled = await ctx.systemPrompt.assemble({})
  const updatedTrajectory = (reassembled.contexts || []).find((item) => item.name === CONTEXT_NAME)
  assert.ok(updatedTrajectory && updatedTrajectory.text.includes(secondMarker), 'memory updates must appear in the very next assembly')
  assert.ok(
    !updatedTrajectory.text.includes(`cell type hepatocyte selected ${firstMarker}`),
    'evicted entries must disappear from the next assembly',
  )

  // ---------- 4. 上下文验证：允许值、替代候选、计划级聚合 ----------
  // 若实现提供注册入口，先用真实服务装载一个最小知识库；否则依赖已安装实例默认知识库。
  for (const register of ['registerToolSpace', 'setToolSpace', 'configureToolSpace', 'loadToolSpace']) {
    if (typeof service[register] !== 'function') continue
    try { await service[register](PROBE_SPACE) } catch { /* 由下面的行为探测判定是否真的可达 */ }
  }

  const candidates = ['probe_context_tool', ...PAPER_TOOL_NAMES]
  let usable
  let nameOnlyTool
  for (const tool of candidates) {
    for (const [param, badValue] of BAD_VALUES) {
      let result
      try { result = service.validatePlanStep({ tool, params: { [param]: badValue } }) } catch { continue }
      if (!result || result.reason === 'unknown-tool') continue
      const suggested = result.suggestions && result.suggestions[param]
      if (result.ok === false && Array.isArray(suggested) && suggested.length > 0) {
        usable = { tool, param, allowed: suggested[0], badValue, result }
        break
      }
    }
    if (usable) break
    const nameOnly = service.validatePlanStep({ tool, params: { cell_type: 'anything' } })
    if (nameOnly && nameOnly.ok === true && nameOnly.weakCheck === true) nameOnlyTool = tool
  }

  assert.ok(
    usable,
    'installed context validator exposes no reachable tool knowledge base: every probed step is rejected as unknown-tool, '
      + 'so allowed values cannot be accepted and no tool-supported alternatives can be suggested. The real profile must make the '
      + 'knowledge base configurable (plugin config or a service registration entry); the declared context-verification mechanism is otherwise inert.',
  )

  const allowedStep = { tool: usable.tool, params: { [usable.param]: usable.allowed } }
  const accepted = service.validatePlanStep(allowedStep)
  assert.equal(accepted.ok, true, 'a tool-supported context value must pass validation')
  assert.equal(accepted.reason, 'ok')
  assert.equal(accepted.weakCheck, false, 'a tool with a context checker must not be reported as a weak check')
  assert.ok(accepted.checkedParams >= 1, 'the context parameter must actually be checked')
  assert.deepEqual(accepted.issues, [])
  assert.deepEqual(service.validatePlanStep(allowedStep), accepted, 'validation must be deterministic')

  // 非法值：拒绝 + 可回写计划的替代候选。
  const mismatch = service.validatePlanStep({ tool: usable.tool, params: { [usable.param]: usable.badValue } })
  assert.equal(mismatch.ok, false, 'an unsupported context value must be rejected')
  assert.equal(mismatch.reason, 'context-mismatch')
  assert.ok(
    mismatch.issues.some((issue) => issue.includes(usable.param) && issue.includes(usable.tool)),
    'the issue must name both the parameter and the tool',
  )
  const suggestions = mismatch.suggestions && mismatch.suggestions[usable.param]
  assert.ok(Array.isArray(suggestions) && suggestions.length > 0, 'a mismatch must suggest tool-supported alternatives')
  assert.ok(suggestions.length <= 3, 'suggestions must stay a bounded shortlist')
  assert.ok(suggestions.includes(usable.allowed), 'the accepted value must be among the suggested alternatives')
  assert.equal(
    service.validatePlanStep({ tool: usable.tool, params: { [usable.param]: suggestions[0] } }).ok,
    true,
    'the top suggestion must itself be a supported value',
  )

  const mixedPlan = service.validatePlan([
    allowedStep,
    { tool: usable.tool, params: { [usable.param]: usable.badValue } },
  ])
  assert.equal(mixedPlan.total, 2, 'plan validation must count every step')
  assert.equal(mixedPlan.failedCount, 1, 'plan validation must count only failing steps')
  assert.equal(mixedPlan.ok, false, 'one failing step must fail the plan')

  const revisionAssembly = await ctx.systemPrompt.assemble({})
  const revisionSection = (revisionAssembly.sections || []).find((item) => item.name === SECTION_NAME)
  assert.ok(revisionSection, 'verification section must survive plan-level validation')
  assert.ok(
    revisionSection.text.includes(`suggested ${usable.param}`),
    'the latest validation result must expose revision suggestions to the model',
  )
  assert.ok(
    revisionSection.text.includes(usable.allowed),
    'the revision suggestion must name a tool-supported alternative',
  )

  if (nameOnlyTool) {
    const weak = service.validatePlanStep({ tool: nameOnlyTool, params: { cell_type: 'anything' } })
    assert.equal(weak.ok, true, 'a name-only tool passes name-level validation')
    assert.equal(weak.weakCheck, true, 'a tool without a context checker must be marked as a weak check')
    assert.equal(weak.checkedParams, 0, 'a weak check cannot claim to have checked context parameters')
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory')
  const service = getService(ctx, assert)

  // 组件在真实 Profile 中的静态接入事实：两个 prompt 贡献都必须存在。
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok((assembled.sections || []).some((item) => item.name === SECTION_NAME), 'verification section must be registered in the real profile')
  assert.ok((assembled.contexts || []).some((item) => item.name === CONTEXT_NAME), 'trajectory context must be registered in the real profile')

  const stamp = globalThis.crypto.randomUUID()
  const marker = `integration-${stamp}`
  let recordedObservation

  await runTask({
    prompt: '结合最近一次上下文校验结果与轨迹记忆，说明计划中使用的替代细胞类型，并保持疾病上下文一致。',
    responses: ['已按上下文校验结果与轨迹记忆记录替代细胞类型。'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before() must receive the real Agent handle')
      // 真实服务调用：写入短期轨迹并产生一条可回写计划的校验结果。
      service.record('planning', 'observe', `hepatocyte selected after context mismatch ${marker}`)
      recordedObservation = service.commit('analysis', `hepatoblastoma embedding retrieved ${marker}`)
      const validation = service.validatePlan([
        { tool: 'load_pinnacle_ppi', params: { cell_type: 'unsupported cell type' } },
      ])
      assert.equal(validation.ok, false, 'the plan step with an unsupported cell type must fail validation')
      assert.ok(service.snapshot().shortTerm.some((entry) => String(entry.content).includes(marker)), 'the service must hold the trajectory recorded for this turn')
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length > 0, 'the real Agent turn must make a model request')
      assert.ok(Array.isArray(events) && events.some((event) => event.type === 'turn/start'), 'the real Agent turn must be observable')

      const firstRequestText = requestVisibleText(requests[0])
      assert.ok(firstRequestText.includes('结合最近一次上下文校验结果'), 'the model request must contain the real user prompt')
      assert.equal(
        countOccurrences(firstRequestText, marker),
        1,
        'trajectory memory must be injected exactly once into the model-visible prompt body',
      )
      assert.match(firstRequestText, /Short-term trajectory memory/i, 'the model must see the trajectory context contribution')
      assert.match(firstRequestText, /Context verification/i, 'the model must see the context-verification section')
      assert.ok(firstRequestText.includes('load_pinnacle_ppi'), 'the latest validation result must reach the model-visible prompt')
      assert.ok(!requestVisibleText({ messages: [{ content: [{ type: 'text', text: '结合最近一次上下文校验结果与轨迹记忆，说明计划中使用的替代细胞类型，并保持疾病上下文一致。' }] }] }).includes(marker), 'the marker must not come from the task prompt itself')

      const state = service.snapshot()
      assert.ok(state.shortTerm.some((entry) => String(entry.content).includes(marker)), 'the component state must still hold the turn trajectory after execution')
      assert.ok(state.longTerm.some((entry) => entry.seq === recordedObservation.seq), 'the committed observation must remain in long-term memory')
      const recalled = service.retrieve(`hepatoblastoma embedding ${stamp}`, 1)
      assert.ok(Array.isArray(recalled) && recalled.length === 1, 'long-term retrieval must find the observation committed for this turn')
      assert.equal(recalled[0].seq, recordedObservation.seq, 'the retrieved observation must be the one committed for this turn')
    },
  })
}