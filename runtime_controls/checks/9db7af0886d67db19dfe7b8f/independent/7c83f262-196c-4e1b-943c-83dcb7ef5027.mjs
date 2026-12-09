// LOCKED: false
/**
 * 独立验收：只使用当前 Profile 中已安装的真实服务与真实 Agent 回合，不导入插件源码或自测。
 * 论文依据（Ferber et al., Nat Cancer 2025）：两阶段肿瘤学 Agent。阶段一由模型生成行动计划、
 * 按 JSON 工具规格校验参数、并行/串行（上游输出注入下游）调用工具并受单次 10 次调用预算约束；
 * 阶段二把问题分解为子查询、检索指南、整体去重、以 "Source [x]" 编号拼装上下文并生成带引用的
 * 结构化回答。该 Entry 声明为“扩展原生 Agent 的编排服务 + 提示策略段”，不替换 ReAct 循环，
 * 因此集成验收检查服务输出确实驱动真实任务中的工具调用与模型可见上下文，并保留原生 bash。
 */

const SERVICE_NAME = 'oncologyTwoStageOrchestrator'
const POLICY_SECTION_NAME = 'oncologyTwoStage-policy'

const PATIENT =
  'Patient X: liver metastasis measured at area 133 on 09/2023 MRI and area 518 on 02/2024 MRI; ' +
  'biopsy reports MSI-H, BRAF V600E and CD74-ROS1 fusion.'
const QUESTION = 'Did the metastasis grow? What targeted treatment options exist? Did the metastasis grow?'

// 插件声明的工具 JSON 规格形状（服务入参契约，不是宿主工具 schema）。
const SPECS = [
  {
    name: 'segment_lesion',
    description: 'segment a reference lesion and return its area',
    parameters: { required: ['image', 'bbox'], properties: { image: {}, bbox: {} } },
  },
  {
    name: 'calculator',
    description: 'elementary arithmetic used to compare measurements',
    parameters: { required: ['expression'], properties: { expression: {} } },
  },
  {
    name: 'check_mutations',
    description: 'predict MSI, KRAS and BRAF status from histology',
    parameters: { required: ['targets'], properties: { targets: {} } },
  },
]

function orchestrator(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service, 'orchestrator service must be registered through ctx.provide as ' + SERVICE_NAME)
  for (const method of ['startRun', 'submitCalls', 'recordResult', 'prepareRetrieval', 'finalize', 'getRun']) {
    assert.equal(typeof service[method], 'function', 'orchestrator must expose ' + method)
  }
  return service
}

