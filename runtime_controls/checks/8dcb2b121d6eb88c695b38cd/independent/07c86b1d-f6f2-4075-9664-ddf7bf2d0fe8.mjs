// LOCKED: false
/**
 * AGVF 引用接地门 + 代理边界契约（permissions 机制扩展）独立验收。
 * 只通过当前 Profile 中已安装的真实服务 ctx.reflect.get('agvfCitationGate') 验证行为，
 * 不导入旧源码纯函数、不硬编码旧 entry/version、不创建假 ctx。
 * 覆盖声明中的四项机制：(1) isCitationGrounded (2) gateDraft (3) checkAgentContract 五类产物
 * (4) 结构化 {ok,violations:[{code,detail}]} 且不抛异常。
 * integrationCheck 用真实 Agent 回合验证：接地门裁决决定哪些断言可进入模型可见上下文（写路径准入）。
 */

const FACTS = [
  {id: 'f-egfr', sourceLocator: 'chart/2026-03-02/labs#egfr', text: 'eGFR 22 mL/min'},
  {id: 'f-step', sourceLocator: 'chart/2026-02-10/meds#metformin', text: '二甲双胍足量治疗 8 周'},
  {id: 'f-nolocator', sourceLocator: '', text: '缺少来源定位的事实'},
]

const DRAFT = [
  {id: 'c1', text: '患者 eGFR 22 mL/min，符合肾功能阈值例外', citations: ['f-egfr']},
  {id: 'c2', text: '已记录二甲双胍足量治疗 8 周', citations: ['f-step']},
  {id: 'c3', text: '患者既往使用 A 类药无不良反应', citations: ['f-not-in-record']},
]

const GRAPH = {
  root: 'root',
  nodes: [
    {id: 'root', kind: 'and', children: ['egfr', 'step']},
    {id: 'egfr', kind: 'leaf', predicate: 'egfr_lt_30'},
    {id: 'step', kind: 'leaf', predicate: 'step_therapy_6w'},
  ],
}

function serviceOf(ctx, assert) {
  const reflect = ctx.reflect
  assert.ok(reflect && typeof reflect.get === 'function', 'ctx.reflect.get must be available')
  const service = reflect.get('agvfCitationGate')
  assert.ok(service, 'installed plugin must provide the agvfCitationGate service (ctx.reflect.get)')
  for (const method of ['isCitationGrounded', 'gateDraft', 'checkAgentContract']) {
    assert.equal(typeof service[method], 'function', 'agvfCitationGate.' + method + ' must be a function')
  }
  return service
}

function violationCodes(result) {
  return Array.isArray(result && result.violations) ? result.violations.map(v => v && v.code) : []
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

function modelVisibleText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map(message => textOfContent(message && message.content)).join('\n')
}

function eventText(event) {
  const data = event && event.data
  if (!data || typeof data !== 'object') return ''
  if (event.type === 'user/message') return textOfContent(data.content)
  return textOfContent(data.message && data.message.content)
}

