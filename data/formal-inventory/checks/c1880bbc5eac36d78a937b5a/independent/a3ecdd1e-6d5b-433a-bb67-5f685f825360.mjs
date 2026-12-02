// LOCKED: false
/**
 * 独立验收：BioMaster 风格「步骤后校验 + 反馈评价」（evaluationFeedback）。
 *
 * 论文依据（BioMaster, Check Agent 一节）：每个 Plan 步骤执行结束后，Check Agent 用 Plan 中
 * 声明的输出期望（输出目录 + 期望文件名 + 期望格式/扩展名）核对实际产物：
 *   1) 输出文件是否存在于指定目录；2) 是否非空；
 *   3) 文件名是否符合计划命名约定；4) 文件格式（扩展名）是否符合计划。
 * 差异归类为 missing / empty / name-mismatch / format-mismatch；失败时把差异明细与重试建议反馈给
 * Debug Agent，缺失/命名/格式类偏差还要求回写后续计划，避免小偏差累积成下游失败。
 * 论文的 Check Agent 只负责“步骤后判定 + 反馈”，不决定下一次模型调用；因此本 Entry 是原生 Agent
 * 循环的扩展（step/end 事件钩子 + 提示上下文注入 + 可读服务），不是 ReAct 替换。
 *
 * 本文件不导入旧源码纯函数、不创建假 ctx、不发起外部模型请求；纯函数细节由安装自测负责。
 * 集成阶段的受控夹具建在真实 session.header.cwd 内（原生 bash 私有 /tmp 跨调用不可见，
 * 旧检查把夹具放在 os.tmpdir 兄弟目录导致“文件不存在”的错误失败，本版修正）。
 */
import { promises as fs, mkdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SERVICE_KEY = 'biomasterCheckAgent'
const MECHANISM_NAME = /biomaster/i

const PASS_RX = /(all expected outputs verified|verified|pass(ed)?)/i
const FAIL_RX = /(verification failed|fail(ed|ure)?)/i
const RETRY_RX = /(retry|rerun|resend|debug|fix|correct)/i
const PLAN_RX = /plan/i

/** 读取已注册服务值（不用 Object.values(ctx.reflect.store) 枚举 Symbol 键）。 */
function getService(ctx) {
  const viaReflect = ctx?.reflect?.get?.(SERVICE_KEY)
  return viaReflect ?? ctx?.[SERVICE_KEY]
}

function requireService(assert, ctx) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx 必须是真实插件上下文')
  const service = getService(ctx)
  assert.ok(service, 'ctx.reflect.get("biomasterCheckAgent") 应返回真实评价服务')
  for (const method of ['recordExpectation', 'evaluateStep', 'getStepReport', 'getWorkflowReport', 'reset']) {
    assert.equal(typeof service[method], 'function', `评价服务缺少 ${method}`)
  }
  assert.ok(
    typeof service.summarizeFeedback === 'function' || typeof service.getLastFeedback === 'function',
    '评价服务应以 summarizeFeedback 或 getLastFeedback 暴露最近一次反馈摘要',
  )
  return service
}

/** 最近一次反馈文本：只读取真实服务值。 */
function feedbackText(service, step) {
  if (typeof service.getLastFeedback === 'function') return String(service.getLastFeedback() ?? '')
  const report = service.getStepReport(step)
  return report ? String(service.summarizeFeedback(report)) : ''
}

/** 只读取所选模型请求 messages[].content 中的文本块，不递归收集整个请求对象。 */
function modelText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') {
      parts.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

/** 机制注册的提示段落/动态上下文：按真实名称前缀定位，只读各自 text。 */
function mechanismPromptText(assembly) {
  const parts = []
  for (const section of assembly?.sections ?? []) if (MECHANISM_NAME.test(section.name)) parts.push(section.text)
  for (const context of assembly?.contexts ?? []) if (MECHANISM_NAME.test(context.name)) parts.push(context.text)
  return parts.join('\n')
}

