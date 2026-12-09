// LOCKED: false
/**
 * 独立验收：ChemCrow 双轨评价反馈机制（evaluationFeedback）在真实 DSH 宿主中的行为。
 *
 * 论文依据（Bran et al., Nat. Mach. Intell. 2024）：评估采用双轨——EvaluatorGPT 只按
 * “任务是否被完成/处理 + 整体推理是否正确”两维打分，并要求给出优点、缺点与改进建议；
 * 专家化学家小组按“化学正确性、推理质量、任务完成度”三维打分。论文结论明确：当事实性
 * 是评估关键时，LLM 评审不可信，必须以专家人工评分为准。该机制是“观察 + 可读取的评分
 * 聚合服务”，它不决定下一次模型/工具调用、不重试、不终止回合，因此本 Entry 声明为对原生
 * Agent 的扩展（ctx.on('session/event') 观察 + ctx.provide 提供只读评价服务），不替换
 * AgentFactory，不注册第二个工厂。
 *
 * 本文件只验证该 Entry 声明的核心机制：
 *  1) 从真实 session 事件记录 turn/step/tool 与 token 统计；
 *  2) 两类评分输入的严格校验（维度名、0-10 数值范围、非空 reviewerId），非法输入被拒绝且
 *     不能污染聚合结果；
 *  3) 逐维对比两轨、计算差值、超过阈值即标注分歧，factualityCritical 时以专家评分为准；
 *  4) 生成结构化反馈（优缺点去重、改进建议、分歧清单、缺失证据）。
 * 读取契约：服务名 chemcrowDualTrackEval（源码中 ctx.provide 的服务名），evaluate() 返回
 * {comparison, feedback, usage}；comparison 含 llm/expert 各维均值、disagreements[{delta}]、
 * authoritativeTrack、factualityCritical、evidenceComplete；usage 含
 * turns/steps/toolCalls/inputTokens/outputTokens/totalTokens。
 */
const SERVICE_NAME = 'chemcrowDualTrackEval'

/** 数据：真实宿主 ctx；算法：只经 ctx.reflect.get 读取插件源码声明的服务，不枚举服务表。 */
function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'entry must provide service "' + SERVICE_NAME + '" through ctx.provide')
  for (const method of ['recordEvent', 'addLlmReview', 'addExpertReview', 'setFactualityCritical', 'evaluate']) {
    assert.equal(typeof service[method], 'function', 'service "' + SERVICE_NAME + '" is missing method ' + method)
  }
  return service
}

/** 数据：真实 session 事件；算法：把 usage 放在真实承载位置 event.data.usage（assistant/message）。 */
function appendUsageEvent(session, inputTokens, outputTokens) {
  session.append('assistant/message', {
    turn: 0,
    step: 0,
    message: {
      id: 'check-assistant-1',
      role: 'assistant',
      source: {kind: 'model', provider: 'deterministic-check', model: 'check-model'},
      content: [{type: 'text', text: 'dual-track evidence recorded'}],
    },
    stream: [],
    usage: {inputTokens, outputTokens},
  }, {surfaceOp: 'append'})
}

