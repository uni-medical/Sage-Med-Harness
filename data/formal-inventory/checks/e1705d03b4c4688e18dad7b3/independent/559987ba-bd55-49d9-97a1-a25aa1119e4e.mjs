// LOCKED: false
/**
 * 独立验收：ECHO ReAct 状态图编排器（AgentFactory 替换实现），role = orchestration。
 *
 * 论文依据（III.A Agentic Orchestration and Temporal Memory）：
 *  - 消息状态列表驱动 ReAct 循环；每次 LLM 调用解析系统提示并动态追加时区感知时间戳；
 *  - 工具节点从最新 LLM 消息解析工具调用、执行，并把结果追加回消息状态；
 *  - LLM 返回不含工具调用的消息时终止本轮；
 *  - 按会话线程键控的 checkpointer 让对话历史跨请求延续；
 *  - turn / step 是会话边界：一个 turn 由用户输入驱动，step 对应一次模型调用。
 *
 * 本文件不导入插件源码或自测：
 *  - runtimeCheck 在真实宿主服务上验证 AgentFactory/Agent 契约、注册表发布/注销、
 *    同一 sessionId 的重新创建、Agent 的 inbox/model/status 形状；
 *  - integrationCheck 用宿主 runTask 的真实 Agent 回合驱动两轮对话，验证工具结果回填、
 *    失败命令作为反例继续循环、无工具调用即终止、动态系统提示、跨回合历史；
 *  - 并用原生 ctx.sessionQuery.readSession 读回真实会话日志，校验原生 turn/step、
 *    request/header、surfaceOp、工具调用/结果配对与 JSON 往返（原生存储契约）。
 *
 * 不伪造 ctx、不伪造会话事件、不关闭 replay；所有模型请求来自真实 Agent。
 */

export const ENTRY_ROLE = 'orchestration'

const FIRST_PROMPT = '请先执行一条成功命令，再执行一条会以非零状态退出的命令，然后汇总结果。'
const SECOND_PROMPT = '请仅用一句话确认第二回合可以看到上一回合的成功标记。'
const SUCCESS_MARKER = 'echo_tool_success_3f9c1a'
const FAILURE_MARKER = 'echo_tool_failure_7b2d4e'
const FAILURE_EXIT = 7

const SUCCESS_COMMAND = "printf '%s\\n' " + SUCCESS_MARKER
const FAILURE_COMMAND = "printf '%s\\n' " + FAILURE_MARKER + '; exit ' + FAILURE_EXIT

/** 确定性模型响应：1) 成功工具；2) 失败工具；3) 第一轮终止文本；4) 第二回合终止文本。 */
const RESPONSES = [
  {tool: 'bash', arguments: {command: SUCCESS_COMMAND, description: 'Emit the success marker'}},
  {tool: 'bash', arguments: {command: FAILURE_COMMAND, description: 'Emit the failure marker and exit nonzero'}},
  '第一轮记录完成。',
  '第二回合完成。',
]

export const TIMESTAMP_LINE = /Current time:\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2})\s*$/

/**
 * 从响应序列独立推导请求/回合边界与每个请求的消息角色序列。
 * 终止条件：字符串响应（不含工具调用）结束当前 turn；下一条响应开始新 turn。
 */
const deriveExpectations = (responses, prompts) => {
  const roleSequences = []
  const userTextsByRequest = []
  let history = []
  let pendingUser = false
  let turns = 0
  let toolCalls = 0
  let firstTurnRequests = 0
  const turnSteps = []
  let stepInTurn = 0

  for (let index = 0; index < responses.length; index += 1) {
    const response = responses[index]
    if (!pendingUser) {
      history.push('user')
      pendingUser = true
      turns += 1
      stepInTurn = 0
    }
    stepInTurn += 1
    turnSteps.push(stepInTurn)
    roleSequences.push(['system', ...history])
    userTextsByRequest.push(
      roleSequences[roleSequences.length - 1]
        .filter((role) => role === 'user')
        .map((_, userIndex) => prompts[userIndex]),
    )
    history.push('assistant')
    if (typeof response === 'string') {
      pendingUser = false
      if (firstTurnRequests === 0) firstTurnRequests = index + 1
    } else {
      history.push('tool')
      toolCalls += 1
    }
  }

  return {
    modelRequests: responses.length,
    firstTurnRequests,
    turns,
    steps: responses.length,
    assistantMessages: responses.length,
    userInputs: turns,
    toolCalls,
    toolResults: toolCalls,
    turnSteps,
    roleSequences,
    userTextsByRequest,
  }
}

const derived = deriveExpectations(RESPONSES, [FIRST_PROMPT, SECOND_PROMPT])