function kindsOf(report) {
  return (report?.diffs ?? []).map((diff) => diff.kind)
}

/** tool/call 的工具名（真实事件字段优先，兼容测试器的记录形态）。 */
function callName(event) {
  const data = event?.data ?? {}
  return data.name ?? data.toolName ?? data.call?.name ?? data.tool?.name ?? null
}

/** tool/result 正文：data.message 是完整工具消息，正文在 message.content 文本块中。 */
function toolResultText(event) {
  const content = event?.data?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** 在有限时间内等待真实事件驱动的异步校验落库；返回值只用于断言。 */
async function waitFor(getter, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let value = getter()
  while (!predicate(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 40))
    value = getter()
  }
  return value
}

/**
 * 阶段 1：当前 Profile 内真实服务行为。
 * 文件状态（存在/非空/命名/扩展名）→ 判定、差异分类、计划回写标记、反馈摘要、提示上下文变化，
 * 并保留边界反例（同一期望下文件内容变化必须改变判定；非法期望/未声明步骤必须拒绝；reset 必须清空）。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback')
  assert.equal(typeof entryId, 'string', 'entryId 必须是宿主提供的字符串')
  assert.ok(entryId.length > 0, 'entryId is required')
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'ctx.systemPrompt.assemble 不可用')
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create 不可用')

  const service = requireService(assert, ctx)
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'biomaster-check-runtime-'))
  try {
    const out = path.join(root, 'out')
    await fs.mkdir(out, { recursive: true })
    await fs.writeFile(path.join(out, 'aligned.bam'), 'BAMDATA')
    await fs.writeFile(path.join(out, 'empty.txt'), '')
    await fs.writeFile(path.join(out, 'matrix.mcool'), 'MATRIX')
    await fs.writeFile(path.join(out, 'result.txt'), 'RESULT')

    service.reset()
    assert.equal(service.getWorkflowReport().totalSteps, 0, 'reset 后工作流报告应为空')

    // 提示上下文：机制段落唯一、非空（重复注册会抛错，段落正文必须来自真实服务状态）。
    const idleAssembly = await ctx.systemPrompt.assemble({})
    const idleSections = (idleAssembly.sections ?? []).filter((section) => MECHANISM_NAME.test(section.name))
    assert.equal(idleSections.length, 1, '真实提示中应恰有一个带唯一前缀的机制段落，且不重复注册')
    assert.ok(String(idleSections[0].text ?? '').trim().length > 0, '机制段落正文不应为空')
    const idleText = mechanismPromptText(idleAssembly)
    assert.match(idleText, /no step verified yet/i, '未有校验结果时提示应说明尚无校验')
    assert.doesNotMatch(idleText, /latest verification:/i, '未有校验结果时不应伪造 last report')

    // Plan 声明 → 校验输入（真实文件系统状态由上面的 fixture 决定）。
    service.recordExpectation({
      step: 1,
      outputDir: out,
      expectedFiles: [{ name: 'aligned.bam', extensions: ['.bam'] }],
    })
    service.recordExpectation({ step: 2, outputDir: out, expectedFiles: ['empty.txt'] })
    service.recordExpectation({ step: 3, outputDir: out, expectedFiles: ['missing.txt'] })
    service.recordExpectation({
      step: 4,
      outputDir: out,
      expectedFiles: [{ name: 'matrix.mcool', extensions: ['.cool'] }],
    })
    service.recordExpectation({ step: 5, outputDir: out, expectedFiles: ['Result.txt'] })
    assert.equal(service.getStepReport(1), null, '声明期望但尚未执行时不应有校验报告')

    // 正例：存在、非空、名称精确一致、扩展名符合 → pass，且不需要回写计划。
    const pass = await service.evaluateStep(1)
    assert.equal(pass.ok, true, '存在且非空的期望文件应通过')
    assert.equal(pass.status, 'pass')
    assert.deepEqual(pass.diffs, [])
    assert.equal(pass.needsPlanUpdate, false)
    assert.ok(Number.isFinite(Date.parse(pass.checkedAt)), '校验报告应带可解析的 checkedAt 时间')

    // 反例：0 字节 → empty；空文件由 Debug 重试解决，不属于计划回写类偏差。
    const empty = await service.evaluateStep(2)
    assert.equal(empty.ok, false, '0 字节输出必须判定失败')
    assert.deepEqual(kindsOf(empty), ['empty'])
    assert.equal(empty.needsPlanUpdate, false)

    // 反例：期望文件缺失 → missing，需回写后续计划。
    const missing = await service.evaluateStep(3)
    assert.equal(missing.ok, false)
    assert.deepEqual(kindsOf(missing), ['missing'])
    assert.equal(missing.needsPlanUpdate, true)

    // 反例：扩展名/格式不符 → format-mismatch，需回写后续计划。
    const format = await service.evaluateStep(4)
    assert.equal(format.ok, false)
    assert.deepEqual(kindsOf(format), ['format-mismatch'])
    assert.equal(format.needsPlanUpdate, true)

    // 反例：命名大小写不符（大小写不敏感命中仍须报告 name-mismatch，不能静默接受）。
    const naming = await service.evaluateStep(5)
    assert.equal(naming.ok, false, '文件名与计划命名不一致时应判定失败')
    assert.deepEqual(kindsOf(naming), ['name-mismatch'])
    assert.equal(naming.needsPlanUpdate, true)

    // 反馈摘要：含步骤号、差异类型、动作建议；计划回写类偏差必须提示计划动作。
    const namingFeedback = feedbackText(service, 5)
    assert.match(namingFeedback, /step\s*5/i, '反馈摘要应指明步骤号')
    assert.match(namingFeedback, /name-mismatch/i, '反馈摘要应保留差异分类')
    assert.match(namingFeedback, PLAN_RX, '命名偏差反馈应包含计划回写动作')
    assert.match(namingFeedback, RETRY_RX, '失败反馈应包含重试/修复动作')

    // 工作流汇总：仅 5 步中 step 1 通过，失败步骤与计划回写步骤均来自真实报告集合。
    const workflow = service.getWorkflowReport()
    assert.equal(workflow.totalSteps, 5)
    assert.equal(workflow.passedSteps, 1)
    assert.deepEqual(workflow.failedSteps, [2, 3, 4, 5])
    assert.deepEqual(workflow.planUpdateSteps, [3, 4, 5])
    assert.equal(workflow.ok, false)

    // 最新摘要进入真实提示上下文，并随校验状态变化。
    const failText = mechanismPromptText(await ctx.systemPrompt.assemble({}))
    assert.match(failText, FAIL_RX, '失败后机制提示应反映校验失败')
    assert.match(failText, /step\s*5/i, '失败后机制提示应指明步骤号')
    assert.match(failText, PLAN_RX, '失败后机制提示应保留计划回写状态')

    const passAgain = await service.evaluateStep(1)
    assert.equal(passAgain.ok, true)
    const passText = mechanismPromptText(await ctx.systemPrompt.assemble({}))
    assert.notEqual(passText, failText, '校验结果变化必须改变注入的机制上下文')
    assert.match(passText, PASS_RX, '通过后机制提示应反映通过状态')
    assert.doesNotMatch(passText, /verification failed/i, '通过后不应继续注入上一步失败判定')

    // 非恒真：同一期望、同一路径，磁盘内容从空变为非空，判定必须翻转。
    const flipDir = path.join(root, 'flip')
    await fs.mkdir(flipDir, { recursive: true })
    const flipFile = path.join(flipDir, 'data.txt')
    await fs.writeFile(flipFile, '')
    service.recordExpectation({ step: 8, outputDir: flipDir, expectedFiles: ['data.txt'] })
    const flipBefore = await service.evaluateStep(8)
    assert.equal(flipBefore.ok, false)
    assert.deepEqual(kindsOf(flipBefore), ['empty'])
    await fs.writeFile(flipFile, 'DATA')
    const flipAfter = await service.evaluateStep(8)
    assert.equal(flipAfter.ok, true, '写入非空内容后同一期望应通过')
    assert.deepEqual(flipAfter.diffs, [])

    // 边界：非法期望、未声明步骤、reset 语义。
    assert.throws(
      () => service.recordExpectation({ step: 1, outputDir: out, expectedFiles: [] }),
      TypeError,
      '空 expectedFiles 应被拒绝',
    )
    assert.throws(
      () => service.recordExpectation({ step: -1, outputDir: out, expectedFiles: ['a.txt'] }),
      TypeError,
      '负步骤号应被拒绝',
    )
    await assert.rejects(() => service.evaluateStep(99), /no expectation recorded/)
    service.reset()
    assert.equal(service.getWorkflowReport().totalSteps, 0)
    await assert.rejects(() => service.evaluateStep(1), /no expectation recorded/)
    const resetText = mechanismPromptText(await ctx.systemPrompt.assemble({}))
    assert.doesNotMatch(resetText, /latest verification:/i, 'reset 后应清除注入的最近报告')
    assert.match(resetText, /no step verified yet/i, 'reset 后应回到无校验状态')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

/**
 * 阶段 2：全新真实 Profile 内由真实 Agent 回合驱动。
 * 确定性模型用原生 bash（真实参数契约由 ctx.tools.definitions 核对）在 session.header.cwd 内生成
 * 真实产物；插件只在真实 step/end 事件后自动校验，判定差异并注入下一条模型请求与提示上下文。
 * 三个阶段分别对应 pass / empty / missing，产物由真实文件系统副作用验证，不接受任何伪造结果。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback')
  assert.equal(typeof entryId, 'string')
  assert.equal(typeof runTask, 'function', '宿主必须提供 runTask')

  const service = requireService(assert, ctx)

  const runPhase = async (phase) => {
    let base = null
    const result = await runTask({
      prompt: `执行步骤 1（${phase.label}）：在步骤输出目录生成计划要求的产物，然后报告完成情况。`,
      responses: [
        { tool: 'bash', arguments: { description: `生成 ${phase.label} 步骤输出`, command: phase.command } },
        {
          tool: 'bash',
          arguments: {
            description: `确认 ${phase.label} 输出目录中的实际文件`,
            command: `ls -la "$PWD/.biomaster-check/${phase.label}"`,
          },
        },
        '步骤 1 已执行完毕，请校验输出。',
      ],
      before(agent) {
        assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'before 应收到真实 Agent')
        const cwd = agent.session.header?.cwd
        assert.ok(
          typeof cwd === 'string' && path.isAbsolute(cwd),
          `真实会话应携带绝对工作目录，实际 ${JSON.stringify(cwd)}`,
        )
        base = path.join(cwd, '.biomaster-check', phase.label)
        mkdirSync(base, { recursive: true })

        // 确定性模型所用工具必须符合当前真实工具契约（不沿用其他框架的参数名）。
        const definitions = ctx.tools.definitions(agent)
        assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实 Profile 应暴露工具定义')
        const bash = definitions.find((definition) => definition?.name === 'bash')
        assert.ok(bash, '真实工具集中应包含 bash')
        const required = bash?.parameters?.required ?? []
        for (const key of ['description', 'command']) {
          assert.ok(required.includes(key), `bash 工具定义应要求 ${key}，实际 required=${JSON.stringify(required)}`)
          assert.ok(
            bash?.parameters?.properties && Object.hasOwn(bash.parameters.properties, key),
            `bash 工具定义应在 parameters.properties 中声明 ${key}`,
          )
        }

        // 任务输入：Plan 只声明步骤 1 的期望（真实回合的 step 编号从 1 开始）。
        service.reset()
        assert.equal(service.getStepReport(1), null, '任务开始前不应已有步骤校验报告')
        service.recordExpectation({ step: 1, outputDir: base, expectedFiles: phase.expectedFiles })
      },
      async after(agent, task) {
        assert.ok(Array.isArray(task?.requests) && task.requests.length >= 3, '真实回合至少应有 3 次模型请求')
        assert.ok(Array.isArray(task?.events) && task.events.length > 0, '真实回合应返回会话事件')

        // 真实事件生命周期与工具执行证据。
        const stepEnds = task.events.filter((event) => event.type === 'step/end')
        assert.ok(
          stepEnds.some((event) => event.data?.step === 1),
          '真实 Agent 回合应产生携带整数步骤号 1 的 step/end 事件',
        )
        assert.ok(
          stepEnds.some((event) => Number.isInteger(event.data?.step) && event.data.step > 1),
          '真实回合应包含后续步骤（证明不是手拼的孤立 step/end）',
        )
        const toolCalls = task.events.filter((event) => event.type === 'tool/call')
        const toolResults = task.events.filter((event) => event.type === 'tool/result')
        assert.ok(toolCalls.length >= 2, `应产生 2 次真实 bash 工具调用，实际 ${toolCalls.length}`)
        assert.ok(toolResults.length >= 2, `bash 调用应产生真实工具结果，实际 ${toolResults.length}`)
        const calledNames = toolCalls.map(callName).filter((value) => typeof value === 'string')
        assert.ok(calledNames.length > 0, 'tool/call 事件应携带真实工具名')
        assert.ok(
          calledNames.every((value) => value === 'bash'),
          `本用例只调度 bash，实际工具名 ${JSON.stringify(calledNames)}`,
        )

        // 真实文件副作用：产物必须由 bash 写入会话工作目录，空文件必须真是 0 字节。
        for (const name of phase.produced) {
          const stat = await fs.stat(path.join(base, name)).catch(() => null)
          assert.ok(
            stat && stat.isFile(),
            `真实 bash 未在会话工作目录 ${base} 生成 ${name}（私有 /tmp 不符合要求，夹具须在 session.header.cwd 内）`,
          )
          if (phase.size === 'zero') assert.equal(stat.size, 0, `${name} 应为 0 字节（empty 反例必须是真空文件）`)
          if (phase.size === 'nonzero') assert.ok(stat.size > 0, `${name} 应为非空真实产物`)
        }
        for (const name of phase.absent ?? []) {
          const stat = await fs.stat(path.join(base, name)).catch(() => null)
          assert.equal(stat, null, `${phase.label} 反例要求 ${name} 确实不存在（缺失判定必须基于真实缺件）`)
        }
        // 真实 bash 进程与插件进程看到同一目录：ls 输出里必须出现本阶段产物。
        assert.ok(
          toolResults.some((event) => toolResultText(event).includes(phase.produced[0])),
          `bash 的 ls 输出应能看到 ${phase.produced[0]}（证明工具进程与校验进程共享 session.header.cwd）`,
        )

        // 插件必须由真实 step/end 自行触发校验，本用例全程未手工调用 evaluateStep。
        const report = await waitFor(() => service.getStepReport(1), (value) => value !== null, 5000)
        assert.ok(
          report,
          '真实 Agent 步骤结束后没有产生 step 1 校验报告：插件未按 step/end 事件驱动确定性校验',
        )
        assert.equal(report.step, 1)
        assert.deepEqual(kindsOf(report), phase.diffKinds, `step 1 差异应为 ${JSON.stringify(phase.diffKinds)}`)
        assert.equal(report.ok, phase.ok, `step 1 判定应为 ${phase.ok}`)
        assert.equal(report.needsPlanUpdate, phase.needsPlanUpdate)

        // 只校验被 Plan 声明的步骤，不能凭任意 step/end 扩大校验范围。
        const workflow = service.getWorkflowReport()
        assert.equal(workflow.totalSteps, 1, '只声明了步骤 1，工作流报告应恰好包含 1 步')
        assert.deepEqual(workflow.planUpdateSteps, phase.needsPlanUpdate ? [1] : [])

        // 反馈进入真实模型请求：首条请求尚无校验结果，后续请求必须携带本步判定。
        const firstText = modelText(task.requests[0])
        const lastText = modelText(task.requests[task.requests.length - 1])
        assert.match(firstText, /BioMaster check agent/i, '首轮模型上下文应包含机制注册的提示正文')
        assert.ok(
          !firstText.includes(phase.feedbackText),
          '首个模型请求在校验发生前不应包含该步判定（防止恒真或事后补写）',
        )
        assert.match(lastText, /BioMaster check agent/i, '后续模型请求应继续携带机制提示上下文')
        assert.ok(
          lastText.includes(phase.feedbackText),
          `后续模型请求应读到该步校验反馈「${phase.feedbackText}」，实际未出现`,
        )
        assert.match(lastText, phase.feedbackRx, phase.feedbackLabel)

        // 提示上下文由真实服务状态生成（await assemble 后再读 sections/contexts）。
        const injected = mechanismPromptText(await ctx.systemPrompt.assemble({}))
        assert.ok(injected.trim().length > 0, '真实提示组装应包含机制段落/上下文')
        if (phase.ok) {
          assert.match(injected, PASS_RX, '本阶段判定通过，机制提示应反映通过状态')
          assert.doesNotMatch(injected, /verification failed/i, '通过阶段不应注入失败判定')
        } else {
          assert.match(injected, FAIL_RX, '本阶段判定失败，机制提示应反映校验失败')
        }
        assert.match(injected, phase.feedbackRx, phase.feedbackLabel)

        return { requests: task.requests.length, events: task.events.length }
      },
    })
    assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 必须返回 {requests,events}')
  }

  // 正例：计划要求的产物存在且非空 → pass。
  await runPhase({
    label: 'pass',
    command: 'mkdir -p "$PWD/.biomaster-check/pass" && printf BAMDATA > "$PWD/.biomaster-check/pass/aligned.bam"',
    expectedFiles: [{ name: 'aligned.bam', extensions: ['.bam'] }],
    produced: ['aligned.bam'],
    size: 'nonzero',
    ok: true,
    diffKinds: [],
    needsPlanUpdate: false,
    feedbackText: 'all expected outputs verified',
    feedbackRx: /all expected outputs verified/i,
    feedbackLabel: '通过摘要是可见反馈',
  })

  // 反例 1：空输出 → empty，反馈须要求重试/修复（不属于计划回写类）。
  await runPhase({
    label: 'empty',
    command: 'mkdir -p "$PWD/.biomaster-check/empty" && : > "$PWD/.biomaster-check/empty/peaks.bed"',
    expectedFiles: ['peaks.bed'],
    produced: ['peaks.bed'],
    size: 'zero',
    ok: false,
    diffKinds: ['empty'],
    needsPlanUpdate: false,
    feedbackText: '[empty]',
    feedbackRx: /\[empty\][\s\S]*retry/i,
    feedbackLabel: '空文件反馈应含 empty 明细与重试建议',
  })

  // 反例 2：期望文件缺失（只产出错误文件名）→ missing，反馈须要求回写后续计划。
  await runPhase({
    label: 'missing',
    command: 'mkdir -p "$PWD/.biomaster-check/missing" && printf MATRIX > "$PWD/.biomaster-check/missing/matrix.txt"',
    expectedFiles: [{ name: 'matrix.cool', extensions: ['.cool'] }],
    produced: ['matrix.txt'],
    absent: ['matrix.cool'],
    ok: false,
    diffKinds: ['missing'],
    needsPlanUpdate: true,
    feedbackText: '[missing]',
    feedbackRx: /\[missing\][\s\S]*plan update required/i,
    feedbackLabel: '缺件反馈应含 missing 明细与计划回写要求',
  })
}