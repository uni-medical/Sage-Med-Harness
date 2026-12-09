// Independent acceptance check for the CLH four-stage orchestration Entry.
// This file does not import the generated self-tests, does not simulate DSH
// services, and does not replace the plugin. runtimeCheck drives the installed
// service through a real profile context; integrationCheck drives the same
// mechanism inside a real Agent task and inspects the real model request.

const PREFIX = 'clhPipeline'
const SERVICE = `${PREFIX}Orchestrator`

function isFunction(value) {
  return typeof value === 'function'
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Deterministic rendezvous: each worker waits until `target` workers have
// arrived (or a short timeout), so the measured peak is not timing-dependent.
function gate(target, timeoutMs = 750) {
  let arrived = 0
  let release
  const ready = new Promise((resolve) => {
    release = resolve
  })
  return async function hold() {
    arrived += 1
    if (arrived >= target) release()
    await Promise.race([ready, delay(timeoutMs)])
  }
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function messagesText(messages) {
  return (Array.isArray(messages) ? messages : []).map((m) => textOf(m?.content)).join('\n')
}

function systemMessagesText(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m?.role === 'system')
    .map((m) => textOf(m?.content))
    .join('\n')
}

function occurrences(haystack, pattern) {
  return (haystack.match(pattern) ?? []).length
}

function snippetFor(code) {
  switch (code) {
    case 'A22.7':
      return 'A22.7 cutaneous anthrax suspected.'
    case 'A22.8':
      return 'A22.8 other anthrax.'
    case 'T81.44':
      return 'T81.44 infection after procedure.'
    case 'I10':
      return 'I10 essential hypertension.'
    case 'Z00':
      return 'Z00 general examination.'
    case 'J45.9':
      return 'J45.9 asthma.'
    default:
      throw new Error(`unexpected code ${code}`)
  }
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration')
  assert.ok(ctx && typeof ctx.systemPrompt?.assemble === 'function', '真实 systemPrompt 服务应可用')
  assert.ok(ctx.reflect && isFunction(ctx.reflect.get), '真实 ctx.reflect 应可用')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', `插件应提供 ${SERVICE} 服务`)
  assert.equal(service.name, SERVICE)
  assert.ok(isFunction(service.run), '服务必须提供 run()')
  assert.ok(isFunction(service.status), '服务必须提供 status()')
  assert.ok(service.config && typeof service.config === 'object', '服务必须暴露 config')
  assert.equal(service.config.maxConcurrency, 4, '默认并发上限应为 4')
  assert.equal(service.config.topTerms, 10, '每片段默认应取前 10 个索引词条')

  await assert.rejects(
    () => service.run({ note: '   ', stages: {} }),
    (error) => error instanceof Error && /note/i.test(error.message),
    '空 note 应被拒绝',
  )

  const codes = ['A22.7', 'A22.8', 'T81.44', 'I10', 'Z00', 'J45.9']
  const snippets = codes.map(snippetFor)
  const note = ['Patient note:', ...snippets].join('\n')
  const fabricated = 'A41.9 sepsis not present in note'
  const empty = ''
  const duplicate = snippets[0]

  const phase = []
  const retrieveInputs = []
  const navigateInputs = []
  const validateInputs = []
  const guidelineInputs = []
  const instructionalInputs = []
  const reconcileInputs = []
  let retrieveCalls = 0
  let navigateCalls = 0
  let guidelineCalls = 0
  let validateCalls = 0
  let instructionalCalls = 0
  let reconcileCalls = 0
  let activeStage2 = 0
  let peakStage2 = 0
  let activeStage3 = 0
  let peakStage3 = 0
  const hold2 = gate(Math.min(service.config.maxConcurrency, snippets.length))
  const hold3 = gate(Math.min(service.config.maxConcurrency, 5))

  const stages = {
    async extractEvidence({ note: received }) {
      phase.push('extractEvidence')
      assert.equal(received, note)
      return [...snippets, duplicate, fabricated, empty]
    },
    async retrieveTerms({ snippet, topK }) {
      phase.push('retrieveTerms')
      retrieveCalls += 1
      retrieveInputs.push({ snippet, topK })
      return Array.from({ length: topK }, (_, index) => ({ term: `term-${index + 1}` }))
    },
    async navigateIndex(input) {
      phase.push('navigateIndex')
      navigateCalls += 1
      navigateInputs.push(input)
      activeStage2 += 1
      peakStage2 = Math.max(peakStage2, activeStage2)
      try {
        await hold2()
        const code = codes[snippets.indexOf(input.snippet)]
        if (code === 'A22.7') return { term: 'anthrax', codes: ['A22.7'] }
        if (code === 'A22.8') return { term: 'anthrax', codes: ['a22.7', 'A22.8'] }
        return { term: 'term', codes: [code] }
      } finally {
        activeStage2 -= 1
      }
    },
    async loadChapterGuidelines({ chapter }) {
      phase.push('loadChapterGuidelines')
      guidelineCalls += 1
      guidelineInputs.push(chapter)
      return `guidelines for ${chapter}`
    },
    async validateTabular(input) {
      phase.push('validateTabular')
      validateCalls += 1
      validateInputs.push({ ...input })
      activeStage3 += 1
      peakStage3 = Math.max(peakStage3, activeStage3)
      try {
        await hold3()
        assert.equal(input.note, note)
        assert.equal(input.guidelines, `guidelines for ${input.chapter}`)
        return [...input.candidateCodes]
      } finally {
        activeStage3 -= 1
      }
    },
    async loadInstructionalNotes({ codes: tentative }) {
      phase.push('loadInstructionalNotes')
      instructionalCalls += 1
      instructionalInputs.push([...tentative])
      return 'instructional notes for tentative codes'
    },
    async reconcile(input) {
      phase.push('reconcile')
      reconcileCalls += 1
      reconcileInputs.push({ ...input, tentativeCodes: [...input.tentativeCodes] })
      return ['T81.44', 'Z00', 'A22.7', 'I10']
    },
  }

  const result = await service.run({ note, stages })

  assert.deepEqual(result.snippets, snippets, '六个原文片段应按输入顺序全部接受')
  assert.equal(result.failures.length, 2, '伪造片段与空片段应各记录一次失败')
  assert.ok(
    result.failures.some((failure) => JSON.stringify(failure).includes('fabricated')),
    '非原文片段必须被拒绝并记录',
  )
  assert.ok(
    result.failures.some((failure) => failure?.snippet === '' || /empty/i.test(String(failure?.reason))),
    '空片段必须被拒绝并记录',
  )
  assert.equal(retrieveCalls, snippets.length, '每个片段都应调用一次检索')
  assert.equal(navigateCalls, snippets.length, '每个片段都应调用一次索引导航')
  assert.equal(guidelineCalls, 5, '五个章节组应各加载一次指南')
  assert.equal(validateCalls, 5, '五个章节组应各校验一次')
  assert.equal(instructionalCalls, 1, '协调前应加载一次说明注记')
  assert.equal(reconcileCalls, 1, '合并后应只协调一次')
  assert.equal(peakStage2, Math.min(service.config.maxConcurrency, snippets.length), '阶段 2 实际并发应达到配置上限')
  assert.equal(peakStage3, Math.min(service.config.maxConcurrency, 5), '阶段 3 实际并发应达到配置上限')

  for (const input of retrieveInputs) {
    assert.equal(input.topK, service.config.topTerms, '检索阶段必须收到前 N 个词条的上限')
    assert.ok(snippets.includes(input.snippet), '检索只应针对已接受的原文片段')
  }
  assert.deepEqual(
    result.candidateCodes,
    ['A22.7', 'A22.8', 'T81.44', 'I10', 'Z00', 'J45.9'],
    '候选编码应跨片段去重并保持首次出现顺序',
  )
  assert.deepEqual(
    result.chapterGroups.map((group) => group.chapter),
    ['A22', 'T81', 'I10', 'Z00', 'J45'],
    '候选编码应按 ICD 章节前缀分组',
  )
  assert.deepEqual(
    [...new Set(validateInputs.map((input) => input.chapter))].sort(),
    ['A22', 'I10', 'J45', 'T81', 'Z00'],
    '每个章节组都应送入校验器',
  )
  assert.deepEqual(
    validateInputs.find((input) => input.chapter === 'A22')?.candidateCodes,
    ['A22.7', 'A22.8'],
    '同一章节的候选编码应一起校验',
  )
  assert.deepEqual(
    instructionalInputs[0],
    ['A22.7', 'A22.8', 'T81.44', 'I10', 'Z00', 'J45.9'],
    '说明注记应针对合并后的暂定编码加载',
  )
  assert.equal(reconcileInputs[0].note, note)
  assert.equal(reconcileInputs[0].instructionalNotes, 'instructional notes for tentative codes')
  assert.deepEqual(
    reconcileInputs[0].tentativeCodes,
    ['A22.7', 'A22.8', 'T81.44', 'I10', 'Z00', 'J45.9'],
    '协调器应收到合并后的暂定编码',
  )
  assert.deepEqual(result.finalCodes, ['T81.44', 'Z00', 'A22.7', 'I10', 'A22.8', 'J45.9'], '最终编码应遵循协调器顺序、去重并补回遗漏项')

  const status = service.status()
  assert.equal(status.lastStage, 'completed')
  assert.equal(status.lastFinalCount, 6)
  assert.equal(status.lastFailureCount, 2)

  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(assembled.contexts), '提示组装应返回 contexts')
  const promptText = assembled.contexts.map((context) => String(context?.text ?? '')).join('\n')
  assert.match(promptText, /stage[^\n]*completed/i, '提示上下文应反映完成阶段')
  assert.match(promptText, /concurr[^\n]*4/i, '提示上下文应包含并发上限')
  assert.match(promptText, /final[^\n]*6/i, '提示上下文应包含最终编码数量')
  assert.match(promptText, /fail[^\n]*2/i, '提示上下文应包含失败数量')

  // Error propagation: a stage-2 failure must abort later stages and be visible.
  let laterStageCalls = 0
  await assert.rejects(
    () =>
      service.run({
        note,
        stages: {
          extractEvidence: async () => [snippets[2]],
          retrieveTerms: async () => [],
          navigateIndex: async () => {
            throw new Error('navigate boom')
          },
          loadChapterGuidelines: async () => {
            laterStageCalls += 1
            return ''
          },
          validateTabular: async () => {
            laterStageCalls += 1
            return []
          },
          loadInstructionalNotes: async () => {
            laterStageCalls += 1
            return ''
          },
          reconcile: async () => {
            laterStageCalls += 1
            return []
          },
        },
      }),
    /navigate boom/,
    '阶段 2 错误必须向上传播',
  )
  assert.equal(laterStageCalls, 0, '阶段 2 失败后不得继续执行阶段 3/4')
  assert.equal(service.status().lastStage, 'failed', '失败必须记录为 failed')
  const failedPrompt = await ctx.systemPrompt.assemble({})
  const failedText = failedPrompt.contexts.map((context) => String(context?.text ?? '')).join('\n')
  assert.match(failedText, /stage[^\n]*failed/i, '提示上下文应反映失败状态')

  // Abort between stages: an aborted signal must stop before stage 2 starts.
  const controller = new AbortController()
  let stage2AfterAbort = 0
  await assert.rejects(
    () =>
      service.run({
        note,
        signal: controller.signal,
        stages: {
          extractEvidence: async () => {
            controller.abort()
            return [snippets[2]]
          },
          retrieveTerms: async () => {
            stage2AfterAbort += 1
            return []
          },
          navigateIndex: async () => {
            stage2AfterAbort += 1
            return { term: null, codes: [] }
          },
          loadChapterGuidelines: async () => {
            stage2AfterAbort += 1
            return ''
          },
          validateTabular: async () => {
            stage2AfterAbort += 1
            return []
          },
          loadInstructionalNotes: async () => {
            stage2AfterAbort += 1
            return ''
          },
          reconcile: async () => {
            stage2AfterAbort += 1
            return []
          },
        },
      }),
    (error) => error?.name === 'AbortError' || /abort/i.test(String(error?.message)),
    '中止信号必须停止管道',
  )
  assert.equal(stage2AfterAbort, 0, '中止后不得启动阶段 2')
  assert.equal(service.status().lastStage, 'failed', '中止必须记录为 failed')
  const abortedPrompt = await ctx.systemPrompt.assemble({})
  const abortedText = abortedPrompt.contexts.map((context) => String(context?.text ?? '')).join('\n')
  assert.match(abortedText, /stage[^\n]*failed/i, '提示上下文应反映中止后的失败状态')
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration')
  assert.ok(isFunction(runTask), '集成检查需要真实 runTask')
  assert.ok(ctx && isFunction(ctx.systemPrompt?.assemble), '真实 systemPrompt 服务应可用')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && isFunction(service.run), `真实服务 ${SERVICE} 应可用`)
  const cfg = service.config
  const first = 'A22.7 cutaneous anthrax suspected.'
  const second = 'T81.44 infection after procedure.'
  const note = ['Patient note:', first, second].join('\n')
  const fabricated = 'A41.9 sepsis not present in note'

  const trace = {
    phases: [],
    retrieve: 0,
    navigate: 0,
    guideline: 0,
    validate: 0,
    instructional: 0,
    reconcile: 0,
    hostTools: 0,
    hostPrompt: 0,
  }
  let active2 = 0
  let peak2 = 0
  let active3 = 0
  let peak3 = 0
  const hold2 = gate(Math.min(cfg.maxConcurrency, 2))
  const hold3 = gate(Math.min(cfg.maxConcurrency, 2))

  function agentTools(agent) {
    trace.hostTools += 1
    const definitions = ctx.tools.definitions(agent)
    assert.ok(Array.isArray(definitions), '真实 tools.definitions(agent) 应返回工具数组')
    return definitions
  }

  async function promptAssembly() {
    trace.hostPrompt += 1
    const assembly = await ctx.systemPrompt.assemble({})
    assert.ok(Array.isArray(assembly.contexts), '真实提示组装应返回 contexts')
    return assembly
  }

  const stages = {
    async extractEvidence({ note: received }) {
      trace.phases.push('extractEvidence')
      assert.equal(received, note)
      agentTools(agent)
      return [first, second, fabricated]
    },
    async retrieveTerms({ snippet, topK }) {
      trace.phases.push('retrieveTerms')
      trace.retrieve += 1
      assert.ok([first, second].includes(snippet))
      assert.equal(topK, cfg.topTerms)
      await promptAssembly()
      return Array.from({ length: topK }, (_, index) => ({ term: `term-${index + 1}` }))
    },
    async navigateIndex({ snippet, terms }) {
      trace.phases.push('navigateIndex')
      trace.navigate += 1
      assert.equal(terms.length, cfg.topTerms)
      active2 += 1
      peak2 = Math.max(peak2, active2)
      try {
        await hold2()
        agentTools(agent)
        return snippet === first
          ? { term: 'anthrax', codes: ['a22.7'] }
          : { term: 'infection', codes: ['t81.44'] }
      } finally {
        active2 -= 1
      }
    },
    async loadChapterGuidelines({ chapter }) {
      trace.phases.push('loadChapterGuidelines')
      trace.guideline += 1
      await promptAssembly()
      return `guidelines for ${chapter}`
    },
    async validateTabular({ note: received, chapter, guidelines, candidateCodes }) {
      trace.phases.push('validateTabular')
      trace.validate += 1
      assert.equal(received, note)
      assert.equal(guidelines, `guidelines for ${chapter}`)
      active3 += 1
      peak3 = Math.max(peak3, active3)
      try {
        await hold3()
        agentTools(agent)
        return [...candidateCodes]
      } finally {
        active3 -= 1
      }
    },
    async loadInstructionalNotes({ codes }) {
      trace.phases.push('loadInstructionalNotes')
      trace.instructional += 1
      assert.ok(Array.isArray(codes) && codes.length === 2)
      await promptAssembly()
      return 'instructional notes for tentative codes'
    },
    async reconcile({ note: received, instructionalNotes, tentativeCodes }) {
      trace.phases.push('reconcile')
      trace.reconcile += 1
      assert.equal(received, note)
      assert.equal(instructionalNotes, 'instructional notes for tentative codes')
      assert.ok(Array.isArray(tentativeCodes) && tentativeCodes.length === 2)
      agentTools(agent)
      return ['t81.44', 'A22.7']
    },
  }

  const userPrompt = '请根据当前 CLH 管道状态说明阶段、并发上限、最终编码数量与失败数量。'
  const modelReply = 'CLH 管道已完成，最终 2 个编码，1 个片段失败。'
  let agent
  let outcome
  const result = await runTask({
    prompt: userPrompt,
    responses: [modelReply],
    async before(created) {
      agent = created
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent')
      // The pipeline must run inside the real task so its completion state is
      // visible to the same agent's real model request.
      outcome = await service.run({ note, stages })
    },
    async after() {
      assert.ok(agent, 'Agent 应已创建')
    },
  })

  assert.ok(outcome, '真实任务内应执行完管道')
  assert.deepEqual(outcome.finalCodes, ['T81.44', 'A22.7'], '协调结果应去重并保持协调器顺序')
  assert.equal(outcome.failures.length, 1, '伪造片段应记录一次失败')
  assert.ok(JSON.stringify(outcome.failures).includes('fabricated'), '失败记录应包含被拒绝的伪造片段')
  assert.equal(trace.retrieve, 2)
  assert.equal(trace.navigate, 2)
  assert.equal(trace.guideline, 2)
  assert.equal(trace.validate, 2)
  assert.equal(trace.instructional, 1)
  assert.equal(trace.reconcile, 1)
  assert.equal(peak2, Math.min(cfg.maxConcurrency, 2), '真实任务中阶段 2 应并行执行')
  assert.equal(peak3, Math.min(cfg.maxConcurrency, 2), '真实任务中阶段 3 应按章节并行执行')
  assert.ok(trace.hostTools >= 4, '各阶段应实际调用宿主 tools 服务')
  assert.ok(trace.hostPrompt >= 3, '各阶段应实际调用宿主 systemPrompt 服务')

  const order = [
    'extractEvidence',
    'retrieveTerms',
    'loadChapterGuidelines',
    'validateTabular',
    'loadInstructionalNotes',
    'reconcile',
  ]
  let cursor = -1
  for (const name of order) {
    const index = trace.phases.indexOf(name)
    assert.ok(index > cursor, `阶段顺序应为 ${order.join(' -> ')}，实际为 ${trace.phases.join(',')}`)
    cursor = index
  }

  assert.equal(service.status().lastStage, 'completed')
  assert.equal(service.status().lastFinalCount, 2)
  assert.equal(service.status().lastFailureCount, 1)

  const requests = Array.isArray(result.requests) ? result.requests : []
  assert.ok(requests.length >= 1, '真实模型请求应已发出')
  const request = requests[0]
  const systemText = systemMessagesText(request.messages)
  assert.match(systemText, /stage[^\n]*completed/i, '真实模型请求应包含完成状态')
  assert.match(systemText, /concurr[^\n]*4/i, '真实模型请求应包含并发上限')
  assert.match(systemText, /final[^\n]*2/i, '真实模型请求应包含最终编码数量')
  assert.match(systemText, /fail[^\n]*1/i, '真实模型请求应包含失败数量')
  assert.equal(
    occurrences(systemText, /maxConcurrency\s*[:=]\s*4/gi),
    1,
    '同一真实系统提示中状态上下文只能出现一次',
  )

  const promptText = messagesText(request.messages)
  assert.ok(promptText.includes(userPrompt), '真实请求应包含用户输入')
  const userEvents = (result.events ?? []).filter((event) => event.type === 'user/message')
  const surfaceInputs = userEvents.filter((event) => event.data?.source?.kind === 'user')
  assert.equal(surfaceInputs.length, 1, '真实用户输入应只有一条，宿主上下文不计入')
  assert.ok(textOf(surfaceInputs[0].data.content).includes(userPrompt))

  const assistantText = (result.events ?? [])
    .filter((event) => event.type === 'assistant/message')
    .map((event) => textOf(event.data?.message?.content ?? event.data?.content))
    .join('\n')
  assert.ok(assistantText.includes(modelReply), '真实 Agent 的助手消息应包含模型响应')
  assert.ok(
    (result.events ?? []).some((event) => event.type === 'turn/end' && event.data?.reason?.kind === 'completed'),
    '真实 turn 应以 completed 结束',
  )
}