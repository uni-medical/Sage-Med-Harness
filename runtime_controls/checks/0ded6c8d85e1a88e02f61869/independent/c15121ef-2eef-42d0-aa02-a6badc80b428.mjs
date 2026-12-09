// LOCKED: false
/**
 * 独立验收：Kosmos 陈述级质量评估流程（role: evaluationFeedback）。
 *
 * 论文依据（arXiv:2511.02824v2, §2.1 / §4.1.1 / Supplementary Information 3）：
 * 专家评估者把报告中的陈述按来源分为 data_analysis / literature / interpretation 三类，
 * 每类使用不同 rubric（复现代码 / 核对一次文献 / 仅依据报告上下文推理），
 * 结论只能是 SUPPORTED / REFUTED / UNSURE，并按类型分别报告准确率（85.5% / 82.1% / 57.9%）。
 * 论文同时明确指出不存在可靠的自动方法判断陈述是否准确/新颖/重要，因此本 Entry 只实现
 * “候选陈述登记 + 评估结论汇总 + 分类指标/报告”这一可核验部分，判定必须来自人类或外部流程。
 *
 * 因此真实行为验收覆盖：
 *   runtimeCheck（已安装 Profile 中的真实服务）：
 *     1) 通过 ctx.reflect.get('kosmosStatementReview') 读取真实服务；
 *     2) 三类陈述各自分派不同 rubric 文本；
 *     3) 非法陈述/非法结论/未知陈述被拒绝且不改变状态；
 *     4) 仅登记不判定 —— 不自动生成任何 verdict；
 *     5) 按类型准确率/覆盖率算术（UNSURE 单列、分母口径明确）由本文件独立验算；
 *     6) 结构化报告渲染与汇总一致。
 *   integrationCheck（另一个全新真实 Profile，真实 Agent 回合 + 确定性模型响应）：
 *     1) Agent 输出中的候选陈述经真实 session 事件流登记为待评估项（事件观察机制）；
 *     2) 非法类型的候选陈述被丢弃，登记数量精确计数；
 *     3) 真实服务提交结论后，按类型指标与报告随之变化（评估反馈）；
 *     4) 重复输出同一陈述不产生重复登记，也不清空已提交的评审结论。
 */
const SERVICE_KEY = 'kosmosStatementReview'
const STATEMENT_TYPES = ['data_analysis', 'literature', 'interpretation']

/** 只读取所选请求 messages[].content 中的文本块，不递归收集整个对象的字符串。 */
function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** 真实事件：user/message 的 data 就是 UserMessage；assistant/message 的正文在 data.message.content。 */
function eventText(event) {
  if (!event || typeof event !== 'object') return ''
  if (event.type === 'assistant/message') return messageText(event.data && event.data.message && event.data.message.content)
  if (event.type === 'user/message') return messageText(event.data && event.data.content)
  return ''
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map((message) => messageText(message && message.content)).join('\n')
}

function near(assert, actual, expected, message) {
  assert.equal(typeof actual, 'number', message + ' (必须为数字，实际为 ' + String(actual) + ')')
  assert.ok(Math.abs(actual - expected) < 1e-9, message + ' (期望 ' + expected + '，实际 ' + actual + ')')
}

function hasNumber(text, value) {
  return new RegExp('(^|[^0-9.])' + String(value) + '([^0-9.]|$)').test(text)
}

function reviewService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_KEY)
  assert.ok(
    service && typeof service === 'object',
    '已安装 Profile 必须通过 ctx.provide("' + SERVICE_KEY + '", service) 暴露真实评估服务'
  )
  for (const method of ['addStatement', 'submitEvaluation', 'listStatements', 'rubricFor', 'summary', 'report']) {
    assert.equal(typeof service[method], 'function', 'kosmosStatementReview 服务必须暴露 ' + method + '()')
  }
  return service
}

function isAccepted(call) {
  try {
    const result = call()
    return !!result && result.ok !== false
  } catch {
    return false
  }
}

function perTypeTable(summary) {
  if (!summary || typeof summary !== 'object') return undefined
  const table = summary.perType ?? summary.byType
  if (!table) return undefined
  if (Array.isArray(table)) return { get: (type) => table.find((item) => item && item.type === type) }
  return { get: (type) => table[type] }
}

function typeBucket(assert, summary, type) {
  const table = perTypeTable(summary)
  assert.ok(table, 'summary() 必须按陈述类型汇总（perType/byType）')
  const bucket = table.get(type)
  assert.ok(bucket && typeof bucket === 'object', 'summary() 缺少陈述类型 ' + type + ' 的汇总')
  return bucket
}

