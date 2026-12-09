// LOCKED: false
/**
 * 独立验收：Frogent MCP 编排扩展（harness.role = orchestration）。
 *
 * 数据：真实 DSH Profile 中由插件安装发布的 frogentMcpOrchestrator 服务，以及真实 Agent 回合
 *       （integrationCheck 的 runTask）；不导入插件源码、不复制 tests.mjs、不伪造 ctx/事件。
 * 算法：只用公开服务与公开宿主 API 观察论文要求的编排机制——
 *       1) 带 JSON Schema 的 MCP 风格工具目录（注册/注销/按能力过滤/确定性排序）；
 *       2) 由自然语言目标 + 目录能力确定性推导的阶段计划（依赖缺失则跳过并给原因）；
 *       3) 按阶段能力匹配、同能力多候选时确定性选择工具；
 *       4) 执行循环：输出级联、超时、重试、失败分类、失败即终止；
 *       5) 以带前缀的 prompt section 把工具目录与当前计划注入模型可见上下文（集成阶段核对）。
 * 去重在当前实现中只存在于内部 executePlan：公开服务路径下无法构造重复阶段，
 * 因此本轮不做伪造断言，缺陷与要求记录在 review.json。
 */

const SERVICE_NAME = 'frogentMcpOrchestrator'
const PREFIX = SERVICE_NAME

const STAGE_ORDER = [
  'target_identification',
  'structure_retrieval',
  'pocket_discovery',
  'molecule_generation',
  'admet_filter',
  'docking',
  'interaction_profiling',
  'retrosynthesis',
]

