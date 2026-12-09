// LOCKED: false
/**
 * 独立验收：确定性评价反馈（validate → diagnose → correct）。
 * 不导入插件纯函数，不构造假 ctx；用真实 DSH 会话事件、真实提示装配与真实 Agent 回合验证机制。
 * 论文依据：CopilotJ 的 quality assurance module 自动检查运行结果（批处理异质性、运行错误自反思），
 * 本 Entry 声明的宿主机制是把工具/步骤级校验结果作为带插件前缀的上下文反馈到下一轮规划，并提供可读评分/诊断服务。
 * 本插件扩展原生 ReAct 循环（观察 session/event 并补充上下文），不替换 AgentFactory。
 */

const TEXT_BLOCKS = (content) => Array.isArray(content)
  ? content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
  : ''

/** 真实事件的消息正文：user/message 的 data 即 UserMessage；其余消息事件正文在 data.message.content。 */
function eventText(event) {
  const data = event && event.data
  if (!data || typeof data !== 'object') return ''
  if (event.type === 'user/message' || event.type === 'developer/message') return TEXT_BLOCKS(data.content)
  if (data.message && typeof data.message === 'object') return TEXT_BLOCKS(data.message.content)
  return ''
}

/** 读取真实注册服务：优先 manifest 声明的宿主名，兼容源码当前发布名。 */
function resolveService(ctx) {
  for (const name of ['evaluationFeedback', 'copilotjEvalFeedbackService']) {
    const found = ctx.reflect.get(name)
    if (found) return found
  }
  return undefined
}

function configOf(svc) {
  const config = svc.config && typeof svc.config === 'object' ? svc.config : {}
  const rawRepeat = config.maxRepeatedToolCalls ?? config.maxRepeat
  const repeatLimit = Number.isInteger(rawRepeat) && rawRepeat >= 0 ? rawRepeat : 3
  const failureLimit = Number.isInteger(config.maxFailedSteps) && config.maxFailedSteps >= 0 ? config.maxFailedSteps : 5
  return { config, repeatLimit, failureLimit }
}