/** 只读取所选请求 messages[].content 的文本块；不递归收集整段对象字符串。 */
function messageText(messages) {
  const parts = []
  for (const message of messages || []) {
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

/** 读取真实 tool/result 的 message.content 文本。 */
function contentText(message) {
  return messageText([message])
}

/**
 * 当前真实 DSH 的 ToolDefinition.parameters 是 defineTool 编译后的 JSON Schema 对象：
 * { type: 'object', properties: {...}, required: ['description', 'command', ...] }。
 * 旧检查把 parameters 当成“每字段带 required:true 的属性表”，因此提取不到 required；
 * 这里按真实宿主字段提取，并让插件规格使用同样的 required/properties 形状。
 */
function specFromDefinition(definition) {
  const parameters = definition.parameters && typeof definition.parameters === 'object' ? definition.parameters : {}
  const properties = parameters.properties && typeof parameters.properties === 'object' ? parameters.properties : {}
  const required = Array.isArray(parameters.required) ? parameters.required.filter((key) => typeof key === 'string') : []
  return {
    name: definition.name,
    description: typeof definition.description === 'string' ? definition.description : '',
    parameters: { required, properties: { ...properties } },
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration')
  const service = orchestrator(ctx, assert)

  // 声明为扩展：真实系统提示中出现策略段，且不替换原生 Agent 循环。
  const assembled = await ctx.systemPrompt.assemble({})
  const policy = assembled.sections.find((section) => section.name === POLICY_SECTION_NAME)
  assert.ok(policy, 'orchestration policy must be contributed to the real system prompt')
  assert.match(policy.text, /first build an action plan/)
  assert.match(policy.text, /parallel or as sequential chains/)
  assert.match(policy.text, /Never exceed the configured tool-call budget/)

  // 阶段一：确定性行动计划，默认单次工具预算为 10 次。
  const run1 = service.startRun({ patientContext: PATIENT, question: QUESTION, toolSpecs: SPECS })
  assert.ok(run1.runId, 'startRun must return a run id')
  assert.equal(run1.plan.stage, 'plan')
  assert.equal(run1.plan.maxToolCalls, 10, 'default tool-call budget must be 10')
  assert.deepEqual(
    run1.plan.steps.map((step) => step.kind),
    ['context', 'tool-selection', 'tool-loop', 'rag', 'generate'],
    'plan must follow the two-stage action-plan sequence',
  )
  assert.deepEqual([...run1.toolNames].sort(), ['calculator', 'check_mutations', 'segment_lesion'])
  assert.match(policy.text, new RegExp(String(run1.plan.maxToolCalls) + ' calls per invocation'), 'policy must expose the same budget the plan enforces')
  const repeated = service.startRun({ patientContext: PATIENT, question: QUESTION, toolSpecs: SPECS })
  assert.deepEqual(repeated.plan.steps, run1.plan.steps, 'same input must produce the same action plan')

  // 阶段一：JSON 规格校验 + 预算上限；跳过与无效原因必须留在 run 记录。
  const overflow = []
  for (let index = 0; index < 11; index += 1) overflow.push({ tool: 'check_mutations', args: { targets: ['MSI'] } })
  overflow.push({ tool: 'calculator', args: {} })
  const capped = service.submitCalls(run1.runId, overflow)
  assert.equal(capped.parallel.length + capped.sequential.length, 10, 'only the configured budget may be scheduled')
  assert.equal(capped.rejected.length, 1, 'over-budget call must be rejected')
  assert.match(capped.rejected[0].reason, /maxToolCalls/)
  assert.equal(capped.invalid.length, 1, 'call missing a required argument must be rejected')
  assert.match(capped.invalid[0].reason, /missing required arg: expression/)
  const cappedState = service.getRun(run1.runId)
  assert.equal(cappedState.callCount, 10)
  assert.ok(cappedState.skipped.some((entry) => /maxToolCalls/.test(entry.reason)), 'skip reason must persist in run state')
  assert.ok(cappedState.invalid.some((entry) => /missing required arg: expression/.test(entry.reason)), 'invalid reason must persist')

  // 阶段一：并行批次、串行链式、上游输出注入与缺失依赖拒绝。
  const run2 = service.startRun({ patientContext: PATIENT, question: QUESTION, toolSpecs: SPECS })
  const parallel = service.submitCalls(run2.runId, [
    { tool: 'segment_lesion', args: { image: 'Feb2024.png', bbox: [455, 270, 505, 320] } },
    { tool: 'check_mutations', args: { targets: ['MSI', 'KRAS', 'BRAF'] } },
  ])
  assert.equal(parallel.parallel.length, 2, 'independent calls must form a parallel batch')
  assert.equal(parallel.sequential.length, 0, 'independent calls must not be forced into a chain')

  service.recordResult(run2.runId, 'segment_lesion', { summary: 'area 518 square units', area: 518 })
  service.recordResult(run2.runId, 'check_mutations', { summary: 'MSS, BRAF mutant, KRAS wild type' })
  const chained = service.submitCalls(run2.runId, [
    { tool: 'calculator', args: { expression: 'area_ratio' }, dependsOn: ['segment_lesion'] },
  ])
  assert.equal(chained.parallel.length, 0)
  assert.equal(chained.sequential.length, 1, 'call depending on a prior result must be a sequential chain step')
  assert.equal(chained.sequential[0].args.upstream.segment_lesion.area, 518, 'upstream result must be injected as structured data')
  assert.match(JSON.stringify(chained.sequential[0]), /518/, 'upstream tool output must reach downstream arguments')

  const missingDependency = service.submitCalls(run2.runId, [
    { tool: 'calculator', args: { expression: 'ratio' }, dependsOn: ['missing_tool'] },
  ])
  assert.equal(missingDependency.sequential.length, 0)
  assert.equal(missingDependency.invalid.length, 1, 'missing dependency must not be scheduled')
  assert.match(missingDependency.invalid[0].reason, /missing dependency/)

  const invalidCall = service.submitCalls(run2.runId, [{ tool: 'calculator', args: {} }])
  assert.equal(invalidCall.invalid.length, 1)
  const run2State = service.getRun(run2.runId)
  assert.ok(run2State.invalid.some((entry) => /missing required arg: expression/.test(entry.reason)), 'invalid arg reason must persist')
  assert.ok(run2State.invalid.some((entry) => /missing dependency/.test(entry.reason)), 'missing dependency reason must persist')
  assert.equal(service.recordResult(run2.runId, 'calculator', { summary: 'failed ratio' }, { status: 'failed', reason: 'arithmetic service unavailable' }).status, 'failed')
  assert.ok(service.getRun(run2.runId).failed.some((entry) => /arithmetic service unavailable/.test(entry.reason)), 'tool failure reason must persist')

  // 阶段二：检索前子查询分解、去重与上限。
  for (let index = 1; index <= 15; index += 1) {
    service.recordResult(run2.runId, 'auxiliary_' + index, { summary: 'auxiliary finding ' + index })
  }
  const retrieval = service.prepareRetrieval(run2.runId)
  assert.equal(retrieval.topK, 40, 'retrieval must expose the configured top-k')
  assert.equal(retrieval.keep, 10, 'retrieval must expose the configured keep count')
  assert.equal(retrieval.subqueries.length, 12, 'subqueries must be capped at the configured maximum of 12')
  assert.equal(new Set(retrieval.subqueries.map((query) => query.toLowerCase())).size, retrieval.subqueries.length, 'subqueries must be deduplicated case-insensitively')
  assert.ok(retrieval.subqueries.some((query) => query.includes('Did the metastasis grow')), 'question parts must become subqueries')
  assert.ok(retrieval.subqueries.some((query) => query.includes('segment_lesion: area 518 square units')), 'tool results must contribute subqueries')

  // 阶段二：检索结果去重、Source 编号拼装与保留上限。
  const finalized = service.finalize(run2.runId, [
    { source: 'ASCO', text: 'FOLFOX is recommended after progression' },
    { source: 'ESMO', text: 'FOLFOX is recommended after progression' },
    { source: 'ESMO', text: 'Pembrolizumab is indicated for MSI-H tumors' },
    { source: 'malformed', text: '   ' },
  ])
  assert.equal(finalized.passageCount, 2, 'identical passages must be deduplicated regardless of source label')
  assert.ok(finalized.context.includes('Source [1] (ASCO): FOLFOX is recommended after progression'))
  assert.ok(finalized.context.includes('Source [2] (ESMO): Pembrolizumab is indicated for MSI-H tumors'))
  assert.equal((finalized.context.match(/FOLFOX is recommended after progression/g) || []).length, 1, 'deduplicated passage must be numbered only once')
  assert.ok(!finalized.context.includes('Source [3]'), 'numbering must follow the deduplicated order')

  const unique = Array.from({ length: 12 }, (_, index) => ({ source: 'src' + index, text: 'passage ' + index }))
  const cappedPassages = service.finalize(run2.runId, unique)
  assert.equal(cappedPassages.passageCount, 10, 'retrieved passages must be capped at keep=10')

  // 阶段二：结构化回答骨架由真实工具结果与保留来源数决定。
  const skeleton = cappedPassages.skeleton
  assert.equal(skeleton.citationRequired, true)
  assert.equal(skeleton.maxSentencesPerCitation, 2)
  assert.equal(skeleton.toolCount, 18, 'skeleton must count every recorded tool result')
  assert.equal(skeleton.sourceCount, 10, 'skeleton must count retained sources')
  const headings = skeleton.sections.map((section) => section.heading)
  for (const heading of ['Current disease state', 'Molecular profile', 'Treatment options', 'Missing information']) {
    assert.ok(headings.includes(heading), 'answer skeleton must contain section: ' + heading)
  }
  assert.equal(skeleton.sections.find((section) => section.heading === 'Molecular profile').evidence, 'tool results')
  assert.equal(skeleton.sections.find((section) => section.heading === 'Treatment options').evidence, 'retrieved guidelines')
  assert.equal(service.getRun(run2.runId).status, 'ready-to-generate')

  // 输入变化必须改变输出，不能复用上一次 finalize 的陈旧结果。
  const refinalized = service.finalize(run2.runId, [{ source: 'ASCO', text: 'single fresh passage' }])
  assert.equal(refinalized.passageCount, 1, 'different passages must change the assembled context')
  assert.ok(refinalized.context.includes('Source [1] (ASCO): single fresh passage'))
  assert.ok(!refinalized.context.includes('Source [2]'), 'stale numbering must not survive a new finalize call')

  // 边界：未知 run 与空输入必须拒绝。
  assert.throws(() => service.submitCalls('not-a-run', []), /unknown run/)
  assert.throws(() => service.startRun({ patientContext: '', question: 'q', toolSpecs: SPECS }), /patientContext/)
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration')
  const service = orchestrator(ctx, assert)

  const command = 'printf "orchestrator-integration-ok\\n"'
  const failingCommand = 'printf "orchestrator-probe-failed\\n"; exit 3'
  let runId = ''
  let bashSpec = null
  let retrievedContext = ''
  let skeletonSummary = ''

  // 真实 Agent 回合一：以真实工具定义建立插件规格；插件批准的调用必须就是任务中执行的调用，
  // 插件拒绝的调用不得执行；原生 bash 成功与 exit 3 反例都必须保留真实结果。
  await runTask({
    prompt: 'Run the two orchestrator-approved probe commands, then report both outcomes.',
    responses: [
      { tool: 'bash', arguments: { description: 'Run orchestrator-approved probe', command } },
      { tool: 'bash', arguments: { description: 'Run orchestrator failure probe', command: failingCommand } },
      'The first probe printed orchestrator-integration-ok; the second exited with code 3.',
    ],
    before: (agent) => {
      const definitions = ctx.tools.definitions(agent)
      const bash = definitions.find((definition) => definition.name === 'bash')
      assert.ok(bash, 'the native agent must keep the real bash tool')
      assert.equal(bash.parameters.type, 'object', 'real tool parameters must be a JSON Schema object')
      assert.ok(Array.isArray(bash.parameters.required), 'real tool JSON Schema must expose a top-level required array')
      assert.ok(bash.parameters.properties && typeof bash.parameters.properties === 'object', 'real tool JSON Schema must expose a properties object')

      bashSpec = specFromDefinition(bash)
      assert.ok(bashSpec.parameters.required.includes('description'), 'real bash contract must require description')
      assert.ok(bashSpec.parameters.required.includes('command'), 'real bash contract must require command')
      assert.ok(Object.prototype.hasOwnProperty.call(bashSpec.parameters.properties, 'description'))
      assert.ok(Object.prototype.hasOwnProperty.call(bashSpec.parameters.properties, 'command'))

      const started = service.startRun({
        patientContext: PATIENT,
        question: 'Compare the lesion measurements and recommend next steps.',
        toolSpecs: [bashSpec],
      })
      runId = started.runId
      assert.ok(runId, 'orchestrator must start a run for the real task')
      assert.equal(started.plan.maxToolCalls, 10)

      const batches = service.submitCalls(runId, [
        { tool: 'bash', args: { description: 'Run orchestrator-approved probe', command } },
        { tool: 'bash', args: { description: 'Run orchestrator failure probe', command: failingCommand } },
        { tool: 'bash', args: { command } },
      ])
      assert.equal(batches.parallel.length, 2, 'both valid probe calls must be scheduled in the parallel batch')
      assert.equal(batches.sequential.length, 0, 'probe calls have no dependencies')
      assert.equal(batches.invalid.length, 1, 'missing description must be rejected by the real JSON contract')
      assert.match(batches.invalid[0].reason, /missing required arg: description/)
      assert.equal(service.getRun(runId).callCount, 2, 'only validated calls may occupy the run')
    },
    after: (agent, { requests, events }) => {
      assert.equal(requests.length, 3, 'each deterministic response must map to one real model request')

      const calls = events.filter((event) => event.type === 'tool/call')
      assert.equal(calls.length, 2, 'only orchestrator-approved calls may execute in the real Agent turn')
      const executed = calls.map((event) => JSON.parse(event.data.arguments))
      for (const args of executed) {
        assert.equal(typeof args.description, 'string', 'executed bash call must carry a description')
        assert.ok(args.description.length > 0)
        assert.ok(args.command === command || args.command === failingCommand, 'executed command must be one approved by the orchestrator')
      }
      assert.equal(executed.filter((args) => args.command === command).length, 1)
      assert.equal(executed.filter((args) => args.command === failingCommand).length, 1)

      const results = events.filter((event) => event.type === 'tool/result')
      assert.equal(results.length, 2, 'both probe calls must produce real tool results')
      const texts = results.map((event) => contentText(event.data.message))
      const successText = texts.find((text) => text.includes('orchestrator-integration-ok'))
      assert.ok(successText, 'successful native bash output must reach the turn')
      assert.ok(!successText.includes('[exit code: 3]'), 'successful probe must not report a failure exit')
      const failureText = texts.find((text) => text.includes('orchestrator-probe-failed'))
      assert.ok(failureText, 'failing native bash output must reach the turn')
      assert.ok(failureText.includes('[exit code: 3]'), 'non-zero bash exit must be preserved as failure feedback')

      // 策略段必须模型可见；原生工具与循环保持可用，说明这是扩展而非替换。
      const systemText = messageText(requests[0].messages)
      assert.match(systemText, /first build an action plan/)
      assert.match(systemText, /Never exceed the configured tool-call budget/)
      const tools = requests[0].tools || []
      assert.ok(tools.some((tool) => (tool.function ? tool.function.name : tool.name) === 'bash'), 'native agent loop and native tools must remain available')

      // 真实任务反馈写回 run：实际 exit 3 决定失败记录，而不是伪造失败。
      const actualFailure = texts.some((text) => text.includes('[exit code: 3]'))
      assert.equal(actualFailure, true, 'the real failing probe must be observed before recording feedback')
      service.recordResult(
        runId,
        'bash',
        { summary: 'native probes: exit 0 and exit 3', outputs: texts.map((text) => text.slice(-120)) },
        { status: actualFailure ? 'failed' : 'succeeded', reason: actualFailure ? 'bash probe exited with code 3' : undefined },
      )
      const run = service.getRun(runId)
      assert.ok(run.resultKeys.includes('bash'), 'the real task tool result must be recorded in the orchestrator run')
      assert.ok(run.failed.some((entry) => entry.tool === 'bash' && /code 3/.test(entry.reason)), 'real failure feedback must be retained by the run')

      // 阶段二：真实检索结果去重 + Source 编号拼装 + 骨架，供下一次模型输入。
      service.prepareRetrieval(runId)
      const finalized = service.finalize(runId, [
        { source: 'ASCO', text: 'FOLFOX is recommended after progression' },
        { source: 'ESMO', text: 'FOLFOX is recommended after progression' },
        { source: 'ESMO', text: 'Pembrolizumab is indicated for MSI-H tumors' },
        { source: 'malformed', text: '   ' },
      ])
      assert.equal(finalized.passageCount, 2, 'duplicate guidance must be removed before model context assembly')
      assert.ok(finalized.context.includes('Source [1] (ASCO): FOLFOX is recommended after progression'))
      assert.ok(finalized.context.includes('Source [2] (ESMO): Pembrolizumab is indicated for MSI-H tumors'))
      assert.ok(!finalized.context.includes('Source [3]'))
      retrievedContext = finalized.context
      skeletonSummary = finalized.skeleton.sections.map((section) => section.heading).join(' | ')
      assert.equal(service.getRun(runId).status, 'ready-to-generate')
    },
  })

  // 真实 Agent 回合二：阶段二输出（去重后的 Source 编号与骨架）必须成为模型可见输入；
  // 同一回合再次调用服务，验证不同输入会改变输出（无陈旧缓存）。
  await runTask({
    prompt:
      'Answer the oncology question using only the retrieved context and the required skeleton.\n\n' +
      'Question: compare the lesion measurements and recommend next steps.\n\n' +
      'Retrieved context:\n' +
      retrievedContext +
      '\n\nRequired skeleton sections: ' +
      skeletonSummary,
    responses: ['Source [1] supports FOLFOX after progression; Source [2] covers Pembrolizumab for MSI-H disease.'],
    before: () => {
      const probe = service.startRun({
        patientContext: 'Second case with a single guideline excerpt.',
        question: 'Which options?',
        toolSpecs: [bashSpec],
      })
      const single = service.finalize(probe.runId, [{ source: 'ASCO', text: 'FOLFOX is recommended after progression' }])
      assert.equal(single.passageCount, 1, 'different passage input must change the assembled context size')
      assert.ok(single.context.includes('Source [1] (ASCO)'))
      assert.ok(!single.context.includes('Source [2]'))
    },
    after: (agent, { requests }) => {
      assert.equal(requests.length, 1, 'the single deterministic response must map to one real model request')
      const text = messageText(requests[0].messages)
      assert.ok(text.includes('Source [1] (ASCO): FOLFOX is recommended after progression'), 'deduplicated source 1 must be model-visible')
      assert.ok(text.includes('Source [2] (ESMO): Pembrolizumab is indicated for MSI-H tumors'), 'deduplicated source 2 must be model-visible')
      assert.equal((text.match(/FOLFOX is recommended after progression/g) || []).length, 1, 'the deduplicated passage must appear exactly once in the single request body')
      assert.ok(!text.includes('Source [3]'), 'only deduplicated passages may be exposed to the model')
      assert.ok(text.includes('Missing information'), 'strategy skeleton headings must reach the model-visible request')
      assert.equal(service.getRun(runId).status, 'ready-to-generate')
    },
  })
}