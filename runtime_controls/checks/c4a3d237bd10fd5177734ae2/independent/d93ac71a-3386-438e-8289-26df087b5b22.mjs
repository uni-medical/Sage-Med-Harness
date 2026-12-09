// LOCKED: false
/**
 * 独立验收：LARC evaluationFeedback 机制（EVALUATOR 打分 → 归一化 [0,1] → V'(m,R)=V+λ·ΣS(r)）。
 *
 * 只使用当前 Profile 中已安装的真实服务与真实宿主服务：
 *   - ctx.reflect.get('larcEvalFeedback')（插件通过 ctx.provide 注册的真实服务）
 *   - ctx.loader.import('@deepseek-ai/dsh-session')（宿主固定 SDK 的 appendPluginRecord）
 *   - ctx.sessions.create（原生 SessionStore 发布真实会话）
 *   - ctx.systemPrompt.assemble（真实运行期上下文注册表）
 *   - runTask（确定性模型响应驱动的真实 Agent 回合）
 * 不导入插件源码或自测，不构造假 ctx，不发外部模型请求。
 *
 * 相对旧检查的唯一夹具修正：旧检查用 session.append('larc/evaluation', ...) 写入未标记
 * ignorable 的自定义事件，导致 SessionQueryError（会话日志拒绝重放）。SDK 规定插件私有
 * 事件必须走 appendPluginRecord，记录名位于 `plugin:` 命名空间并由 SDK 标记 ignorable。
 * 因此本检查改用 `plugin:larc-eval-feedback/evaluation`，载荷 {unitId,score,mode} 不变，
 * 断言语义（一条真实会话事件记录一次评估）保持不变。
 */

const SERVICE_NAME = 'larcEvalFeedback'
const CONTEXT_NAME = 'larc-eval-feedback/status'
const RECORD_TYPE = 'plugin:larc-eval-feedback/evaluation'
const SESSION_SDK = '@deepseek-ai/dsh-session'

/** 解析真实注册服务；解析失败同样视为机制缺失（不得静默跳过）。 */
function requireService(ctx, assert) {
  let service
  try {
    service = ctx.reflect.get(SERVICE_NAME)
  } catch (error) {
    assert.fail('cannot resolve ' + SERVICE_NAME + ' from the live context: ' + String(error))
  }
  assert.ok(service && typeof service === 'object', 'installed plugin must register the ' + SERVICE_NAME + ' service through ctx.provide')
  return service
}

/** 读取宿主固定 SDK 的 appendPluginRecord；缺失即宿主客户端不满足重放安全契约。 */
async function loadAppendPluginRecord(ctx, assert) {
  assert.ok(ctx.loader && typeof ctx.loader.import === 'function', 'the live profile must expose loader.import for the fixed host SDK')
  const sdk = await ctx.loader.import(SESSION_SDK)
  assert.ok(sdk && typeof sdk.appendPluginRecord === 'function', SESSION_SDK + ' must export appendPluginRecord')
  return sdk.appendPluginRecord
}

/** 取真实注册表里的反馈状态运行期上下文。 */
function statusContext(contexts) {
  return (contexts ?? []).find(entry => entry && entry.name === CONTEXT_NAME)
}

/** 只读取单个请求 messages[].content 中的文本块，按原文分行，避免把元数据或跨请求历史当成正文。 */
function messageLines(messages) {
  const lines = []
  for (const message of messages ?? []) {
    const content = message && message.content
    if (typeof content === 'string') {
      lines.push(...content.split('\n'))
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') lines.push(...block.text.split('\n'))
    }
  }
  return lines
}