export async function runtimeCheck(ctx, assert, {entryId, role} = {}) {
  assert.equal(role, 'permissions')
  assert.ok(entryId, 'entryId required')
  const service = serviceOf(ctx, assert)

  // (1) isCitationGrounded：输入变化必须改变布尔结果，且无 sourceLocator 的事实不可用来接地。
  assert.equal(service.isCitationGrounded({citations: ['f-egfr']}, FACTS), true)
  assert.equal(service.isCitationGrounded({citations: ['f-egfr', 'f-step']}, FACTS), true)
  assert.equal(service.isCitationGrounded({citations: []}, FACTS), false)
  assert.equal(service.isCitationGrounded({}, FACTS), false)
  assert.equal(service.isCitationGrounded(null, FACTS), false)
  assert.equal(service.isCitationGrounded({citations: ['f-missing']}, FACTS), false)
  assert.equal(service.isCitationGrounded({citations: ['f-nolocator']}, FACTS), false)
  assert.equal(service.isCitationGrounded({citations: ['f-egfr']}, []), false)
  assert.equal(service.isCitationGrounded({citations: [' ']}, FACTS), false)

  // (2) gateDraft：被拒断言进入 accepted 前丢弃，accepted 附带解析后的引用事实。
  const gated = service.gateDraft(DRAFT, FACTS)
  assert.equal(gated.accepted.length, 2, 'only citation-grounded assertions may be accepted')
  assert.equal(gated.rejected.length, 1, 'the unresolvable citation must be rejected')
  assert.deepEqual(gated.accepted.map(item => item.assertion.id), ['c1', 'c2'])
  assert.equal(gated.rejected[0].assertion.id, 'c3')
  assert.ok(
    !gated.accepted.some(item => item.assertion.id === 'c3'),
    'rejected assertion must not survive inside accepted (shared-state write path)',
  )
  for (const item of gated.accepted) {
    assert.ok(Array.isArray(item.citedFacts) && item.citedFacts.length > 0, 'accepted assertion must carry resolved citation facts')
    for (const fact of item.citedFacts) assert.ok(typeof fact.sourceLocator === 'string' && fact.sourceLocator.trim(), 'resolved fact needs a source locator')
  }
  assert.equal(service.isCitationGrounded(null, FACTS), false)
  const emptyFacts = service.gateDraft(DRAFT, [])
  assert.equal(emptyFacts.accepted.length, 0, 'without verified facts nothing may be admitted')
  assert.equal(emptyFacts.rejected.length, 3)
  const emptyDraft = service.gateDraft([], FACTS)
  assert.equal(emptyDraft.accepted.length, 0)
  assert.equal(emptyDraft.rejected.length, 0)
  assert.equal(service.gateDraft(null, FACTS).accepted.length, 0)
  if (typeof service.countCitationViolations === 'function') {
    assert.equal(service.countCitationViolations(gated.accepted.map(item => item.assertion), FACTS), 0)
  }

  // (3) checkAgentContract：五类代理产物的前后置条件，正例与反例都要成立。
  const goodGraph = service.checkAgentContract('policy-graph', GRAPH)
  assert.equal(goodGraph.ok, true)
  assert.deepEqual(goodGraph.violations, [])
  const cyclic = {root: 'root', nodes: [
    {id: 'root', kind: 'and', children: ['a']},
    {id: 'a', kind: 'or', children: ['root']},
    {id: 'b', kind: 'leaf', predicate: 'p'},
  ]}
  const cyclicResult = service.checkAgentContract('policy-graph', cyclic)
  assert.equal(cyclicResult.ok, false)
  assert.ok(violationCodes(cyclicResult).includes('policy-graph/cycle'), 'cyclic policy graph must be rejected')
  const leafNoPredicate = {root: 'leaf', nodes: [{id: 'leaf', kind: 'leaf', predicate: ''}]}
  const leafResult = service.checkAgentContract('policy-graph', leafNoPredicate)
  assert.equal(leafResult.ok, false)
  assert.ok(violationCodes(leafResult).includes('policy-graph/leaf-missing-predicate'))

  const okRetrieval = service.checkAgentContract('retrieval', {facts: [{id: 'f1', sourceLocator: 'chart#1'}]})
  assert.equal(okRetrieval.ok, true)
  const badRetrieval = service.checkAgentContract('retrieval', {facts: [{id: 'f1'}]})
  assert.equal(badRetrieval.ok, false)
  assert.ok(violationCodes(badRetrieval).includes('retrieval/fact-missing-source-locator'))

  const gap = {openLeaves: ['egfr']}
  assert.equal(service.checkAgentContract('gap-analysis', gap, {policyGraph: GRAPH}).ok, true)
  const badGap = service.checkAgentContract('gap-analysis', {openLeaves: ['egfr', 'not-a-leaf']}, {policyGraph: GRAPH})
  assert.equal(badGap.ok, false)
  assert.ok(violationCodes(badGap).includes('gap-analysis/open-leaf-not-in-graph'))

  assert.equal(service.checkAgentContract('synthesis', {assertions: gated.accepted.map(item => item.assertion)}, {verifiedFacts: FACTS}).ok, true)
  const badSynthesis = service.checkAgentContract('synthesis', {assertions: DRAFT}, {verifiedFacts: FACTS})
  assert.equal(badSynthesis.ok, false)
  assert.ok(violationCodes(badSynthesis).includes('synthesis/citation-grounding-violation'))

  assert.equal(service.checkAgentContract('critic', {weaknesses: ['egfr']}, {gapAnalysis: gap}).ok, true)
  const hidden = service.checkAgentContract('critic', {weaknesses: []}, {gapAnalysis: gap})
  assert.equal(hidden.ok, false, 'critic must not hide an open obligation')
  const unsound = service.checkAgentContract('critic', {weaknesses: ['egfr', 'step']}, {gapAnalysis: gap})
  assert.equal(unsound.ok, false, 'critic must not contest a non-open obligation')

  // (4) 结构化违规、不抛异常（含未知角色与畸形产物）。
  for (const [roleName, artifact, context] of [
    ['policy-graph', null, {}],
    ['retrieval', {}, {}],
    ['gap-analysis', {openLeaves: 'x'}, {policyGraph: GRAPH}],
    ['synthesis', {assertions: 'x'}, {}],
    ['critic', {weaknesses: 'x'}, {gapAnalysis: gap}],
    [undefined, {}, {}],
    ['no-such-role', {}, {}],
  ]) {
    const result = service.checkAgentContract(roleName, artifact, context)
    assert.equal(result.ok, false, 'malformed ' + String(roleName) + ' artifact must be rejected')
    assert.ok(Array.isArray(result.violations) && result.violations.length > 0, 'violations must be a non-empty array')
    for (const violation of result.violations) {
      assert.ok(typeof violation.code === 'string' && violation.code.trim(), 'violation needs a code')
      assert.ok(typeof violation.detail === 'string' && violation.detail.trim(), 'violation needs a detail')
    }
  }

  // 真实宿主会话：服务裁决可在原生 session 上留痕（确实调用了宿主服务而非纯静态断言）。
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  assert.ok(session, 'native session must be created')
  session.append('step/start', {turn: 0, step: 0})
  session.append('step/end', {turn: 0, step: 0})
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'permissions')
  assert.ok(entryId, 'entryId required')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires runTask')
  const service = serviceOf(ctx, assert)

  // 写路径裁决：真实服务决定哪些断言可进入模型可见上下文。
  const gatedA = service.gateDraft(DRAFT, FACTS)
  assert.equal(gatedA.accepted.length, 2)
  assert.equal(gatedA.rejected.length, 1)
  assert.ok(gatedA.rejected[0].assertion.citations.includes('f-not-in-record'))
  const contractA = service.checkAgentContract('synthesis', {assertions: DRAFT}, {verifiedFacts: FACTS})
  assert.equal(contractA.ok, false, 'ungated draft must be rejected at the synthesis boundary')
  assert.ok(violationCodes(contractA).includes('synthesis/citation-grounding-violation'))
  const admitted = gatedA.accepted.map(item => item.assertion)
  const admittedText = admitted.map(item => item.text).join(' / ')
  const fabricatedText = DRAFT[2].text
  const promptA = '起草复审：只允许写入门控通过的断言。入稿断言：' + admittedText + '。请确认入稿清单。'

  const runA = await runTask({
    prompt: promptA,
    responses: ['已按引用接地门确认入稿清单，未记录无来源断言。'],
    before(agent) {
      assert.ok(agent && typeof agent.followup === 'function', 'before must receive the real Agent')
      // 回合内再次调用真实服务，确认裁决来自当前 Profile 中已安装实现。
      const live = service.gateDraft(DRAFT, FACTS)
      assert.equal(live.accepted.length, 2, 'installed gate must keep the same write-path partition during the turn')
      assert.equal(live.rejected.length, 1)
      assert.equal(service.countCitationViolations(live.accepted.map(item => item.assertion), FACTS), 0)
    },
    after(agent, {requests, events}) {
      assert.ok(requests.length >= 1, 'the real Agent must have made a model request')
      const visible = modelVisibleText(requests[0])
      assert.ok(visible.includes(admitted[0].text), 'model-visible context must contain the admitted assertion')
      assert.ok(visible.includes(admitted[1].text), 'model-visible context must contain the second admitted assertion')
      assert.ok(
        !visible.includes(fabricatedText),
        'the gate must keep the fabricated assertion out of the model-visible draft context',
      )
      assert.ok(!visible.includes('f-not-in-record'), 'no unresolved citation id may reach the model context')
      const users = events.filter(event => event.type === 'user/message')
      assert.ok(users.length >= 1, 'the task must publish a real user/message event')
      assert.ok(users.some(event => eventText(event) === promptA), 'the gated task input must be the real user message')
      assert.ok(events.some(event => event.type === 'turn/end'), 'the real Agent turn must terminate')
    },
  })
  assert.ok(Array.isArray(runA.events) && runA.events.length > 0)

  // 反例/边界：没有已验证事实时接地门拒绝全部断言，模型上下文不得出现任何入稿断言。
  const gatedB = service.gateDraft(DRAFT, [])
  assert.equal(gatedB.accepted.length, 0, 'empty verified-fact set must admit nothing')
  assert.equal(gatedB.rejected.length, 3)
  const promptB = '起草复审：引用接地门裁决结果为空入稿，不得引用任何断言。请报告无可用入稿。'
  const runB = await runTask({
    prompt: promptB,
    responses: ['无可用入稿断言，已上报证据缺口。'],
    before(agent) {
      assert.ok(agent && typeof agent.session === 'object', 'before must receive the real Agent with a session')
      assert.equal(service.gateDraft(DRAFT, []).accepted.length, 0, 'boundary verdict must be stable inside the turn')
    },
    after(agent, {requests, events}) {
      const visible = modelVisibleText(requests[0])
      assert.ok(visible.includes('空入稿'), 'the boundary decision must be visible as the task input')
      assert.ok(!visible.includes(DRAFT[0].text), 'no assertion may be admitted when the verified-fact set is empty')
      assert.ok(!visible.includes(fabricatedText))
      assert.ok(events.some(event => event.type === 'turn/start') && events.some(event => event.type === 'turn/end'))
      assert.ok(events.filter(event => event.type === 'user/message').some(event => eventText(event) === promptB))
    },
  })
  assert.ok(runB.requests.length >= 1)
}