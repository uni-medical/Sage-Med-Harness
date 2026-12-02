// LOCKED: false
/**
 * PlanningCopilot evaluationFeedback 机制的独立宿主验收。
 *
 * 论文依据：PlanAct 把 TPS 产生的 DVH 指标转成结构化输入，Evaluator 逐项对照
 * 机构约束给出 pass/fail 与改进建议，Supervisor 独立复核数值与判定一致性后才
 * 把报告交给 Planner；全部约束满足才停止迭代，否则继续。
 *
 * 本检查只使用当前 Profile 中已安装的真实服务，不导入插件源码或自测：
 * - 约束表、逐项判定、建议、terminate/continue、迭代统计通过真实服务调用验证；
 * - 真实会话事件（user/message 与 Agent 的 assistant/message）驱动指标采集；
 * - 独立复核入口接受候选报告与原始记录，能发现数值/判定被篡改，并标记 disputed、
 *   降级为未通过（不可 terminate）。
 *
 * 指标载荷契约（对修复实现的要求）：真实会话事件的模型可见文本块中出现
 * `{"metrics":[{"metric":"...","structure":"...","value":<number>,"unit":"..."}]}`
 * 这样的 JSON 对象时，服务必须采集、规范化并生成反馈报告。检查在 runtimeCheck 中
 * 用真实 user/message 事件、在 integrationCheck 中用真实 Agent 回合的
 * assistant/message 事件驱动同一契约。
 */
import { randomUUID } from 'node:crypto'

const SERVICE_NAME = 'planningcopilotEvalFeedback'
const OPERATORS = ['<=', '>=', '<', '>', '==']

function settle(ms = 40) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function offsetFor(threshold) {
  return Math.max(Math.abs(threshold) * 0.01, 1)
}

function satisfiedValue(constraint) {
  switch (constraint.operator) {
    case '<=':
    case '>=':
    case '==':
      return constraint.threshold
    case '<':
      return constraint.threshold - offsetFor(constraint.threshold)
    case '>':
      return constraint.threshold + offsetFor(constraint.threshold)
    default:
      throw new Error(`无法为未知比较符生成通过值: ${constraint.operator}`)
  }
}

function violatedValue(constraint) {
  switch (constraint.operator) {
    case '<=':
    case '<':
      return constraint.threshold + offsetFor(constraint.threshold)
    case '>=':
    case '>':
      return constraint.threshold - offsetFor(constraint.threshold)
    case '==':
      return constraint.threshold + offsetFor(constraint.threshold)
    default:
      throw new Error(`无法为未知比较符生成失败值: ${constraint.operator}`)
  }
}

/** 检查侧独立实现的比较逻辑，不复用插件代码。 */
function manualPass(constraint, value) {
  switch (constraint.operator) {
    case '<=': return value <= constraint.threshold
    case '>=': return value >= constraint.threshold
    case '<': return value < constraint.threshold
    case '>': return value > constraint.threshold
    case '==': return value === constraint.threshold
    default: throw new Error(`未知比较符: ${constraint.operator}`)
  }
}

function keyOf(constraint) {
  return `${constraint.structure == null ? '' : constraint.structure}::${constraint.metric}`
}

function recordFor(constraint, value) {
  const record = { metric: constraint.metric, value }
  if (constraint.structure != null) record.structure = constraint.structure
  if (constraint.unit != null) record.unit = constraint.unit
  return record
}

function metricsPayload(records) {
  return `本轮计划 DVH 指标：${JSON.stringify({ metrics: records })}`
}

function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 只读取所选请求 messages[].content 的文本块，不递归遍历整个请求对象。 */
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map((message) => textOfContent(message && message.content)).join('\n')
}

/** 真实事件负载：user/message 的正文在 data.content，assistant/message 在 data.message.content。 */
function eventText(event) {
  if (!event || typeof event !== 'object') return ''
  const data = event.data
  if (!data || typeof data !== 'object') return ''
  const parts = []
  if ('content' in data) parts.push(textOfContent(data.content))
  if (data.message && typeof data.message === 'object') parts.push(textOfContent(data.message.content))
  return parts.join('\n')
}

