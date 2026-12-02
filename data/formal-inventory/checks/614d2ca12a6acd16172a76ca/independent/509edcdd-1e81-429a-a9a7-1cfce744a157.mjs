// LOCKED: false
/**
 * 独立验收：LabOS evaluationFeedback。
 * 论文依据：XR 眼镜以 5–10s 窗口（4 帧/秒）上传观测片段，服务端把步骤识别结果与参考协议
 * 确定性对齐，返回含步骤匹配、偏差、纠正提示、评分的结构化 JSON；训练/打分使用
 * 流程准确性、安全合规、实验细节水平三项规则奖励。所有计算为纯函数、确定性、不调用模型。
 *
 * 控制流程选择：扩展原生 Agent（不替换 ReAct）。真实驱动入口是插件注册的模型可见评价工具：
 * 模型在真实回合中调用它，工具结果（结构化报告/纠正提示）进入下一次真实模型请求；
 * 同时提交到带插件前缀的宿主服务，供宿主读取。runtimeCheck 直接调用已安装服务的真实行为，
 * integrationCheck 在全新真实 Profile 中驱动真实 Agent 回合。
 */
import { randomUUID } from 'node:crypto'

const SERVICE_NAME = 'labosEvalFeedback'
const SCHEMA_PREFIX = 'labosEvalFeedback/'

const PROTOCOL = [
  { id: 'seed', name: 'seed cells', expectedDurationSec: 60 },
  { id: 'virus', name: 'add lentivirus', expectedDurationSec: 30 },
]
// 两个步骤都出现；virus 观测 140s（期望 30s，容差 7.5s）且有无菌操作偏差。
const SEGMENTS = [
  { stepId: 'seed', startSec: 0, endSec: 60 },
  { stepId: 'virus', startSec: 60, endSec: 200, sterileBreach: true },
]
const CLEAN_SEGMENTS = [
  { stepId: 'seed', startSec: 0, endSec: 60 },
  { stepId: 'virus', startSec: 60, endSec: 90 },
]
const MISMATCH_SEGMENTS = [{ stepId: 'unknown-step', startSec: 0, endSec: 5 }]
const BOUNDARY_PROTOCOL = [{ id: 'incubate', name: 'incubate', expectedDurationSec: 100 }]
const BOUNDARY_WITHIN = [{ stepId: 'incubate', startSec: 0, endSec: 125 }]
const BOUNDARY_OVER = [{ stepId: 'incubate', startSec: 0, endSec: 126 }]

/** 夹具与独立推导的期望值；precheck.mjs 只用这些数据与公式复算，不调用被测插件。 */
export const FIXTURE = {
  serviceName: SERVICE_NAME,
  protocol: PROTOCOL,
  segments: SEGMENTS,
  cleanSegments: CLEAN_SEGMENTS,
  mismatchSegments: MISMATCH_SEGMENTS,
  boundaryProtocol: BOUNDARY_PROTOCOL,
  boundaryWithin: BOUNDARY_WITHIN,
  boundaryOver: BOUNDARY_OVER,
  weights: { proceduralAccuracy: 0.5, safetyCompliance: 0.3, detailLevel: 0.2 },
  expected: {
    main: {
      stepsMatched: 2,
      stepsTotal: 2,
      deviationTypes: ['sterile-breach', 'timing-deviation'],
      corrections: 2,
      severity: 'high',
      subScores: { proceduralAccuracy: 1, safetyCompliance: 0.5, detailLevel: 0.5 },
      reward: 0.75,
    },
    clean: { stepsMatched: 2, stepsTotal: 2, deviationTypes: [], severity: 'none', reward: 1 },
    mismatch: {
      stepsMatched: 0,
      stepsTotal: 1,
      deviationTypes: ['missing-step', 'step-mismatch'],
      subScores: { proceduralAccuracy: 0, safetyCompliance: 1, detailLevel: 0 },
      reward: 0.3,
    },
    boundaryWithin: { deviations: 0, reward: 1 },
    // 观测 126s，超出 25% 容差 1s：detailLevel = 1 - 1/1 = 0，reward = 0.5 + 0.3 + 0 = 0.8
    boundaryOver: { deviations: 1, reward: 0.8 },
    empty: { stepsMatched: 0, stepsTotal: 0, deviations: 0, severity: 'none', reward: 1 },
    toleranceSec: 7.5,
    appendedUserMessages: 1,
  },
}