export async function runtimeCheck(ctx, assert, { entryId } = {}) {
  const service = reviewService(ctx, assert)

  // 全新 Profile 的评估存储必须为空；后续计数都以真实服务返回的结果为准。
  const baseline = service.summary()
  assert.ok(baseline && typeof baseline === 'object', 'summary() 必须返回汇总对象')
  assert.equal(baseline.overall ? baseline.overall.total : baseline.total, 0, '全新 Profile 的评估存储必须为空')

  // 1) 按类型分派 rubric：三类文本互不相同，且各自指向论文规定的工作方式。
  const rubrics = {}
  for (const type of STATEMENT_TYPES) {
    const rubric = service.rubricFor(type)
    assert.ok(rubric && typeof rubric === 'object', 'rubricFor(' + type + ') 必须返回 rubric')
    assert.equal(typeof rubric.instructions, 'string', 'rubricFor(' + type + ').instructions 必须为文本')
    assert.ok(rubric.instructions.trim().length >= 40, 'rubricFor(' + type + ') 必须给出可执行的评估指引')
    rubrics[type] = rubric.instructions.trim()
  }
  assert.equal(new Set(Object.values(rubrics)).size, STATEMENT_TYPES.length, '三类陈述必须分派互不相同的 rubric 文本')
  assert.ok(/code|analysis|replicat/i.test(rubrics.data_analysis), 'data_analysis rubric 必须要求独立复现分析')
  assert.ok(/literature|paper|source/i.test(rubrics.literature), 'literature rubric 必须要求核对一次文献')
  assert.ok(/context|infer|report/i.test(rubrics.interpretation), 'interpretation rubric 必须限定在报告上下文内推理')
  const unknownRubric = service.rubricFor('opinion')
  assert.ok(
    !unknownRubric || typeof unknownRubric.instructions !== 'string' || unknownRubric.instructions.trim() === '',
    '未声明的陈述类型不能分派到评估 rubric'
  )

  // 2) 反例：非法陈述不得进入待评估集合。
  assert.ok(
    !isAccepted(() => service.addStatement({ id: 'rt-bad-type', text: 'claim', type: 'opinion' })),
    '未知陈述类型必须被拒绝'
  )
  assert.ok(
    !isAccepted(() => service.addStatement({ id: '', text: 'claim', type: 'literature' })),
    '缺少 id 的陈述必须被拒绝'
  )
  assert.ok(
    !isAccepted(() => service.addStatement({ id: 'rt-empty', text: '   ', type: 'literature' })),
    '正文为空的陈述必须被拒绝'
  )
  assert.equal(service.listStatements().length, 0, '被拒绝的陈述不得改变待评估集合')

  // 3) 登记待评估项（真实服务调用）。
  const statements = [
    { id: 'rt-d1', text: 'Hypothermia increases IMP relative to normothermia.', type: 'data_analysis' },
    { id: 'rt-d2', text: 'Pyrimidine salvage products increase under hypothermia.', type: 'data_analysis' },
    { id: 'rt-d3', text: 'Nucleotide pools are preserved by salvage flux.', type: 'data_analysis' },
    { id: 'rt-l1', text: 'Nucleotide salvage is an energy-efficient strategy during hypoxia.', type: 'literature' },
    { id: 'rt-l2', text: 'Carnosine chelates transition metals at the bilayer.', type: 'literature' },
    { id: 'rt-i1', text: 'The salvage shift reflects temperature, not chemogenetic activation.', type: 'interpretation' },
  ]
  for (const statement of statements) {
    assert.ok(isAccepted(() => service.addStatement(statement)), '合法陈述必须被登记: ' + statement.id)
  }
  assert.equal(service.listStatements().length, statements.length, '真实服务必须记录全部合法陈述')
  assert.ok(!isAccepted(() => service.addStatement(statements[0])), '重复 id 的陈述必须被拒绝')

  // 4) 只登记不判定：插件不得自动给出 verdict（论文声明无可靠自动判定方法）。
  const registered = service.summary()
  const registeredOverall = registered.overall ?? registered
  assert.equal(registeredOverall.total, statements.length, '登记后 total 应等于陈述数')
  assert.equal(registeredOverall.evaluated, 0, '仅登记时不得出现已评估项')
  assert.equal(
    (registeredOverall.supported || 0) + (registeredOverall.refuted || 0) + (registeredOverall.unsure || 0),
    0,
    '插件不得自动判定陈述真伪'
  )
  if (typeof service.listEvaluations === 'function') {
    assert.equal(service.listEvaluations().length, 0, '不得自动写入任何评估结论')
  }

  // 5) 提交评估结论（含 UNSURE 单列口径）。
  assert.ok(isAccepted(() => service.submitEvaluation({
    statementId: 'rt-d1',
    verdict: 'SUPPORTED',
    explanation: 'Independent re-analysis reproduced the direction of the effect.',
    evidence: 'notebook:rt-d1.ipynb',
  })), '带复现证据的 data_analysis 结论必须被接受')
  assert.ok(isAccepted(() => service.submitEvaluation({
    statementId: 'rt-d2',
    verdict: 'refuted',
    explanation: 'Independent analysis found no increase in salvage products.',
    evidence: 'notebook:rt-d2.ipynb',
  })), '结论值必须按大小写归一化为 REFUTED 并被接受')
  assert.ok(isAccepted(() => service.submitEvaluation({
    statementId: 'rt-d3',
    verdict: 'UNSURE',
    explanation: 'The dataset has no flux measurements, so the claim cannot be decided.',
  })), 'UNSURE 必须可在不附复现证据时提交（证据为可选字段，UNSURE 表示无法完成评估）')
  assert.ok(isAccepted(() => service.submitEvaluation({
    statementId: 'rt-l1',
    verdict: 'SUPPORTED',
    explanation: 'Primary literature supports salvage as an energy-efficient strategy in hypoxia.',
    evidence: 'doi:10.1152/ajpcell.00001',
  })), '带文献引用的 literature 结论必须被接受')

  // 反例：非法结论不得改变汇总。
  assert.ok(
    !isAccepted(() => service.submitEvaluation({ statementId: 'rt-l2', verdict: 'MAYBE', explanation: 'x' })),
    '未声明的 verdict 必须被拒绝'
  )
  assert.ok(
    !isAccepted(() => service.submitEvaluation({ statementId: 'rt-l2', verdict: 'SUPPORTED', explanation: '   ' })),
    '缺少解释的结论必须被拒绝'
  )
  assert.ok(
    !isAccepted(() => service.submitEvaluation({ statementId: 'rt-missing', verdict: 'SUPPORTED', explanation: 'x', evidence: 'y' })),
    '未知陈述的结论必须被拒绝'
  )

  // 6) 独立验算指标：data_analysis 3 项(1 SUPPORTED/1 REFUTED/1 UNSURE)、
  //    literature 2 项(1 SUPPORTED/0 REFUTED/0 UNSURE)、interpretation 1 项(未评估)。
  const summary = service.summary()
  const overall = summary.overall ?? summary
  const da = typeBucket(assert, summary, 'data_analysis')
  assert.equal(da.total, 3, 'data_analysis total')
  assert.equal(da.evaluated, 3, 'data_analysis evaluated（UNSURE 也是已评估）')
  assert.equal(da.supported, 1, 'data_analysis supported')
  assert.equal(da.refuted, 1, 'data_analysis refuted')
  assert.equal(da.unsure, 1, 'data_analysis unsure 必须单列')
  near(assert, da.accuracy, 1 / 2, 'data_analysis accuracy 必须以 supported/(supported+refuted) 为分母，排除 UNSURE')
  near(assert, da.coverage, 3 / 3, 'data_analysis coverage 必须以 evaluated/total 计算')

  const lit = typeBucket(assert, summary, 'literature')
  assert.equal(lit.total, 2, 'literature total')
  assert.equal(lit.evaluated, 1, 'literature evaluated（被拒绝的结论不计入）')
  assert.equal(lit.supported, 1, 'literature supported')
  assert.equal(lit.refuted, 0, 'literature refuted')
  assert.equal(lit.unsure, 0, 'literature unsure')
  near(assert, lit.accuracy, 1, 'literature accuracy')
  near(assert, lit.coverage, 1 / 2, 'literature coverage')

  const interp = typeBucket(assert, summary, 'interpretation')
  assert.equal(interp.total, 1, 'interpretation total')
  assert.equal(interp.evaluated, 0, 'interpretation evaluated')
  assert.equal(interp.accuracy, null, '没有已判定项的陈述类型必须返回 null accuracy，而不是 0')
  near(assert, interp.coverage, 0, 'interpretation coverage')

  assert.equal(overall.total, 6, 'overall total')
  assert.equal(overall.evaluated, 4, 'overall evaluated')
  assert.equal(overall.supported, 2, 'overall supported')
  assert.equal(overall.refuted, 1, 'overall refuted')
  assert.equal(overall.unsure, 1, 'overall unsure 必须单列')
  near(assert, overall.accuracy, 2 / 3, 'overall accuracy 分母口径：supported/(supported+refuted)，UNSURE 单列')
  near(assert, overall.coverage, 4 / 6, 'overall coverage 分母口径：evaluated/total')

  // 7) 结构化评估报告与汇总一致。
  const report = service.report()
  assert.equal(typeof report, 'string', 'report() 必须返回文本报告')
  assert.ok(report.trim().length > 0, 'report() 不得为空')
  for (const type of STATEMENT_TYPES) {
    assert.ok(report.includes(type), '报告必须按陈述类型分列: ' + type)
  }
  assert.ok(/unsure/i.test(report), '报告必须单列 UNSURE，不能合并进准确率')
  assert.ok(hasNumber(report, da.total) && hasNumber(report, lit.total), '报告必须给出各类型陈述总数')
  assert.ok(
    /(^|[^0-9])0?\.5([^0-9]|$)|50(\.0+)?\s*%/.test(report),
    '报告必须渲染 data_analysis 准确率 1/2（0.5 或 50.0%）'
  )
  assert.ok(
    /0\.6[67]|66(\.\d+)?\s*%/.test(report),
    '报告必须渲染总体准确率 2/3（0.67 或 66.7%）'
  )

  return { ok: true, entryId }
}

