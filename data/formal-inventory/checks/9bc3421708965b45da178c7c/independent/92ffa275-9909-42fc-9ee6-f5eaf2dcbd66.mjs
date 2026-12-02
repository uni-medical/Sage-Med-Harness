// LOCKED: false
/**
 * 独立 DSH 宿主行为验收：确定性产品验收与反馈管线（evaluationFeedback 扩展）。
 *
 * 论文依据（NEJM AI 10.1056/AIoa2400555）：每个研究步骤 = performer 会话产出研究产品，产品先经
 * rule-based 算法检查（代码静态检查 / 运行检查 / 输出检查），失败时得到建设性反馈并由 performer
 * 修正重试；rule-pass 后进入 LLM/人工评审，评审通过后该步骤才推进。本 Entry 声明把该控制环实现为
 * 带插件前缀的 evaluationFeedback 服务 + 真实会话事件观察 + 反馈回注 performer。
 *
 * runtimeCheck 只调用当前 ctx 中真实注册的服务和真实会话；integrationCheck 在真实 Agent 回合里
 * 验证「规则失败 → 反馈进入 performer 模型可见上下文且步骤不推进」「评审拒绝 → 反馈回注」以及
 * 「无失败提交的会话不得被注入反馈」的反例。
 */

const SERVICE_NAME = 'evalfbProductGate'
const REVIEW_MARKER = 'REVIEW_MARKER_77'
const RULE_STEP = 'data-analysis'
const REVIEW_STEP = 'data-analysis-reviewed'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function sessionIdOf(agent) {
  const id = agent && agent.session && agent.session.id !== undefined ? agent.session.id : agent && agent.id
  return id === undefined || id === null ? '' : String(id)
}

function messageText(request) {
  const out = []
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  for (const message of messages) {
    const content = message && message.content
    if (typeof content === 'string') {
      out.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
      }
    }
  }
  return out.join('\n')
}

function requestText(requests) {
  return (Array.isArray(requests) ? requests : []).map(messageText).join('\n')
}

function getGate(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get must be available')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service, 'real host must register the evaluationFeedback service "' + SERVICE_NAME + '"')
  for (const name of ['submit', 'recordReview', 'verdict', 'feedbackFor', 'pending']) {
    assert.equal(typeof service[name], 'function', 'service must expose ' + name + '()')
  }
  return service
}

function statsOf(service, assert) {
  const stats = typeof service.stats === 'function' ? service.stats() : service.snapshot()
  assert.ok(stats && typeof stats === 'object', 'service must expose deterministic stats (stats() or snapshot())')
  assert.equal(typeof stats.submitted, 'number', 'stats.submitted must be a number')
  return stats
}

function issueCodes(result) {
  const issues = result && Array.isArray(result.issues) ? result.issues : []
  return issues.map((issue) => String(issue && issue.code)).sort()
}