const STAGE_CAPABILITY = {
  target_identification: 'target',
  structure_retrieval: 'structure',
  pocket_discovery: 'pocket',
  molecule_generation: 'generation',
  admet_filter: 'admet',
  docking: 'docking',
  interaction_profiling: 'interaction',
  retrosynthesis: 'retrosynthesis',
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 只读取所选请求 messages[].content 中的文本块，不递归收集对象里的字符串。 */
function modelText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  const parts = []
  for (const message of messages) {
    const content = message?.content
    if (typeof content === 'string') parts.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

/** 真实提示词装配：返回全部 section 名，以及以插件前缀命名的 section 文本。 */
async function prefixedPromptText(ctx) {
  const assembly = await ctx.systemPrompt.assemble({})
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : []
  return {
    names: sections.map((section) => String(section?.name ?? '')),
    text: sections
      .filter((section) => String(section?.name ?? '').startsWith(PREFIX))
      .map((section) => String(section?.text ?? ''))
      .join('\n'),
  }
}

function clearCatalog(service) {
  for (const tool of service.listTools()) service.unregisterTool(tool.name)
}

/** 注册一个阶段工具；默认处理器把上一阶段输出级联到下一阶段。 */
function registerStage(service, calls, stage, options = {}) {
  const capability = STAGE_CAPABILITY[stage]
  const name = options.name ?? `stage-${capability}`
  service.registerTool({
    name,
    capability,
    description: `${stage} capability tool`,
    inputSchema: { type: 'object', properties: { carry: { type: 'object' } }, required: [] },
    handler:
      options.handler ??
      ((carry) => {
        calls.push(name)
        const depth = carry && Number.isInteger(carry.depth) ? carry.depth : 0
        return { stage, depth: depth + 1 }
      }),
  })
  return name
}

/** 汇总失败：单个用例失败不阻断其余机制检查，最后一次性报告便于后续修复。 */
function collector() {
  const failures = []
  return {
    failures,
    async run(label, fn) {
      try {
        await fn()
      } catch (error) {
        failures.push(`${label}: ${error && error.message ? error.message : String(error)}`)
      }
    },
    report(where) {
      if (failures.length > 0) {
        throw new Error(`${where} 未通过（${failures.length} 项）：\n- ${failures.join('\n- ')}`)
      }
    },
  }
}

function requireService(ctx, assert) {
  let service
  try {
    service = ctx.reflect.get(SERVICE_NAME)
  } catch (error) {
    assert.fail(`已安装插件必须在真实宿主中发布服务 ${SERVICE_NAME}：${error && error.message ? error.message : String(error)}`)
  }
  assert.ok(
    service && typeof service === 'object',
    `ctx.reflect.get('${SERVICE_NAME}') 必须返回已安装插件发布的服务对象`,
  )
  for (const method of ['registerTool', 'unregisterTool', 'listTools', 'plan', 'run', 'getRun']) {
    assert.equal(typeof service[method], 'function', `编排服务必须提供 ${method}()（声明能力对应公开入口）`)
  }
  return service
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'orchestration', '本 Entry 的 harness.role 必须是 orchestration')
  assert.ok(entryId && typeof entryId === 'string' && entryId.length > 0, '独立检查需要真实 entryId')

  const service = requireService(ctx, assert)
  const collected = collector()

  // 1. 空目录：不臆造可执行阶段，且每个阶段都报告跳过原因。
  await collected.run('空目录阶段规划', async () => {
    clearCatalog(service)
    const plan = service.plan('找出与扩张型心肌病/充血性心衰相关的核受体靶点并完成分子设计')
    assert.ok(plan && typeof plan === 'object', 'plan(goal) 必须返回计划对象')
    assert.ok(Array.isArray(plan.planned) && Array.isArray(plan.skipped), '计划必须包含 planned 与 skipped 两个数组')
    assert.equal(typeof plan.goal, 'string', '计划必须回显自然语言目标')
    assert.equal(plan.planned.length, 0, '目录为空时不得规划任何可执行阶段')
    assert.equal(plan.skipped.length, STAGE_ORDER.length, '目录为空时全部 8 个阶段都应记录跳过')
    assert.equal(plan.skipped[0].stage, 'target_identification', '首个阶段应为靶点识别')
    assert.equal(plan.skipped[0].reason, 'no-tool-for-capability', '无工具应归类为 no-tool-for-capability')
    assert.equal(plan.skipped[1].reason, 'dependency-not-planned', '依赖未规划应归类为 dependency-not-planned')
  })

  // 2. 工具目录：JSON Schema 原样保留、能力过滤、名称确定性排序、非法注册被拒绝。
  await collected.run('MCP 工具目录与 JSON Schema', async () => {
    clearCatalog(service)
    service.registerTool({
      name: 'zeta-dock',
      capability: 'docking',
      description: 'docking backend',
      inputSchema: { type: 'object', properties: { pdb: { type: 'string' } }, required: ['pdb'] },
      handler: () => ({ pose: 'z' }),
    })
    service.registerTool({
      name: 'alpha-dock',
      capability: 'docking',
      description: 'docking backend',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: [] },
      handler: () => ({ pose: 'a' }),
    })
    service.registerTool({ name: 'beta-admet', capability: 'admet', description: 'admet screen', handler: () => ({ ok: true }) })

    const docking = service.listTools('docking')
    assert.deepEqual(
      docking.map((tool) => tool.name),
      ['alpha-dock', 'zeta-dock'],
      '目录必须按能力过滤并按名称确定性排序',
    )
    assert.equal(
      docking[0].inputSchema?.properties?.query?.type,
      'string',
      '注册时给出的 JSON Schema 必须由目录原样保留',
    )
    assert.deepEqual(
      service.listTools().map((tool) => tool.name),
      ['alpha-dock', 'beta-admet', 'zeta-dock'],
      '全量目录必须按名称排序',
    )
    assert.throws(
      () => service.registerTool({ name: 'alpha-dock', capability: 'docking', handler: () => 1 }),
      /duplicate/i,
      '重复工具名必须被拒绝',
    )
    assert.throws(
      () => service.registerTool({ name: 'gamma', capability: 'docking', handler: () => 1, inputSchema: [] }),
      TypeError,
      '非对象的 inputSchema 必须被拒绝',
    )
    assert.throws(
      () => service.registerTool({ name: '', capability: 'docking', handler: () => 1 }),
      TypeError,
      '空工具名必须被拒绝',
    )
    assert.equal(service.unregisterTool('not-registered'), false, '注销不存在的工具应返回 false')
  })

  // 3. 能力集合驱动阶段计划：缺能力跳过，补上能力后计划扩展。
  await collected.run('能力集合驱动阶段规划', async () => {
    clearCatalog(service)
    const calls = []
    registerStage(service, calls, 'target_identification')
    registerStage(service, calls, 'structure_retrieval')
    registerStage(service, calls, 'pocket_discovery')
    const plan = service.plan('靶点 → 结构 → 口袋')
    assert.deepEqual(
      plan.planned.map((item) => item.stage),
      ['target_identification', 'structure_retrieval', 'pocket_discovery'],
      '有工具的三段依赖链必须被规划',
    )
    const skipped = new Map(plan.skipped.map((item) => [item.stage, item.reason]))
    assert.equal(skipped.get('molecule_generation'), 'no-tool-for-capability', '缺 generation 工具应记录 no-tool-for-capability')
    assert.equal(skipped.get('admet_filter'), 'dependency-not-planned', '上游未规划应记录 dependency-not-planned')

    registerStage(service, calls, 'molecule_generation')
    const widened = service.plan('靶点 → 结构 → 口袋 → 生成')
    assert.deepEqual(
      widened.planned.map((item) => item.stage),
      ['target_identification', 'structure_retrieval', 'pocket_discovery', 'molecule_generation'],
      '补上能力后计划必须扩展（输入变化驱动规划结果）',
    )
    assert.throws(() => service.plan('   '), TypeError, '空白目标必须被拒绝')
  })

  // 4. 执行循环：确定性选工具、输出级联、run 记录当前计划。
  await collected.run('确定性选工具与输出级联', async () => {
    clearCatalog(service)
    const calls = []
    for (const stage of STAGE_ORDER) {
      registerStage(service, calls, stage, stage === 'target_identification' ? { name: 'a-target-lookup' } : {})
    }
    registerStage(service, calls, 'target_identification', { name: 'z-target-lookup' })

    const run = await service.run('端到端小分子设计', { seed: 7 })
    assert.equal(run.status, 'completed', `完整目录应跑通，实际：${JSON.stringify(run.failures)}`)
    assert.equal(run.steps.length, STAGE_ORDER.length, '每个已规划阶段都必须实际执行一次')
    assert.deepEqual(run.steps.map((step) => step.stage), STAGE_ORDER, '步骤必须按阶段依赖顺序执行')
    assert.equal(run.steps[0].tool, 'a-target-lookup', '同一能力有多个工具时必须确定性选择排序后的第一个')
    assert.equal(
      run.steps[STAGE_ORDER.length - 1].output.depth,
      STAGE_ORDER.length,
      '上一阶段输出必须成为下一阶段输入（级联深度）',
    )
    assert.equal(calls.filter((name) => name === 'a-target-lookup').length, 1, '被选中的工具只应调用一次')
    assert.equal(calls.includes('z-target-lookup'), false, '未被选中的候选工具不得被调用')

    const stored = service.getRun(run.runId)
    assert.ok(stored, 'run 必须返回可回查的 runId')
    assert.ok(
      stored && Array.isArray(stored.plan?.planned) && stored.plan.planned.length === STAGE_ORDER.length,
      '服务必须保留本次运行的当前计划（供计划注入与回查）',
    )
    assert.equal(stored.goal, '端到端小分子设计', '保留的计划必须对应本次自然语言目标')

    service.unregisterTool('a-target-lookup')
    const second = await service.run('端到端小分子设计', { seed: 7 })
    assert.equal(second.steps[0].tool, 'z-target-lookup', '候选集合变化后必须选中剩余工具')
  })

  // 5. 重试与失败分类。
  await collected.run('重试与失败分类', async () => {
    clearCatalog(service)
    let flakyCalls = 0
    service.registerTool({
      name: 'flaky-target',
      capability: 'target',
      handler: (carry) => {
        flakyCalls += 1
        if (flakyCalls === 1) throw new Error('transient-target-registry')
        return { target: 'PPARG', depth: 1, from: carry }
      },
    })
    const recovered = await service.run('重试并恢复', { disease: 'heart failure' }, { maxAttempts: 2 })
    assert.equal(recovered.status, 'completed', '首次失败、第二次成功时应判为完成')
    assert.equal(recovered.steps[0].attempts, 2, '步骤必须记录真实尝试次数 2')
    assert.equal(flakyCalls, 2, 'maxAttempts=2 时必须实际重试一次')

    clearCatalog(service)
    let alwaysCalls = 0
    service.registerTool({
      name: 'broken-target',
      capability: 'target',
      handler: () => {
        alwaysCalls += 1
        throw new Error('target-registry-down')
      },
    })
    const failed = await service.run('始终失败', {}, { maxAttempts: 3 })
    assert.equal(failed.status, 'failed', '尝试耗尽后必须判为失败')
    assert.equal(failed.failures.length, 1, '失败必须被分类记录')
    assert.equal(failed.failures[0].reason, 'handler-error', '处理器异常必须归类为 handler-error')
    assert.equal(failed.failures[0].stage, 'target_identification', '失败记录必须带阶段')
    assert.equal(alwaysCalls, 3, 'maxAttempts=3 时必须实际尝试 3 次后终止')
    assert.equal(failed.steps.length, 0, '失败阶段不应记为成功步骤')

    await assert.rejects(() => service.run('x', {}, { maxAttempts: 0 }), RangeError, 'maxAttempts=0 必须被拒绝')
    await assert.rejects(() => service.run('x', {}, { timeoutMs: -1 }), RangeError, '负超时必须被拒绝')
  })

  // 6. 超时分类：同一处理器，超时配置变化 → 分类变化（真实边界）。
  await collected.run('超时分类与边界', async () => {
    clearCatalog(service)
    service.registerTool({
      name: 'slow-pocket',
      capability: 'pocket',
      handler: () => sleep(40).then(() => ({ pocket: 'P1' })),
    })
    const timedOut = await service.run('超时', {}, { maxAttempts: 1, timeoutMs: 5 })
    assert.equal(timedOut.status, 'failed', '超时应判为失败')
    assert.equal(timedOut.failures[0].reason, 'timeout', `超时必须归类为 timeout，实际 ${JSON.stringify(timedOut.failures)}`)

    const completed = await service.run('超时', {}, { maxAttempts: 1, timeoutMs: 500 })
    assert.equal(completed.status, 'completed', '同一处理器在宽松超时下必须成功，证明分类由配置驱动')
    assert.equal(completed.steps[0].output.pocket, 'P1', '成功步骤必须保留真实输出')
  })

  // 7. 失败即终止：失败阶段之后的下游阶段不得执行。
  await collected.run('失败即终止后续阶段', async () => {
    clearCatalog(service)
    const calls = []
    registerStage(service, calls, 'target_identification')
    registerStage(service, calls, 'structure_retrieval', {
      handler: () => {
        calls.push('stage-structure')
        throw new Error('pdb-unreachable')
      },
    })
    registerStage(service, calls, 'pocket_discovery')
    const run = await service.run('结构获取失败', {})
    assert.equal(run.status, 'failed', '结构阶段失败时整条计划必须失败')
    assert.deepEqual(
      run.steps.map((step) => step.stage),
      ['target_identification'],
      '失败前的阶段必须保留为成功步骤',
    )
    assert.equal(run.failures[0].stage, 'structure_retrieval', '失败记录必须指向结构阶段')
    assert.equal(calls.includes('stage-pocket'), false, '失败后不得继续执行下游阶段（终止语义）')
  })

  // 8. 带前缀 prompt section：目录动态变化、当前计划注入。
  await collected.run('prompt section 注入目录与当前计划', async () => {
    clearCatalog(service)
    const before = await prefixedPromptText(ctx)
    assert.ok(
      before.names.some((name) => name.startsWith(PREFIX)),
      `提示词装配必须包含以 ${PREFIX} 为前缀的 section，实际 section：${before.names.join(', ')}`,
    )

    const probe = 'probe-target-xyz'
    service.registerTool({ name: probe, capability: 'target', description: 'probe tool', handler: () => ({ ok: true }) })
    const withProbe = await prefixedPromptText(ctx)
    assert.ok(withProbe.text.includes(probe), '注册工具后注入文本必须包含该工具名')

    service.unregisterTool(probe)
    const withoutProbe = await prefixedPromptText(ctx)
    assert.equal(withoutProbe.text.includes(probe), false, '工具注销后注入文本必须同步移除（动态 provider）')

    const calls = []
    const targetTool = registerStage(service, calls, 'target_identification')
    const structureTool = registerStage(service, calls, 'structure_retrieval')
    assert.ok(withProbe.text.length > 0, '带前缀 section 必须有非空文本')
    assert.ok((await prefixedPromptText(ctx)).text.includes(targetTool), '目录注入必须包含已注册工具')

    const run = await service.run('计划注入', {})
    assert.equal(run.status, 'completed', '计划注入用例的编排必须完成')
    const withPlan = await prefixedPromptText(ctx)
    for (const stage of ['target_identification', 'structure_retrieval']) {
      assert.ok(withPlan.text.includes(stage), `注入文本必须包含当前计划阶段 ${stage}`)
    }
    assert.ok(withPlan.text.includes(structureTool), '注入文本必须同时保留工具目录')
  })

  collected.report('independent runtimeCheck')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'orchestration', '本 Entry 的 harness.role 必须是 orchestration')
  assert.ok(entryId && typeof entryId === 'string' && entryId.length > 0, '集成检查需要真实 entryId')
  assert.equal(typeof runTask, 'function', '集成检查必须使用真实 runTask 驱动 Agent 回合')

  const service = requireService(ctx, assert)
  clearCatalog(service)
  const collected = collector()

  // 第一回合：注册靶点/结构/口袋三个真实工具并跑通计划，随后模型回合必须看到目录与当前计划。
  const firstTask = await runTask({
    prompt: '请按 Frogent 编排扩展的当前计划，从靶点识别推进到口袋发现，并说明可用工具与阶段。',
    responses: ['已按当前计划完成靶点识别、结构获取与口袋发现。'],
    before: async () => {
      const calls = []
      registerStage(service, calls, 'target_identification', { name: 'stage-target' })
      registerStage(service, calls, 'structure_retrieval', { name: 'stage-structure' })
      registerStage(service, calls, 'pocket_discovery', { name: 'stage-pocket' })
      const run = await service.run('从靶点识别到口袋发现', { disease: 'cardiomegaly-congestive heart failure' })
      assert.equal(run.status, 'completed', '第一回合的真实编排必须完成')
      assert.deepEqual(
        run.plan.planned.map((item) => item.stage),
        ['target_identification', 'structure_retrieval', 'pocket_discovery'],
        '第一回合计划必须只包含已注册能力的阶段',
      )
    },
  })

  const firstText = modelText(firstTask.requests[firstTask.requests.length - 1])
  await collected.run('第一回合：目录与当前计划进入模型可见上下文', async () => {
    assert.equal(firstTask.requests.length, 1, '确定性响应序列应只产生一次模型请求')
    assert.ok(firstText.includes('stage-pocket'), `已注册工具必须出现在模型可见提示中，提示片段：${firstText.slice(0, 800)}`)
    assert.ok(firstText.includes('pocket_discovery'), '当前计划阶段必须出现在模型可见提示中')
    assert.equal(firstText.includes('admet-board'), false, '尚未注册的工具不得提前出现在提示中')
  })

  // 第二回合：新增生成 + ADMET 工具，计划扩展；同一请求正文中目录随之变化。
  const secondTask = await runTask({
    prompt: '请在当前编排计划中继续加入分子生成与 ADMET 过滤阶段。',
    responses: ['当前计划已扩展为包含分子生成与 ADMET 过滤。'],
    before: async () => {
      const calls = []
      registerStage(service, calls, 'molecule_generation', { name: 'molgen-local' })
      registerStage(service, calls, 'admet_filter', { name: 'admet-board' })
      const run = await service.run('加入分子生成与 ADMET 过滤', {})
      assert.equal(run.status, 'completed', '第二回合的真实编排必须完成')
      assert.ok(
        run.plan.planned.some((item) => item.stage === 'admet_filter'),
        `注册 admet 能力后计划必须包含 admet_filter，实际：${JSON.stringify(run.plan.planned)}`,
      )
    },
  })

  const secondText = modelText(secondTask.requests[secondTask.requests.length - 1])
  await collected.run('第二回合：能力变化驱动上下文变化', async () => {
    assert.equal(secondTask.requests.length, 1, '第二回合也应只请求模型一次')
    assert.ok(secondText.includes('admet-board'), '新注册的 ADMET 工具必须出现在模型可见提示中')
    assert.ok(secondText.includes('admet_filter'), '扩展后的当前计划阶段必须出现在模型可见提示中')
    assert.ok(secondText.includes('molgen-local'), '分子生成工具必须出现在模型可见提示中')
    const catalogLine = secondText.split('\n').filter((line) => line.includes('admet-board')).length
    assert.equal(catalogLine >= 1, true, '工具目录行必须在单个请求正文中出现（不依赖跨请求累积）')
    const assembly = await prefixedPromptText(ctx)
    assert.equal(
      assembly.names.filter((name) => name.startsWith(PREFIX)).length,
      new Set(assembly.names.filter((name) => name.startsWith(PREFIX))).size,
      '同一前缀 section 不得重复注册（避免重复注入）',
    )
  })

  collected.report('independent integrationCheck')
}