/** 真实 Agent 回合：确定性模型响应驱动，不使用外部模型；每阶段含真实服务调用与行为断言。 */
export async function integrationCheck(ctx, assert, { entryId, runTask } = {}) {
  assert.equal(typeof runTask, 'function', '集成检查必须由检查器提供 runTask')

  const service = reviewService(ctx, assert)
  const baseline = service.summary()
  const startTotal = service.listStatements().length
  assert.equal(startTotal, 0, '全新集成 Profile 的评估存储必须为空')

  const daStatement = 'Hypothermia raises inosine monophosphate (IMP) and uridine monophosphate (UMP) relative to normothermia.'
  const interpStatement = 'Because both activated groups differ mainly in temperature, the salvage shift indicates a temperature-dependent metabolic program.'
  const invalidStatement = 'This salvage program is the single most important discovery in the field.'
  const prompt =
    '你正在评估一份 Kosmos 风格发现报告。请分析结果，并把每条候选陈述整理为一个 json 代码块，' +
    '形如 {"statements":[{"id":"...","text":"...","type":"data_analysis|literature|interpretation"}]}，' +
    'type 只能取这三个值。'
  const block = '```json\n' + JSON.stringify({
    statements: [
      { id: 'impl-da-1', text: daStatement, type: 'data_analysis' },
      { id: 'impl-in-1', text: interpStatement, type: 'interpretation' },
      { id: 'impl-bad-1', text: invalidStatement, type: 'opinion' },
    ],
  }) + '\n```'
  const firstResponse =
    '分析：低温组 IMP/UMP 升高，说明核苷酸补救通路被激活。\n' +
    '候选陈述如下（供陈述级质量评估登记）：\n' + block

  // 阶段 1：Agent 输出 → 候选陈述登记（真实 session 事件观察）。
  const first = await runTask({
    prompt,
    responses: [firstResponse],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id, 'runTask 必须提供真实 Agent 句柄')
      assert.equal(typeof agent.followup, 'function', '真实 Agent 必须支持 followup 输入')
    },
    after(agent, result) {
      const assistantEvents = result.events.filter((event) => event.type === 'assistant/message')
      assert.equal(assistantEvents.length, 1, '本次回合必须恰好产生 1 条 assistant/message 事件')
      const emitted = assistantEvents.map(eventText).join('\n')
      assert.ok(emitted.includes('IMP/UMP'), '真实事件中必须包含 Agent 的输出正文')
      assert.equal(result.requests.length, 1, '单条确定性文本响应必须恰好对应 1 次模型请求')
      const seenByModel = requestText(result.requests[0])
      assert.ok(seenByModel.includes('候选陈述'), '真实模型请求必须包含本次任务输入')

      // 真实服务状态：Agent 输出里的候选陈述已成为待评估项。
      const statements = service.listStatements()
      assert.equal(statements.length, startTotal + 2, 'Agent 输出中 2 条合法候选陈述必须被登记，非法类型必须被丢弃')
      const da = statements.find((item) => item.text === daStatement)
      const interp = statements.find((item) => item.text === interpStatement)
      assert.ok(da, 'data_analysis 候选陈述必须按原文登记')
      assert.equal(da.type, 'data_analysis', '登记的陈述必须保留 data_analysis 类型')
      assert.ok(interp, 'interpretation 候选陈述必须按原文登记')
      assert.equal(interp.type, 'interpretation', '登记的陈述必须保留 interpretation 类型')
      assert.ok(!statements.some((item) => item.text === invalidStatement), '未声明类型的候选陈述不得登记')

      const summary = service.summary()
      const overall = summary.overall ?? summary
      assert.equal(overall.total, 2, '登记后总体陈述数必须为 2（含非法类型时也不得增加）')
      assert.equal(overall.evaluated, 0, '登记阶段不得自动给出任何 verdict')
      assert.equal(typeBucket(assert, summary, 'data_analysis').total, 1, '按类型统计必须反映 Agent 输出的类型')
      assert.equal(typeBucket(assert, summary, 'interpretation').total, 1, '按类型统计必须反映 Agent 输出的类型')
      assert.ok(
        String(service.rubricFor(da.type).instructions).trim().length > 0,
        '真实登记项必须能取到对应 rubric'
      )
      const report = service.report()
      assert.ok(report.includes('data_analysis') && report.includes('interpretation'), '报告必须覆盖 Agent 输出涉及的陈述类型')
    },
  })

  const registered = service.listStatements()
  const daEntry = registered.find((item) => item.text === daStatement)
  const interpEntry = registered.find((item) => item.text === interpStatement)
  assert.ok(daEntry && interpEntry, '阶段 1 必须留下可读取的待评估项')

  // 阶段 2：评估结论经真实服务写入，指标与报告随之变化（评估反馈）。
  assert.ok(isAccepted(() => service.submitEvaluation({
    statementId: daEntry.id,
    verdict: 'SUPPORTED',
    explanation: 'Independent re-analysis reproduced the IMP/UMP direction.',
    evidence: 'notebook:integration-impl.ipynb',
  })), 'data_analysis 结论必须被真实服务接受')
  assert.ok(isAccepted(() => service.submitEvaluation({
    statementId: interpEntry.id,
    verdict: 'REFUTED',
    explanation: 'The report context does not exclude chemogenetic activation effects.',
  })), 'interpretation 结论可在无复现证据时提交')

  const judged = service.summary()
  const judgedDa = typeBucket(assert, judged, 'data_analysis')
  const judgedInterp = typeBucket(assert, judged, 'interpretation')
  assert.equal(judgedDa.supported, 1, 'data_analysis 结论必须计入 supported')
  near(assert, judgedDa.accuracy, 1, 'data_analysis 准确率必须随结论更新为 1')
  assert.equal(judgedInterp.refuted, 1, 'interpretation 结论必须计入 refuted')
  near(assert, judgedInterp.accuracy, 0, 'interpretation 准确率必须为 0，而非 null')
  assert.ok(
    /unsure/i.test(service.report()),
    '写入结论后报告仍必须单列 UNSURE'
  )

  // 阶段 3：重复输出同一批陈述 → 不重复登记，也不清空已提交结论。
  const repeat = await runTask({
    prompt,
    responses: [firstResponse],
    after(agent, result) {
      const assistantEvents = result.events.filter((event) => event.type === 'assistant/message')
      assert.equal(assistantEvents.length, 1, '重复回合必须恰好产生 1 条 assistant/message 事件')
      assert.equal(result.requests.length, 1, '重复回合必须恰好 1 次模型请求')
      assert.equal(service.listStatements().length, startTotal + 2, '重复输出不得产生重复登记')
      const afterRepeat = service.summary()
      assert.equal(typeBucket(assert, afterRepeat, 'data_analysis').supported, 1, '重复输出不得清空已提交的 data_analysis 结论')
      assert.equal(typeBucket(assert, afterRepeat, 'interpretation').refuted, 1, '重复输出不得清空已提交的 interpretation 结论')
      assert.equal((afterRepeat.overall ?? afterRepeat).evaluated, 2, '重复输出不得改变已评估项数量')
    },
  })

  assert.ok(first.requests.length >= 1 && repeat.requests.length >= 1, '两个阶段都必须有真实模型请求')
  assert.ok(first.events.some((event) => event.type === 'turn/start'), '阶段 1 必须是完整真实 Agent 回合')
  assert.ok(repeat.events.some((event) => event.type === 'turn/start'), '阶段 3 必须是完整真实 Agent 回合')

  return { ok: true, entryId }
}