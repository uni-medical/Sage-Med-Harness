// LOCKED: false
/**
 * 独立验收：CopilotJ leader 编排机制（leader / kernel / research / enhancement）。
 *
 * 数据：一个真实 DSH Profile 中已安装插件注册的编排服务，以及模型可见工具。
 * 算法：
 *  1. runtimeCheck 直接调用真实服务，验证按角色+能力标签路由、依赖顺序、每步验证门、
 *     重试预算、失败终止和结构化运行报告；并用非法计划（重复 id、依赖环）验证边界。
 *  2. integrationCheck 在真实 Agent 回合中由确定性模型调用已注册的 leader 编排工具；
 *     处理器内部记录真实调用次数和依赖输出，报告回写到下一次模型请求。系统提示/运行
 *     上下文还必须随真实计划状态变化，证明编排决策实际驱动执行，而不是静态服务或提示。
 *
 * 本文件不导入被测插件源码；所有行为通过当前 ctx 的已安装服务与工具验证。
 */

const SERVICE_CANDIDATES = [
  'copilotjLeaderOrchestrator',
  'copilotjLeader',
  'copilotjLeaderService',
  'copilotjOrchestrator',
]

function getOrchestrator(ctx) {
  for (const name of SERVICE_CANDIDATES) {
    let service
    try {
      service = ctx.reflect.get(name)
    } catch {
      service = undefined
    }
    if (
      service &&
      typeof service.registerHandler === 'function' &&
      typeof service.executePlan === 'function'
    ) {
      return { name, service }
    }
  }
  return null
}

function findOrchestrationTool(definitions) {
  const list = Array.isArray(definitions) ? definitions : []
  const byName = list.find(
    (definition) =>
      definition &&
      typeof definition.name === 'string' &&
      /(?:copilotj|leader|orchestrat)/i.test(definition.name) &&
      /(?:orchestrat|plan|dispatch|run|leader)/i.test(definition.name),
  )
  if (byName) return byName
  return (
    list.find(
      (definition) =>
        definition &&
        typeof definition.description === 'string' &&
        /(?:orchestrat|leader).*(?:plan|step|dispatch)/i.test(definition.description),
    ) ?? null
  )
}

function planArguments(tool, plan, planId) {
  const parameters = tool && tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : {}
  const properties =
    parameters.properties && typeof parameters.properties === 'object' ? parameters.properties : {}
  const args = {}
  if (properties.planId) args.planId = planId
  if (properties.plan) {
    args.plan = properties.plan.type === 'string' ? JSON.stringify(plan) : plan
  } else if (properties.steps) {
    args.steps = plan.steps
  } else {
    args.plan = plan
  }
  return args
}