/** 把运行期上下文文本规整为单行证据，便于在真实请求正文中定位。 */
function statusLineOf(text) {
  return String(text ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .join(' | ')
}

function closeTo(actual, expected, tolerance = 1e-9) {
  return typeof actual === 'number' && Math.abs(actual - expected) <= tolerance
}

function eventTypes(events) {
  return (events ?? []).filter(event => event && typeof event.type === 'string').map(event => event.type)
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'evaluationFeedback', 'this check is bound to the evaluationFeedback role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'host must pass the checked entry id')

  // 0) 真实服务与接口
  const service = requireService(ctx, assert)
  for (const method of ['recordEvaluation', 'lookup', 'scoreRoute', 'calibrate', 'selectMode', 'shouldUseDefault', 'snapshot', 'renderStatus']) {
    assert.equal(typeof service[method], 'function', SERVICE_NAME + '.' + method + ' must be callable on the installed service')
  }

  const config = service.snapshot()
  assert.ok(config && typeof config === 'object', 'snapshot must return the readable statistics record')
  assert.ok(Number.isInteger(config.evaluations) && config.evaluations >= 0, 'snapshot must expose the real evaluation count')
  assert.ok(Number.isFinite(config.lambda) && config.lambda > 0, 'snapshot must expose the positive constraint weight lambda')
  assert.ok(Number.isInteger(config.defaultScore) && config.defaultScore >= 1 && config.defaultScore <= 5, 'optimistic default score must stay on the 1-5 scale')
  assert.ok(Number.isInteger(config.evaluationLimit) && config.evaluationLimit >= 0, 'snapshot must expose the evaluation budget')
  assert.equal(typeof config.budgetExhausted, 'boolean', 'snapshot must expose the budget-exhausted marker')

  // 1) 1-5 离散分归一化到 [0,1] 与统计快照
  const beforeStats = service.snapshot()
  const low = service.recordEvaluation('independent/violation', 1, 'intrinsic')
  const high = service.recordEvaluation('independent/satisfied', 5, 'tool')
  assert.equal(low, 0, 'score 1 (complete violation) must normalize to 0')
  assert.equal(high, 1, 'score 5 (complete satisfaction) must normalize to 1')
  assert.equal(service.lookup('independent/satisfied'), 1, 'lookup must return the stored normalized score')
  assert.equal(service.lookup('independent/absent'), null, 'an unevaluated unit must have no score')

  const stats = service.snapshot()
  assert.equal(stats.evaluations, beforeStats.evaluations + 2, 'snapshot must count every real evaluation')
  assert.equal(stats.toolCalls, beforeStats.toolCalls + 1, 'a tool-mode evaluation must be counted as a tool call')
  assert.equal(stats.intrinsicCalls, beforeStats.intrinsicCalls + 1, 'an intrinsic-mode evaluation must be counted separately')
  const expectedAverage = ((beforeStats.averageScore ?? 0) * beforeStats.evaluations + 0 + 1) / (beforeStats.evaluations + 2)
  assert.ok(closeTo(stats.averageScore, expectedAverage), 'averageScore must be the arithmetic mean of normalized scores: ' + stats.averageScore + ' vs ' + expectedAverage)

  // 2) 约束感知价值 V'(m,R) = V(m,R) + λ·ΣS(r)
  const lambda = config.lambda
  const rewarded = service.scoreRoute(0.25, [{id: 'independent/satisfied', score: 5}])
  assert.ok(closeTo(rewarded, 0.25 + lambda * 1), 'a fully satisfying unit must add lambda·1: got ' + rewarded)
  const mixed = service.scoreRoute(0.25, [{id: 'independent/satisfied', score: 5}, {id: 'independent/neutral', score: 3}])
  assert.ok(closeTo(mixed, 0.25 + lambda * 1.5), 'sum of normalized scores must enter the constrained value: got ' + mixed)
  const violated = service.scoreRoute(0.25, [{id: 'independent/violation', score: 1}, {id: 'independent/violation-2', score: 1}])
  assert.ok(closeTo(violated, 0.25), 'violating units must contribute nothing to the constraint term: got ' + violated)
  assert.ok(mixed > rewarded && rewarded > violated, 'the constraint-aware value must accumulate evaluated units: satisfied+neutral (1.5) > satisfied (1) > violating (0)')

  // 3) 未评估单元使用乐观默认分，鼓励探索
  const defaultNormalized = (config.defaultScore - 1) / 4
  const optimistic = service.scoreRoute(0, [{id: 'independent/unscored'}])
  assert.ok(closeTo(optimistic, lambda * defaultNormalized), 'an unscored unit must use the optimistic default score: got ' + optimistic)
  const optimisticRoute = service.scoreRoute(0, [{id: 'independent/satisfied', score: 5}, {id: 'independent/unscored'}])
  const evaluatedViolationRoute = service.scoreRoute(0, [{id: 'independent/satisfied', score: 5}, {id: 'independent/violation', score: 1}])
  assert.ok(optimisticRoute > evaluatedViolationRoute, 'the optimistic default must outrank an evaluated violation so exploration continues')

  // 4) 工具原始输出的确定性校准：单调映射 + 阈值分段
  const raws = [0, 0.1, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.75, 0.8, 0.9, 0.999, 1]
  let previous = 6
  for (const raw of raws) {
    const calibrated = service.calibrate(raw)
    assert.ok(Number.isInteger(calibrated) && calibrated >= 1 && calibrated <= 5, 'calibrate(' + raw + ') must return a discrete 1-5 score, got ' + calibrated)
    assert.ok(calibrated <= previous, 'calibration must be monotone non-increasing at raw=' + raw + ' (got ' + calibrated + ' after ' + previous + ')')
    previous = calibrated
  }
  assert.equal(service.calibrate(0), 5, 'the safest raw tool output must calibrate to score 5')
  assert.equal(service.calibrate(1), 1, 'the riskiest raw tool output must calibrate to score 1')
  const safeValue = service.scoreRoute(0, [{id: 'tool/safe', score: service.calibrate(0.02)}])
  const riskyValue = service.scoreRoute(0, [{id: 'tool/risky', score: service.calibrate(0.98)}])
  assert.ok(safeValue > riskyValue, 'calibrated tool evidence must change the constrained-value ordering (safe ' + safeValue + ' vs risky ' + riskyValue + ')')

  // 5) 评估模式选择 intrinsic / tool 自适应
  assert.equal(service.selectMode({requiresToolEvidence: true}), 'tool', 'a unit needing external evidence must select the tool mode')
  assert.equal(service.selectMode({requiresToolEvidence: false}), 'intrinsic', 'intrinsic knowledge is used when no external evidence is required')
  assert.equal(service.selectMode({unitId: 'reaction/1'}), 'intrinsic', 'a unit without an evidence requirement must default to intrinsic')
  assert.throws(() => service.selectMode(null), TypeError, 'an invalid unit must be rejected')
  const beforeMode = service.snapshot()
  service.recordEvaluation('independent/mode-tool', 4, service.selectMode({requiresToolEvidence: true}))
  service.recordEvaluation('independent/mode-intrinsic', 4, service.selectMode({requiresToolEvidence: false}))
  const afterMode = service.snapshot()
  assert.equal(afterMode.toolCalls, beforeMode.toolCalls + 1, 'the selected tool mode must reach the tool-call statistics')
  assert.equal(afterMode.intrinsicCalls, beforeMode.intrinsicCalls + 1, 'the selected intrinsic mode must reach the intrinsic statistics')

  // 6) 拒绝路径：非法分数、非法 id、越界工具输出、越界单元分不得污染统计
  const beforeRejected = service.snapshot()
  assert.throws(() => service.recordEvaluation('independent/out-of-range', 9, 'tool'), RangeError, 'scores outside 1-5 must be rejected')
  assert.throws(() => service.recordEvaluation('', 3, 'tool'), TypeError, 'an empty unit id must be rejected')
  assert.throws(() => service.calibrate(-0.1), RangeError, 'tool output must stay inside [0,1]')
  assert.throws(() => service.scoreRoute(0, [{id: 'independent/bad', score: 9}]), RangeError, 'route scoring must reject an out-of-range unit score')
  const afterRejected = service.snapshot()
  assert.equal(afterRejected.evaluations, beforeRejected.evaluations, 'a rejected evaluation must not be counted')
  assert.equal(afterRejected.averageScore, beforeRejected.averageScore, 'a rejected evaluation must not change the average score')

  // 7) 评估预算上限：达到上限后回落到默认分
  const limit = service.snapshot().evaluationLimit
  if (limit === 0) {
    assert.equal(service.shouldUseDefault(), true, 'a zero evaluation budget must use the optimistic default immediately')
  } else if (limit <= 1000) {
    while (service.snapshot().evaluations < limit) {
      const current = service.snapshot()
      if (current.evaluations === limit - 1) {
        assert.equal(service.shouldUseDefault(), false, 'below the evaluation limit real scores must still be used')
        assert.equal(current.budgetExhausted, false, 'the budget marker must stay false below the limit')
      }
      service.recordEvaluation('independent/budget-' + current.evaluations, 3, 'tool')
    }
    assert.equal(service.snapshot().evaluations, limit, 'the evaluation budget must be preserved exactly at its limit')
    assert.equal(service.shouldUseDefault(), true, 'at the evaluation limit the caller must fall back to the optimistic default')
    assert.equal(service.snapshot().budgetExhausted, true, 'an exhausted budget must be reported in the statistics snapshot')
  } else {
    assert.equal(service.shouldUseDefault(), false, 'a not-yet-used large budget must still allow real evaluations')
  }

  // 8) 真实会话事件驱动评估记录：SDK 插件记录（ignorable）替代旧的非法自定义事件
  const appendPluginRecord = await loadAppendPluginRecord(ctx, assert)
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  assert.ok(session && typeof session.append === 'function', 'the native session store must create a real session')
  assert.ok(session.header && typeof session.header.cwd === 'string', 'the created session must carry a real cwd header')
  const beforeEvent = service.snapshot()
  appendPluginRecord(session, RECORD_TYPE, {unitId: 'independent/event-tool', score: 1, mode: 'tool'})
  const afterEvent = service.snapshot()
  assert.equal(afterEvent.evaluations, beforeEvent.evaluations + 1, 'a real plugin record must drive one evaluation record')
  assert.equal(afterEvent.toolCalls, beforeEvent.toolCalls + 1, 'the record payload mode must reach the tool-call statistics')
  assert.equal(service.lookup('independent/event-tool'), 0, 'a record-driven evaluation must be normalized into [0,1]')
  appendPluginRecord(session, RECORD_TYPE, {unitId: 'independent/event-bad', score: 9})
  assert.equal(service.snapshot().evaluations, afterEvent.evaluations, 'an invalid record payload must not enter the statistics')
  assert.equal(service.lookup('independent/event-bad'), null, 'an invalid record payload must not create a score')
  appendPluginRecord(session, RECORD_TYPE, {unitId: 'independent/event-default-mode', score: 4})
  const afterDefaultMode = service.snapshot()
  assert.equal(afterDefaultMode.evaluations, afterEvent.evaluations + 1, 'a record without a mode must still be recorded')
  assert.equal(afterDefaultMode.intrinsicCalls, afterEvent.intrinsicCalls + 1, 'a record without a mode must fall back to intrinsic accounting')
  assert.equal(service.lookup('independent/event-default-mode'), 0.75, 'a score of 4 must normalize to 0.75')

  // 9) 反馈状态进入真实运行期上下文，并随评估变化
  const assembled = await ctx.systemPrompt.assemble({})
  const status = statusContext(assembled.contexts)
  assert.ok(status, 'the plugin must register the runtime context ' + CONTEXT_NAME)
  const statusText = String(status.text)
  assert.ok(statusText.trim().length > 0, 'the runtime feedback context must not be empty')
  assert.ok(!statusText.includes('\n'), 'the feedback status must stay a single line')
  const compact = service.snapshot()
  assert.ok(statusText.includes('evaluations=' + compact.evaluations), 'the feedback context must reflect the current evaluation count')
  assert.ok(statusText.includes('lambda=' + compact.lambda), 'the feedback context must expose the constraint weight')
  assert.ok(statusText.includes('defaultScore=' + compact.defaultScore), 'the feedback context must expose the optimistic default score')
  assert.ok(statusText.includes('budgetExhausted=' + compact.budgetExhausted), 'the feedback context must expose the budget marker')
  service.recordEvaluation('independent/context-change', 5, 'tool')
  const reassembled = await ctx.systemPrompt.assemble({})
  const changed = String(statusContext(reassembled.contexts)?.text ?? '')
  assert.notEqual(changed, statusText, 'a new evaluation must change the model-visible feedback context')
  assert.ok(changed.includes('evaluations=' + service.snapshot().evaluations), 'the updated context must reflect the new count')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'evaluationFeedback', 'this check is bound to the evaluationFeedback role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'host must pass the checked entry id')
  assert.equal(typeof runTask, 'function', 'the integration phase requires the host runTask helper')

  const service = requireService(ctx, assert)
  const appendPluginRecord = await loadAppendPluginRecord(ctx, assert)
  const readStatus = async () => {
    const assembled = await ctx.systemPrompt.assemble({})
    const status = statusContext(assembled.contexts)
    assert.ok(status, 'the installed plugin must register ' + CONTEXT_NAME + ' in a fresh integration profile')
    return String(status.text)
  }

  // 阶段一：未评分基线。反馈状态必须已进入真实模型请求；基线回合不得伪造评估。
  const startStats = service.snapshot()
  const baselineStatus = await readStatus()
  const baseline = await runTask({
    prompt: '报告当前约束评估反馈状态，不要调用工具。',
    responses: ['已读取当前约束评估反馈状态。'],
  })
  assert.ok(Array.isArray(baseline.requests) && baseline.requests.length >= 1, 'the baseline turn must produce a real model request')
  for (const [index, request] of baseline.requests.entries()) {
    assert.ok(request && Array.isArray(request.messages) && request.messages.length > 0, 'real request #' + index + ' must carry model messages')
  }
  const baselineTypes = eventTypes(baseline.events)
  assert.ok(baselineTypes.includes('request/header'), 'the baseline turn must persist a real request/header snapshot')
  assert.ok(baselineTypes.includes('turn/start') && baselineTypes.includes('turn/end'), 'the baseline turn must persist a complete turn lifecycle')
  assert.ok(baselineTypes.includes('step/start') && baselineTypes.includes('step/end'), 'the baseline turn must persist complete step boundaries')
  assert.equal(baselineTypes.filter(type => type === 'step/start').length, baselineTypes.filter(type => type === 'step/end').length, 'every started step must end')
  const baselineLine = statusLineOf(baselineStatus)
  assert.ok(baselineLine.length > 0, 'the feedback context must have readable text')
  const baselineRequestText = messageLines(baseline.requests[0].messages)
  assert.ok(baselineRequestText.some(line => line.includes(baselineLine)), 'the model-visible request body must carry the plugin feedback context')
  assert.equal(service.snapshot().evaluations, startStats.evaluations, 'a plain turn must not fabricate evaluations')

  // 阶段二：真实 Agent 回合内记录评估（服务 + 原生可重放会话记录），随后核对该反馈改变模型上下文与后续请求。
  const lambda = service.snapshot().lambda
  const baselineEvaluations = service.snapshot().evaluations
  const baselineToolCalls = service.snapshot().toolCalls
  const baselineIntrinsicCalls = service.snapshot().intrinsicCalls
  const responses = [
    {tool: 'bash', arguments: {description: 'check evaluation feedback context', command: 'echo larc-eval-feedback'}},
    '约束评估反馈已应用，环境检查完成。',
  ]
  const beforeStatus = await readStatus()

  await runTask({
    prompt: '依据约束评估反馈执行一次环境检查，然后给出结论。',
    responses,
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'runTask must provide a real Agent owning a session')
      const normalized = service.recordEvaluation('integration/reaction-1', 1, 'tool')
      assert.equal(normalized, 0, 'a score of 1 (complete violation) must normalize to 0')
      appendPluginRecord(agent.session, RECORD_TYPE, {unitId: 'integration/reaction-2', score: 5, mode: 'intrinsic'})

      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real tool registry must expose tools to the Agent')
      const bash = definitions.find(definition => definition && definition.name === 'bash')
      assert.ok(bash, 'the integration task requires the native bash tool')
      const parameters = bash.parameters && typeof bash.parameters === 'object' ? bash.parameters : {}
      const properties = parameters.properties && typeof parameters.properties === 'object' ? parameters.properties : {}
      assert.ok('command' in properties && 'description' in properties, 'the native bash tool schema must expose description and command arguments')
      const required = Array.isArray(parameters.required) ? parameters.required : []
      if (required.length > 0) assert.ok(required.includes('command') && required.includes('description'), 'the native bash tool requires both description and command')
    },
    async after(agent, {requests, events}) {
      const snapshot = service.snapshot()
      assert.equal(snapshot.evaluations, baselineEvaluations + 2, 'both in-turn evaluations must reach the feedback statistics')
      assert.equal(snapshot.toolCalls, baselineToolCalls + 1, 'the recorded tool-mode evaluation must be counted')
      assert.equal(snapshot.intrinsicCalls, baselineIntrinsicCalls + 1, 'the intrinsic evaluation emitted as a plugin record must be counted')
      assert.equal(service.lookup('integration/reaction-1'), 0, 'the recorded reaction score must stay readable during the turn')
      assert.equal(service.lookup('integration/reaction-2'), 1, 'the plugin-record reaction score must be normalized and readable')

      const value = service.scoreRoute(0.1, [{id: 'integration/reaction-1', score: 1}, {id: 'integration/reaction-2', score: 5}])
      assert.ok(closeTo(value, 0.1 + lambda * 1), 'the recorded evaluations must drive V\'(m,R)=V+λ·ΣS(r): got ' + value)

      const latestStatus = await readStatus()
      assert.notEqual(latestStatus, beforeStatus, 'new evaluations must change the feedback context of the following Agent turn')
      const latestLine = statusLineOf(latestStatus)
      const lastRequestText = messageLines(requests[requests.length - 1].messages)
      assert.ok(lastRequestText.some(line => line.includes(latestLine)), 'the final model request must carry the updated feedback context')
      const occurrences = lastRequestText.filter(line => line.includes(latestLine)).length
      assert.ok(occurrences >= 1, 'the feedback context must appear in the request body itself, not only in metadata')

      const types = eventTypes(events)
      assert.ok(types.includes('request/header'), 'the tool turn must persist real request/header snapshots')
      assert.ok(types.includes('turn/start') && types.includes('turn/end'), 'the tool turn must persist a complete turn lifecycle')
      assert.equal(types.filter(type => type === 'step/start').length, types.filter(type => type === 'step/end').length, 'every started step in the tool turn must end')
      assert.ok(types.filter(type => type === 'step/start').length >= 1, 'the tool turn must enter at least one step')

      const calls = events.filter(event => event.type === 'tool/call')
      const results = events.filter(event => event.type === 'tool/result')
      assert.equal(calls.length, 1, 'the deterministic model requested exactly one real tool call')
      assert.equal(results.length, 1, 'the tool call must settle inside the real Agent turn')
      const message = results[0].data && results[0].data.message
      assert.equal(message && message.isError, false, 'the native bash echo must succeed: ' + JSON.stringify(results[0].data).slice(0, 300))
      assert.ok(requests.length >= 2, 'the tool result must return to the model as another request')
    },
  })
}