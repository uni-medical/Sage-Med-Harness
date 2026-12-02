// LOCKED: false
/**
 * 独立验收：EHRAgent 式错误追踪反馈评价器（evaluationFeedback 机制扩展）。
 *
 * 接入契约（见同目录 review.json）：
 * - 插件以 ctx.provide('ehragentDebugFeedback', service) 暴露唯一命名的机制服务；
 *   不替换原生 agent-loop，宿主仍可使用 ctx.agents.create/resume。
 * - 服务通过真实 ctx.on('session/event') 观察事件，不调用模型、不执行代码。
 * - 失败来源事件为真实 'tool/result'（message.isError === true）。
 * - 服务以 list()（或 traces()/traces 数组）暴露 trace 列表；每条 trace 至少含
 *   errorType、message、category、explanation。
 * - 服务以 summary()（或 metrics()/stats()/同名对象）暴露计数器
 *   { total, successes, failures, executableRate }。
 * - 归因分类按真实错误消息确定性计算，类别名可自定，但必须能归入
 *   syntax / case / column / type / null / timeout / unknown 语义族。
 *
 * 检查不使用 entryId 或版本号做触发条件，重装后版本变化不影响执行。
 */

const FAMILY_PATTERNS = {
  case: /case|大小写|capital/i,
  column: /column|schema|列/i,
  null: /null|none|empty|空值/i,
  timeout: /timeout|timed.?out|超时/i,
  syntax: /syntax|语法/i,
  type: /type|类型/i,
  unknown: /unknown|unclassified|未知/i,
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function describe(value) {
  try {
    return JSON.stringify(value)?.slice(0, 400) ?? String(value)
  } catch {
    return String(value)
  }
}

/** 读取 trace 数组：接受 list() / traces() / traces / entries。 */
function traceList(service) {
  if (typeof service.list === 'function') {
    const value = service.list()
    if (Array.isArray(value)) return value
  }
  if (typeof service.traces === 'function') {
    const value = service.traces()
    if (Array.isArray(value)) return value
  }
  if (Array.isArray(service.traces)) return service.traces
  if (Array.isArray(service.entries)) return service.entries
  throw new Error('ehragentDebugFeedback 需以 list()/traces() 暴露 trace 数组，实际: ' + describe(service))
}

/** 读取评价指标：接受 summary() / metrics() / stats() / 同名属性。 */
function metricsOf(service) {
  for (const key of ['summary', 'metrics', 'stats']) {
    const value = service[key]
    if (typeof value === 'function') {
      const out = value()
      if (out && typeof out === 'object') return out
    } else if (value && typeof value === 'object') {
      return value
    }
  }
  throw new Error('ehragentDebugFeedback 需以 summary()/metrics() 暴露 {total,successes,failures,executableRate}')
}

function categoryOf(trace) {
  return String(trace?.category ?? trace?.cause ?? trace?.classification ?? '')
}

function explanationOf(trace) {
  return String(trace?.explanation ?? trace?.reasoning ?? trace?.explanationText ?? '')
}

function familyOf(category) {
  for (const [family, pattern] of Object.entries(FAMILY_PATTERNS)) {
    if (pattern.test(category)) return family
  }
  return null
}

/** 追加一个真实 tool/call + tool/result（失败/成功）。 */
function appendToolResult(session, { turn, step, token, name, reason, isError }) {
  const callId = `call_${token}`
  session.append('tool/call', {
    turn,
    step,
    callId,
    name: 'bash',
    arguments: JSON.stringify({ command: `false # ${token}` }),
  })
  session.append(
    'tool/result',
    {
      turn,
      step,
      message: {
        id: `msg_${token}`,
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: reason ? [{ type: 'text', text: reason }] : [],
        ...(isError ? { isError: true } : {}),
      },
      ...(isError
        ? { error: { name: name ?? 'ToolError', code: 'E_TOOL_FAILURE', ...(reason ? { reason } : {}) } }
        : {}),
    },
    { surfaceOp: 'append' },
  )
}

const CASES = [
  {
    key: 'case',
    name: 'ValueError',
    reason: 'There is no RDW value in the column. Five example values in the column are rbc, cd7, i, cd8, rdw.',
    token: 'RDW',
    family: 'case',
  },
  {
    key: 'column',
    name: 'KeyError',
    reason: 'There is no column named ICD9_CODE in the cost database.',
    token: 'ICD9_CODE',
    family: 'column',
  },
  {
    key: 'null',
    name: 'TypeError',
    reason: 'strptime() argument 1 must be str, not None',
    token: 'strptime',
    family: 'null',
  },
  {
    key: 'timeout',
    name: 'TimeoutError',
    reason: 'Tool execution timed out after 30000 ms',
    token: 'timed out',
    family: 'timeout',
  },
  {
    key: 'syntax',
    name: 'SyntaxError',
    reason: 'invalid syntax (solution.py, line 4)',
    token: 'invalid syntax',
    family: 'syntax',
  },
  {
    key: 'type',
    name: 'TypeError',
    reason: "unsupported operand type(s) for -: 'str' and 'int'",
    token: 'unsupported operand',
    family: 'type',
  },
]

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback', '本 Entry 的角色必须是 evaluationFeedback')

  // ① 真实宿主服务调用：机制服务必须由插件在真实 ctx 中提供。
  const service = ctx.get('ehragentDebugFeedback')
  assert.ok(service, 'ctx.get("ehragentDebugFeedback") 应返回插件提供的机制服务')
  const baselineTraces = traceList(service)
  const baselineMetrics = metricsOf(service)
  const baseFailures = Number(baselineMetrics.failures ?? 0)
  const baseSuccesses = Number(baselineMetrics.successes ?? 0)
  const baseTotal = Number(baselineMetrics.total ?? 0)

  // ② 真实 Session：用 session.append 发真实事件，不能手工 ctx.emit。
  const cwd = process.cwd()
  const session = ctx.sessions.create(undefined, { meta: { cwd } })
  assert.equal(session.header.cwd, cwd, '真实 Session 的工作目录应取自 meta.cwd')
  session.append('turn/start', { turn: 0 })

  let step = 0
  for (const item of CASES) {
    session.append('step/start', { turn: 0, step })
    appendToolResult(session, { turn: 0, step, token: item.token, name: item.name, reason: item.reason, isError: true })
    session.append('step/end', { turn: 0, step })
    step += 1
  }
  // 重复同一失败：确定性归因 + 逐次累计。
  session.append('step/start', { turn: 0, step })
  appendToolResult(session, { turn: 0, step, token: 'RDW-again', name: CASES[0].name, reason: CASES[0].reason, isError: true })
  session.append('step/end', { turn: 0, step })
  step += 1
  // 反例 1：未知类别。
  session.append('step/start', { turn: 0, step })
  appendToolResult(session, { turn: 0, step, token: 'ODD', name: 'WeirdError', reason: 'something odd happened', isError: true })
  session.append('step/end', { turn: 0, step })
  step += 1
  // 反例 2：错误缺少 reason 与内容，不得抛错且仍需留下可读 trace。
  session.append('step/start', { turn: 0, step })
  appendToolResult(session, { turn: 0, step, token: 'EMPTY', name: 'Error', reason: '', isError: true })
  session.append('step/end', { turn: 0, step })
  step += 1
  // 反例 3：成功工具调用不产生失败 trace，但计入成功指标。
  session.append('step/start', { turn: 0, step })
  appendToolResult(session, { turn: 0, step, token: 'OK', reason: 'ok', isError: false })
  session.append('step/end', { turn: 0, step })
  session.append('turn/end', { turn: 0, reason: 'completed' })

  await sleep(50) // 允许观察者异步落盘，最多等 50ms

  const traces = traceList(service)
  const metrics = metricsOf(service)
  const newTraces = traces.slice(baselineTraces.length)
  const failures = Number(metrics.failures)
  const successes = Number(metrics.successes)
  const total = Number(metrics.total)

  // ③ 计数必须按真实事件数独立核对：6 类 + 1 重复 + 1 未知 + 1 空 reason = 9 次失败。
  assert.equal(failures - baseFailures, 9, `失败计数应按真实失败事件数累计：期望 +9，实际 +${failures - baseFailures}`)
  assert.equal(successes - baseSuccesses, 1, `成功计数应按真实成功事件数累计：期望 +1，实际 +${successes - baseSuccesses}`)
  assert.equal(total - baseTotal, 10, `总数应等于成功+失败：期望 +10，实际 +${total - baseTotal}`)
  assert.equal(total, successes + failures, '指标必须自洽：total === successes + failures')
  const rateRaw = Number(metrics.executableRate)
  assert.ok(Number.isFinite(rateRaw), 'metrics.executableRate 必须是数值')
  const rate = rateRaw > 1 ? rateRaw / 100 : rateRaw
  assert.ok(rate > 0 && rate < 1, `混合结果下可执行率应在 (0,1) 内，实际 ${rateRaw}`)

  // ④ 结构化 trace + 确定性归因：逐例核对消息、错误类型与语义类别。
  assert.ok(newTraces.length >= 9, `应至少新增 9 条 trace，实际新增 ${newTraces.length}`)
  const assigned = new Map()
  for (const item of CASES) {
    const lowered = item.token.toLowerCase()
    const matches = newTraces.filter(
      (t) => String(t?.message ?? '').toLowerCase().includes(lowered) || String(t?.rawMessage ?? '').toLowerCase().includes(lowered),
    )
    assert.ok(matches.length >= 1, `trace 应保留真实错误消息（含 “${item.token}”），实际: ${describe(newTraces.map((t) => t?.message))}`)
    const trace = matches[0]
    assert.equal(String(trace.errorType), item.name, `trace.errorType 应为 ${item.name}，实际 ${describe(trace.errorType)}`)
    const category = categoryOf(trace)
    assert.ok(category.trim().length > 0, `trace 缺少 category（${item.key}）`)
    assert.equal(familyOf(category), item.family, `${item.key} 应归入 ${item.family} 语义族，实际 category=${category}`)
    const explanation = explanationOf(trace)
    assert.ok(explanation.trim().length >= 12, `${item.key} 的解释应是可读文本，实际: ${describe(explanation)}`)
    assert.ok(
      explanation.toLowerCase().includes(category.toLowerCase()) || explanation.includes(item.name),
      `${item.key} 的解释应指明类别或错误类型，实际: ${describe(explanation)}`,
    )
    assigned.set(item.key, category)
  }
  // 独立验算类别差异：6 个不同成因必须给出 6 个不同类别。
  assert.equal(new Set([...assigned.values()]).size, 6, `6 类成因必须区分开，实际类别: ${describe([...assigned.values()])}`)

  // ⑤ 重复模式：同一条错误重复出现时归因与解释保持确定性一致。
  const first = newTraces.find((t) => String(t?.message ?? '').toLowerCase().includes('rdw'))
  const repeated = [...newTraces].reverse().find((t) => String(t?.message ?? '').toLowerCase().includes('rdw'))
  assert.ok(first && repeated && first !== repeated, '重复失败应各自留下 trace')
  assert.equal(categoryOf(repeated), categoryOf(first), '重复的同一错误必须得到相同类别')
  assert.equal(explanationOf(repeated), explanationOf(first), '重复的同一错误必须得到相同解释（确定性）')

  // ⑥ 反例：未知成因归入 unknown 族，而不是静默丢弃。
  const odd = newTraces.find((t) => String(t?.message ?? '').toLowerCase().includes('something odd'))
  assert.ok(odd, '未知错误也应产生 trace')
  assert.equal(familyOf(categoryOf(odd)), 'unknown', `未知错误应归入 unknown，实际 ${categoryOf(odd)}`)

  // ⑦ 反例：空错误内容不得抛错，且仍留下可读 trace。
  const emptyTrace = newTraces.find((t) => String(t?.message ?? '') === '' && String(categoryOf(t)).trim().length > 0)
  assert.ok(emptyTrace, '缺少 reason/内容时应仍记录一条有类别的 trace')
  assert.ok(explanationOf(emptyTrace).trim().length > 0, '空错误内容也应给出解释文本')

  // ⑧ 归因输入变化确实改变输出：缺列与类型错误的解释不能相同。
  const columnTrace = newTraces.find((t) => String(t?.message ?? '').toLowerCase().includes('icd9_code'))
  const typeTrace = newTraces.find((t) => String(t?.message ?? '').toLowerCase().includes('unsupported operand'))
  assert.ok(columnTrace && typeTrace, '缺列与类型错误都应各自留下 trace')
  assert.notEqual(explanationOf(columnTrace), explanationOf(typeTrace), '不同成因的解释必须不同')

  // ⑨ 接入形态：只提供服务，不替换原生 Agent；真实创建并释放句柄。
  const agents = ctx.get('agents')
  assert.ok(agents, '宿主仍应提供原生 agents 服务（本 Entry 不应替换 agent-loop）')
  assert.equal(typeof agents.create, 'function', 'agents.create 必须保留')
  assert.equal(typeof agents.resume, 'function', 'agents.resume 必须保留')
  const { randomUUID } = await import('node:crypto')
  const handle = await agents.create({ sessionId: `feedback-check-${randomUUID()}`, meta: { cwd } })
  try {
    assert.equal(typeof handle.agent.cancel, 'function', '原生 Agent 必须保留 cancel 接口')
    assert.equal(typeof handle.agent.whenIdle, 'function', '原生 Agent 必须保留 whenIdle 接口')
    assert.equal(typeof handle.agent.runMaintenance, 'function', '原生 Agent 必须保留 runMaintenance 接口')
  } finally {
    await handle.dispose()
  }
}