export const FIXTURES = {
  entryRole: ENTRY_ROLE,
  prompts: {first: FIRST_PROMPT, second: SECOND_PROMPT},
  markers: {success: SUCCESS_MARKER, failure: FAILURE_MARKER},
  failureExit: FAILURE_EXIT,
  commands: {success: SUCCESS_COMMAND, failure: FAILURE_COMMAND},
  responses: RESPONSES,
  derived,
}

const textBlocks = (content) => {
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }
  return typeof content === 'string' ? content : ''
}

const messageText = (message) => textBlocks(message && message.content)

const messagesText = (messages) => (Array.isArray(messages) ? messages.map(messageText).join('\n') : '')

const roleText = (request, role) =>
  messagesText((request && Array.isArray(request.messages) ? request.messages : []).filter((message) => message && message.role === role))

const toolCallBlocks = (message) =>
  (message && Array.isArray(message.content) ? message.content : []).filter(
    (block) => block && block.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string',
  )

const userMessage = (text) => ({
  id: globalThis.crypto.randomUUID(),
  role: 'user',
  content: [{type: 'text', text}],
  source: {kind: 'user'},
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitIdle = async (agent, ms = 20000) => {
  let timer = null
  try {
    await Promise.race([
      agent.whenIdle(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Agent did not settle within ' + ms + 'ms')), ms)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

const getSessionQuery = (ctx) => {
  if (ctx && ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function') return ctx.sessionQuery
  try {
    const queried = ctx && ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('sessionQuery') : undefined
    if (queried && typeof queried.readSession === 'function') return queried
  } catch {
    /* fall through to the assertion below */
  }
  return null
}

/** 会话日志落盘可能有短暂延迟；仅在读失败时做有界重试。 */
const readSessionWithRetry = async (query, sessionId, attempts = 20) => {
  let lastError = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await query.readSession(sessionId)
    } catch (error) {
      lastError = error
      await sleep(100)
    }
  }
  throw lastError
}

const surfaceEventTypes = new Set(['system/message', 'user/message', 'assistant/message', 'tool/result'])

/**
 * 校验一个 readSession 快照：连续 seq、JSON 往返、原生 turn/step 配对、request/header
 * 存在且配置与真实模型选择一致、surfaceOp、工具调用/结果配对、用户输入保留。
 */
const inspectStoredSession = (assert, snapshot, {label, selection, requests, fixtures, deferHeaders = false}) => {
  assert.ok(snapshot && typeof snapshot === 'object', label + ': readSession must return a snapshot')
  assert.ok(snapshot.session && typeof snapshot.session.id === 'string', label + ': snapshot.session.id missing')
  assert.equal(snapshot.inheritedEventCount, 0, label + ': a fresh session must not inherit events')
  const events = snapshot.events
  assert.ok(Array.isArray(events) && events.length > 0, label + ': readSession returned no events')

  const baseSeq = events[0].seq
  assert.ok(Number.isInteger(baseSeq) && baseSeq >= 0, label + ': session seq must start at a non-negative integer')
  for (let index = 0; index < events.length; index += 1) {
    assert.equal(events[index].seq, baseSeq + index, label + ': session seq must be contiguous at index ' + index)
  }
  assert.deepEqual(JSON.parse(JSON.stringify(events)), events, label + ': stored events must round-trip through JSON')

  const counts = {
    turns: 0,
    steps: 0,
    systemMessages: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolResults: 0,
    headers: 0,
  }
  const assistantRequestIndex = []
  const stepSystemText = new Map()
  const stepAssistantCount = new Map()
  const missingHeaderSeqs = []
  const userTexts = []
  const callIds = []
  const resultCallIds = []
  const toolResultTexts = []
  const stepsByTurn = new Map()

  let openTurn = null
  let openStep = null
  let currentHeader = null
  let assistantIndex = 0

  for (const event of events) {
    if (surfaceEventTypes.has(event.type)) {
      assert.equal(event.surfaceOp, 'append', label + ': ' + event.type + ' seq ' + event.seq + ' must carry surfaceOp append')
    }
    switch (event.type) {
      case 'turn/start': {
        assert.equal(openTurn, null, label + ': nested turn/start at seq ' + event.seq)
        openTurn = event.data.turn
        counts.turns += 1
        stepsByTurn.set(openTurn, [])
        break
      }
      case 'turn/end': {
        assert.equal(openStep, null, label + ': turn/end while a step is open at seq ' + event.seq)
        assert.equal(event.data.turn, openTurn, label + ': turn/end does not match the open turn')
        assert.equal(event.data.reason && event.data.reason.kind, 'completed', label + ': turn did not complete: ' + JSON.stringify(event.data.reason))
        openTurn = null
        break
      }
      case 'step/start': {
        assert.notEqual(openTurn, null, label + ': step/start outside a turn at seq ' + event.seq)
        assert.equal(openStep, null, label + ': nested step/start at seq ' + event.seq)
        assert.equal(event.data.turn, openTurn, label + ': step/start turn mismatch')
        openStep = {turn: event.data.turn, step: event.data.step}
        counts.steps += 1
        const list = stepsByTurn.get(openStep.turn)
        assert.ok(Array.isArray(list), label + ': step/start outside a known turn')
        list.push(openStep.step)
        stepAssistantCount.set(openStep.turn + ':' + openStep.step, 0)
        break
      }
      case 'step/end': {
        assert.notEqual(openStep, null, label + ': step/end without an open step at seq ' + event.seq)
        assert.equal(event.data.turn, openStep.turn, label + ': step/end turn mismatch')
        assert.equal(event.data.step, openStep.step, label + ': step/end step mismatch')
        openStep = null
        break
      }
      case 'request/header': {
        assert.notEqual(openTurn, null, label + ': request/header outside a turn at seq ' + event.seq)
        const header = event.data.header
        assert.ok(header && header.config && typeof header.config.provider === 'string' && typeof header.config.model === 'string',
          label + ': request/header must carry the real EpochHeader config')
        assert.equal(header.config.provider, selection.provider, label + ': request header provider does not match the selected provider')
        assert.equal(header.config.model, selection.model, label + ': request header model does not match the selected model')
        assert.ok(event.data.reason === 'initial' || event.data.reason === 'change' || event.data.reason === 'series' || event.data.reason === 'resume',
          label + ': unknown request header reason ' + JSON.stringify(event.data.reason))
        counts.headers += 1
        currentHeader = header
        break
      }
      case 'system/message': {
        assert.notEqual(openStep, null, label + ': system/message outside a step')
        assert.equal(event.data.turn, openStep.turn, label + ': system/message turn mismatch')
        assert.equal(event.data.step, openStep.step, label + ': system/message step mismatch')
        assert.equal(event.data.message && event.data.message.role, 'system', label + ': system/message payload role mismatch')
        counts.systemMessages += 1
        stepSystemText.set(event.data.turn + ':' + event.data.step, messageText(event.data.message))
        break
      }
      case 'user/message': {
        assert.notEqual(openTurn, null, label + ': user/message outside a turn')
        assert.equal(event.data && event.data.source && event.data.source.kind, 'user', label + ': persisted user message lost source.kind user')
        counts.userMessages += 1
        userTexts.push(textBlocks(event.data.content))
        break
      }
      case 'assistant/message': {
        assert.notEqual(openStep, null, label + ': assistant/message outside a step')
        assert.equal(event.data.turn, openStep.turn, label + ': assistant/message turn mismatch')
        assert.equal(event.data.step, openStep.step, label + ': assistant/message step mismatch')
        assert.equal(event.data.message && event.data.message.role, 'assistant', label + ': assistant/message payload role mismatch')
        counts.assistantMessages += 1
        const key = event.data.turn + ':' + event.data.step
        stepAssistantCount.set(key, (stepAssistantCount.get(key) ?? 0) + 1)
        const request = requests[assistantIndex]
        assert.ok(request, label + ': more assistant messages than captured model requests')
        if (currentHeader) {
          const expectedTools = (Array.isArray(request.tools) ? request.tools : []).map((tool) => tool && tool.name).sort()
          const headerTools = (Array.isArray(currentHeader.tools) ? currentHeader.tools : []).map((tool) => tool && tool.name).sort()
          assert.deepEqual(headerTools, expectedTools, label + ': request header tools do not match the model request tools')
        } else {
          missingHeaderSeqs.push(event.seq)
        }
        assistantRequestIndex.push(assistantIndex)
        assistantIndex += 1
        break
      }
      case 'tool/call': {
        assert.notEqual(openStep, null, label + ': tool/call outside a step')
        assert.equal(event.data.turn, openStep.turn, label + ': tool/call turn mismatch')
        assert.equal(event.data.step, openStep.step, label + ': tool/call step mismatch')
        assert.equal(event.data.name, 'bash', label + ': unexpected tool name ' + JSON.stringify(event.data.name))
        assert.equal(typeof event.data.callId, 'string', label + ': tool/call missing callId')
        assert.equal(typeof event.data.arguments, 'string', label + ': tool/call arguments must stay the raw JSON string')
        JSON.parse(event.data.arguments)
        counts.toolCalls += 1
        callIds.push(event.data.callId)
        break
      }
      case 'tool/result': {
        assert.notEqual(openStep, null, label + ': tool/result outside a step')
        assert.equal(event.data.turn, openStep.turn, label + ': tool/result turn mismatch')
        assert.equal(event.data.step, openStep.step, label + ': tool/result step mismatch')
        assert.equal(event.data.message && event.data.message.role, 'tool', label + ': tool/result payload role mismatch')
        assert.equal(event.data.message.isError, false, label + ': nonzero command exit must stay a non-error counterexample with [exit code: N]')
        counts.toolResults += 1
        resultCallIds.push(event.data.message.toolCallId)
        toolResultTexts.push(messageText(event.data.message))
        break
      }
      default:
        break
    }
  }

  assert.equal(openTurn, null, label + ': session ended with an open turn')
  assert.equal(openStep, null, label + ': session ended with an open step')
  assert.equal(assistantIndex, requests.length, label + ': assistant/message count does not match model requests')
  assert.equal(counts.turns, fixtures.derived.turns, label + ': turn count mismatch')
  assert.equal(counts.steps, fixtures.derived.steps, label + ': step count mismatch (' + counts.steps + ')')
  assert.equal(counts.systemMessages, fixtures.derived.steps, label + ': every model step must persist its dynamic system prompt')
  assert.equal(counts.userMessages, fixtures.derived.userInputs, label + ': real user inputs must be preserved exactly once')
  assert.equal(counts.assistantMessages, fixtures.derived.assistantMessages, label + ': assistant message count mismatch')
  assert.equal(counts.toolCalls, fixtures.derived.toolCalls, label + ': tool/call count mismatch')
  assert.equal(counts.toolResults, fixtures.derived.toolResults, label + ': tool/result count mismatch')
  assert.deepEqual(resultCallIds.sort(), callIds.sort(), label + ': tool/result callIds do not match tool/call callIds')
  assert.deepEqual(assistantRequestIndex, requests.map((_, index) => index), label + ': assistant messages were not produced in request order')
  for (const [turn, steps] of stepsByTurn.entries()) {
    const expectedSteps = steps.map((_, index) => index + 1)
    assert.deepEqual(steps, expectedSteps, label + ': step numbers in turn ' + turn + ' are not contiguous from 1')
    for (const step of steps) {
      const key = turn + ':' + step
      const systemText = stepSystemText.get(key)
      assert.ok(typeof systemText === 'string' && systemText.length > 0, label + ': step ' + key + ' has no persisted system prompt')
      assert.ok(TIMESTAMP_LINE.test(systemText), label + ': step ' + key + ' system prompt lost its timezone-aware timestamp')
      assert.equal(stepAssistantCount.get(key), 1, label + ': step ' + key + ' must persist exactly one assistant message')
    }
  }
  assert.equal(counts.turns, fixtures.derived.turns, label + ': exactly two real turns must be replayed')
  assert.deepEqual(userTexts, [FIRST_PROMPT, SECOND_PROMPT], label + ': persisted user inputs do not match the real prompts')
  assert.ok(toolResultTexts.some((text) => text.includes(SUCCESS_MARKER)), label + ': success marker missing from persisted tool results')
  const failedText = toolResultTexts.find((text) => text.includes(FAILURE_MARKER))
  assert.ok(failedText, label + ': failure marker missing from persisted tool results')
  assert.ok(failedText.includes('[exit code: ' + FAILURE_EXIT + ']'), label + ': failed command must record [exit code: N] in its result body')
  if (!deferHeaders) {
    assert.ok(counts.headers >= 1, label + ': no native request/header event: model requests cannot be reconstructed')
    assert.deepEqual(missingHeaderSeqs, [], label + ': assistant messages have no preceding request/header at seqs ' + JSON.stringify(missingHeaderSeqs))
    const firstHeader = events.find((event) => event.type === 'request/header')
    assert.equal(firstHeader.data.reason, 'initial', label + ': first request/header must use reason initial')
  }
  return { headers: counts.headers, missingSeqs: missingHeaderSeqs }
}

const assertTimestamp = (assert, request, index) => {
  const system = roleText(request, 'system')
  assert.ok(system.length > 0, 'request ' + (index + 1) + ' has no system message')
  const match = TIMESTAMP_LINE.exec(system)
  assert.ok(match, 'request ' + (index + 1) + ' system prompt does not end with a timezone-aware timestamp: ' + JSON.stringify(system.slice(-300)))
  const parsed = Date.parse(match[1])
  assert.ok(Number.isFinite(parsed), 'request ' + (index + 1) + ' timestamp is not parseable: ' + match[1])
  assert.ok(Math.abs(Date.now() - parsed) <= 10 * 60 * 1000, 'request ' + (index + 1) + ' timestamp is not the current time: ' + match[1])
  assert.match(system, /Current time:\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/, 'timestamp must be timezone-aware')
}

/** 校验捕获到的原生模型请求：角色序列、工具广告、时间戳、工具结果回填与跨回合历史。 */
const inspectRequests = (assert, requests, fixtures, visibleBash) => {
  assert.equal(requests.length, fixtures.derived.modelRequests, 'expected ' + fixtures.derived.modelRequests + ' model requests, got ' + requests.length)
  for (let index = 0; index < requests.length; index += 1) {
    const request = requests[index]
    assert.ok(Array.isArray(request.messages), 'request ' + (index + 1) + ' has no messages array')
    assert.deepEqual(
      request.messages.map((message) => message.role),
      fixtures.derived.roleSequences[index],
      'request ' + (index + 1) + ' message roles do not match the native ReAct state',
    )
    assertTimestamp(assert, request, index)

    // 工具广告：模型实际可见的工具定义必须与宿主真实定义一致；缺少 description/command 时模型无法合法调用 bash。
    assert.ok(Array.isArray(request.tools) && request.tools.length > 0, 'request ' + (index + 1) + ' advertises no tool schemas')
    const bash = request.tools.find((tool) => tool && tool.name === 'bash')
    assert.ok(bash, 'request ' + (index + 1) + ' does not advertise the bash tool')
    assert.equal(bash.parameters && bash.parameters.type, 'object', 'advertised bash schema must be a JSON Schema object')
    assert.ok(bash.parameters && bash.parameters.properties && typeof bash.parameters.properties === 'object', 'advertised bash schema has no properties')
    assert.ok(Object.hasOwn(bash.parameters.properties, 'command'), 'advertised bash schema has no command parameter')
    assert.ok(Object.hasOwn(bash.parameters.properties, 'description'), 'advertised bash schema has no description parameter')
    assert.ok(Array.isArray(bash.parameters.required), 'advertised bash schema must declare required at the top level')
    assert.ok(bash.parameters.required.includes('command'), 'advertised bash schema must require command')
    assert.ok(bash.parameters.required.includes('description'), 'advertised bash schema must require description')
    assert.deepEqual(
      Object.keys(bash.parameters.properties).sort(),
      Object.keys(visibleBash.parameters.properties).sort(),
      'advertised bash parameters differ from the real visible definition',
    )
    assert.deepEqual(
      [...bash.parameters.required].sort(),
      [...visibleBash.parameters.required].sort(),
      'advertised bash required list differs from the real visible definition',
    )

    const users = request.messages.filter((message) => message.role === 'user')
    assert.deepEqual(users.map(messageText), fixtures.derived.userTextsByRequest[index], 'request ' + (index + 1) + ' must carry each real user input exactly once')

    const assistants = request.messages.filter((message) => message.role === 'assistant')
    const toolMessages = request.messages.filter((message) => message.role === 'tool')
    const callIds = assistants.flatMap(toolCallBlocks).map((block) => block.id)
    assert.deepEqual(toolMessages.map((message) => message.toolCallId), callIds, 'request ' + (index + 1) + ' tool results cannot be paired with the assistant tool calls')
    for (const toolMessage of toolMessages) {
      assert.equal(toolMessage.source && toolMessage.source.kind, 'tool', 'tool message must carry source.kind tool')
      assert.equal(toolMessage.source && toolMessage.source.callId, toolMessage.toolCallId, 'tool message source.callId must match toolCallId')
    }
  }

  // 第一轮：成功工具结果 -> 失败工具结果 -> 终止；失败命令必须保留为反例而不是错误终止。
  const secondToolText = roleText(requests[1], 'tool')
  assert.ok(secondToolText.includes(SUCCESS_MARKER), 'success marker was not appended to the model state before the next LLM call')
  const thirdToolText = roleText(requests[2], 'tool')
  assert.ok(thirdToolText.includes(SUCCESS_MARKER), 'second request lost the earlier success result')
  assert.ok(thirdToolText.includes(FAILURE_MARKER), 'failure marker was not appended to the model state')
  assert.ok(thirdToolText.includes('[exit code: ' + fixtures.failureExit + ']'), 'failed command output must include [exit code: N]')
  const failingMessages = requests[2].messages.filter((message) => message.role === 'tool' && messageText(message).includes(FAILURE_MARKER))
  assert.equal(failingMessages.length, 1, 'failed tool result must appear exactly once')
  assert.equal(failingMessages[0].isError, false, 'nonzero command exit must stay a non-error result (isError=false)')

  // 无工具调用的消息必须终止当前 turn：第一轮恰好两个工具调用后终止。
  const turnOneCalls = requests.slice(0, fixtures.derived.firstTurnRequests).flatMap((request) =>
    request.messages.filter((message) => message.role === 'assistant').flatMap(toolCallBlocks),
  )
  const firstTurnCallIds = new Set(turnOneCalls.map((block) => block.id))
  assert.equal(firstTurnCallIds.size, fixtures.derived.toolCalls, 'first turn must execute exactly two distinct tool calls')
  assert.ok(turnOneCalls.every((block) => block.name === 'bash'), 'only bash tool calls may be executed')

  // checkpointer：第二回合请求必须包含第一回合的用户输入、工具输出、助手回复以及新用户输入。
  const last = requests[requests.length - 1]
  const lastText = messagesText(last.messages)
  assert.ok(lastText.includes(FIRST_PROMPT), 'cross-turn history lost the first user prompt')
  assert.ok(lastText.includes(SECOND_PROMPT), 'second turn user prompt missing from its own request')
  assert.ok(lastText.includes(SUCCESS_MARKER), 'cross-turn history lost the first tool result')
  assert.ok(lastText.includes('第一轮记录完成。'), 'cross-turn history lost the first assistant reply')
  assert.ok(stateGrows(requests), 'second turn request did not grow from the checkpointed history')
}

const stateGrows = (requests) => {
  if (requests.length < 2) return false
  for (let index = 1; index < requests.length; index += 1) {
    if (requests[index].messages.length <= requests[index - 1].messages.length) return false
  }
  return true
}

export async function runtimeCheck(ctx, assert, {entryId, role} = {}) {
  assert.equal(role, ENTRY_ROLE, 'Entry role must be orchestration')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided to runtimeCheck')

  // 真实宿主服务：会话存储与 Agent 注册表。
  assert.equal(typeof ctx.agents.create, 'function', 'ctx.agents.create must be the real registry API')
  assert.equal(typeof ctx.agents.resume, 'function', 'ctx.agents.resume must be the real registry API')
  assert.equal(typeof ctx.agents.get, 'function', 'ctx.agents.get must be the real registry API')
  assert.equal(typeof ctx.sessions.create, 'function', 'ctx.sessions must be the real session store')

  const cwd = process.cwd()
  const sessionId = 'echo-rt-' + globalThis.crypto.randomUUID()
  const problems = []
  const created = await ctx.agents.create({sessionId, meta: {cwd}})

  try {
    assert.ok(created && created.agent, 'the factory must return an AgentHandle with agent')
    assert.equal(typeof created.dispose, 'function', 'AgentHandle must expose dispose()')
    const agent = created.agent

    // 真实 Agent 契约：注册表以 agent.id 索引；session 必须是真实会话。
    if (agent.id !== sessionId) problems.push('agent.id=' + JSON.stringify(agent.id) + ' != sessionId ' + JSON.stringify(sessionId))
    if (!agent.session || typeof agent.session !== 'object') {
      problems.push('agent.session missing')
    } else {
      if (agent.session.id !== sessionId) problems.push('agent.session.id=' + JSON.stringify(agent.session.id) + ' != ' + JSON.stringify(sessionId))
      if (!agent.session.header || typeof agent.session.header !== 'object') problems.push('agent.session.header missing')
      else if (agent.session.header.cwd !== cwd) problems.push('session.header.cwd=' + JSON.stringify(agent.session.header.cwd) + ' != ' + JSON.stringify(cwd))
    }
    if (!agent.ctx || typeof agent.ctx !== 'object') problems.push('agent.ctx missing')
    if (!agent.options || typeof agent.options !== 'object') problems.push('agent.options missing')
    if (agent.status !== 'idle') problems.push('fresh agent status=' + JSON.stringify(agent.status) + ' != idle')
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      if (typeof agent[method] !== 'function') problems.push('agent.' + method + ' must be a function')
    }

    // Agent model 与 inbox 的宿主可见形状。
    if (!agent.model || typeof agent.model !== 'object') {
      problems.push('agent.model missing')
    } else {
      if (typeof agent.model.current !== 'function') problems.push('agent.model.current must be a function')
      else if (agent.model.current() !== undefined) problems.push('agent without a model selection must report no current model')
      if (typeof agent.model.select !== 'function') problems.push('agent.model.select must be a function')
    }
    if (!agent.inbox || typeof agent.inbox !== 'object') {
      problems.push('agent.inbox missing')
    } else {
      if (!Array.isArray(agent.inbox.nextTurn)) problems.push('agent.inbox.nextTurn must be an array')
      if (!Array.isArray(agent.inbox.nextStep)) problems.push('agent.inbox.nextStep must be an array')
      for (const method of ['clear', 'append', 'prepend', 'replace', 'remove', 'splice']) {
        if (typeof agent.inbox[method] !== 'function') problems.push('agent.inbox.' + method + ' must be a function')
      }
    }

    // 行为：创建必须把 Agent 发布进真实注册表。
    const published = ctx.agents.get(sessionId)
    if (!published) problems.push('ctx.agents.get(sessionId) after create returned undefined (Agent not published in registry)')
    else if (published !== agent && published.id !== sessionId) problems.push('registry entry does not match the created Agent id')

    // 行为：dispose 必须真正释放，注销后同一 sessionId 可再次创建。
    await created.dispose()
    if (ctx.agents.get(sessionId) !== undefined) problems.push('ctx.agents.get(sessionId) still live after dispose()')
    const recreated = await ctx.agents.create({sessionId, meta: {cwd}})
    try {
      assert.ok(recreated && recreated.agent, 're-create on the same session id after dispose must return an AgentHandle')
      if (recreated.agent.id !== sessionId) problems.push('re-created agent.id mismatch')
      if (recreated.agent.session.header.cwd !== cwd) problems.push('re-created session.header.cwd mismatch')
      if (ctx.agents.get(sessionId) !== recreated.agent && ctx.agents.get(sessionId)?.id !== sessionId) {
        problems.push('re-created Agent was not published in the registry')
      }
    } finally {
      await recreated.dispose()
    }
  } finally {
    try {
      await created.dispose()
    } catch {
      /* a real handle is idempotent; a second dispose failure is reported below only if it leaves state */
    }
  }

  assert.deepEqual(problems, [], 'AgentFactory host contract problems: ' + problems.join('; '))
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask} = {}) {
  assert.equal(role, ENTRY_ROLE, 'Entry role must be orchestration')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real host runTask helper')
  const fixtures = FIXTURES

  let selection = null
  let visibleBash = null
  let sessionId = null
  let liveReplay = null

  const result = await runTask({
    prompt: fixtures.prompts.first,
    responses: fixtures.responses,
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before() must receive the real Agent with an id')
      const current = agent.model.current()
      assert.ok(current && typeof current.provider === 'string' && current.provider.startsWith('entry-check-'), 'the Agent must run under the host deterministic provider: ' + JSON.stringify(current))
      assert.equal(current.model, 'deterministic-integration', 'unexpected deterministic model selection: ' + JSON.stringify(current))
      selection = {provider: current.provider, model: current.model}

      // 真实工具契约：按当前 Agent 的可见定义核对 bash 的必填参数（顶层 required，而不是字段内 required:true）。
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real tool registry exposes no tools for this Agent')
      visibleBash = definitions.find((definition) => definition && definition.name === 'bash')
      assert.ok(visibleBash, 'bash tool is not visible to this Agent')
      assert.ok(visibleBash.parameters && typeof visibleBash.parameters === 'object', 'visible bash definition has no JSON Schema parameters')
      assert.equal(visibleBash.parameters.type, 'object', 'visible bash parameters must be a JSON Schema object')
      assert.ok(visibleBash.parameters.properties && Object.hasOwn(visibleBash.parameters.properties, 'command'), 'visible bash schema has no command parameter')
      assert.ok(visibleBash.parameters.properties && Object.hasOwn(visibleBash.parameters.properties, 'description'), 'visible bash schema has no description parameter')
      assert.ok(Array.isArray(visibleBash.parameters.required), 'visible bash schema must declare required at the top level')
      assert.ok(visibleBash.parameters.required.includes('command'), 'visible bash schema must require command')
      assert.ok(visibleBash.parameters.required.includes('description'), 'visible bash schema must require description')
    },
    after: async (agent, live) => {
      assert.ok(agent && typeof agent.followup === 'function', 'after() must receive the real Agent')
      sessionId = agent.id
      assert.equal(live.requests.length, fixtures.derived.firstTurnRequests,
        'the first turn must stop exactly after the first non-tool assistant message (requests=' + live.requests.length + ')')

      // 第一轮：两个工具结果依次回填，且第一次终止后不再有模型请求。
      assert.equal(live.requests[1].messages.filter((message) => message.role === 'tool').length, 1, 'first tool result was not appended before the second LLM call')
      assert.equal(live.requests[2].messages.filter((message) => message.role === 'tool').length, 2, 'second tool result was not appended before the terminating LLM call')

      // 同一真实线程的第二回合：历史必须由 checkpointer 状态延续。
      agent.followup(userMessage(fixtures.prompts.second))
      await waitIdle(agent)
      assert.equal(live.requests.length, fixtures.derived.modelRequests,
        'the second turn must issue exactly one further model request, got ' + live.requests.length)

      // 请求级契约：真实模型请求必须来自上述真实 turn/step 推进。
      inspectRequests(assert, live.requests, fixtures, visibleBash)

      // 真实会话日志（dispose 前）：逐事件校验 turn/step/请求/工具生命周期；header 问题留待与持久化结果合并报告。
      const query = getSessionQuery(ctx)
      assert.ok(query, 'the native ctx.sessionQuery.readSession service must be available')
      const liveSnapshot = await readSessionWithRetry(query, agent.id)
      assert.equal(liveSnapshot.session.id, agent.id, 'readSession returned a different session')
      liveReplay = inspectStoredSession(assert, liveSnapshot, {
        label: 'live', selection, requests: live.requests, fixtures, deferHeaders: true,
      })
    },
  })

  const {requests, events} = result
  assert.ok(sessionId, 'the integration turn did not expose an Agent session id')

  // 真实会话事件：两回合完整结束、工具调用/结果配对、模型输出被持久化。
  const turnsStarted = events.filter((event) => event.type === 'turn/start')
  const turnsEnded = events.filter((event) => event.type === 'turn/end')
  const stepsStarted = events.filter((event) => event.type === 'step/start')
  const stepsEnded = events.filter((event) => event.type === 'step/end')
  const assistantEvents = events.filter((event) => event.type === 'assistant/message')
  const toolCalls = events.filter((event) => event.type === 'tool/call')
  const toolResults = events.filter((event) => event.type === 'tool/result')
  const userEvents = events.filter((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user')

  assert.equal(turnsStarted.length, fixtures.derived.turns, 'expected two real Agent turns')
  assert.equal(turnsEnded.length, fixtures.derived.turns, 'each real turn must end exactly once')
  for (const event of turnsEnded) {
    assert.equal(event.data && event.data.reason && event.data.reason.kind, 'completed', 'turn did not complete: ' + JSON.stringify(event.data))
  }
  assert.equal(stepsStarted.length, fixtures.derived.steps, 'expected one step per model request')
  assert.equal(stepsEnded.length, fixtures.derived.steps, 'each step must end exactly once')
  assert.equal(userEvents.length, fixtures.derived.userInputs, 'expected two real user inputs in the session')
  assert.deepEqual(userEvents.map((event) => textBlocks(event.data.content)), [fixtures.prompts.first, fixtures.prompts.second], 'persisted user inputs do not match the real prompts')
  assert.equal(assistantEvents.length, fixtures.derived.assistantMessages, 'expected one persisted assistant message per model step')
  assert.equal(toolCalls.length, fixtures.derived.toolCalls, 'expected exactly two executed tool calls')
  assert.equal(toolResults.length, fixtures.derived.toolResults, 'expected exactly two tool results')

  const callIds = toolCalls.map((event) => event.data.callId)
  const resultIds = toolResults.map((event) => event.data.message.toolCallId)
  assert.deepEqual(resultIds.slice().sort(), callIds.slice().sort(), 'tool results do not answer the executed tool calls')
  const executed = []
  for (const event of toolCalls) {
    assert.equal(event.data.name, 'bash', 'unexpected tool call ' + JSON.stringify(event.data.name))
    assert.equal(typeof event.data.arguments, 'string', 'tool/call arguments must stay the raw JSON string')
    const args = JSON.parse(event.data.arguments)
    assert.equal(typeof args.command, 'string', 'bash call is missing its command')
    assert.equal(typeof args.description, 'string', 'bash call is missing its required description')
    assert.ok(args.description.length > 0, 'bash call description must not be empty')
    executed.push({command: args.command, description: args.description})
  }
  assert.deepEqual(executed, [
    fixtures.responses[0].arguments,
    fixtures.responses[1].arguments,
  ], 'executed commands do not match the deterministic fixture sequence')
  const failingResult = toolResults.find((event) => messageText(event.data.message).includes(fixtures.markers.failure))
  assert.ok(failingResult, 'the nonzero command must still produce a persisted tool result')
  assert.equal(failingResult.data.message.isError, false, 'nonzero command exit must stay a non-error counterexample')
  assert.ok(messageText(failingResult.data.message).includes('[exit code: ' + fixtures.failureExit + ']'), 'failed command must record [exit code: N] in its result body')

  // 无工具调用的消息后不得再发起模型调用（终止判定）：最后一个 assistant 消息不能有工具调用。
  const lastAssistant = assistantEvents[assistantEvents.length - 1]
  assert.equal(toolCallBlocks(lastAssistant.data.message).length, 0, 'the loop continued after a non-tool message: final assistant message still has tool calls')

  // 原生存储契约：dispose 后由 sessionQuery 读回同一逻辑会话并完成 replay/validate。
  const query = getSessionQuery(ctx)
  assert.ok(query, 'the native ctx.sessionQuery.readSession service must be available after the turn')
  let stored = null
  let persistedError = null
  try {
    stored = await readSessionWithRetry(query, sessionId)
  } catch (error) {
    persistedError = error && error.message ? error.message : String(error)
  }
  if (persistedError === null) {
    assert.equal(stored.session.id, sessionId, 'stored session id mismatch')
    inspectStoredSession(assert, stored, {label: 'persisted', selection, requests, fixtures})
  }

  const replayProblems = []
  if (persistedError !== null) replayProblems.push('disposed session is not durable: readSession failed: ' + persistedError)
  if (liveReplay !== null && liveReplay.missingSeqs.length > 0) {
    replayProblems.push('no native request/header before ' + liveReplay.missingSeqs.length + ' assistant messages (live snapshot headers=' + liveReplay.headers + ')')
  }
  assert.deepEqual(replayProblems, [], 'native session replay preflight failed: ' + replayProblems.join(' | '))
}