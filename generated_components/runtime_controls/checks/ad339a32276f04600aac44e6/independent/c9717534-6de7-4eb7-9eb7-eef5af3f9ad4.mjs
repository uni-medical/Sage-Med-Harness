const PROBE_ALIAS = '__med_probe__'
const BRANCH_PATTERN = /重新生成并提交另一段|汇总为一段风险计算结果|整段交互历史/
const RETRY_PATTERN = /重新生成并提交另一段|返回错误/
const SUMMARY_PATTERN = /汇总为一段风险计算结果|整段交互历史/

function uniqueTag(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID()
}

function messageText(message) {
  const content = message && message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text
      return typeof part === 'string' ? part : ''
    }).join(String.fromCharCode(10))
  }
  return ''
}

function toolResultText(message) {
  const content = message && message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text
      return typeof part === 'string' ? part : ''
    }).join(String.fromCharCode(10))
  }
  if (content !== undefined && content !== null) {
    try { return JSON.stringify(content) } catch { return String(content) }
  }
  return ''
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text) } catch { return raw }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return raw }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content) } catch { return raw }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text) } catch { return raw }
  }
  return raw
}

function collectStrings(value, out, seen, depth) {
  if (depth > 12 || value === null || value === undefined) return
  if (typeof value === 'string') { out.push(value); return }
  if (typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, seen, depth + 1)
    return
  }
  for (const key of Object.keys(value)) {
    if (key === 'signal' || key === 'controller') continue
    let child = null
    try { child = value[key] } catch { continue }
    collectStrings(child, out, seen, depth + 1)
  }
}

function requestPlainText(request) {
  const out = []
  collectStrings(request, out, new Set(), 0)
  return out.join(String.fromCharCode(10))
}

function getOrchestrator(ctx, assert) {
  assert.equal(typeof ctx?.reflect?.get, 'function', 'host must expose ctx.reflect.get')
  const svc = ctx.reflect.get('agentmdBranchOrchestrator')
  assert.ok(svc && typeof svc.configure === 'function' && typeof svc.dispatchReturn === 'function', 'expected agentmdBranchOrchestrator service')
  return svc
}