/** 真实会话事件写入：tool/call 与 tool/result 使用 DSH 的真实事件数据契约。 */
function appendCall(session, { turn, step, callId, name, args }) {
  session.append('tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) })
}

function appendResult(session, { turn, step, callId, text, isError = false, error }) {
  session.append('tool/result', {
    turn,
    step,
    message: {
      id: callId + '-result',
      role: 'tool',
      content: [{ type: 'text', text }],
      source: { kind: 'tool', callId },
      toolCallId: callId,
      isError,
    },
    ...(error === undefined ? {} : { error }),
  }, { surfaceOp: 'append' })
}

const isRepeatDiagnostic = (entry) => /repeat/i.test(String(entry.kind)) || /repeat/i.test(String(entry.detail))
const isFailureDiagnostic = (entry) => /fail|error/i.test(String(entry.kind)) || /fail/i.test(String(entry.detail))
const isEmptyDiagnostic = (entry) => /empty/i.test(String(entry.kind)) || /empty/i.test(String(entry.detail))

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'evaluationFeedback', 'role must be evaluationFeedback')
  assert.ok(ctx, 'real DSH context required')

  const svc = resolveService(ctx)
  assert.ok(svc && typeof svc === 'object', 'host-readable evaluation feedback service must be published (declared ctx.evaluationFeedback)')
  for (const method of ['record', 'state', 'diagnostics', 'score']) {
    assert.equal(typeof svc[method], 'function', 'evaluation feedback service must expose ' + method + '()')
  }
  const { config, repeatLimit, failureLimit } = configOf(svc)
  assert.ok(Number.isFinite(config.maxElapsedMs) && config.maxElapsedMs > 0, 'service must expose a positive elapsed limit in its effective config')

  // 控制：尚未观察任何事件时，提示中不得出现本轮探针签名（证明注入由真实状态驱动）。
  const cleanAssembly = await ctx.systemPrompt.assemble({})
  const cleanPromptText = [...(cleanAssembly.contexts || []), ...(cleanAssembly.sections || [])].map(entry => String(entry.text ?? '')).join('\n')
  assert.ok(!cleanPromptText.includes('probeRepeatTool'), 'evaluation context must stay empty before any observed event')

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'real DSH session created')
  assert.equal(svc.score(session.id), 1, 'a clean real session starts at full score')

  let turn = 1
  let step = 1
  let seq = 0
  const nextCall = () => 'probe-call-' + (++seq)

  // 重复调用：达到配置上限不告警，超过上限才产生诊断（真实边界）。
  for (let index = 0; index < repeatLimit; index += 1) {
    const callId = nextCall()
    appendCall(session, { turn, step, callId, name: 'probeRepeatTool', args: { probe: 'repeat', stable: true } })
    appendResult(session, { turn, step, callId, text: 'ok' })
  }
  const atLimit = svc.diagnostics(session.id)
  assert.ok(!atLimit.some(isRepeatDiagnostic), 'repetition at the configured limit (' + repeatLimit + ') must not be diagnosed')
  const overId = nextCall()
  appendCall(session, { turn, step, callId: overId, name: 'probeRepeatTool', args: { probe: 'repeat', stable: true } })
  appendResult(session, { turn, step, callId: overId, text: 'ok' })
  const repeatDiagnostics = svc.diagnostics(session.id).filter(isRepeatDiagnostic)
  assert.ok(repeatDiagnostics.length > 0, 'repeated identical tool calls must be diagnosed from real session events')
  assert.ok(String(repeatDiagnostics[0].detail ?? '').includes('probeRepeatTool'), 'repeat diagnostic must identify the offending call, got: ' + JSON.stringify(repeatDiagnostics[0]))

  // 失败结果：真实 tool/result 的 isError/error 元数据必须被识别。
  for (let index = 0; index < failureLimit + 1; index += 1) {
    const callId = nextCall()
    appendCall(session, { turn, step, callId, name: 'probeFailureTool', args: { probe: 'failure', index } })
    appendResult(session, { turn, step, callId, text: '[exit code: 7]', isError: true, error: { name: 'ProbeError', code: 'E_PROBE' } })
  }
  const failureDiagnostics = svc.diagnostics(session.id).filter(isFailureDiagnostic)
  assert.ok(failureDiagnostics.length > 0, 'failed step results must be diagnosed from real session events')

  // 空输出：真实结果正文为空时产生诊断。
  const emptyId = nextCall()
  appendCall(session, { turn, step, callId: emptyId, name: 'probeEmptyTool', args: { probe: 'empty' } })
  appendResult(session, { turn, step, callId: emptyId, text: '' })
  const emptyDiagnostics = svc.diagnostics(session.id).filter(isEmptyDiagnostic)
  assert.ok(emptyDiagnostics.length > 0, 'empty tool output must be diagnosed from real session events')

  const problemScore = svc.score(session.id)
  assert.ok(problemScore >= 0 && problemScore < 1, 'score must drop below 1 after diagnosed problems, got ' + problemScore)
  const state = svc.state(session.id)
  assert.ok(state && typeof state === 'object' && Object.keys(state).length > 0, 'service must expose recorded per-session state')

  // 注入：诊断以带插件前缀的上下文物化进真实提示装配。
  const assembly = await ctx.systemPrompt.assemble({})
  const promptEntries = [...(assembly.contexts || []), ...(assembly.sections || [])]
  const injected = promptEntries.filter(entry => typeof entry.text === 'string' && entry.text.includes('probeRepeatTool'))
  assert.ok(injected.length > 0, 'diagnostics must be injected into the assembled prompt context')
  assert.ok(injected.some(entry => /feedback|evaluation/i.test(String(entry.name))), 'injected context must carry the plugin prefix in its name')
  assert.ok(injected.some(entry => entry.text.includes(String(repeatDiagnostics[0].kind))), 'injected text must render the actual diagnostic kind')

  // 批处理异质性：宿主可读的确定性统计。若配置的耗时上限足够小，再验证超时规则。
  const heterogeneityMethod = ['heterogeneity', 'heterogeneityStats', 'batchHeterogeneity', 'analyzeHeterogeneity'].find(name => typeof svc[name] === 'function')
  assert.ok(heterogeneityMethod, 'service must expose batch heterogeneity statistics (heterogeneity/heterogeneityStats/batchHeterogeneity)')
  const stats = await svc[heterogeneityMethod]([1, 1, 1, 9, 9, 9])
  assert.equal(stats.count, 6)
  assert.equal(stats.mean, 5)
  assert.equal(stats.std, 4)
  assert.equal(stats.cv, 0.8)
  const emptyStats = await svc[heterogeneityMethod]([])
  assert.equal(emptyStats.count, 0)
  let rejected = false
  try { await svc[heterogeneityMethod]([1, Number.NaN]) } catch (error) { rejected = error instanceof TypeError }
  assert.ok(rejected, 'non-finite batch values must be rejected with TypeError')

  if (Number.isFinite(config.maxElapsedMs) && config.maxElapsedMs <= 1500) {
    await new Promise(resolve => setTimeout(resolve, config.maxElapsedMs + 60))
    const elapsedId = nextCall()
    appendCall(session, { turn, step, callId: elapsedId, name: 'probeElapsedTool', args: { probe: 'elapsed' } })
    appendResult(session, { turn, step, callId: elapsedId, text: 'ok' })
    assert.ok(svc.diagnostics(session.id).some(entry => /elapsed/i.test(String(entry.kind)) || /elapsed/i.test(String(entry.detail))), 'elapsed time over the configured limit must be diagnosed')
  }

  // manifest 声明的宿主契约名必须可直接读取；源码内的旧前缀名只作为行为探针的过渡别名。
  assert.ok(ctx.reflect.get('evaluationFeedback'), 'the host contract requires ctx.reflect.get("evaluationFeedback") to return the service (manifest declares ctx.evaluationFeedback)')
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', 'role must be evaluationFeedback')
  assert.equal(typeof runTask, 'function', 'integration phase requires runTask')
  const svc = resolveService(ctx)
  assert.ok(svc && typeof svc.diagnostics === 'function' && typeof svc.score === 'function', 'evaluation feedback service must be readable by the host during a real turn')

  const { repeatLimit, failureLimit } = configOf(svc)
  const calls = Math.min(12, Math.max(3, repeatLimit + 1, failureLimit + 1))
  assert.ok(calls >= 2 && calls <= 12, 'derived tool-call budget must stay within the declared response sequence')

  const responses = []
  for (let index = 0; index < calls; index += 1) {
    responses.push({ tool: 'bash', arguments: { description: '独立验收：失败命令反例', command: 'exit 7' } })
  }
  responses.push('已根据评价反馈停止重复的失败命令。')

  const result = await runTask({
    prompt: '连续执行同一条失败命令，并根据评价反馈调整。',
    responses,
    before(agent) {
      // 按真实工具契约核对确定性工具调用参数结构。
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'real agent must expose tool definitions')
      const bash = definitions.find(definition => definition.name === 'bash')
      assert.ok(bash, 'native bash tool must be available to this task')
      const parameters = bash.parameters
      assert.ok(parameters && parameters.type === 'object', 'bash parameters must be a JSON Schema object')
      assert.ok(parameters.properties && parameters.properties.command && parameters.properties.description, 'bash schema must declare command and description properties')
      assert.ok(Array.isArray(parameters.required) && parameters.required.includes('command') && parameters.required.includes('description'), 'bash schema must require command and description at the top level')
    },
    after(agent, { requests, events }) {
      // 真实执行证据：每条失败命令都留在 tool/result 正文里，不伪造 isError。
      const failedResults = events.filter(event => event.type === 'tool/result' && eventText(event).includes('[exit code: 7]'))
      assert.equal(failedResults.length, calls, 'each failing bash command must leave a real failed tool result, got ' + failedResults.length)
      const toolResults = events.filter(event => event.type === 'tool/result')
      assert.ok(toolResults.length >= calls, 'real tool executions must be recorded in session events')

      // 机制状态：真实事件驱动服务诊断与评分。
      const diagnostics = svc.diagnostics(agent.id)
      assert.ok(Array.isArray(diagnostics) && diagnostics.length > 0, 'service must diagnose the real failing/repeated tool calls')
      const repeat = diagnostics.find(entry => /repeat/i.test(String(entry.kind)))
      const failure = diagnostics.find(entry => /fail|error/i.test(String(entry.kind)) || /fail/i.test(String(entry.detail)))
      assert.ok(repeat, 'repeated identical bash calls must be diagnosed; got ' + JSON.stringify(diagnostics))
      assert.ok(failure, 'failing bash commands must be diagnosed from their real results; got ' + JSON.stringify(diagnostics))
      const score = svc.score(agent.id)
      assert.ok(score >= 0 && score < 1, 'score must drop below 1 for the diagnosed task, got ' + score)

      // 上下文反馈：诊断在失败之后真实物化到会话，并进入后续模型请求。
      const feedbackEvents = events.filter(event => (event.type === 'user/message' || event.type === 'system/message') && eventText(event).includes(String(repeat.kind)))
      assert.ok(feedbackEvents.length > 0, 'diagnostics must be materialized into the real session as context after failures')
      const firstFailureIndex = events.findIndex(event => event.type === 'tool/result' && eventText(event).includes('[exit code: 7]'))
      const feedbackIndex = events.findIndex(event => (event.type === 'user/message' || event.type === 'system/message') && eventText(event).includes(String(repeat.kind)))
      assert.ok(feedbackIndex > firstFailureIndex, 'feedback must be injected after the observed failure, not preset before it')

      const requestText = (request) => (request.messages || []).map(message => TEXT_BLOCKS(message.content)).join('\n')
      const feedbackRequest = requests.findIndex(request => requestText(request).includes(String(repeat.kind)))
      assert.ok(feedbackRequest > 0, 'a later model request must contain the injected diagnostics')
      assert.ok(!requestText(requests[0]).includes(String(repeat.kind)), 'the first model request must not contain failure diagnostics')
      assert.ok(requestText(requests[requests.length - 1]).includes(String(repeat.kind)), 'the final planned step must still see the feedback')

      // 反馈改变了真实编排：失败被诊断后模型仍收到反馈并结束回合。
      assert.ok(events.some(event => event.type === 'turn/start') && events.some(event => event.type === 'turn/end'), 'real turn boundaries must exist')
    },
  })
  assert.ok(result.requests.length >= calls, 'real model requests must cover the declared tool calls')
  assert.ok(result.events.some(event => event.type === 'turn/end'), 'real agent turn must settle')
}