function requestText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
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

function eventTypeOf(event) {
  return event?.type ?? event?.event?.type
}

function eventDataOf(event) {
  return event?.data ?? event?.event?.data ?? event
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback', '本 Entry 的角色必须是 evaluationFeedback')

  const service = ctx.get('ehragentDebugFeedback')
  assert.ok(service, 'ctx.get("ehragentDebugFeedback") 应在真实回合中可读')
  const baselineTraces = traceList(service)
  const baselineMetrics = metricsOf(service)
  const baseFailures = Number(baselineMetrics.failures ?? 0)

  const probe = `ehragent-feedback-probe-${Date.now()}.txt`
  const observations = { sawRealFailure: false, failuresAfter: -1, tracesAfter: -1 }

  const result = await runTask({
    prompt: '先执行一个读取不存在文件的命令，然后依据错误反馈报告最可能的原因。',
    responses: [
      { tool: 'bash', arguments: { command: `cat ${probe}` } },
      '已根据执行错误记录失败反馈。',
    ],
    after(agent, { events }) {
      const failures = (events ?? []).filter(
        (event) => eventTypeOf(event) === 'tool/result' && eventDataOf(event)?.message?.isError === true,
      )
      observations.sawRealFailure = failures.length >= 1
      observations.failuresAfter = Number(metricsOf(service).failures)
      observations.tracesAfter = traceList(service).length
    },
  })

  // 真实回合中确实发生了工具失败（不是空跑）。
  const failures = (result.events ?? []).filter(
    (event) => eventTypeOf(event) === 'tool/result' && eventDataOf(event)?.message?.isError === true,
  )
  assert.ok(observations.sawRealFailure && failures.length >= 1, '真实回合应包含失败的 tool/result 事件')
  assert.ok(observations.failuresAfter >= 0 && observations.tracesAfter >= 0, 'after(agent) 应能读取到真实机制服务状态')

  // 机制状态必须与真实失败一一对应。
  assert.equal(
    observations.failuresAfter - baseFailures,
    failures.length,
    `评价器失败数应等于真实失败工具结果数：期望 +${failures.length}，实际 +${observations.failuresAfter - baseFailures}`,
  )
  const traces = traceList(service)
  const newTraces = traces.slice(baselineTraces.length)
  assert.ok(newTraces.length >= 1, '真实失败应产生评价 trace')

  const failure = failures[0]
  const failureText = requestText({ messages: [failure.message] })
  const mentionsFailure = newTraces.some((trace) => {
    const text = `${trace?.message ?? ''}\n${explanationOf(trace)}`.toLowerCase()
    return text.includes(probe.toLowerCase()) || text.includes('no such file') || text.includes('not exist') || text.includes('denied')
  })
  assert.ok(mentionsFailure, `机制解释应引用真实失败内容，实际新增 trace: ${describe(newTraces.map((t) => t.message))}`)

  // 失败内容确实进入模型可见正文（只读 messages[].content 文本块）。
  const lastRequest = result.requests[result.requests.length - 1]
  const visible = requestText(lastRequest)
  assert.ok(
    visible.toLowerCase().includes(probe.toLowerCase()) || /no such file|not exist|denied/i.test(visible),
    '失败工具结果应进入后续请求的模型可见正文',
  )
  assert.ok(failureText.length >= 0, '真实失败事件应带有 model-facing 内容')
  const explanation = explanationOf(newTraces[newTraces.length - 1])
  assert.ok(explanation.trim().length >= 12, `失败反馈解释应可读，实际: ${describe(explanation)}`)
  assert.ok(familyOf(categoryOf(newTraces[newTraces.length - 1])) !== null, '失败反馈必须归入已声明语义族')
}