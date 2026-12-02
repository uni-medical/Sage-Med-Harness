// 独立验收：结构化评估与修复反馈（evaluationFeedback）。不导入插件自测，不伪造 ctx。
const SERVICE = 'healthflowEvalFeedback'
const HEADER = '[repair-constraints]'

function sorted(values) {
  return [...values].sort()
}

function userText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    if (!message || message.role !== 'user' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function countEvents(events, types) {
  return events.filter((event) => types.includes(event.type)).length
}

/**
 * 数据：真实 DSH Profile 中的原生 session 与真实服务。
 * 算法：逐项核对 Eq.3 写回集合、阈值边界、重试预算与真实事件计数。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId required')

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc, 'service ' + SERVICE + ' must be provided by the entry')
  for (const method of ['stats', 'evaluate', 'trajectoryReflection']) {
    assert.equal(typeof svc[method], 'function', SERVICE + '.' + method + ' must be callable')
  }

  const cwd = process.cwd()
  // ---- 真实会话事件累积 ----
  const s1 = ctx.sessions.create(undefined, { meta: { cwd } })
  s1.append('turn/start', { turn: 1 })
  s1.append('step/start', { turn: 1, step: 1 })
  s1.append('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'todo_write', arguments: '{"todos":[]}' })
  s1.append('tool/result', {
    turn: 1,
    step: 1,
    message: {
      id: 'tool-result-1',
      role: 'tool',
      toolCallId: 'call-1',
      source: { kind: 'tool', callId: 'call-1' },
      content: [{ type: 'text', text: 'ok' }],
    },
  }, { surfaceOp: 'append' })
  s1.append('step/end', { turn: 1, step: 1 })
  s1.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const stats = svc.stats(s1.id)
  assert.equal(stats.events, 6, 'six appended events must be observed, got ' + stats.events)
  assert.equal(stats.steps, 2, 'step/start + step/end must count as two step events')
  assert.equal(stats.turns, 2, 'turn/start + turn/end must count as two turn events')

  // 每会话独立累积：另一个会话的事件不能混入 s1
  const s2 = ctx.sessions.create(undefined, { meta: { cwd } })
  s2.append('turn/start', { turn: 1 })
  assert.equal(svc.stats(s2.id).events, 1)
  assert.equal(svc.stats(s1.id).events, 6, 's1 stats must be isolated from s2')

  // ---- 干净尝试：score=1，success，且 Eq.3 success 写回集合 ----
  const clean = svc.evaluate(s1.id, {
    requiredArtifacts: ['report.md', 'fig1.png'],
    producedArtifacts: ['report.md', 'fig1.png'],
    runtimeErrors: [],
    signals: { splitUnit: 'patient', cohortRuleConsistent: true, missingnessHandled: true, aggregationPlausible: true, targetColumn: 'Outcome', analyzedTarget: 'Outcome' },
  })
  assert.equal(clean.attempt, 1)
  assert.equal(clean.status, 'success')
  assert.equal(clean.failureType, 'none')
  assert.equal(clean.score, 1)
  assert.equal(clean.retryable, false)
  assert.equal(clean.terminal, true)

  const successReflection = svc.trajectoryReflection(s1.id, [])
  assert.equal(successReflection.outcomeClass, 'success')
  assert.deepEqual(sorted(successReflection.permissibleMemoryTypes), ['code_snippet', 'dataset_anchor', 'workflow'], 'Eq.3 success writeback set')

  // ---- 缺失产物：独立计数 2 个缺失，分数 1-0.3=0.7 ----
  const missing = svc.evaluate(s1.id, {
    requiredArtifacts: ['report.md', 'fig1.png', 'table1.csv'],
    producedArtifacts: ['report.md'],
    runtimeErrors: [],
    signals: { splitUnit: 'patient' },
  })
  assert.equal(missing.attempt, 2)
  assert.equal(missing.failureType, 'missing_artifact')
  assert.equal(missing.missingArtifacts.length, 2)
  assert.deepEqual(sorted(missing.missingArtifacts), ['fig1.png', 'table1.csv'])
  assert.equal(missing.score, 0.7)
  assert.equal(missing.status, 'needs_retry')
  assert.equal(missing.retryable, true)
  assert.ok(missing.repairInstructions.some((r) => typeof r === 'string' && r.includes('fig1.png')), 'missing artifact must appear in explicit repair instructions')

  // ---- 阈值边界：默认 0.8，0.79 不通过，0.8 恰好通过 ----
  const below = svc.evaluate(s2.id, { requiredArtifacts: [], producedArtifacts: [], runtimeErrors: [], signals: {}, score: 0.79 })
  assert.equal(below.attempt, 1)
  assert.equal(below.failureType, 'none')
  assert.equal(below.score, 0.79)
  assert.equal(below.status, 'needs_retry', 'score below threshold 0.8 must not be success')

  const at = svc.evaluate(s2.id, { requiredArtifacts: [], producedArtifacts: [], runtimeErrors: [], signals: {}, score: 0.8 })
  assert.equal(at.attempt, 2)
  assert.equal(at.score, 0.8)
  assert.equal(at.status, 'success', 'score at threshold 0.8 is success')
  assert.equal(at.retryable, false)

  const recovered = svc.trajectoryReflection(s2.id, ['workflow', 'dataset_anchor'])
  assert.equal(recovered.outcomeClass, 'recovered')
  assert.deepEqual(sorted(recovered.permissibleMemoryTypes), ['safeguard', 'workflow'], 'recovered keeps safeguards plus only procedure types supported by the corrected trajectory')

  // ---- 方法学失效、重试预算与终止 ----
  const s3 = ctx.sessions.create(undefined, { meta: { cwd } })
  const a1 = svc.evaluate(s3.id, {
    requiredArtifacts: ['report.md'],
    producedArtifacts: ['report.md'],
    runtimeErrors: [],
    signals: { perfectTestMetrics: true, testAuroc: 1.0, testAuprc: 1.0, validationLoss: 0.001, splitUnit: 'patient' },
  })
  assert.equal(a1.attempt, 1)
  assert.equal(a1.status, 'needs_retry')
  assert.equal(a1.failureType, 'methodological_violation')
  assert.deepEqual(sorted(a1.violatedConstraints), ['target_leakage'])
  assert.equal(a1.score, 0.75)
  assert.equal(a1.retryable, true)
  assert.equal(a1.terminal, false)
  assert.equal(a1.repairInstructions.length, 3, 'leakage verdict must carry three explicit constraints')
  assert.ok(a1.repairInstructions.every((r) => typeof r === 'string' && r.length > 0))
  assert.ok(a1.repairInstructions.some((r) => /train/i.test(r)), 'repair must constrain fitting to train data')
  assert.ok(a1.repairInstructions.some((r) => /split|partition/i.test(r)), 'repair must constrain split preservation')

  const a2 = svc.evaluate(s3.id, {
    requiredArtifacts: [],
    producedArtifacts: [],
    runtimeErrors: [],
    signals: { splitUnit: 'row', cohortRuleConsistent: false },
  })
  assert.equal(a2.attempt, 2)
  assert.deepEqual(sorted(a2.violatedConstraints), ['cohort_definition', 'patient_level_split'])
  assert.equal(a2.score, 0.5)
  assert.equal(a2.status, 'needs_retry')
  assert.equal(a2.retryable, true)

  const a3 = svc.evaluate(s3.id, { requiredArtifacts: ['report.md'], producedArtifacts: [], runtimeErrors: [], signals: {} })
  assert.equal(a3.attempt, 3)
  assert.equal(a3.status, 'failed', 'third attempt consumes maxAttempts and becomes terminal')
  assert.equal(a3.retryable, false)
  assert.equal(a3.terminal, true)

  const failedReflection = svc.trajectoryReflection(s3.id, ['workflow', 'code_snippet'])
  assert.equal(failedReflection.outcomeClass, 'failed')
  assert.deepEqual(sorted(failedReflection.permissibleMemoryTypes), ['safeguard'], 'Eq.3 failed writeback admits only safeguards')
  assert.equal(failedReflection.attempts, 3)

  // ---- 反例：方法学违规即使显式 score=1 也不能判成功 ----
  const s4 = ctx.sessions.create(undefined, { meta: { cwd } })
  const masked = svc.evaluate(s4.id, {
    requiredArtifacts: ['report.md'],
    producedArtifacts: ['report.md'],
    runtimeErrors: [],
    signals: { perfectTestMetrics: true },
    score: 1,
  })
  assert.equal(masked.score, 1)
  assert.equal(masked.failureType, 'methodological_violation')
  assert.equal(masked.status, 'needs_retry', 'success requires status=success AND score>=threshold, not score alone')

  // 工具调用计数：一次真实调用产生 tool/call + tool/result 两条会话事件，只能计为一次调用
  assert.equal(svc.stats(s1.id).toolCalls, 1, 'tool/result is the outcome of the same call and must not be counted as another tool call')
}

/**
 * 数据：真实 Agent 回合（runTask）+ 真实评价服务 + 从 verdict 生成的显式修复约束。
 * 算法：先由服务裁决失败尝试，再把 verdict 的约束注入下一条任务计划，核对请求正文与真实事件计数。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId required')
  assert.equal(typeof runTask, 'function', 'real Agent turns are required')

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc, 'service ' + SERVICE + ' must be provided by the entry')
  assert.equal(typeof svc.evaluate, 'function')

  const prompt = '重跑 EHR 分析：按既有 train/validation/test 划分训练结局模型，输出 report.md 与 fig1.png。'
  let firstVerdict = null

  const result = await runTask({
    prompt,
    responses: ['已按注入的修复约束重建流程：仅在训练集拟合预处理器与聚类，保留既有划分，并补齐 report.md 与 fig1.png。'],
    before: (agent) => {
      firstVerdict = svc.evaluate(agent.id, {
        requiredArtifacts: ['report.md', 'fig1.png'],
        producedArtifacts: ['report.md', 'fig1.png'],
        runtimeErrors: [],
        signals: { perfectTestMetrics: true, testAuroc: 1.0, testAuprc: 1.0, validationLoss: 0.001, splitUnit: 'patient' },
      })
      assert.equal(firstVerdict.status, 'needs_retry')
      assert.equal(firstVerdict.retryable, true)
      assert.equal(firstVerdict.failureType, 'methodological_violation')
      assert.deepEqual(sorted(firstVerdict.violatedConstraints), ['target_leakage'])
      assert.ok(firstVerdict.repairInstructions.length >= 2)

      const block = [
        HEADER + ' attempt=' + firstVerdict.attempt + ' failure=' + firstVerdict.failureType,
        'violated: ' + firstVerdict.violatedConstraints.join(', '),
        ...firstVerdict.repairInstructions.map((r) => '- ' + r),
      ].join('\n')
      agent.inject({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: block }],
        source: { kind: 'user' },
      })
    },
    after: (agent, { requests, events }) => {
      assert.equal(requests.length, 1, 'the single real turn must make exactly one model request')
      const text = userText(requests[0])
      assert.ok(text.includes(prompt), 'the real task prompt must reach the model')
      assert.ok(text.includes(HEADER + ' attempt=1 failure=methodological_violation'), 'service verdict must enter the next plan context')
      assert.ok(text.includes('target_leakage'), 'violated constraint must be model-visible')
      assert.ok(text.includes('train only'), 'explicit repair instruction must be model-visible')

      // 真实 Agent 事件由插件按会话累积，独立计数后逐项比对
      const stats = svc.stats(agent.id)
      const expectedSteps = countEvents(events, ['step/start', 'step/end'])
      const expectedTurns = countEvents(events, ['turn/start', 'turn/end'])
      assert.ok(expectedSteps > 0, 'real agent events must include step boundaries')
      assert.equal(stats.steps, expectedSteps, 'plugin steps must match real step events')
      assert.equal(stats.turns, expectedTurns, 'plugin turns must match real turn events')
      assert.equal(stats.toolCalls, countEvents(events, ['tool/call']))
      assert.ok(stats.events >= events.length, 'every captured session event must be observed at least once')

      // 修复后的第二次尝试成功，追踪整条轨迹的写回权限
      const second = svc.evaluate(agent.id, {
        requiredArtifacts: ['report.md', 'fig1.png'],
        producedArtifacts: ['report.md', 'fig1.png'],
        runtimeErrors: [],
        signals: { splitUnit: 'patient', cohortRuleConsistent: true, missingnessHandled: true, aggregationPlausible: true, targetColumn: 'Outcome', analyzedTarget: 'Outcome' },
      })
      assert.equal(second.attempt, 2)
      assert.equal(second.status, 'success')

      const reflection = svc.trajectoryReflection(agent.id, ['workflow', 'dataset_anchor'])
      assert.equal(reflection.outcomeClass, 'recovered')
      assert.equal(reflection.attempts, 2)
      assert.deepEqual(sorted(reflection.permissibleMemoryTypes), ['safeguard', 'workflow'])
    },
  })

  assert.equal(result.requests.length, 1)
  assert.ok(firstVerdict, 'service verdict must be produced before the real turn')
}