function messageText(request) {
  const parts = []
  for (const message of request && Array.isArray(request.messages) ? request.messages : []) {
    if (typeof message?.content === 'string') {
      parts.push(message.content)
      continue
    }
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function contextText(request) {
  const parts = []
  for (const message of request && Array.isArray(request.messages) ? request.messages : []) {
    const isContext =
      message?.role === 'system' || message?.source?.kind === 'runtime-context'
    if (!isContext) continue
    if (typeof message.content === 'string') parts.push(message.content)
    else if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

function stringsIn(value, out = [], depth = 0) {
  if (typeof value === 'string') {
    out.push(value)
  } else if (value && typeof value === 'object' && depth < 8) {
    for (const key of Object.keys(value)) stringsIn(value[key], out, depth + 1)
  }
  return out
}

function reportText(events) {
  const results = events.filter((event) => event?.type === 'tool/result')
  return {
    count: results.length,
    raw: JSON.stringify(results.map((event) => event.data ?? null)),
    text: results.flatMap((event) => stringsIn(event.data)).join('\n'),
  }
}

/** 数据：供独立夹具预检使用的公式输入；不调用插件。 */
export const __fixtures = {
  success: {
    steps: [
      { id: 'report', role: 'research', requires: ['scan'], maxAttempts: 1 },
      { id: 'scan', role: 'kernel', maxAttempts: 2 },
    ],
    kernelOutcomes: ['fail', 'success'],
    researchOutcomes: ['success'],
    expectedExecution: [
      ['kernel', 'scan'],
      ['kernel', 'scan'],
      ['research', 'report'],
    ],
    expectedAttempts: { scan: 2, report: 1 },
    expectedOutputs: { scan: 'kernel-image-ready', report: 'research-notes' },
  },
  failure: {
    steps: [
      { id: 'after', role: 'research', requires: ['broken'] },
      { id: 'broken', role: 'kernel', maxAttempts: 3 },
    ],
    alwaysFailCalls: 3,
    expectedAttempts: { broken: 3 },
    expectedStatus: 'failed',
    dependentExecutions: 0,
  },
  integration: {
    steps: [
      { id: 'scan', role: 'kernel', tags: ['imagej'], maxAttempts: 2 },
      { id: 'report', role: 'research', tags: ['web'], requires: ['scan'] },
    ],
    expectedKernelCalls: 2,
    expectedResearchCalls: 1,
    expectedModelRequests: 2,
    expectedToolCalls: 1,
    expectedToolResults: 1,
  },
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration')
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '真实宿主应提供 reflect 服务')
  const found = getOrchestrator(ctx)
  assert.ok(
    found,
    '未找到已注册的 copilotjLeader* 编排服务；仅注册静态提示或未执行的状态机不能作为 leader 控制机制',
  )
  const { service } = found
  assert.equal(typeof service.registerHandler, 'function', '编排服务应支持注册专家处理器')
  assert.equal(typeof service.unregisterHandler, 'function', '编排服务应支持注销专家处理器')
  assert.equal(typeof service.listHandlers, 'function', '编排服务应能列出已注册处理器')

  const uid = globalThis.crypto.randomUUID().slice(0, 8)
  const scanId = `scan-${uid}`
  const reportId = `report-${uid}`
  const kernelHandlerId = `probe-kernel-${uid}`
  const researchHandlerId = `probe-research-${uid}`
  const brokenStepId = `broken-${uid}`
  const afterStepId = `after-${uid}`
  const kernelCalls = []
  const researchCalls = []
  const brokenCalls = []
  const registered = []

  try {
    registered.push(
      service.registerHandler({
        id: kernelHandlerId,
        role: 'kernel',
        tags: [uid, 'imagej'],
        run: async ({ step, deps, attempt }) => {
          kernelCalls.push({ step: step.id, deps: { ...deps }, attempt })
          if (kernelCalls.length === 1) return { ok: false, reason: 'transient validation failure' }
          return { ok: true, value: 'kernel-image-ready' }
        },
      }),
    )
    registered.push(
      service.registerHandler({
        id: researchHandlerId,
        role: 'research',
        tags: [uid, 'web'],
        run: async ({ step, deps }) => {
          researchCalls.push({ step: step.id, deps: { ...deps } })
          return { ok: true, value: 'research-notes' }
        },
      }),
    )
    registered.push(
      service.registerHandler({
        id: `probe-broken-${uid}`,
        role: 'kernel',
        tags: [`${uid}-broken`],
        run: async ({ step }) => {
          brokenCalls.push(step.id)
          return { ok: false, reason: 'handler validation boom' }
        },
      }),
    )

    const listed = service.listHandlers()
    assert.ok(
      Array.isArray(listed) && listed.some((handler) => handler.id === kernelHandlerId && handler.role === 'kernel'),
      'listHandlers 应反映真实注册的 kernel 处理器',
    )
    assert.ok(
      listed.some((handler) => handler.id === researchHandlerId && handler.role === 'research'),
      'listHandlers 应反映真实注册的 research 处理器',
    )

    // 输入顺序故意与依赖顺序相反；只有真实拓扑调度才会先执行 scan。
    const success = await service.executePlan(
      {
        steps: [
          { id: reportId, role: 'research', tags: [uid], requires: [scanId], maxAttempts: 1 },
          { id: scanId, role: 'kernel', tags: [uid], maxAttempts: 2 },
        ],
      },
      { planId: `probe-plan-${uid}` },
    )
    assert.equal(success.status, 'succeeded', '两步计划应在重试后成功')
    assert.equal(success.planId, `probe-plan-${uid}`, '运行报告应保留调用方 planId')
    assert.deepEqual(
      kernelCalls.map((call) => call.step),
      [scanId, scanId],
      '验证门失败的步骤应按 maxAttempts=2 重试一次，而不是跳过或无限重试',
    )
    assert.equal(researchCalls.length, 1, '依赖步骤应恰好执行一次')
    assert.deepEqual(researchCalls[0].deps, { [scanId]: 'kernel-image-ready' }, '依赖输出应传入下游处理器')
    const scanRecord = success.steps.find((step) => step.id === scanId)
    const reportRecord = success.steps.find((step) => step.id === reportId)
    assert.ok(scanRecord && reportRecord, '结构化报告应包含每个已执行步骤')
    assert.equal(scanRecord.handlerId, kernelHandlerId, '标签路由应选中声明的 kernel 处理器')
    assert.equal(reportRecord.handlerId, researchHandlerId, '角色+标签路由应选中 research 处理器')
    assert.equal(scanRecord.attempts, 2, '报告应记录真实重试次数')
    assert.equal(scanRecord.status, 'succeeded')
    assert.equal(reportRecord.attempts, 1)
    assert.equal(reportRecord.status, 'succeeded')
    assert.equal(success.outputs[scanId], 'kernel-image-ready', '报告应包含步骤真实输出')
    assert.equal(success.outputs[reportId], 'research-notes')

    // 重试预算耗尽后必须终止，且不得执行依赖它的后续步骤。
    const failed = await service.executePlan(
      {
        steps: [
          { id: afterStepId, role: 'research', tags: [uid], requires: [brokenStepId] },
          { id: brokenStepId, role: 'kernel', tags: [`${uid}-broken`], maxAttempts: 3 },
        ],
      },
      { planId: `probe-fail-${uid}` },
    )
    assert.equal(failed.status, 'failed', '验证门持续失败的步骤应使整个运行失败')
    assert.equal(brokenCalls.length, 3, '每步 maxAttempts=3 应被真实执行，不能缩减预算')
    const brokenRecord = failed.steps.find((step) => step.id === brokenStepId)
    assert.ok(brokenRecord, '失败报告应包含失败步骤')
    assert.equal(brokenRecord.status, 'failed')
    assert.equal(brokenRecord.attempts, 3)
    assert.match(String(brokenRecord.error), /validation boom/)
    assert.equal(
      failed.steps.some((step) => step.id === afterStepId && step.status === 'succeeded'),
      false,
      '失败步骤的依赖方不得被标记成功或继续执行',
    )
    assert.equal(researchCalls.length, 1, '失败路径不得调用无关的 research 处理器')

    // 计划边界：重复 id 与依赖环必须在任何处理器执行前拒绝。
    const beforeBoundary = kernelCalls.length
    await assert.rejects(service.executePlan({ steps: [{ id: 'dup' }, { id: 'dup' }] }))
    await assert.rejects(
      service.executePlan({
        steps: [
          { id: 'cycle-a', requires: ['cycle-b'] },
          { id: 'cycle-b', requires: ['cycle-a'] },
        ],
      }),
    )
    assert.equal(kernelCalls.length, beforeBoundary, '非法计划不得进入处理器执行')
  } finally {
    for (const id of registered) {
      try {
        service.unregisterHandler(id)
      } catch {
        // 清理不是验收目标；注册表随检查 Profile 销毁。
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration')
  const found = getOrchestrator(ctx)
  assert.ok(found, '集成回合前应存在真实 copilotjLeader* 编排服务')
  const { service } = found
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', '真实宿主应提供 tools.definitions')
  assert.ok(typeof runTask === 'function', '集成检查需要真实 runTask')

  const uid = globalThis.crypto.randomUUID().slice(0, 8)
  const scanId = `scan-${uid}`
  const reportId = `report-${uid}`
  const kernelHandlerId = `kernel-${uid}`
  const researchHandlerId = `research-${uid}`
  const kernelCalls = []
  const researchCalls = []
  const registered = []
  const plan = {
    steps: [
      { id: scanId, role: 'kernel', tags: [uid, 'imagej'], maxAttempts: 2 },
      { id: reportId, role: 'research', tags: [uid, 'web'], requires: [scanId] },
    ],
  }
  let tool = null
  let toolName = null
  const responses = ['基线响应；本轮用于观察编排上下文，若工具存在则改由工具调用驱动。']

  try {
    const result = await runTask({
      prompt: '请用 leader 编排执行生物图像分析子任务，并返回结构化运行报告。',
      responses,
      before: async (agent) => {
        registered.push(
          service.registerHandler({
            id: kernelHandlerId,
            role: 'kernel',
            tags: [uid, 'imagej'],
            run: async ({ step, deps }) => {
              kernelCalls.push({ step: step.id, deps: { ...deps } })
              if (kernelCalls.length === 1) return { ok: false, reason: 'transient imagej validation failure' }
              return { ok: true, value: 'kernel-image-ready' }
            },
          }),
        )
        registered.push(
          service.registerHandler({
            id: researchHandlerId,
            role: 'research',
            tags: [uid, 'web'],
            run: async ({ step, deps }) => {
              researchCalls.push({ step: step.id, deps: { ...deps } })
              return { ok: true, value: 'research-notes' }
            },
          }),
        )
        const listed = service.listHandlers()
        assert.ok(
          listed.some((handler) => handler.id === kernelHandlerId) &&
            listed.some((handler) => handler.id === researchHandlerId),
          '真实服务应登记本轮处理器',
        )

        const definitions = await ctx.tools.definitions(agent)
        tool = findOrchestrationTool(definitions)
        if (tool) {
          toolName = tool.name
          responses[0] = {
            tool: toolName,
            arguments: planArguments(tool, plan, `probe-integration-${uid}`),
          }
          responses.push('编排结束。请依据工具返回的结构化报告总结。')
        }
      },
      after: async (agent, { requests, events }) => {
        assert.ok(requests.length >= 1, '真实 Agent 回合应产生模型请求')
        if (!tool) {
          assert.fail(
            '模型可见工具中没有 leader/编排工具：当前实现只提供人工调用的服务/静态提示，未证明计划、重试和终止决策驱动真实 DSH 执行',
          )
        }
        const firstText = messageText(requests[0])
        assert.ok(
          firstText.includes(kernelHandlerId),
          '真实系统提示应反映已注册的 leader 专家处理器，而不是与运行状态无关的静态文本',
        )
        const firstTools = Array.isArray(requests[0].tools) ? requests[0].tools : []
        const schema = firstTools.find((entry) => entry && entry.name === toolName)
        assert.ok(schema, '模型请求的工具表应包含 leader 编排工具')
        assert.ok(
          schema.parameters && typeof schema.parameters === 'object',
          'leader 编排工具应声明真实 JSON Schema 参数',
        )

        assert.deepEqual(
          kernelCalls.map((call) => call.step),
          [scanId, scanId],
          '真实模型工具调用后，验证失败的 kernel 步骤应重试一次',
        )
        assert.equal(researchCalls.length, 1, '真实回合中依赖步骤应恰好执行一次')
        assert.equal(
          researchCalls[0].deps[scanId],
          'kernel-image-ready',
          '真实回合应把上游真实输出传给 research 处理器',
        )

        const calls = events.filter((event) => event?.type === 'tool/call')
        const results = reportText(events)
        assert.ok(calls.length >= 1, '会话事件应记录真实工具调用')
        assert.ok(results.count >= 1, '会话事件应记录真实工具结果')
        const combined = `${results.raw}\n${results.text}`
        assert.ok(combined.includes(kernelHandlerId), '工具结果应回写真实路由到的 kernel 处理器 id')
        assert.ok(combined.includes(researchHandlerId), '工具结果应回写真实路由到的 research 处理器 id')
        assert.match(combined, /succeeded/, '工具结果应包含运行成功的结构化状态')
        assert.match(
          combined,
          /attempts\\?["']?\s*[:=]\s*2/,
          '工具结果应记录真实重试次数 2',
        )
        assert.ok(
          combined.indexOf(scanId) >= 0 &&
            combined.indexOf(reportId) > combined.indexOf(scanId),
          '结构化报告应按依赖顺序列出 scan 与 report',
        )

        const last = requests[requests.length - 1]
        const lastText = messageText(last)
        assert.ok(
          lastText.includes(kernelHandlerId) || lastText.includes('kernel-image-ready'),
          '工具结果应回写到模型可见的下一轮请求',
        )
        const lastContext = contextText(last)
        assert.ok(
          lastContext.includes(scanId) || lastContext.includes(reportId),
          '系统提示或运行上下文应描述当前计划步骤，证明计划状态参与了真实模型调用',
        )
      },
    })
    assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 2, '真实编排应至少产生工具调用与总结两次请求')
    assert.ok(result.events.some((event) => event?.type === 'turn/start') && result.events.some((event) => event?.type === 'turn/end'))
  } finally {
    for (const id of registered) {
      try {
        service.unregisterHandler(id)
      } catch {
        // 清理不是验收目标；注册表随检查 Profile 销毁。
      }
    }
  }
}