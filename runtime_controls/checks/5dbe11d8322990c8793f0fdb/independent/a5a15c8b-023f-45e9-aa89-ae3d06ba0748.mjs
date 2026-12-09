// LOCKED: false
// 独立验收检查：ProtAgents 计划结构审查 + 工具错误修复反馈机制（role: evaluationFeedback）。
// 只通过真实宿主 ctx 提供的服务与真实 Agent 回合验证行为；不导入插件源码、不硬编码旧版本 ID/哈希。
const SERVICE_NAMES = ['protagentsReviewLoop', 'protAgentsReviewLoop', 'protagents-review-loop', 'protAgentsReview', 'reviewLoop']

// 真实 ProtAgents 工具集的一个最小子集：install 配置为空，因此注册表必须由调用方在运行期提供。
const TOOL_SCHEMA = {
  design_protein_from_length: { required: ['length', 'name'] },
  analyze_protein_structure: { required: ['pdb_file'] },
  calc_protein_ANM: { required: ['pdb_file', 'n_modes'] },
  save_to_csv_file: { required: ['data', 'filename'] },
}

const uid = () => globalThis.crypto.randomUUID()

function reviewService(ctx) {
  for (const name of SERVICE_NAMES) {
    let value
    try { value = ctx.reflect.get(name) } catch { value = undefined }
    if (value && typeof value === 'object') return value
  }
  return undefined
}

async function newSessionId(ctx) {
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  const id = session?.id ?? session?.sessionId
  if (typeof id !== 'string' || id.length === 0) throw new Error('ctx.sessions.create() 未返回带 id 的真实会话: ' + JSON.stringify(Object.keys(session ?? {})))
  return id
}

const issuesOf = (report) => (report && Array.isArray(report.issues) ? report.issues : [])
const hasCode = (report, code) => issuesOf(report).some((issue) => issue && issue.code === code)
const missingOf = (report) => issuesOf(report).find((issue) => issue && issue.code === 'missing-parameter')