function findToolExchange(task, toolName, assert) {
  assert.ok(task && Array.isArray(task.events), 'runTask must expose raw events')
  const call = task.events.find((e) => e.type === 'tool/call' && e.data?.name === toolName)
  assert.ok(call?.data?.callId, 'real tool/call event must be observed')
  const message = task.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message
  assert.ok(message, 'real tool/result event must be observed')
  return { call, message }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role)
  assert.equal(typeof ctx?.on, 'function', 'host must expose ctx.on')
  assert.equal(typeof ctx?.agents?.create, 'function', 'host must expose ctx.agents.create')
  assert.equal(typeof ctx?.agents?.get, 'function', 'host must expose ctx.agents.get')
  assert.equal(typeof ctx?.tools?.definitions, 'function', 'host must expose ctx.tools.definitions')
  assert.equal(typeof ctx?.reflect?.get, 'function', 'host must expose ctx.reflect.get')
  const tools = ctx.tools.definitions()
  assert.ok(Array.isArray(tools), 'ctx.tools.definitions() must return an array')
  const svc = getOrchestrator(ctx, assert)
  const interpreterName = uniqueTag('agentmd-rt-python')
  const sessionIdA = uniqueTag('agentmd-rt-a')
  const sessionIdB = uniqueTag('agentmd-rt-b')
  let createdA = null
  let createdB = null
  let agentA = null
  let agentB = null
  let originalA = null
  let originalB = null
  let previous = null
  try {
    createdA = await ctx.agents.create({ sessionId: sessionIdA })
    createdB = await ctx.agents.create({ sessionId: sessionIdB })
    agentA = createdA?.agent
    agentB = createdB?.agent
    assert.ok(agentA?.id, 'host must create a real agent A')
    assert.ok(agentB?.id, 'host must create a real agent B')
    assert.equal(agentA.id, sessionIdA)
    assert.equal(agentB.id, sessionIdB)
    assert.notEqual(agentA.id, agentB.id)
    assert.equal(typeof agentA.followup, 'function')
    assert.equal(typeof agentB.followup, 'function')
    const lookedUpA = ctx.agents.get(sessionIdA)
    const lookedUpB = ctx.agents.get(sessionIdB)
    assert.ok(lookedUpA && lookedUpA.id === sessionIdA)
    assert.ok(lookedUpB && lookedUpB.id === sessionIdB)
    const followupsA = []
    const followupsB = []
    originalA = agentA.followup
    originalB = agentB.followup
    agentA.followup = (message) => { followupsA.push(message); return Promise.resolve() }
    agentB.followup = (message) => { followupsB.push(message); return Promise.resolve() }
    previous = svc.configure({ interpreterTools: [interpreterName], maxAutoFollowups: 1 })
    assert.ok(previous && typeof previous === 'object')
    const sessionA = { id: agentA.id }
    const sessionB = { id: agentB.id }
    const unlisted = uniqueTag('agentmd-unlisted')
    const rejected = svc.dispatchReturn(sessionA, { tool: unlisted, callId: uniqueTag('rc-unlisted'), content: uniqueTag('ignored'), isError: false })
    assert.equal(rejected, false)
    assert.equal(followupsA.length, 0)
    assert.equal(followupsB.length, 0)
    const okContent = uniqueTag('ok-result')
    const sentOk = svc.dispatchReturn(sessionB, { tool: interpreterName, callId: uniqueTag('rc-ok'), content: okContent, isError: false })
    assert.equal(sentOk, true)
    assert.equal(followupsB.length, 1)
    assert.equal(followupsA.length, 0)
    const okMessage = followupsB[0]
    assert.ok(okMessage && typeof okMessage.id === 'string' && okMessage.id.length > 0)
    assert.equal(okMessage.role, 'user')
    assert.equal(okMessage.source && okMessage.source.kind, 'user')
    const okText = messageText(okMessage)
    assert.match(okText, SUMMARY_PATTERN)
    assert.ok(okText.includes(okContent))
    assert.doesNotMatch(okText, /重新生成并提交另一段/)
    const errContent = uniqueTag('err-result')
    const sentErr = svc.dispatchReturn(sessionA, { tool: interpreterName, callId: uniqueTag('rc-err'), content: errContent, isError: true })
    assert.equal(sentErr, true)
    assert.equal(followupsA.length, 1)
    assert.equal(followupsB.length, 1)
    const errMessage = followupsA[0]
    assert.ok(errMessage && typeof errMessage.id === 'string' && errMessage.id.length > 0)
    assert.equal(errMessage.role, 'user')
    assert.equal(errMessage.source && errMessage.source.kind, 'user')
    const errText = messageText(errMessage)
    assert.match(errText, RETRY_PATTERN)
    assert.ok(errText.includes(errContent))
    assert.doesNotMatch(errText, /汇总为一段风险计算结果/)
    const blockedSecond = svc.dispatchReturn(sessionA, { tool: interpreterName, callId: uniqueTag('rc-over-limit'), content: uniqueTag('over-limit'), isError: false })
    assert.equal(blockedSecond, false)
    assert.equal(followupsA.length, 1)
    assert.equal(followupsB.length, 1)
    const emptyPrevious = svc.configure({ interpreterTools: [], maxAutoFollowups: 1 })
    const blockedNoMap = svc.dispatchReturn(sessionB, { tool: interpreterName, callId: uniqueTag('rc-nomap'), content: uniqueTag('nomap-content'), isError: false })
    assert.equal(blockedNoMap, false)
    assert.equal(followupsA.length, 1)
    assert.equal(followupsB.length, 1)
    svc.configure(emptyPrevious)
  } finally {
    if (agentA && originalA) agentA.followup = originalA
    if (agentB && originalB) agentB.followup = originalB
    if (previous) svc.configure(previous)
    if (typeof createdB?.dispose === 'function') await createdB.dispose()
    if (typeof createdA?.dispose === 'function') await createdA.dispose()
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role)
  assert.equal(typeof runTask, 'function', 'runTask must be provided')
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask is required for the plugin-disabled contrast')
  const svc = getOrchestrator(ctx, assert)
  const initialConfig = svc.configure({ interpreterTools: [], maxAutoFollowups: 1 })
  try {
    const noMapValue = uniqueTag('nomap')
    const noMapTask = await runTask({
      prompt: `Execute one controlled interpreter attempt for ${noMapValue} and then finish.`,
      responses: [
        { tool: PROBE_ALIAS, arguments: { value: noMapValue, fail: true } },
        'Initial attempt finished.',
      ],
    })
    assert.equal(typeof noMapTask.probeTool, 'string')
    const noMapExchange = findToolExchange(noMapTask, noMapTask.probeTool, assert)
    assert.equal(noMapExchange.message.isError, true)
    assert.equal(noMapTask.requests.length, 2, 'without explicit interpreterTools mapping the plugin must not dispatch a follow-up turn')
    assert.doesNotMatch(requestPlainText(noMapTask.requests[noMapTask.requests.length - 1]), BRANCH_PATTERN)

    const errorValue = uniqueTag('err')
    const errorPrompt = `Execute one controlled interpreter attempt for ${errorValue} and then finish.`
    const baselineError = await runBaselineTask({
      prompt: errorPrompt,
      responses: [
        { tool: PROBE_ALIAS, arguments: { value: errorValue, fail: true } },
        'Initial attempt finished.',
      ],
    })
    assert.equal(typeof baselineError.probeTool, 'string')
    const baselineErrorExchange = findToolExchange(baselineError, baselineError.probeTool, assert)
    assert.equal(baselineErrorExchange.message.isError, true)
    assert.equal(baselineError.requests.length, 2, 'baseline profile has no automatic retry branch')
    assert.doesNotMatch(requestPlainText(baselineError.requests[baselineError.requests.length - 1]), BRANCH_PATTERN)

    let previousError = null
    let otherCreated = null
    let otherOriginal = null
    const otherFollowups = []
    let errorTask = null
    let errorAgentRef = null
    let errorOriginalFollowup = null
    const errorFollowupsRecorder = []
    let errorInitialId = null
    let errorAppended = []
    let foreignValue = null
    try {
      errorTask = await runTask({
        prompt: errorPrompt,
        responses: [
          { tool: PROBE_ALIAS, arguments: { value: errorValue, fail: true } },
          'Initial attempt finished.',
          'Retry follow-up acknowledged.',
        ],
        before: async (agent, context) => {
          assert.equal(typeof context?.probeTool, 'string')
          errorAgentRef = agent
          previousError = svc.configure({ interpreterTools: [context.probeTool], maxAutoFollowups: 1 })
          errorOriginalFollowup = agent.followup
          assert.equal(typeof errorOriginalFollowup, 'function')
          agent.followup = (message, ...rest) => {
            errorFollowupsRecorder.push(message)
            return errorOriginalFollowup.call(agent, message, ...rest)
          }
          await Promise.resolve()
          foreignValue = uniqueTag('foreign-ok')
          const otherSessionId = uniqueTag('agentmd-other')
          otherCreated = await ctx.agents.create({ sessionId: otherSessionId })
          assert.equal(otherCreated?.agent?.id, otherSessionId)
          assert.equal(typeof otherCreated.agent.followup, 'function')
          otherOriginal = otherCreated.agent.followup
          otherCreated.agent.followup = (message) => { otherFollowups.push(message); return Promise.resolve() }
          const injected = svc.dispatchReturn({ id: otherCreated.agent.id }, {
            tool: context.probeTool,
            callId: uniqueTag('foreign-rc'),
            content: foreignValue,
            isError: false,
          })
          assert.equal(injected, true, 'a return explicitly injected for another live session must dispatch to that session')
        },
        after: async (agent, result) => {
          errorInitialId = result?.initialMessageId
          errorAppended = errorFollowupsRecorder.filter((m) => m && m.id !== errorInitialId)
        },
      })
    } finally {
      if (errorAgentRef && errorOriginalFollowup) errorAgentRef.followup = errorOriginalFollowup
      if (otherCreated?.agent && otherOriginal) otherCreated.agent.followup = otherOriginal
      if (previousError) svc.configure(previousError)
      if (typeof otherCreated?.dispose === 'function') await otherCreated.dispose()
    }

    assert.ok(errorTask)
    const errorExchange = findToolExchange(errorTask, errorTask.probeTool, assert)
    assert.equal(errorExchange.message.isError, true)
    assert.equal(typeof errorInitialId, 'string')
    assert.equal(errorAppended.length, 1, 'an interpreter error must schedule exactly one retry follow-up message')
    const errorFollowup = errorAppended[0]
    assert.ok(errorFollowup && typeof errorFollowup.id === 'string' && errorFollowup.id.length > 0)
    assert.equal(errorFollowup.role, 'user')
    assert.equal(errorFollowup.source && errorFollowup.source.kind, 'user')
    const errorFollowupText = messageText(errorFollowup)
    assert.match(errorFollowupText, RETRY_PATTERN)
    assert.doesNotMatch(errorFollowupText, /汇总为一段风险计算结果/)
    const errorReturned = toolResultText(errorExchange.message).trim()
    if (errorReturned) assert.ok(errorFollowupText.includes(errorReturned), 'retry follow-up must carry the actual error returned by the interpreter')
    assert.equal(errorTask.requests.length, 3, 'an interpreter error must schedule exactly one retry follow-up turn')
    const errorLastText = requestPlainText(errorTask.requests[errorTask.requests.length - 1])
    assert.match(errorLastText, BRANCH_PATTERN)
    assert.match(errorLastText, RETRY_PATTERN)
    assert.doesNotMatch(errorLastText, /汇总为一段风险计算结果/)
    assert.ok(errorLastText.includes(errorValue), 'retry follow-up request must retain the real interaction input')
    assert.ok(!errorLastText.includes(foreignValue), 'a return from another session must not enter this session follow-up')
    assert.equal(otherFollowups.length, 1, 'the foreign session return must go only to that live session')
    const foreignText = messageText(otherFollowups[0])
    assert.match(foreignText, SUMMARY_PATTERN)
    assert.ok(foreignText.includes(foreignValue))
    assert.ok(errorTask.requests.length > baselineError.requests.length, 'enabled error path must differ from disabled baseline')

    const okValue = uniqueTag('ok')
    const okPrompt = `Execute one controlled interpreter attempt for ${okValue} and then finish.`
    const baselineOk = await runBaselineTask({
      prompt: okPrompt,
      responses: [
        { tool: PROBE_ALIAS, arguments: { value: okValue, fail: false } },
        'Initial attempt finished.',
      ],
    })
    assert.equal(typeof baselineOk.probeTool, 'string')
    const baselineOkExchange = findToolExchange(baselineOk, baselineOk.probeTool, assert)
    assert.notEqual(baselineOkExchange.message.isError, true)
    assert.equal(baselineOk.requests.length, 2, 'baseline profile has no automatic summary branch')
    assert.doesNotMatch(requestPlainText(baselineOk.requests[baselineOk.requests.length - 1]), BRANCH_PATTERN)

    let previousOk = null
    let okTask = null
    let okAgentRef = null
    let okOriginalFollowup = null
    const okFollowupsRecorder = []
    let okInitialId = null
    let okAppended = []
    try {
      okTask = await runTask({
        prompt: okPrompt,
        responses: [
          { tool: PROBE_ALIAS, arguments: { value: okValue, fail: false } },
          'Initial attempt finished.',
          'Summary follow-up acknowledged.',
        ],
        before: async (agent, context) => {
          assert.equal(typeof context?.probeTool, 'string')
          okAgentRef = agent
          previousOk = svc.configure({ interpreterTools: [context.probeTool], maxAutoFollowups: 1 })
          okOriginalFollowup = agent.followup
          assert.equal(typeof okOriginalFollowup, 'function')
          agent.followup = (message, ...rest) => {
            okFollowupsRecorder.push(message)
            return okOriginalFollowup.call(agent, message, ...rest)
          }
          await Promise.resolve()
        },
        after: async (agent, result) => {
          okInitialId = result?.initialMessageId
          okAppended = okFollowupsRecorder.filter((m) => m && m.id !== okInitialId)
        },
      })
    } finally {
      if (okAgentRef && okOriginalFollowup) okAgentRef.followup = okOriginalFollowup
      if (previousOk) svc.configure(previousOk)
    }

    assert.ok(okTask)
    const okExchange = findToolExchange(okTask, okTask.probeTool, assert)
    assert.notEqual(okExchange.message.isError, true)
    const okPayload = unwrap(okExchange.message.content)
    if (okPayload && typeof okPayload === 'object' && 'observation' in okPayload) {
      assert.equal(okPayload.observation, okValue)
    }
    assert.equal(typeof okInitialId, 'string')
    assert.equal(okAppended.length, 1, 'a successful interpreter return must schedule exactly one summary follow-up message')
    const okFollowup = okAppended[0]
    assert.ok(okFollowup && typeof okFollowup.id === 'string' && okFollowup.id.length > 0)
    assert.equal(okFollowup.role, 'user')
    assert.equal(okFollowup.source && okFollowup.source.kind, 'user')
    const okFollowupText = messageText(okFollowup)
    assert.match(okFollowupText, SUMMARY_PATTERN)
    assert.doesNotMatch(okFollowupText, /重新生成并提交另一段/)
    const okReturned = toolResultText(okExchange.message).trim()
    if (okReturned) assert.ok(okFollowupText.includes(okReturned), 'summary follow-up must reference the actual returned content')
    assert.equal(okTask.requests.length, 3, 'a successful interpreter return must schedule exactly one summary follow-up turn')
    const okLastText = requestPlainText(okTask.requests[okTask.requests.length - 1])
    assert.match(okLastText, BRANCH_PATTERN)
    assert.match(okLastText, SUMMARY_PATTERN)
    assert.doesNotMatch(okLastText, /重新生成并提交另一段/)
    assert.ok(okLastText.includes(okValue), 'summary follow-up must carry the real printed interpreter result')
    assert.ok(okTask.requests.length > baselineOk.requests.length, 'enabled summary path must differ from disabled baseline')

    const unrelatedValue = uniqueTag('unrelated')
    const sentinelTool = uniqueTag('other-tool')
    let previousUnrelated = null
    let unrelatedTask = null
    try {
      unrelatedTask = await runTask({
        prompt: `Execute one controlled interpreter attempt for ${unrelatedValue} and then finish.`,
        responses: [
          { tool: PROBE_ALIAS, arguments: { value: unrelatedValue, fail: false } },
          'Initial attempt finished.',
        ],
        before: async (agent, context) => {
          assert.equal(typeof context?.probeTool, 'string')
          previousUnrelated = svc.configure({ interpreterTools: [sentinelTool], maxAutoFollowups: 1 })
          assert.notEqual(context.probeTool, sentinelTool)
          await Promise.resolve()
        },
      })
    } finally {
      if (previousUnrelated) svc.configure(previousUnrelated)
    }
    assert.ok(unrelatedTask)
    const unrelatedExchange = findToolExchange(unrelatedTask, unrelatedTask.probeTool, assert)
    assert.notEqual(unrelatedExchange.message.isError, true)
    assert.equal(unrelatedTask.requests.length, 2, 'a tool outside the explicit interpreterTools mapping must not dispatch')
    assert.doesNotMatch(requestPlainText(unrelatedTask.requests[unrelatedTask.requests.length - 1]), BRANCH_PATTERN)

    let previousOrphan = null
    let orphanArmed = false
    let orphanSessionId = null
    let orphanToolName = null
    let orphanCallId = null
    let orphanObservedCall = false
    let orphanMappingApplied = false
    let orphanMappingBeforeResult = false
    let orphanTask = null
    let offOrphan = null
    try {
      offOrphan = ctx.on('session/event', (session, event) => {
        if (!orphanArmed) return
        if (!orphanSessionId || session?.id !== orphanSessionId) return
        if (event?.type === 'tool/call' && event.data?.name === orphanToolName) {
          orphanObservedCall = true
          orphanCallId = event.data?.callId || null
          queueMicrotask(() => {
            if (!orphanArmed) return
            svc.configure({ interpreterTools: [orphanToolName], maxAutoFollowups: 1 })
            orphanMappingApplied = true
          })
        } else if (event?.type === 'tool/result' && orphanCallId && event.data?.message?.toolCallId === orphanCallId) {
          orphanMappingBeforeResult = orphanMappingApplied
        }
      }, { global: true })
      const orphanValue = uniqueTag('orphan')
      const orphanSentinel = uniqueTag('agentmd-orphan-sentinel')
      orphanTask = await runTask({
        prompt: `Execute one controlled interpreter attempt for ${orphanValue} and then finish.`,
        responses: [
          { tool: PROBE_ALIAS, arguments: { value: orphanValue, fail: true } },
          'Initial attempt finished.',
        ],
        before: async (agent, context) => {
          assert.equal(typeof context?.probeTool, 'string')
          orphanSessionId = agent.id
          orphanToolName = context.probeTool
          assert.notEqual(orphanToolName, orphanSentinel)
          previousOrphan = svc.configure({ interpreterTools: [orphanSentinel], maxAutoFollowups: 1 })
          orphanArmed = true
          await Promise.resolve()
        },
      })
    } finally {
      orphanArmed = false
      if (typeof offOrphan === 'function') offOrphan()
      if (previousOrphan) svc.configure(previousOrphan)
    }
    assert.ok(orphanTask)
    const orphanExchange = findToolExchange(orphanTask, orphanTask.probeTool, assert)
    assert.equal(orphanExchange.message.isError, true)
    assert.equal(orphanObservedCall, true, 'the unassociated-result setup must observe the real tool/call event')
    assert.equal(orphanMappingBeforeResult, true, 'the controlled mapping must be enabled after the unmapped tool/call and before its result')
    assert.equal(orphanTask.requests.length, 2, 'a tool result whose callId has no associated controlled tool/call must not enqueue a follow-up task')
    assert.doesNotMatch(requestPlainText(orphanTask.requests[orphanTask.requests.length - 1]), BRANCH_PATTERN)
  } finally {
    if (initialConfig) svc.configure(initialConfig)
  }
}