async function makeSession(ctx, assert) {
  const session = await ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  const id = session && session.id !== undefined ? session.id : session && session.header && session.header.id
  assert.ok(id !== undefined && id !== null && String(id).length > 0, 'real session must be created')
  return {session, id}
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'evaluationFeedback', 'role must be evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the current entry')
  const service = getGate(ctx, assert)
  const {session, id: sessionId} = await makeSession(ctx, assert)

  const reject = (label, step, product) => {
    const result = service.submit(sessionId, step, product)
    assert.equal(result.accepted, false, label + ' must be rejected by the rule layer')
    assert.ok(Array.isArray(result.issues) && result.issues.length > 0, label + ' must report actionable issues')
    for (const issue of result.issues) {
      assert.equal(typeof issue.code, 'string', label + ' issue must carry a machine-readable code')
      assert.ok(issue.code.length > 0, label + ' issue code must be nonempty')
      assert.equal(typeof issue.message, 'string', label + ' issue must carry a message')
      assert.ok(issue.message.length > 0, label + ' issue message must be nonempty')
    }
    assert.ok(typeof result.feedback === 'string' && result.feedback.length > 0, label + ' must yield constructive feedback')
    assert.ok(result.feedback.includes(result.issues[0].code), label + ' feedback must reference the failing check code')
    assert.notEqual(service.verdict(sessionId, step).phase, 'approved', label + ' must not advance the step')
    return result
  }
  const acceptRules = (label, step, product) => {
    const result = service.submit(sessionId, step, product)
    assert.equal(result.accepted, true, label + ' must pass the rule layer')
    assert.ok(Array.isArray(result.issues) && result.issues.length === 0, label + ' must not report issues')
    assert.notEqual(result.phase, 'approved', label + ' must wait for review before the step advances')
    assert.ok(service.pending(sessionId).some((p) => String(p.stepId) === String(step)), label + ' must be pending review')
    return result
  }

  // 规则层 / 输出层：代码静态检查（危险调用、必须含输出、括号配平）。
  const dangerous = reject('dangerous call', 'rule-code-dangerous', {
    kind: 'code', code: 'import os\nos.system("rm -rf /tmp/x")\nprint(1)',
  })
  const noOutput = reject('code without verifiable output', 'rule-code-no-output', {kind: 'code', code: 'total = 1 + 1'})
  const unbalanced = reject('unbalanced code', 'rule-code-unbalanced', {kind: 'code', code: 'print((1)'})
  assert.notDeepEqual(issueCodes(dangerous), issueCodes(noOutput), 'dangerous call and missing output must be distinct checks')
  assert.notDeepEqual(issueCodes(noOutput), issueCodes(unbalanced), 'missing output and unbalanced code must be distinct checks')

  // 规则层：数值产品有限性 / 空结果。
  const emptyNumeric = reject('empty numeric result', 'rule-numeric-empty', {kind: 'numeric', values: []})
  const nonFinite = reject('non-finite numeric result', 'rule-numeric-nonfinite', {kind: 'numeric', values: [1, Number.POSITIVE_INFINITY]})
  assert.notDeepEqual(issueCodes(emptyNumeric), issueCodes(nonFinite), 'empty and non-finite numeric failures must be distinct')
  acceptRules('finite numeric result', 'rule-numeric-good', {kind: 'numeric', values: [0, -1.5, 2]})

  // 输出层：表格空结果 / 列不一致。
  const emptyTable = reject('empty table result', 'rule-table-empty', {kind: 'table', rows: []})
  const raggedTable = reject('ragged table', 'rule-table-ragged', {kind: 'table', rows: [[1, 2], [3]]})
  assert.notDeepEqual(issueCodes(emptyTable), issueCodes(raggedTable), 'empty and ragged table failures must be distinct')
  acceptRules('consistent table', 'rule-table-good', {kind: 'table', rows: [[1, 2], [3, 4]]})

  // 输出层：占位符检测。
  reject('placeholder text', 'rule-text-placeholder', {kind: 'text', text: 'Results: TODO insert the measured value'})
  acceptRules('concrete text', 'rule-text-good', {kind: 'text', text: 'Results: 42% reduction.'})

  // 规则层：引用去重与格式。
  const duplicate = reject('duplicate citations', 'rule-citations-duplicate', {kind: 'citations', citations: [{id: 'a'}, {id: 'a'}]})
  const missingId = reject('citation without id', 'rule-citations-missing', {kind: 'citations', citations: [{id: 'a'}, {}]})
  assert.notDeepEqual(issueCodes(duplicate), issueCodes(missingId), 'duplicate and missing-id citation failures must be distinct')
  acceptRules('unique citations', 'rule-citations-good', {kind: 'citations', citations: [{id: 'a'}, {id: 'b'}]})

  reject('unknown product kind', 'rule-unknown-kind', {kind: 'weird'})

  // 状态机：rule-fail → 反馈重试 → 待评审 → 评审拒绝反馈 → 评审通过推进。
  const stateStep = 'state-machine'
  const failed = reject('numeric retry input', stateStep, {kind: 'numeric', values: []})
  assert.ok(failed.attempts >= 1, 'failed submit must be counted as an attempt')
  const retried = acceptRules('numeric retry input corrected', stateStep, {kind: 'numeric', values: [1, 2, 3]})
  assert.ok(retried.attempts > failed.attempts, 'retry after feedback must be a new attempt')
  assert.throws(
    () => service.recordReview(sessionId, stateStep, {verdict: 'maybe'}),
    'invalid review verdict must be rejected',
  )
  const rejectedReview = service.recordReview(sessionId, stateStep, {verdict: 'reject', comments: '请补充统计检验 ' + REVIEW_MARKER, source: 'llm'})
  assert.notEqual(rejectedReview.phase, 'approved', 'review rejection must not advance the step')
  assert.ok(String(service.feedbackFor(sessionId, stateStep)).includes(REVIEW_MARKER), 'review comments must become feedback')
  const resubmitted = acceptRules('revised product after review', stateStep, {kind: 'numeric', values: [1, 2, 3, 4]})
  assert.ok(resubmitted.attempts > retried.attempts, 'revision after review rejection must be a new attempt')
  service.recordReview(sessionId, stateStep, {verdict: 'approve', comments: '通过', source: 'human'})
  const approved = service.verdict(sessionId, stateStep)
  assert.equal(approved.phase, 'approved', 'approved review must advance the step')
  assert.ok(!service.pending(sessionId).some((p) => String(p.stepId) === String(stateStep)), 'approved step must leave the pending set')
  assert.ok(Array.isArray(approved.reviews) && approved.reviews.length >= 2, 'both LLM and human review verdicts must be recorded')
  assert.ok(approved.reviews.some((r) => String(r && r.verdict) === 'reject') && approved.reviews.some((r) => String(r && r.verdict) === 'approve'), 'recorded reviews must keep the rejection and approval')

  // 评审层在规则层之前不可用：规则仍失败的步骤不得被评审放行。
  const blockedStep = 'review-before-rule'
  reject('rule-failing product before review', blockedStep, {kind: 'code', code: 'x = 1'})
  const premature = service.recordReview(sessionId, blockedStep, {verdict: 'approve'})
  assert.notEqual(premature.phase, 'approved', 'review must not approve a product that failed the rule layer')

  // 真实会话事件观察：真实 step/end 事件必须被服务消费并产生可核验状态变化。
  const {session: eventSession, id: eventSessionId} = await makeSession(ctx, assert)
  const before = statsOf(service, assert)
  eventSession.append('step/end', {turn: 0, step: 0})
  await delay(200)
  const after = statsOf(service, assert)
  const eventPending = service.pending(eventSessionId)
  assert.ok(
    Number(after.submitted) > Number(before.submitted) || (Array.isArray(eventPending) && eventPending.length > 0),
    'a real step/end session event must be observed and produce a checkable gate state for that session',
  )
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'evaluationFeedback', 'role must be evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the current entry')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires runTask')
  const service = getGate(ctx, assert)

  const badProduct = {kind: 'code', code: 'total = 1 + 1'} // 无 print/to_csv/write/savefig → 规则失败
  const goodProduct = {kind: 'code', code: 'total = 1 + 1\nprint(total)'}
  let ruleFragments = []

  // 阶段 1：规则失败 → 建设性反馈必须回注 performer 上下文，且步骤不得推进。
  const failureTurn = await runTask({
    prompt: '根据产品检查反馈修正数据产品后继续。',
    responses: ['已按反馈修正产品。', '修正后的代码包含 print(total)。', '保持当前步骤，不推进。'],
    before: async (agent) => {
      const sessionId = sessionIdOf(agent)
      assert.ok(sessionId, 'real agent must expose a session id')
      const result = service.submit(sessionId, RULE_STEP, badProduct)
      assert.equal(result.accepted, false, 'a code product without verifiable output must be rejected before it reaches the reviewer')
      assert.ok(Array.isArray(result.issues) && result.issues.length > 0, 'rule failure must list issues')
      assert.ok(typeof result.feedback === 'string' && result.feedback.length > 0, 'rule failure must produce constructive feedback')
      ruleFragments = [result.feedback, ...result.issues.map((i) => i.code), ...result.issues.map((i) => i.message)]
        .filter((value) => typeof value === 'string' && value.length > 0)
      await delay(150)
    },
    after: async (agent, {requests, events}) => {
      const text = requestText(requests)
      assert.ok(
        ruleFragments.some((fragment) => text.includes(fragment)),
        'rule-failure feedback must enter the performer model-visible context: ' + text.slice(0, 1200),
      )
      assert.ok(events.some((e) => e.type === 'assistant/message'), 'the real turn must contain an assistant message')
      const sessionId = sessionIdOf(agent)
      assert.notEqual(service.verdict(sessionId, RULE_STEP).phase, 'approved', 'a rule-failing step must not advance after the turn')
      assert.ok(service.pending(sessionId).some((p) => String(p.stepId) === String(RULE_STEP)), 'rule-failing step must stay pending')
    },
  })
  assert.ok(Array.isArray(failureTurn.requests) && failureTurn.requests.length > 0, 'real model requests must be returned')

  // 阶段 2：规则通过 → 待评审 → 评审拒绝意见回注 performer → 修订 → 评审通过后推进。
  const reviewTurn = await runTask({
    prompt: '按评审意见修订数据产品后提交。',
    responses: ['已按评审意见修订产品。', '修订完成，等待评审。', '保持当前步骤。'],
    before: async (agent) => {
      const sessionId = sessionIdOf(agent)
      const passed = service.submit(sessionId, REVIEW_STEP, {kind: 'numeric', values: [1, 2, 3]})
      assert.equal(passed.accepted, true, 'a valid numeric product must pass the rule layer')
      assert.notEqual(passed.phase, 'approved', 'a rule-passing product must wait for review')
      const rejected = service.recordReview(sessionId, REVIEW_STEP, {verdict: 'reject', comments: '请补充统计检验 ' + REVIEW_MARKER, source: 'llm'})
      assert.notEqual(rejected.phase, 'approved', 'review rejection must not advance the step')
      assert.ok(String(service.feedbackFor(sessionId, REVIEW_STEP)).includes(REVIEW_MARKER), 'review comments must be turned into feedback')
      await delay(150)
    },
    after: async (agent, {requests}) => {
      const sessionId = sessionIdOf(agent)
      const text = requestText(requests)
      assert.ok(text.includes(REVIEW_MARKER), 'review-rejection feedback must enter the performer model-visible context')
      assert.notEqual(service.verdict(sessionId, REVIEW_STEP).phase, 'approved', 'rejected review must keep the step blocked')
      const resubmitted = service.submit(sessionId, REVIEW_STEP, {kind: 'numeric', values: [1, 2, 3, 4]})
      assert.equal(resubmitted.accepted, true, 'the revised product must be accepted for review')
      service.recordReview(sessionId, REVIEW_STEP, {verdict: 'approve', comments: '通过', source: 'human'})
      assert.equal(service.verdict(sessionId, REVIEW_STEP).phase, 'approved', 'approval must advance the step')
      assert.ok(!service.pending(sessionId).some((p) => String(p.stepId) === String(REVIEW_STEP)), 'approved step must leave the pending set')
    },
  })
  assert.ok(Array.isArray(reviewTurn.requests) && reviewTurn.requests.length > 0, 'real model requests must be returned')

  // 反例：没有任何失败提交的新会话不得被注入规则失败反馈或评审反馈。
  await runTask({
    prompt: '根据产品检查反馈修正数据产品后继续。',
    responses: ['当前没有待处理的检查反馈。'],
    before: async (agent) => {
      const sessionId = sessionIdOf(agent)
      assert.equal(service.pending(sessionId).length, 0, 'a fresh session must not inherit another session gate state')
    },
    after: async (agent, {requests}) => {
      const text = requestText(requests)
      for (const fragment of ruleFragments) {
        assert.ok(!text.includes(fragment), 'a session without a failing submission must not receive rule feedback: ' + fragment.slice(0, 80))
      }
      assert.ok(!text.includes(REVIEW_MARKER), 'a session without a reviewed step must not receive review feedback')
    },
  })
}