// 运行期注册表注入：接受 reviewPlan(sessionId, plan, schema) / plan.schema / set*(schema) / configure({schema})。
async function adoptSchemaRoute(ctx, svc) {
  const probePlan = { steps: [{ fn: 'calc_protein_ANM', args: { pdb_file: 'a.pdb' } }] }
  const routes = [
    { label: 'reviewPlan(sessionId, plan, schema)', call: (sid, plan) => svc.reviewPlan(sid, plan, TOOL_SCHEMA) },
    { label: 'reviewPlan(sessionId, {steps, schema})', call: (sid, plan) => svc.reviewPlan(sid, { ...plan, schema: TOOL_SCHEMA }) },
  ]
  for (const setter of ['setSchema', 'registerSchema', 'setToolSchema', 'registerToolSchema']) {
    if (typeof svc[setter] === 'function') routes.push({ label: setter + '(schema)', call: (sid, plan) => { svc[setter](TOOL_SCHEMA); return svc.reviewPlan(sid, plan) } })
  }
  if (typeof svc.configure === 'function') {
    routes.push({ label: 'configure({schema})', call: (sid, plan) => { svc.configure({ schema: TOOL_SCHEMA }); return svc.reviewPlan(sid, plan) } })
  }
  for (const route of routes) {
    let report
    try { report = await route.call(await newSessionId(ctx), probePlan) } catch { report = undefined }
    const missing = missingOf(report)
    if (missing && Array.isArray(missing.missing) && missing.missing.includes('n_modes')) return route
  }
  return undefined
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', '此 entry 的角色必须是 evaluationFeedback，实际: ' + role)
  assert.ok(entryId, '检查需要真实 entryId')

  const svc = reviewService(ctx)
  assert.ok(svc, '插件必须通过 ctx.provide 暴露可读的评价服务；已尝试服务名: ' + SERVICE_NAMES.join(', '))
  for (const method of ['reviewPlan', 'reportToolError', 'reportRetry', 'summary']) {
    assert.equal(typeof svc[method], 'function', '评价服务缺少方法 ' + method + '；实际方法: ' + JSON.stringify(Object.keys(svc)))
  }

  // 1) 计划审查必须真的使用真实工具注册表（否则每个步骤都会被误判为 unknown-function）。
  const route = await adoptSchemaRoute(ctx, svc)
  assert.ok(
    route,
    '计划审查必须能在运行期拿到真实工具注册表（install 配置为空，插件无法在 apply 期知道 schema）。'
      + '可接受的接入方式：reviewPlan(sessionId, plan, schema) | plan.schema | setSchema/registerSchema/setToolSchema(schema) | configure({schema})。'
      + '当前服务键: ' + JSON.stringify(Object.keys(svc)),
  )

  const completePlan = {
    steps: [
      { fn: 'analyze_protein_structure', args: { pdb_file: '1abc.pdb' } },
      { fn: 'calc_protein_ANM', args: { pdb_file: '1abc.pdb', n_modes: 20 } },
    ],
  }
  const approved = await route.call(await newSessionId(ctx), completePlan)
  assert.equal(approved?.verdict, 'approved', '完整合法计划必须判为 approved: ' + JSON.stringify(approved))
  assert.equal(approved?.issueCount, 0, '完整合法计划不得有 issue: ' + JSON.stringify(approved))
  assert.equal(approved?.stepCount, 2, '审查结果必须报告真实步骤数: ' + JSON.stringify(approved))

  const approvedAgain = await route.call(await newSessionId(ctx), completePlan)
  assert.equal(approvedAgain?.verdict, approved?.verdict, '同一计划的确定性判定不得随会话变化')
  assert.equal(approvedAgain?.issueCount, approved?.issueCount, '同一计划的 issueCount 必须确定')

  const missingReport = await route.call(await newSessionId(ctx), { steps: [{ fn: 'calc_protein_ANM', args: { pdb_file: 'a.pdb' } }] })
  assert.equal(missingReport?.verdict, 'needs-revision', '缺少必填参数的计划必须判为 needs-revision: ' + JSON.stringify(missingReport))
  const missingIssue = missingOf(missingReport)
  assert.ok(missingIssue, '缺少必填参数必须产出 missing-parameter issue: ' + JSON.stringify(missingReport))
  assert.equal(missingIssue.index, 0, 'issue 必须指向出错步骤下标: ' + JSON.stringify(missingIssue))
  assert.equal(missingIssue.function, 'calc_protein_ANM', 'issue 必须点名出错函数: ' + JSON.stringify(missingIssue))
  assert.deepEqual(missingIssue.missing, ['n_modes'], 'issue 必须给出缺失的必填参数名: ' + JSON.stringify(missingIssue))

  const unknownReport = await route.call(await newSessionId(ctx), { steps: [{ fn: 'fold_protein', args: {} }] })
  const unknownIssue = issuesOf(unknownReport).find((issue) => issue && issue.code === 'unknown-function')
  assert.ok(unknownIssue, '注册表外的函数必须产出 unknown-function issue: ' + JSON.stringify(unknownReport))
  assert.equal(unknownIssue.function, 'fold_protein', 'unknown-function issue 必须点名未知函数: ' + JSON.stringify(unknownIssue))

  const duplicateReport = await route.call(await newSessionId(ctx), {
    steps: [
      { fn: 'analyze_protein_structure', args: { pdb_file: '1abc.pdb' } },
      { fn: 'analyze_protein_structure', args: { pdb_file: '1abc.pdb' } },
    ],
  })
  const duplicateIssue = issuesOf(duplicateReport).find((issue) => issue && issue.code === 'duplicate-step')
  assert.ok(duplicateIssue, '重复步骤必须产出 duplicate-step issue: ' + JSON.stringify(duplicateReport))
  assert.equal(duplicateIssue.index, 1, 'duplicate-step issue 必须指向重复出现的步骤: ' + JSON.stringify(duplicateIssue))
  assert.equal(duplicateReport?.verdict, 'needs-revision', '重复步骤计划必须判为 needs-revision')

  const malformedSession = await newSessionId(ctx)
  assert.throws(() => route.call(malformedSession, { steps: 'not-an-array' }), TypeError, '非法计划必须抛出 TypeError')

  // 2) 错误分类 + 结构化修复指令必须点名出错调用与修复类别。
  const errorSession = await newSessionId(ctx)
  const jsonDirective = await svc.reportToolError(errorSession, { fn: 'save_to_csv_file', error: "Expecting ',' delimiter: line 1 column 141 (char 140)" })
  assert.equal(jsonDirective?.function, 'save_to_csv_file', '修复指令必须点名出错调用: ' + JSON.stringify(jsonDirective))
  assert.equal(jsonDirective?.errorClass, 'json-syntax', 'JSON 语法错误必须归类为 json-syntax: ' + JSON.stringify(jsonDirective))
  assert.equal(jsonDirective?.retryable, true, 'JSON 语法错误可重试: ' + JSON.stringify(jsonDirective))
  assert.ok([jsonDirective?.hint, jsonDirective?.directive, jsonDirective?.message].some((v) => typeof v === 'string' && v.length > 0), '修复指令必须给出具体修复提示: ' + JSON.stringify(jsonDirective))

  const missingDirective = await svc.reportToolError(await newSessionId(ctx), { fn: 'save_to_csv_file', error: 'missing required parameter filename' })
  assert.equal(missingDirective?.errorClass, 'missing-parameter', '缺参错误必须归类为 missing-parameter: ' + JSON.stringify(missingDirective))

  const unknownDirective = await svc.reportToolError(await newSessionId(ctx), { fn: 'fold_protein', error: 'unknown function fold_protein' })
  assert.equal(unknownDirective?.errorClass, 'unknown-function', '未知函数错误必须归类为 unknown-function: ' + JSON.stringify(unknownDirective))
  assert.equal(unknownDirective?.retryable, false, '未知函数重试无意义，retryable 必须为 false: ' + JSON.stringify(unknownDirective))

  const otherDirective = await svc.reportToolError(await newSessionId(ctx), { fn: 'calc_protein_ANM', error: 'segfault' })
  assert.equal(otherDirective?.errorClass, 'other', '无法归类的错误必须落到 other: ' + JSON.stringify(otherDirective))

  const malformedErrorSession = await newSessionId(ctx)
  assert.throws(() => svc.reportToolError(malformedErrorSession, { error: 'x' }), TypeError, '缺少 fn 的错误上报必须抛出 TypeError')

  // 3) 会话账本：真实错误计数、重试修复、未解决判定、会话隔离。
  const freshSession = await newSessionId(ctx)
  const fresh = svc.summary(freshSession)
  assert.equal(fresh?.toolErrors, 0, '新会话不得有历史工具错误: ' + JSON.stringify(fresh))
  assert.equal(fresh?.unresolvedErrors, 0, '新会话不得有未解决错误: ' + JSON.stringify(fresh))
  assert.notEqual(fresh?.verdict, 'unresolved', '没有证据时不得报 unresolved: ' + JSON.stringify(fresh))

  const ledger = await newSessionId(ctx)
  svc.reportToolError(ledger, { fn: 'save_to_csv_file', error: "Expecting ',' delimiter: line 1 column 141 (char 140)" })
  svc.reportToolError(ledger, { fn: 'save_to_csv_file', error: 'missing required parameter filename' })
  const twoErrors = svc.summary(ledger)
  assert.equal(twoErrors?.toolErrors, 2, '真实错误必须逐个计数: ' + JSON.stringify(twoErrors))
  assert.equal(twoErrors?.unresolvedErrors, 2, '未重试的错误必须全部记为未解决: ' + JSON.stringify(twoErrors))
  assert.equal(twoErrors?.verdict, 'unresolved', '存在未解决错误时判定必须是 unresolved: ' + JSON.stringify(twoErrors))

  svc.reportRetry(ledger, { fn: 'save_to_csv_file', ok: true })
  const once = svc.summary(ledger)
  assert.equal(once?.unresolvedErrors, 1, '一次成功重试只能解决一个未解决错误: ' + JSON.stringify(once))
  assert.equal(once?.successfulRetries, 1, '成功重试必须计数: ' + JSON.stringify(once))
  assert.equal(once?.verdict, 'unresolved', '仍有未解决错误时判定必须保持 unresolved: ' + JSON.stringify(once))

  svc.reportRetry(ledger, { fn: 'save_to_csv_file', ok: true })
  const repaired = svc.summary(ledger)
  assert.equal(repaired?.unresolvedErrors, 0, '全部错误重试成功后不得残留未解决错误: ' + JSON.stringify(repaired))
  assert.equal(repaired?.successfulRetries, 2, '成功重试必须累计计数: ' + JSON.stringify(repaired))
  assert.equal(repaired?.verdict, 'repaired', '错误全部修复后判定必须是 repaired: ' + JSON.stringify(repaired))

  const failedRetrySession = await newSessionId(ctx)
  svc.reportToolError(failedRetrySession, { fn: 'analyze_protein_structure', error: 'missing required parameter pdb_file' })
  svc.reportRetry(failedRetrySession, { fn: 'analyze_protein_structure', ok: false })
  const failedRetry = svc.summary(failedRetrySession)
  assert.equal(failedRetry?.successfulRetries, 0, '失败的重试不得记为成功重试: ' + JSON.stringify(failedRetry))
  assert.equal(failedRetry?.unresolvedErrors, 1, '失败的重试不得解决错误: ' + JSON.stringify(failedRetry))
  assert.equal(failedRetry?.verdict, 'unresolved', '失败重试后必须保持 unresolved: ' + JSON.stringify(failedRetry))

  const isolated = svc.summary(await newSessionId(ctx))
  assert.equal(isolated?.toolErrors, 0, '一个会话的错误不得泄漏到另一个会话: ' + JSON.stringify(isolated))

  // 4) 计划反馈与错误反馈在同一会话账本中可同时读回。
  const planSession = await newSessionId(ctx)
  await route.call(planSession, { steps: [{ fn: 'calc_protein_ANM', args: { pdb_file: 'a.pdb' } }] })
  const planSummary = svc.summary(planSession)
  assert.equal(planSummary?.planReviews, 1, '账本必须记录计划审查次数: ' + JSON.stringify(planSummary))
  assert.equal(planSummary?.planIssues, 1, '账本必须累计计划 issue 数: ' + JSON.stringify(planSummary))
  assert.equal(planSummary?.verdict, 'needs-revision', '仅计划有问题时判定必须是 needs-revision: ' + JSON.stringify(planSummary))
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', '此 entry 的角色必须是 evaluationFeedback，实际: ' + role)
  const svc = reviewService(ctx)
  assert.ok(svc && typeof svc.summary === 'function', '真实 profile 中必须能解析到评价服务；已尝试: ' + SERVICE_NAMES.join(', '))

  const missingFile = 'dsh-missing-' + uid() + '.txt'
  const okPath = 'profiles/probe/package.json'

  const result = await runTask({
    prompt: '第一次读取文件 ' + missingFile + ' 失败后，重试读取 ' + okPath + '，然后报告重试结果。',
    responses: [
      { tool: 'read', arguments: { file_path: missingFile } },
      { tool: 'read', arguments: { file_path: okPath } },
      '重试完成。',
    ],
    before: async (agent) => {
      const schemas = await ctx.tools.schemas(agent)
      assert.ok(Array.isArray(schemas) && schemas.length > 0, '真实 Agent 作用域必须暴露可用工具，实际: ' + JSON.stringify(schemas).slice(0, 400))
      const read = schemas.find((definition) => definition && definition.name === 'read')
      assert.ok(read, '真实 DSH base profile 必须暴露 read 工具；实际工具: ' + schemas.map((definition) => definition?.name).join(','))
      const parameters = JSON.stringify(read.parameters ?? read.inputSchema ?? {})
      assert.ok(parameters.includes('file_path'), 'read 工具契约必须声明 file_path 参数: ' + parameters.slice(0, 400))
    },
    after: (agent, { requests, events }) => {
      const calls = events.filter((event) => event && event.type === 'tool/call')
      const results = events.filter((event) => event && event.type === 'tool/result')
      assert.equal(calls.length, 2, '真实回合必须产生 2 次工具调用，实际: ' + JSON.stringify(calls.map((event) => event.data?.name)))
      assert.deepEqual(calls.map((event) => event.data?.name), ['read', 'read'], '两次调用都必须是真实 read 工具')
      assert.equal(results.length, 2, '2 次工具调用必须各有一条真实 tool/result')

      const failed = results[0]?.data
      const succeeded = results[1]?.data
      const failedFlag = failed?.message?.isError === true || failed?.error !== undefined
      const succeededFlag = succeeded?.message?.isError === true || succeeded?.error !== undefined
      assert.equal(failedFlag, true, '读取不存在的文件必须是真实工具错误: ' + JSON.stringify(failed).slice(0, 500))
      assert.equal(succeededFlag, false, '重试读取真实文件必须成功: ' + JSON.stringify(succeeded).slice(0, 500))
      const callId = calls[0]?.data?.callId
      const toolCallId = failed?.message?.toolCallId
      assert.ok(callId && toolCallId, '事件必须提供 callId/toolCallId 以供错误关联: ' + JSON.stringify(calls[0]?.data).slice(0, 200) + ' | ' + JSON.stringify(failed).slice(0, 200))
      assert.equal(toolCallId, callId, 'tool/result 必须通过 toolCallId 关联到真实调用')

      const summary = svc.summary(agent.id)
      assert.ok(summary?.toolErrors >= 1, '观察者必须把真实 tool/result 错误记入该会话账本: ' + JSON.stringify(summary))
      assert.ok(summary?.successfulRetries >= 1, '同一函数的真实成功重试必须记为成功重试: ' + JSON.stringify(summary))
      assert.equal(summary?.unresolvedErrors, 0, '成功重试后不得留下未解决错误: ' + JSON.stringify(summary))
      assert.equal(summary?.verdict, 'repaired', '真实修复后的判定必须是 repaired: ' + JSON.stringify(summary))

      assert.equal(requests.length, 3, '三次确定性响应必须对应三次真实模型请求，实际: ' + requests.length)
      const textOf = (request) => (request?.messages ?? [])
        .flatMap((message) => (typeof message?.content === 'string' ? [message.content] : (message?.content ?? []).filter((block) => block?.type === 'text').map((block) => block.text)))
        .join('\n')
      assert.ok(textOf(requests[0]).includes(missingFile), '真实用户输入必须进入模型可见上下文: ' + textOf(requests[0]).slice(0, 400))
    },
  })

  assert.ok(result && Array.isArray(result.events) && result.events.length > 0, '集成任务必须返回真实会话事件')
}