function mismatchIds(review) {
  const list = Array.isArray(review && review.mismatches)
    ? review.mismatches
    : Array.isArray(review && review.issues) ? review.issues : []
  return list
    .map((item) => (typeof item === 'string' ? item : item && (item.constraintId ?? item.id)))
    .filter((value) => typeof value === 'string')
}

function disputedIds(review) {
  return Array.isArray(review && review.disputed) ? review.disputed : []
}

function loadService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', '检查必须收到真实宿主 ctx')
  assert.equal(typeof ctx.reflect?.get, 'function', '真实宿主 ctx 必须提供 reflect.get')
  let service
  try {
    service = ctx.reflect.get(SERVICE_NAME)
  } catch (error) {
    assert.fail(`读取已安装服务 ${SERVICE_NAME} 失败：${error && error.message}`)
  }
  assert.ok(service, `插件必须向宿主注册带前缀的评价服务 ${SERVICE_NAME}（apply 或服务注册失败）`)
  for (const method of ['getConstraints', 'evaluate', 'lastReport', 'summary', 'reset']) {
    assert.equal(typeof service[method], 'function', `评价服务必须提供 ${method}()`)
  }
  return service
}

async function readConstraints(service, assert) {
  const constraints = await service.getConstraints()
  assert.ok(Array.isArray(constraints) && constraints.length > 0,
    '已安装的评价服务必须有可用的约束表（论文 Table 1 的 DVH 约束）；空表时任何计划都不会产生 pass/fail 或 terminate，声明的能力无法执行')
  for (const constraint of constraints) {
    assert.equal(typeof constraint.id, 'string', '约束项必须有 id')
    assert.equal(typeof constraint.metric, 'string', '约束项必须有 metric')
    assert.ok(OPERATORS.includes(constraint.operator), `约束 ${constraint.id} 的比较符必须是 ${OPERATORS.join('/')}`)
    assert.ok(typeof constraint.threshold === 'number' && Number.isFinite(constraint.threshold),
      `约束 ${constraint.id} 的阈值必须是有限数值`)
  }
  return constraints
}

function findReviewEntry(service) {
  return ['review', 'reviewReport', 'validateReport', 'auditReport']
    .find((name) => typeof service[name] === 'function')
}