function failLookup(assert, error) {
  assert.fail(`service ${SERVICE_NAME} must be registered by the installed plugin: ${error && error.message ? error.message : error}`)
}

function requireService(ctx, assert) {
  let service
  try {
    service = ctx.reflect.get(SERVICE_NAME)
  } catch (error) {
    failLookup(assert, error)
  }
  assert.ok(service, `service ${SERVICE_NAME} must be readable through ctx.reflect.get`)
  for (const method of ['evaluate', 'latest', 'history', 'reward', 'windows']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method}() must be a host-readable function`)
  }
  return service
}

/** 仅从 messages[].content 的文本块收集模型可见文本；不递归折叠整个请求对象。 */
function contentText(messages) {
  const parts = []
  for (const message of messages || []) {
    const content = message && message.content
    if (typeof content === 'string') {
      parts.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block) continue
      if (typeof block === 'string') parts.push(block)
      else if (typeof block.text === 'string') parts.push(block.text)
      else if (Array.isArray(block.content)) {
        for (const inner of block.content) {
          if (inner && typeof inner.text === 'string') parts.push(inner.text)
        }
      }
    }
  }
  return parts.join('\n')
}

function eventMessageText(event) {
  const content = event && event.data && event.data.message && event.data.message.content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('\n')
}

async function waitFor(predicate, timeoutMs = 1500, stepMs = 10) {
  const started = Date.now()
  while (Date.now() - started <= timeoutMs) {
    const value = predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
  return predicate()
}

function assertWindowLog(assert, windows, sessionId, label) {
  assert.ok(Array.isArray(windows), `${label}: windows() must return an array`)
  const match = windows.filter((entry) => entry && String(entry.sessionId) === String(sessionId))
  assert.ok(match.length >= 1, `${label}: native session events must be visible as session-linked observation windows`)
  const entry = match[match.length - 1]
  const stamp = entry.at ?? entry.time ?? entry.observedAt ?? entry.timestamp
  assert.ok(Number.isFinite(Number(stamp)), `${label}: observation window must carry a finite timestamp`)
}

function pickEvaluationTool(definitions, assert) {
  assert.ok(Array.isArray(definitions) && definitions.length > 0, 'ctx.tools.definitions(agent) must return the real tool definitions')
  const schemaCandidates = definitions.filter((definition) => {
    const properties = definition && definition.parameters && definition.parameters.properties
    return properties && properties.protocol && properties.segments
  })
  const named = schemaCandidates.filter((definition) => /eval|feedback|labos/i.test(String(definition.name || '')))
  const pool = named.length ? named : schemaCandidates
  assert.ok(
    pool.length >= 1,
    'the mechanism must expose a model-visible evaluation tool with protocol/segments parameters; available: '
      + definitions.map((definition) => definition.name).slice(0, 40).join(','),
  )
  const tool = pool[0]
  assert.ok(tool.parameters && typeof tool.parameters === 'object', 'tool parameters must be a JSON Schema object')
  assert.ok(tool.parameters.properties, 'tool parameters must declare fields under properties')
  assert.ok(Array.isArray(tool.parameters.required), 'tool parameters must declare a top-level required array')
  assert.ok(tool.parameters.required.includes('protocol'), 'evaluation tool must require the reference protocol')
  assert.ok(tool.parameters.required.includes('segments'), 'evaluation tool must require the observation segments')
  return tool
}

/** 宿主层：真实服务、确定性对齐/评分/纠正、边界与反例、真实 session/event 订阅。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback', 'this independent check is bound to the evaluationFeedback role')
  assert.ok(entryId, 'entryId required')
  const service = requireService(ctx, assert)

  const historyBefore = service.history()
  assert.ok(Array.isArray(historyBefore), 'history() must return a real report array')
  const baseline = historyBefore.length

  // 1) 真实评价：两步匹配 + 无菌偏差 + 时长偏差，独立推导分数。
  const main = await service.evaluate({
    protocol: PROTOCOL,
    segments: SEGMENTS,
    sessionId: 'runtime-eval-main',
    windowStartSec: 0,
    windowEndSec: 200,
  })
  assert.ok(main && typeof main === 'object', 'evaluate() must return a structured report')
  assert.ok(String(main.schema || '').startsWith(SCHEMA_PREFIX), `report schema must be plugin-prefixed (${SCHEMA_PREFIX}...)`)
  assert.equal(main.sessionId, 'runtime-eval-main')
  assert.equal(main.window && main.window.startSec, 0)
  assert.equal(main.window && main.window.endSec, 200)
  assert.equal(main.stepsMatched, FIXTURE.expected.main.stepsMatched)
  assert.equal(main.stepsTotal, FIXTURE.expected.main.stepsTotal)
  assert.deepEqual([...main.deviations.map((deviation) => deviation.type)].sort(), FIXTURE.expected.main.deviationTypes)
  assert.equal(main.corrections.length, FIXTURE.expected.main.corrections)
  assert.ok(main.corrections.every((correction) => typeof correction.hint === 'string' && correction.hint.length > 0), 'every deviation needs a nonempty correction hint')
  assert.ok(main.corrections.some((correction) => /sterile|glove/i.test(correction.hint)), 'sterile breach needs a sterile/glove correction hint')
  assert.ok(main.corrections.some((correction) => /time|incubat/i.test(correction.hint)), 'timing deviation needs an incubation/time correction hint')
  assert.deepEqual(main.scores, { ...FIXTURE.expected.main.subScores, reward: FIXTURE.expected.main.reward }, 'scores must equal the independently derived weighted values')
  assert.equal(main.severity, 'high')

  // 2) 输入变化 -> 输出变化：干净窗口满分；未知步骤触发 mismatch + missing。
  const clean = await service.evaluate({ protocol: PROTOCOL, segments: CLEAN_SEGMENTS, sessionId: 'runtime-eval-clean' })
  assert.equal(clean.stepsMatched, FIXTURE.expected.clean.stepsMatched)
  assert.equal(clean.stepsTotal, FIXTURE.expected.clean.stepsTotal)
  assert.deepEqual([...clean.deviations.map((deviation) => deviation.type)].sort(), FIXTURE.expected.clean.deviationTypes)
  assert.equal(clean.severity, FIXTURE.expected.clean.severity)
  assert.equal(clean.scores.reward, FIXTURE.expected.clean.reward)
  assert.notEqual(Object.prototype.hasOwnProperty.call(clean.scores, 'reward') ? clean.scores.reward : null, main.scores.reward)

  const mismatch = await service.evaluate({ protocol: BOUNDARY_PROTOCOL, segments: MISMATCH_SEGMENTS, sessionId: 'runtime-eval-mismatch' })
  assert.equal(mismatch.stepsMatched, FIXTURE.expected.mismatch.stepsMatched)
  assert.equal(mismatch.stepsTotal, FIXTURE.expected.mismatch.stepsTotal)
  assert.deepEqual([...mismatch.deviations.map((deviation) => deviation.type)].sort(), FIXTURE.expected.mismatch.deviationTypes)
  assert.deepEqual(mismatch.scores, { ...FIXTURE.expected.mismatch.subScores, reward: FIXTURE.expected.mismatch.reward })

  // 3) 阈值边界：25% 容差处不偏差，超出 1s 才偏差。
  const within = await service.evaluate({ protocol: BOUNDARY_PROTOCOL, segments: BOUNDARY_WITHIN, sessionId: 'runtime-eval-boundary' })
  assert.equal(within.deviations.length, FIXTURE.expected.boundaryWithin.deviations)
  assert.equal(within.scores.reward, FIXTURE.expected.boundaryWithin.reward)
  const over = await service.evaluate({ protocol: BOUNDARY_PROTOCOL, segments: BOUNDARY_OVER, sessionId: 'runtime-eval-boundary' })
  assert.equal(over.deviations.length, FIXTURE.expected.boundaryOver.deviations)
  assert.equal(over.deviations[0] && over.deviations[0].type, 'timing-deviation')
  assert.equal(over.scores.reward, FIXTURE.expected.boundaryOver.reward)

  // 4) 空协议与非法输入是不同状态，不能都当成功。
  const empty = await service.evaluate({ protocol: [], segments: [], sessionId: 'runtime-eval-empty' })
  assert.equal(empty.stepsMatched, FIXTURE.expected.empty.stepsMatched)
  assert.equal(empty.stepsTotal, FIXTURE.expected.empty.stepsTotal)
  assert.equal(empty.deviations.length, FIXTURE.expected.empty.deviations)
  assert.equal(empty.severity, FIXTURE.expected.empty.severity)
  assert.equal(empty.scores.reward, FIXTURE.expected.empty.reward)
  assert.throws(() => service.evaluate({ protocol: null, segments: [] }), TypeError, 'non-array protocol must be rejected')
  assert.throws(() => service.evaluate({ protocol: [], segments: [{ startSec: 5, endSec: 1 }] }), RangeError, 'endSec < startSec must be rejected')

  // 5) 三项规则奖励：逐项单因素对照 + 非法输入。
  assert.equal(service.reward({ proceduralAccuracy: 1, safetyCompliance: 1, detailLevel: 1 }), 1)
  assert.equal(service.reward({ proceduralAccuracy: 0, safetyCompliance: 0, detailLevel: 0 }), 0)
  assert.equal(service.reward({ proceduralAccuracy: 1, safetyCompliance: 0, detailLevel: 0 }), FIXTURE.weights.proceduralAccuracy)
  assert.equal(service.reward({ proceduralAccuracy: 0, safetyCompliance: 1, detailLevel: 0 }), FIXTURE.weights.safetyCompliance)
  assert.equal(service.reward({ proceduralAccuracy: 0, safetyCompliance: 0, detailLevel: 1 }), FIXTURE.weights.detailLevel)
  assert.throws(() => service.reward({ proceduralAccuracy: 1.5, safetyCompliance: 1, detailLevel: 1 }), RangeError)
  assert.throws(() => service.reward({ proceduralAccuracy: Number.NaN, safetyCompliance: 1, detailLevel: 1 }), RangeError)
  assert.throws(() => service.reward({ proceduralAccuracy: 1, safetyCompliance: 1 }), RangeError)

  // 6) 宿主读取：latest/history 必须反映最新一次真实评价。
  const historyAfter = service.history()
  assert.ok(Array.isArray(historyAfter) && historyAfter.length >= baseline + 5, 'history() must retain the reports produced by real evaluations')
  const latest = service.latest()
  assert.ok(latest && typeof latest === 'object', 'latest() must expose the newest report')
  assert.equal(latest.sessionId, 'runtime-eval-empty')
  assert.equal(latest.stepsTotal, 0)

  // 7) 真实原生 session/event 订阅：追加一条合法 user/message 后窗口日志必须出现该会话。
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.append === 'function' && session.id, 'real session with append must be created')
  const windowsBefore = service.windows()
  assert.ok(Array.isArray(windowsBefore), 'windows() must return the observed window log before events')
  session.append(
    'user/message',
    {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: 'XR 观测窗口：检查手套并核对病毒孵育时长。' }],
      source: { kind: 'user' },
    },
    { surfaceOp: 'append' },
  )
  const windowsAfter = await waitFor(() => (service.windows().length > windowsBefore.length ? service.windows() : null))
  assert.ok(Array.isArray(windowsAfter) && windowsAfter.length > windowsBefore.length, 'native session/event subscription must record appended user/message events')
  assertWindowLog(assert, windowsAfter, session.id, 'runtime session subscription')

  return { reports: historyAfter.length, observedWindows: windowsAfter.length }
}

/** 真实 Agent 回合：模型调用评价工具，报告与纠正提示进入下一次请求；服务历史随输入变化。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', 'this independent check is bound to the evaluationFeedback role')
  assert.ok(entryId, 'entryId required')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real runTask driver')
  const service = requireService(ctx, assert)

  // 工具名在 before(agent) 中从真实工具定义中发现；本数组是确定的模型响应序列。
  const responses = [
    { tool: '__pending_evaluation_tool__', arguments: {} },
    { tool: '__pending_evaluation_tool__', arguments: {} },
    '已按评价报告中的纠正提示处理本次观测窗口。',
  ]
  let toolName = null
  let sessionId = null
  let historyBaseline = 0
  let windowsBaseline = 0

  const result = await runTask({
    prompt: '请对刚收到的 5–10 秒 XR 观测窗口做协议对齐评价：先按参考协议检查步骤匹配与偏差，再报告评分和纠正提示。',
    responses,
    before: async (agent) => {
      assert.ok(agent && agent.id && typeof agent.send === 'function', 'runTask must provide a real Agent')
      sessionId = agent.id
      historyBaseline = service.history().length
      windowsBaseline = service.windows().length

      const definitions = ctx.tools.definitions(agent)
      const tool = pickEvaluationTool(definitions, assert)
      toolName = tool.name
      responses[0].tool = toolName
      responses[0].arguments = {
        protocol: PROTOCOL,
        segments: SEGMENTS,
        windowStartSec: 0,
        windowEndSec: 200,
      }
      responses[1].tool = toolName
      responses[1].arguments = {
        protocol: PROTOCOL,
        segments: CLEAN_SEGMENTS,
        windowStartSec: 200,
        windowEndSec: 240,
      }
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 3, 'two tool calls plus a final answer require at least three real model requests')
      assert.ok(Array.isArray(events) && events.length > 0, 'real Agent turn must expose session events')

      // 服务实际执行了两次：同一会话内先高偏差后干净窗口，输入变化产生不同报告。
      const sessionReports = service.history().filter((report) => report && String(report.sessionId) === String(agent.id))
      assert.ok(sessionReports.length >= 2, 'the model-invoked tool must submit real evaluations for this session')
      const high = sessionReports.find((report) => report.severity === 'high')
      const clean = sessionReports.find((report) => report.severity === 'none' && report.scores && report.scores.reward === 1)
      assert.ok(high, 'the dirty observation window must produce a high-severity report')
      assert.ok(clean, 'the clean observation window must produce a clean full-score report')
      assert.ok(high.deviations.some((deviation) => deviation.type === 'sterile-breach'))
      assert.ok(high.deviations.some((deviation) => deviation.type === 'timing-deviation'))
      const latest = service.latest()
      assert.ok(latest && String(latest.sessionId) === String(agent.id), 'latest() must expose the tool evaluation of this real session')
      assert.equal(latest.severity, 'none')

      // 工具真实执行：调用与结果事件，且结果不是基础设施错误。
      const callNames = events
        .filter((event) => event.type === 'tool/call')
        .map((event) => event.data && (event.data.name || (event.data.tool && event.data.tool.name)))
        .filter(Boolean)
      assert.ok(callNames.includes(toolName), `real turn must call ${toolName}; saw ${callNames.join(',')}`)
      const toolResults = events.filter((event) => event.type === 'tool/result')
      assert.ok(toolResults.length >= 2, 'both evaluation calls must produce real tool results')
      assert.ok(
        !toolResults.some((event) => event.data && (event.data.isError === true || event.data.error)),
        'evaluation tool must return a report instead of a tool error',
      )

      // 机制改变上下文/反馈：第一次工具结果（含偏差与纠正提示）进入下一次真实模型请求。
      const secondRequestText = contentText(requests[1].messages)
      assert.ok(secondRequestText.includes('sterile-breach'), 'model-visible tool result must carry the sterile-breach deviation')
      assert.ok(secondRequestText.includes('timing-deviation'), 'model-visible tool result must carry the timing deviation')
      assert.ok(/Re-glove|glove|sterile/i.test(secondRequestText), 'model-visible tool result must carry the sterile correction hint')
      assert.ok(/time|incubat/i.test(secondRequestText), 'model-visible tool result must carry the timing correction hint')
      assert.ok(requests[1].messages.length > requests[0].messages.length, 'tool feedback must add model-visible messages')

      // 最终回答是本回合声明的确定性文本，证明真实回合完成而不是只记录意图。
      const finalText = events
        .filter((event) => event.type === 'assistant/message')
        .map((event) => eventMessageText(event))
        .join('\n')
      assert.ok(finalText.includes('已按评价报告中的纠正提示'), 'the real Agent turn must finish with the declared response')

      // 订阅仍在真实回合中生效：窗口日志包含本会话。
      const windows = service.windows()
      assert.ok(windows.length > windowsBaseline, 'native session events during the real turn must be observed')
      assertWindowLog(assert, windows, agent.id, 'integration session subscription')
    },
  })

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 3, 'runTask must return the real model requests')
  assert.ok(result.requests[0].messages.some((message) => message.role === 'user'), 'first request must carry the real user prompt')
  return { toolName, reports: service.history().length, observedWindows: service.windows().length }
}