/** 数据：真实 DSH Profile 的服务；算法：只用真实会话事件与服务输出验证声明机制。 */
export async function runtimeCheck(ctx, assert, {entryId, role} = {}) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is required')
  const service = requireService(ctx, assert)

  // ---- 机制 1：真实 session 事件的 turn/step/tool 与 token 统计 ----
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  assert.ok(typeof session.id === 'string' && session.id.length > 0, 'real session must expose an id')
  session.append('turn/start', {turn: 0})
  session.append('step/start', {turn: 0, step: 0})
  session.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'check-call-1',
    name: 'bash',
    arguments: JSON.stringify({command: 'true', description: 'Noop probe command'}),
  })
  appendUsageEvent(session, 11, 7)
  session.append('step/end', {turn: 0, step: 0})
  session.append('turn/end', {turn: 0, reason: {kind: 'completed'}})

  const observed = service.evaluate(session.id)
  assert.equal(observed.usage.turns, 1, 'one real turn/start must be recorded')
  assert.equal(observed.usage.steps, 1, 'one real step/start must be recorded')
  assert.equal(observed.usage.toolCalls, 1, 'one real tool/call must be recorded')
  assert.equal(observed.usage.inputTokens, 11, 'input tokens must come from the real assistant/message event.data.usage')
  assert.equal(observed.usage.outputTokens, 7, 'output tokens must come from the real assistant/message event.data.usage')
  assert.equal(observed.usage.totalTokens, 18, 'totalTokens must be input+output for the observed events')

  // 记录按 session 隔离：另一个真实会话没有被写入任何事件。
  const other = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  const otherEval = service.evaluate(other.id)
  assert.equal(otherEval.usage.turns, 0, 'an untouched real session must not inherit another session\'s events')
  assert.equal(otherEval.usage.toolCalls, 0, 'tool calls must not leak across sessions')
  assert.equal(otherEval.usage.inputTokens + otherEval.usage.outputTokens, 0, 'token counters must not leak across sessions')
  assert.equal(service.evaluate(session.id).usage.turns, 1, 'reading another session must not reset the recorded session')

  // ---- 机制 2：两类评分输入的严格校验与拒绝不污染聚合 ----
  const rejections = [
    ['llm out-of-range high', RangeError, () => service.addLlmReview(session.id, {reviewerId: 'llm-1', scores: {taskCompletion: 11, reasoningCorrectness: 5}})],
    ['llm out-of-range low', RangeError, () => service.addLlmReview(session.id, {reviewerId: 'llm-1', scores: {taskCompletion: -1, reasoningCorrectness: 5}})],
    ['llm missing dimension', TypeError, () => service.addLlmReview(session.id, {reviewerId: 'llm-1', scores: {taskCompletion: 5}})],
    ['llm extra expert dimension', TypeError, () => service.addLlmReview(session.id, {reviewerId: 'llm-1', scores: {taskCompletion: 5, reasoningCorrectness: 5, chemicalCorrectness: 5}})],
    ['llm non-numeric score', TypeError, () => service.addLlmReview(session.id, {reviewerId: 'llm-1', scores: {taskCompletion: '9', reasoningCorrectness: 5}})],
    ['llm blank reviewerId', TypeError, () => service.addLlmReview(session.id, {reviewerId: '   ', scores: {taskCompletion: 5, reasoningCorrectness: 5}})],
    ['expert missing dimension', TypeError, () => service.addExpertReview(session.id, {reviewerId: 'expert-1', scores: {chemicalCorrectness: 5}})],
    ['expert out-of-range', RangeError, () => service.addExpertReview(session.id, {reviewerId: 'expert-1', scores: {chemicalCorrectness: 10.5, reasoningQuality: 5, taskCompletion: 5}})],
    ['expert blank reviewerId', TypeError, () => service.addExpertReview(session.id, {reviewerId: '', scores: {chemicalCorrectness: 5, reasoningQuality: 5, taskCompletion: 5}})],
    ['negative disagreement threshold', RangeError, () => service.evaluate(session.id, {disagreementThreshold: -1})],
  ]
  for (const [label, errorClass, call] of rejections) assert.throws(call, errorClass, label + ' must be rejected')

  const cleanAfterRejects = service.evaluate(session.id)
  assert.equal(cleanAfterRejects.comparison.llm.count, 0, 'rejected LLM reviews must not enter the aggregation')
  assert.equal(cleanAfterRejects.comparison.expert.count, 0, 'rejected expert reviews must not enter the aggregation')
  assert.equal(cleanAfterRejects.comparison.evidenceComplete, false, 'no track evidence means incomplete evidence')
  assert.equal(cleanAfterRejects.feedback.missingEvidence.length, 2, 'both tracks must be reported as missing evidence')

  // 边界：0 与 10 是合法端点。
  const edges = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  service.addLlmReview(edges.id, {reviewerId: 'llm-edge', scores: {taskCompletion: 0, reasoningCorrectness: 10}})
  const edgeEval = service.evaluate(edges.id)
  assert.equal(edgeEval.comparison.llm.count, 1, 'scores 0 and 10 are inside the accepted range')
  assert.equal(edgeEval.comparison.llm.taskCompletion, 0, 'score 0 must be aggregated as 0')

  // ---- 机制 3+4：逐维对比、分歧标注、事实性关键时以专家为准、结构化反馈 ----
  service.setFactualityCritical(session.id, true)
  service.addLlmReview(session.id, {
    reviewerId: 'evaluator-gpt',
    scores: {taskCompletion: 9, reasoningCorrectness: 9},
    strengths: ['fluent answer'],
    weaknesses: ['unsupported claim'],
    suggestions: ['ground claims in tool output'],
  })
  service.addExpertReview(session.id, {
    reviewerId: 'chemist-1',
    scores: {chemicalCorrectness: 3, reasoningQuality: 3, taskCompletion: 3},
    strengths: ['fluent answer'],
    weaknesses: ['wrong solvent'],
  })

  const scored = service.evaluate(session.id)
  assert.equal(scored.comparison.llm.count, 1, 'one LLM-track review expected')
  assert.equal(scored.comparison.expert.count, 1, 'one expert-track review expected')
  assert.equal(scored.comparison.evidenceComplete, true, 'both tracks present means complete evidence')
  assert.equal(scored.comparison.llm.taskCompletion, 9, 'LLM taskCompletion mean')
  assert.equal(scored.comparison.expert.taskCompletion, 3, 'expert taskCompletion mean')
  assert.equal(scored.comparison.expert.chemicalCorrectness, 3, 'expert chemicalCorrectness is aggregated even without an LLM counterpart')
  assert.equal(scored.comparison.disagreements.length, 2, 'both shared dimensions diverge by 6 and exceed the threshold')
  const deltas = scored.comparison.disagreements.map((d) => Math.abs(d.delta)).sort((a, b) => a - b)
  assert.deepEqual(deltas, [6, 6], 'each flagged disagreement must carry the independently computed delta')
  assert.equal(scored.comparison.authoritativeTrack, 'expert', 'factualityCritical adjudication must defer to the expert/human track')
  assert.equal(scored.comparison.factualityCritical, true, 'the adjudication source must report the factuality-critical mode')

  const feedback = scored.feedback
  assert.equal(feedback.evidenceComplete, true, 'feedback must carry the complete-evidence state')
  assert.equal(feedback.missingEvidence.length, 0, 'no track is missing at this point')
  assert.equal(feedback.disagreements.length, 2, 'feedback must list the disagreements')
  assert.deepEqual(feedback.strengths, ['fluent answer'], 'identical strengths from both tracks must be de-duplicated')
  assert.deepEqual([...feedback.weaknesses].sort(), ['unsupported claim', 'wrong solvent'], 'weaknesses from both tracks must be collected')
  assert.deepEqual(feedback.suggestions, ['ground claims in tool output'], 'suggestions must be collected from the LLM track')

  // 阈值边界：差值恰好等于阈值不算分歧；阈值收紧后同样的差值必须被标记。
  const boundary = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  service.addLlmReview(boundary.id, {reviewerId: 'llm-b', scores: {taskCompletion: 7, reasoningCorrectness: 7}})
  service.addExpertReview(boundary.id, {reviewerId: 'expert-b', scores: {chemicalCorrectness: 7, reasoningQuality: 5, taskCompletion: 5}})
  const atThreshold = service.evaluate(boundary.id, {disagreementThreshold: 2})
  assert.equal(atThreshold.comparison.disagreements.length, 0, 'delta equal to the threshold is not a disagreement')
  const tightened = service.evaluate(boundary.id, {disagreementThreshold: 1})
  assert.equal(tightened.comparison.disagreements.length, 2, 'tightening the threshold must flag the same deltas')
  const loose = service.evaluate(boundary.id, {disagreementThreshold: 5})
  assert.equal(loose.comparison.disagreements.length, 0, 'loosening the threshold must suppress the flags')

  // 单轨证据缺失：只有 LLM 轨时不得伪造专家轨，也不得宣称证据完整。
  const llmOnly = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  service.addLlmReview(llmOnly.id, {reviewerId: 'llm-only', scores: {taskCompletion: 5, reasoningCorrectness: 5}})
  const llmOnlyEval = service.evaluate(llmOnly.id)
  assert.equal(llmOnlyEval.comparison.expert.count, 0, 'no expert review was supplied')
  assert.equal(llmOnlyEval.comparison.evidenceComplete, false, 'single-track evidence is incomplete')
  assert.equal(llmOnlyEval.feedback.missingEvidence.length, 1, 'exactly the missing expert track is reported')
  assert.equal(llmOnlyEval.comparison.authoritativeTrack, 'llm', 'with only the LLM track the adjudication source is the LLM track')

  const expertOnly = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  service.addExpertReview(expertOnly.id, {reviewerId: 'expert-only', scores: {chemicalCorrectness: 8, reasoningQuality: 8, taskCompletion: 8}})
  const expertOnlyEval = service.evaluate(expertOnly.id)
  assert.equal(expertOnlyEval.comparison.llm.count, 0, 'no LLM review was supplied')
  assert.equal(expertOnlyEval.comparison.authoritativeTrack, 'expert', 'expert-only evidence adjudicates to the expert track')
  assert.equal(expertOnlyEval.feedback.missingEvidence.length, 1, 'exactly the missing LLM track is reported')
}