/**
 * 真实宿主行为：只通过 ctx 中已安装服务的公开调用与真实 Session 事件验证。
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定当前 Entry ID')

  const service = loadService(ctx, assert)
  await service.reset()
  const constraints = await readConstraints(service, assert)

  // 1. 全部满足 -> terminate，逐项 pass。
  const passRecords = constraints.map((constraint) => recordFor(constraint, satisfiedValue(constraint)))
  const passReport = await service.evaluate(passRecords)
  assert.ok(passReport && typeof passReport === 'object', 'evaluate 必须返回反馈报告')
  assert.equal(passReport.decision, 'terminate', '全部约束满足时必须建议 terminate')
  assert.equal(passReport.terminate, true, 'terminate 标记必须为 true')
  assert.ok(passReport.evaluation && Array.isArray(passReport.evaluation.items),
    '反馈报告必须逐项列出约束判定')
  assert.equal(passReport.evaluation.items.length, constraints.length,
    `报告 ${passReport.evaluation.items.length} 项判定，约束表 ${constraints.length} 项，必须逐项判定`)
  assert.equal(passReport.evaluation.failed, 0, '全部满足时失败数必须为 0')
  assert.equal(passReport.evaluation.missing, 0, '全部满足时缺失数必须为 0')
  for (const constraint of constraints) {
    const item = passReport.evaluation.items.find((entry) => entry.constraintId === constraint.id)
    assert.ok(item, `报告缺少约束 ${constraint.id} 的判定`)
    assert.equal(item.status, 'pass', `约束 ${constraint.id} 在满足值下应为 pass，实际 ${item.status}`)
  }
  assert.equal(passReport.review?.consistent, true, '一致的报告必须通过复核')
  assert.deepEqual(passReport.disputed, [], '一致报告不应有 disputed 判定')

  // 2. 单约束不满足 -> continue + fail + 建议；用检查侧独立比较逻辑核对每一项。
  const target = constraints.find((constraint) =>
    typeof constraint.suggestion === 'string' && constraint.suggestion.trim() !== '')
  assert.ok(target,
    '约束表必须为未满足项携带改进建议（论文要求 plan quality report 包含 suggestions）；否则逐项判定无法生成反馈')
  const valuesById = new Map()
  for (const constraint of constraints) {
    valuesById.set(constraint.id, constraint.id === target.id
      ? violatedValue(constraint)
      : satisfiedValue(constraint))
  }
  const failRecords = constraints.map((constraint) => recordFor(constraint, valuesById.get(constraint.id)))
  const failReport = await service.evaluate(failRecords)
  assert.equal(failReport.decision, 'continue', '存在未满足约束时必须建议 continue')
  assert.equal(failReport.terminate, false, '存在未满足约束时 terminate 必须为 false')
  assert.ok(failReport.evaluation.failed >= 1, '不满足的约束必须计入失败判定数')
  assert.ok(failReport.evaluation.effectiveFailed >= failReport.evaluation.failed,
    'effectiveFailed 必须包含失败判定')
  const targetItem = failReport.evaluation.items.find((item) => item.constraintId === target.id)
  assert.ok(targetItem, `报告缺少不满足约束 ${target.id} 的判定`)
  assert.equal(targetItem.status, 'fail', `约束 ${target.id} 在越界值下应为 fail，实际 ${targetItem.status}`)
  const suggestion = failReport.suggestions.find((item) => item.constraintId === target.id)
  assert.ok(suggestion && typeof suggestion.suggestion === 'string' && suggestion.suggestion.trim() !== '',
    `未满足约束 ${target.id} 必须生成非空改进建议`)
  for (const constraint of constraints) {
    const item = failReport.evaluation.items.find((entry) => entry.constraintId === constraint.id)
    assert.ok(item, `报告缺少约束 ${constraint.id} 的判定`)
    const expected = manualPass(constraint, valuesById.get(constraint.id)) ? 'pass' : 'fail'
    assert.equal(item.status, expected,
      `独立验算约束 ${constraint.id}（${constraint.operator} ${constraint.threshold}，值 ${valuesById.get(constraint.id)}）应为 ${expected}，实际 ${item.status}`)
  }

  // 3. 缺少指标 -> missing，不得 terminate。
  const missingKey = keyOf(target)
  const keptConstraints = constraints.filter((constraint) => keyOf(constraint) !== missingKey)
  const missingRecords = keptConstraints.map((constraint) => recordFor(constraint, satisfiedValue(constraint)))
  const missingReport = await service.evaluate(missingRecords)
  assert.equal(missingReport.decision, 'continue', '缺少指标时不得给出 terminate 建议')
  assert.equal(missingReport.terminate, false, '缺少指标时 terminate 必须为 false')
  assert.ok(missingReport.evaluation.missing >= 1, '缺少指标必须计入 missing')
  const missingItem = missingReport.evaluation.items.find((item) => item.constraintId === target.id)
  assert.ok(missingItem, `缺少指标时报告仍须列出约束 ${target.id}`)
  assert.equal(missingItem.status, 'missing', `没有记录时约束 ${target.id} 应为 missing，实际 ${missingItem.status}`)

  // 4. 独立复核：数值与判定被篡改时必须 disputed 并降级为未通过。
  const reviewName = findReviewEntry(service)
  assert.ok(reviewName,
    '服务必须暴露独立复核入口（review/reviewReport/validateReport），接受候选报告与原始记录；' +
    '否则 Supervisor 二次校验只是同一函数自证，disputed 降级路径在运行时不可达')
  const cleanReview = await service[reviewName](passReport.evaluation, passRecords)
  assert.ok(cleanReview && typeof cleanReview === 'object', '复核入口必须返回复核结果')
  assert.equal(cleanReview.consistent, true, '与记录一致的候选报告应通过复核')

  const tamperedItem = passReport.evaluation.items[0]
  const numericTamper = {
    ...passReport.evaluation,
    items: passReport.evaluation.items.map((item) => item.constraintId === tamperedItem.constraintId
      ? { ...item, value: item.value + 12345 }
      : item),
  }
  const numericReview = await service[reviewName](numericTamper, passRecords)
  assert.equal(numericReview.consistent, false,
    `复核必须校验数值一致性：报告值被改为 ${tamperedItem.value + 12345}，记录值 ${tamperedItem.value}，实际判为一致`)
  assert.ok(mismatchIds(numericReview).includes(tamperedItem.constraintId),
    `数值不一致必须定位到约束 ${tamperedItem.constraintId}`)
  assert.ok(disputedIds(numericReview).includes(tamperedItem.constraintId),
    `复核不一致的约束 ${tamperedItem.constraintId} 必须标记为 disputed`)
  assert.ok(numericReview.terminate === false || numericReview.decision === 'continue',
    '复核不一致必须降级为未通过（terminate=false 或 decision=continue），不能沿用 pass 结论')

  const logicTamper = {
    ...passReport.evaluation,
    items: passReport.evaluation.items.map((item) => item.constraintId === tamperedItem.constraintId
      ? { ...item, status: 'fail' }
      : item),
  }
  const logicReview = await service[reviewName](logicTamper, passRecords)
  assert.equal(logicReview.consistent, false,
    '复核必须校验 pass/fail 判定与记录一致：把 pass 改为 fail 仍被判为一致')

  // 5. 迭代次数、事件计数、失败判定数用于效率评估。
  const stats = service.summary()
  for (const field of ['totalIterations', 'eventCount', 'failedRounds', 'totalFailedConstraints']) {
    assert.equal(typeof stats[field], 'number', `summary() 必须统计 ${field}`)
  }
  assert.ok(stats.totalIterations >= 3, `三次 evaluate 后迭代次数应 >= 3，实际 ${stats.totalIterations}`)
  assert.equal(stats.totalIterations, stats.reportCount, '迭代次数必须与报告数一致')
  assert.ok(stats.failedRounds >= 2, `continue 报告（fail/missing）应计入失败轮次，实际 ${stats.failedRounds}`)
  assert.ok(stats.totalFailedConstraints >= 2,
    `失败判定数应累计 fail 与 missing，实际 ${stats.totalFailedConstraints}`)

  // 6. 真实会话事件驱动采集：真实 user/message 事件中的结构化 DVH 指标必须生成报告。
  assert.equal(typeof ctx.sessions?.create, 'function', '真实宿主 ctx 必须提供 sessions.create')
  const beforeEvents = service.summary()
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.append === 'function', 'sessions.create 必须返回可追加事件的真实 Session')

  session.append('user/message', userMessage(metricsPayload(failRecords)), { surfaceOp: 'append' })
  await settle()
  const afterFirstEvent = service.summary()
  assert.ok(afterFirstEvent.reportCount - beforeEvents.reportCount >= 1,
    '真实 user/message 事件中的 DVH 指标必须被采集并生成报告；' +
    '当前事件订阅没有从真实 SessionEvent 负载取到指标（真实事件正文在 event.data，不存在 event.payload）')
  const firstEventReport = service.lastReport()
  assert.ok(firstEventReport, '事件采集后 lastReport() 必须可读')
  assert.equal(firstEventReport.decision, 'continue', '越界指标事件必须产生 continue 反馈')

  session.append('user/message', userMessage(metricsPayload(passRecords)), { surfaceOp: 'append' })
  await settle()
  const afterSecondEvent = service.summary()
  assert.ok(afterSecondEvent.reportCount - beforeEvents.reportCount >= 2,
    '第二条真实事件必须再次生成报告（事件计数与迭代计数同步增长）')
  const secondEventReport = service.lastReport()
  assert.equal(secondEventReport.decision, 'terminate', '全部满足的真实事件必须产生 terminate 反馈')
  assert.equal(secondEventReport.terminate, true, '事件驱动报告的 terminate 必须为 true')
  assert.ok(afterSecondEvent.eventCount - beforeEvents.eventCount >= 2,
    `服务必须观察真实会话事件：追加 2 条，eventCount 仅增加 ${afterSecondEvent.eventCount - beforeEvents.eventCount}`)
  assert.equal(afterSecondEvent.totalIterations, afterSecondEvent.reportCount,
    '事件驱动报告也必须计入迭代次数')
}

/**
 * 真实 Agent 回合：确定性模型在 assistant/message 中报告 DVH 指标，组件据此生成
 * 反馈并在第二阶段随指标变化翻转 continue -> terminate。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0)
  assert.equal(typeof runTask, 'function', '集成检查必须收到真实 runTask')

  const service = loadService(ctx, assert)
  await service.reset()
  const constraints = await readConstraints(service, assert)
  const target = constraints.find((constraint) =>
    typeof constraint.suggestion === 'string' && constraint.suggestion.trim() !== '')
  assert.ok(target, '约束表必须为未满足项携带改进建议')

  const failRecords = constraints.map((constraint) => recordFor(constraint,
    constraint.id === target.id ? violatedValue(constraint) : satisfiedValue(constraint)))
  const passRecords = constraints.map((constraint) => recordFor(constraint, satisfiedValue(constraint)))

  const promptOne = '读取本轮计划质量指标并等待评价反馈。'
  const state = {}
  await runTask({
    prompt: promptOne,
    responses: [metricsPayload(failRecords)],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent 句柄')
      state.beforeOne = service.summary()
    },
    async after(agent, { requests, events }) {
      await settle()
      assert.ok(agent && typeof agent === 'object', 'after 必须收到真实 Agent 句柄')
      assert.ok(Array.isArray(requests) && requests.length > 0, 'runTask 必须返回真实模型请求')
      assert.ok(requests.some((request) => requestText(request).includes(promptOne)),
        '真实模型请求必须包含任务提示')
      const assistantTexts = (Array.isArray(events) ? events : [])
        .filter((event) => event && event.type === 'assistant/message')
        .map(eventText)
      assert.ok(assistantTexts.some((text) => text.includes('"metrics"')),
        '真实会话事件中必须保留模型报告的 DVH 指标正文')

      const report = service.lastReport()
      assert.ok(report,
        '真实 Agent 回合 assistant/message 中的 DVH 指标必须被服务采集并生成反馈；' +
        '否则评价环节没有实际执行')
      assert.equal(report.decision, 'continue', '越界指标必须给出 continue 反馈')
      assert.equal(report.terminate, false, '越界指标时 terminate 必须为 false')
      const item = report.evaluation.items.find((entry) => entry.constraintId === target.id)
      assert.ok(item && item.status === 'fail', `约束 ${target.id} 必须判为 fail`)
      assert.ok(report.suggestions.some((entry) => entry.constraintId === target.id),
        '反馈报告必须包含针对未满足约束的改进建议')
      const afterStats = service.summary()
      assert.ok(afterStats.reportCount - state.beforeOne.reportCount >= 1,
        '真实 Agent 回合必须使评价报告数增加')
      assert.ok(afterStats.eventCount - state.beforeOne.eventCount >= 1,
        '真实 Agent 回合的事件必须被服务观察')
      state.firstReportIteration = report.iteration
    },
  })

  const promptTwo = '报告修正后的计划质量指标。'
  await runTask({
    prompt: promptTwo,
    responses: [metricsPayload(passRecords)],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent 句柄')
      state.beforeTwo = service.summary()
    },
    async after(agent, { requests, events }) {
      await settle()
      assert.ok(agent && typeof agent === 'object', 'after 必须收到真实 Agent 句柄')
      assert.ok(Array.isArray(events) && events.some((event) => event && event.type === 'assistant/message'),
        '第二个真实 Agent 回合必须产生 assistant/message 事件')
      const report = service.lastReport()
      assert.ok(report, '第二个真实 Agent 回合必须更新反馈报告')
      assert.equal(report.decision, 'terminate',
        '指标全部满足后反馈必须翻转为 terminate（机制实际影响任务的反馈结论）')
      assert.equal(report.terminate, true, '全部满足后 terminate 必须为 true')
      assert.equal(report.evaluation.failed, 0, '全部满足后失败判定数必须为 0')
      const afterStats = service.summary()
      assert.ok(afterStats.reportCount - state.beforeTwo.reportCount >= 1,
        '第二个真实 Agent 回合必须使报告数增加')
      assert.ok(afterStats.totalIterations >= (state.beforeTwo.totalIterations ?? 0) + 1,
        '跨回合迭代次数必须累计')
      if (typeof state.firstReportIteration === 'number') {
        assert.ok(report.iteration > state.firstReportIteration,
          '第二次报告的迭代编号必须大于第一次，用于效率统计')
      }
      assert.ok(Array.isArray(requests) && requests.length > 0)
    },
  })
}