/**
 * 数据：真实 DSH Profile + 确定性模型响应；算法：真实 Agent 回合驱动原生 bash 工具，随后核对
 * 插件对该真实会话事件的观察结果与评分反馈，且不改变原生循环的请求序列。
 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask} = {}) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is required')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  const service = requireService(ctx, assert)
  const prompt = 'Run one bash command that prints EVIDENCE-DUAL-TRACK, then answer with that line.'

  const result = await runTask({
    prompt,
    responses: [
      {tool: 'bash', arguments: {command: "printf 'EVIDENCE-DUAL-TRACK\\n'", description: 'Print the dual-track evidence line'}},
      'EVIDENCE-DUAL-TRACK',
    ],
    // 阶段 1：真实工具契约核对 + 真实服务写入（事实性关键模式在回合开始前设定）。
    before(agent) {
      const definitions = ctx.tools.definitions(agent)
      const bash = definitions.find((definition) => definition && definition.name === 'bash')
      assert.ok(bash, 'the real tool registry must expose bash for this task')
      const schema = JSON.stringify(bash.parameters ?? bash.schema ?? {})
      assert.match(schema, /"description"/)
      assert.match(schema, /"command"/)
      service.setFactualityCritical(agent.session.id, true)
      assert.equal(service.evaluate(agent.session.id).comparison.factualityCritical, true, 'factuality-critical mode must be readable for the opened real session')
    },
    // 阶段 2：机制必须反映真实回合事件，且反馈由两轨输入与真实观察共同决定。
    after(agent, {requests, events}) {
      const sessionId = agent.session.id
      const countType = (type) => events.filter((event) => event && event.type === type).length
      const turns = countType('turn/start')
      const steps = countType('step/start')
      const calls = countType('tool/call')
      assert.equal(turns, 1, 'the deterministic task must produce exactly one real Agent turn')
      assert.equal(calls, 1, 'the deterministic task must request exactly one tool call')
      assert.equal(steps, 2, 'one step for the tool call and one for the final answer')
      assert.equal(requests.length, 2, 'the native loop must drive one model request per declared response (the plugin must not replace it)')

      const toolResults = events.filter((event) => event && event.type === 'tool/result')
      assert.equal(toolResults.length, 1, 'the tool call must really execute and settle')
      assert.notEqual(toolResults[0].data?.message?.isError, true, 'the bash call must succeed under the real tool contract')
      const toolContent = JSON.stringify(toolResults[0].data?.message?.content)
      assert.ok(toolContent.includes('EVIDENCE-DUAL-TRACK'), 'the bash result must carry the evidence line: ' + toolContent.slice(0, 400))

      const evaluation = service.evaluate(sessionId)
      assert.equal(evaluation.sessionId, sessionId, 'the evaluation must be bound to the real Agent session')
      assert.equal(evaluation.usage.turns, turns, 'recorded turns must match the real session events')
      assert.equal(evaluation.usage.steps, steps, 'recorded steps must match the real session events')
      assert.equal(evaluation.usage.toolCalls, calls, 'recorded tool calls must match the real session events')

      // 双轨评分：LLM 轨高、专家轨低，factualityCritical 在回合前已设定。
      service.addLlmReview(sessionId, {
        reviewerId: 'evaluator-gpt',
        scores: {taskCompletion: 9, reasoningCorrectness: 9},
        strengths: ['used the real tool'],
        weaknesses: ['no quantitative check of the printed line'],
      })
      service.addExpertReview(sessionId, {
        reviewerId: 'expert-chemist',
        scores: {chemicalCorrectness: 2, reasoningQuality: 3, taskCompletion: 3},
        strengths: ['used the real tool'],
        weaknesses: ['ignored solvent information'],
      })
      const scored = service.evaluate(sessionId)
      assert.equal(scored.comparison.evidenceComplete, true, 'both review tracks now exist for the real session')
      assert.equal(scored.comparison.factualityCritical, true, 'the pre-turn factuality flag must persist through the turn')
      assert.equal(scored.comparison.disagreements.length, 2, 'both shared dimensions diverge by 6 against the real session evidence')
      const deltas = scored.comparison.disagreements.map((entry) => Math.abs(entry.delta)).sort((a, b) => a - b)
      assert.deepEqual(deltas, [6, 6], 'the disagreement deltas must equal the computed per-dimension differences')
      assert.equal(scored.comparison.authoritativeTrack, 'expert', 'factuality-critical adjudication must pick the expert track')
      assert.deepEqual(scored.feedback.strengths, ['used the real tool'], 'feedback must de-duplicate the shared strength')
      assert.equal(scored.feedback.disagreements.length, 2, 'feedback must expose the disagreement list for the real session')
      assert.equal(scored.usage.turns, turns, 'scoring must keep the real observed usage alongside the tracks')
      assert.equal(scored.usage.toolCalls, calls, 'scoring must keep the real observed tool call count')

      // 隔离：不相关 session 不得继承该回合的观察记录。
      assert.equal(service.evaluate(sessionId + '#unrelated').usage.turns, 0, 'the observer must not leak one session\'s events into another')

      // 模型可见正文：真实用户输入在单个请求内只出现一次（插件不重复注入、不压制宿主上下文）。
      const textOf = (message) => Array.isArray(message?.content)
        ? message.content.filter((block) => block && block.type === 'text').map((block) => block.text).join('\n')
        : ''
      const finalMessages = Array.isArray(requests[1]?.messages) ? requests[1].messages : []
      const promptCopies = finalMessages.filter((message) => message?.role === 'user' && textOf(message).includes('EVIDENCE-DUAL-TRACK')).length
      assert.equal(promptCopies, 1, 'the real user prompt must appear exactly once in one request body')
    },
  })

  assert.ok(Array.isArray(result.requests) && result.requests.length === 2, 'runTask must return the two real model requests')
  assert.ok(Array.isArray(result.events) && result.events.some((event) => event && event.type === 'turn/end'), 'runTask must return the real session events')
}