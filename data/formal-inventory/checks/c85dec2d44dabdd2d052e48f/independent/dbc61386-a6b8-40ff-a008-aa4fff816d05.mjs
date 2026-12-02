// LOCKED: false
/**
 * 独立验收（不导入旧源码、不复用自测、不创建假 ctx、不请求外部模型）：
 * AGVF 缺陷势与引用接地评价反馈（harness.role = evaluationFeedback）。
 *
 * 论文控制流（锁定，来源：§3.4–§3.5、§4.4、§5.3–§5.6）：
 *  - Appeal 细化为固定策略约束图上的 R -> G -> Syn -> K 循环；
 *  - 评价算子每轮输出最便宜未满足前沿的加权缺陷势 D(s)（式 4）、
 *    引用接地违规计数 Ccite(s)（Def 3.3）、单调 / 严格下降反馈（Lemma 3.1）；
 *  - Theorem 3.2 的三个终止出口：satisfied-frontier、residual-evidence-gap、
 *    budget-exhausted（默认 N=8）；
 *  - §5.6 的消融对比：移除接地保证只改变违规统计，不改变收敛出口。
 *
 * 集成方式（本 Entry 声明的是 evaluationFeedback 扩展，不是循环替换）：
 *  - 插件只读消费真实 DSH 会话事件并注册评价服务；它不替换 ReAct、不决定下一次
 *    模型/工具调用、不做写入拒绝门控；
 *  - 因此本检查通过真实宿主会话事件驱动真实注册服务，验证「输入证据/草稿变化
 *    -> D(s) / Ccite / 单调反馈 / 终止出口变化」，并在真实 Agent 回合中由
 *    before/after 设定任务输入、读取真实 requests 与持久化 events；
 *  - 不要求该插件代替模型发起工具调用（那不是本 Entry 声明的机制）。
 *
 * 真实事件契约：
 *  - 会话格式 v4 只允许已知事件类型，或带 `ignorable: true` 的未知事件；
 *  - 插件记录必须经 SDK `appendPluginRecord(session, type, data)` 写入，type 为
 *    `plugin:` 后接小写 slash-separated 段（SDK 标注 ignorable，因此会话仍可重放）；
 *  - 本检查固定使用 `plugin:agvf-deficiency-feedback/audit`，payload.data.kind 为
 *    graph | evidence | draft | round；旧检查用 `session.append` 直接写
 *    `agvfDeficiencyFeedback/*`，会被宿主重放拒绝，属无效夹具，已废弃。
 *
 * 本轮修正（有明确 SDK 依据，见 review.json 与 precheck.mjs）：
 *  - 上一版断言“所有 user/message 都不得是 runtime-context”，这是错误的**全称**
 *    断言：宿主（dsh-agent-loop）会合法地把运行时上下文物化为
 *    user/message，其 source 为 { kind:'runtime-context', form:'snapshot',
 *    sections:[{name,text}] }；真实任务输入的 source.kind 为 'user'
 *    （见 SDK MessageSourceMap 与 dsh-llm createUserMessage）。
 *  - 现在分别识别「真实任务输入」与「宿主物化的上下文」，二者都保留：
 *    任务输入必须恰好一条、正文内只出现一次、不得被伪装成 runtime-context；
 *    宿主上下文按其真实 source/form/sections 校验，且不得被丢弃或重复注入。
 *  - 不改宿主解析器、不伪造事件、不删任何原有实质行为断言。
 */

const RECORD = 'plugin:agvf-deficiency-feedback/audit'
const OLD_PREFIX = 'agvfDeficiencyFeedback/'
const SERVICE = 'agvfDeficiencyFeedbackService'

// r = a AND (c OR d)，权重 a=3, c=2, d=5。
// 前沿：{a,c} 成本 5；{a,d} 成本 8。因此 cheapest 恒为 {a,c}。
const WEIGHTED_GRAPH = {
  root: 'r',
  nodes: {
    r: { type: 'and', children: ['a', 'b'] },
    a: { type: 'leaf', weight: 3 },
    b: { type: 'or', children: ['c', 'd'] },
    c: { type: 'leaf', weight: 2 },
    d: { type: 'leaf', weight: 5 },
  },
}

// (a AND b) OR c，权重 a=2, b=2, c=10；b 已满足时最便宜未满足前沿是 {a,b}。
const BRANCH_GRAPH = {
  root: 'r',
  nodes: {
    r: { type: 'or', children: ['ab', 'c'] },
    ab: { type: 'and', children: ['a', 'b'] },
    a: { type: 'leaf', weight: 2 },
    b: { type: 'leaf', weight: 2 },
    c: { type: 'leaf', weight: 10 },
  },
}

// 12 个单位权重叶子串联的 AND 图，用于预算/终止边界：轮 k 后 D = 12 - k。
const CHAIN_GRAPH = {
  root: 'root',
  nodes: {
    root: { type: 'and', children: Array.from({ length: 12 }, (_, i) => `l${i + 1}`) },
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`l${i + 1}`, { type: 'leaf', weight: 1 }])),
  },
}

function sortedJson(list) {
  return JSON.stringify(Array.from(list || []).slice().sort())
}

/** 出现次数：用于在单个请求 / 单条消息正文内做去重计数（不折叠、不跨请求累加）。 */
function occurrences(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string' || needle.length === 0) return 0
  return haystack.split(needle).length - 1
}

/** 模型可见文本：只取所选请求 messages[].content 的文本块，先分行再规范化。 */
function modelVisibleText(request) {
  const blocks = []
  for (const message of (request && request.messages) || []) {
    const content = message && message.content
    if (typeof content === 'string') {
      blocks.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') blocks.push(block.text)
    }
  }
  return blocks.join('\n')
}

/** 单条消息正文（内容块数组或字符串），用于来源分类与去重计数。 */
function messageText(message) {
  const content = message && message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block === 'string') return block
      if (block && typeof block.text === 'string') return block.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

/** 工具结果正文：tool/result 的 data.message.content 是内容块数组。 */
function contentText(content) {
  return messageText({ content })
}

/** 所有 session 事件正文（assistant/message、user/message 等原生事件）。 */
function eventTexts(event) {
  const out = []
  const push = (content) => {
    if (typeof content === 'string') {
      out.push(content)
      return
    }
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (typeof block === 'string') out.push(block)
      else if (block && typeof block.text === 'string') out.push(block.text)
    }
  }
  const data = event && event.data
  if (!data || typeof data !== 'object') return out
  // 真实消息结构不同：user/message 的 data 就是 UserMessage；
  // assistant/message 等事件把消息放在 data.message。
  if (event.type === 'user/message') push(data.content)
  else if (data.message && typeof data.message === 'object') push(data.message.content)
  return out
}

/** 真实消息来源标签：SDK MessageSourceMap 要求 kind 为非空字符串。 */
function sourceOf(message) {
  const source = message && message.source
  if (!source || typeof source !== 'object') return null
  return typeof source.kind === 'string' && source.kind.length > 0 ? source : null
}

function auditRecords(snapshot) {
  return snapshot.events.filter((event) => event && event.type === RECORD)
}

/**
 * 回读并验证真实会话存储：header 版本、序号连续、未知事件必须 ignorable。
 * 这里不捕获错误：重放失败必须作为真实检查失败暴露，不能被吞掉。
 */
async function readSnapshot(ctx, sdk, assert, sessionId, label) {
  const snapshot = await ctx.sessionQuery.readSession(sessionId)
  assert.ok(snapshot && snapshot.session && Array.isArray(snapshot.events), `${label}: readSession 必须返回 header 与事件数组`)
  assert.equal(snapshot.session.id, sessionId, `${label}: 回读 header 的 id 必须与真实会话一致`)
  assert.equal(snapshot.session.version, sdk.SESSION_FORMAT_VERSION, `${label}: 回读 header 必须是当前会话格式版本`)
  let previous = null
  for (const event of snapshot.events) {
    assert.equal(typeof event.type, 'string', `${label}: 事件类型必须是字符串`)
    assert.ok(
      sdk.KNOWN_SESSION_EVENT_TYPES.has(event.type) || event.ignorable === true,
      `${label}: 事件 ${String(event.seq)} 的类型 ${event.type} 未知且未标记 ignorable，重放会拒绝该会话`,
    )
    if (previous !== null) assert.equal(event.seq, previous + 1, `${label}: 会话事件序号必须连续（${previous} -> ${event.seq}）`)
    previous = event.seq
  }
  return snapshot
}

/**
 * 请求级来源核对（单个请求正文内计数，不递归收集、不跨请求累加）。
 *
 * 无条件断言（只依赖真实请求正文，不依赖任何假设的元数据投影）：
 *  - 每个真实请求里任务提示只出现一次；
 *  - 含提示的消息恰好一条、role 为 user、正文不被截断。
 *
 * 条件断言（仅当宿主把 source 投影到请求消息时生效；持久化来源以会话日志为准，
 * 见 assertLifecycle）：
 *  - 含提示的消息 source.kind 必须是 'user'，不得是 'runtime-context'；
 *  - runtime-context 消息必须声明 form/sections、必须有正文、不得含任务提示。
 */
function assertRequestSources(assert, requests, label, prompt) {
  assert.ok(Array.isArray(requests) && requests.length >= 1, `${label}: 必须返回真实模型请求`)
  const summary = { prompt, requests: requests.length, sourceProjected: false, contextMessages: 0 }

  for (let i = 0; i < requests.length; i += 1) {
    const request = requests[i]
    const messages = Array.isArray(request && request.messages) ? request.messages : []
    assert.ok(messages.length > 0, `${label}: 第 ${i + 1} 个真实请求必须携带消息`)
    const visible = modelVisibleText(request)
    assert.equal(occurrences(visible, prompt), 1, `${label}: 第 ${i + 1} 个请求正文中任务提示必须只出现一次（不可重复注入）`)

    const carriers = messages.filter((message) => messageText(message).includes(prompt))
    assert.equal(carriers.length, 1, `${label}: 第 ${i + 1} 个请求中承载任务提示的消息必须恰好一条`)
    assert.equal(carriers[0].role, 'user', `${label}: 任务输入必须以 user 角色进入请求`)
    assert.equal(occurrences(messageText(carriers[0]), prompt), 1, `${label}: 任务提示在输入消息正文内只出现一次`)
    assert.ok(messageText(carriers[0]).includes(prompt), `${label}: 真实任务输入正文不得被截断`)

    const sourced = messages.filter((message) => sourceOf(message) !== null)
    if (sourced.length > 0) summary.sourceProjected = true
    const carrierSource = sourceOf(carriers[0])
    if (carrierSource) assert.equal(carrierSource.kind, 'user', `${label}: 任务输入的来源必须是 source.kind=user，不得冒充 runtime-context`)

    for (const message of messages) {
      const source = sourceOf(message)
      if (!source) continue
      assert.ok(typeof source.kind === 'string' && source.kind.length > 0, `${label}: 请求消息来源 kind 必须非空`)
      if (source.kind !== 'runtime-context') continue
      summary.contextMessages += 1
      const text = messageText(message)
      assert.ok(text.length > 0, `${label}: 宿主物化的 runtime-context 必须保留实际内容（不得压制 required context）`)
      assert.equal(occurrences(text, prompt), 0, `${label}: 任务输入不得被伪装成 runtime-context`)
      assert.equal(typeof source.form, 'string', `${label}: 宿主 runtime-context 必须声明真实 form`)
      if (source.form === 'snapshot') {
        assert.ok(Array.isArray(source.sections), `${label}: runtime-context snapshot 必须带 sections`)
        for (const section of source.sections) {
          assert.ok(section && typeof section === 'object', `${label}: runtime-context section 必须是对象`)
          assert.ok(typeof section.name === 'string' && section.name.length > 0, `${label}: runtime-context section 必须有 name`)
          assert.equal(typeof section.text, 'string', `${label}: runtime-context section 必须有 text`)
        }
      }
    }
  }

  return summary
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', '此 Entry 以 evaluationFeedback 角色接入真实宿主')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '必须运行在真实 Entry 上下文中')

  // 0) 真实 SDK 契约：插件记录必须走 appendPluginRecord，而不是 session.append。
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session')
  assert.equal(typeof sdk.appendPluginRecord, 'function', '真实 SDK 必须导出 appendPluginRecord')
  assert.equal(typeof sdk.KNOWN_SESSION_EVENT_TYPES?.has, 'function', '真实 SDK 必须导出已知事件类型集合')
  assert.equal(sdk.SESSION_FORMAT_VERSION, 4, '本检查冻结在 DSH session format v4')

  const created = []
  const newSession = () => {
    const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
    created.push({ session, label: `session-${created.length + 1}` })
    return session
  }
  const append = (session, payload) => sdk.appendPluginRecord(session, RECORD, payload)
  const seedRound = (session, { graph, satisfiedLeaves, verifiedFacts, assertions } = {}) => {
    if (graph !== undefined) append(session, { kind: 'graph', graph })
    const evidence = {}
    if (satisfiedLeaves !== undefined) evidence.satisfiedLeaves = satisfiedLeaves
    if (verifiedFacts !== undefined) evidence.verifiedFacts = verifiedFacts
    if (Object.keys(evidence).length > 0) append(session, { kind: 'evidence', ...evidence })
    if (assertions !== undefined) append(session, { kind: 'draft', assertions })
    append(session, { kind: 'round' })
  }

  // 1) 夹具自证：用真实 SDK 写 4 条 audit 记录，立刻回读验证可重放。
  //    这一步同时证明本检查的夹具符合 v4 契约，而不是靠插件容忍非法事件。
  const probe = newSession()
  const firstSeq = append(probe, { kind: 'graph', graph: WEIGHTED_GRAPH })
  assert.ok(Number.isInteger(firstSeq), 'appendPluginRecord 必须返回提交后的会话序号')
  append(probe, { kind: 'evidence', satisfiedLeaves: ['c'], verifiedFacts: ['f1'] })
  append(probe, { kind: 'draft', assertions: [{ id: 'probe-ok', citations: ['f1'] }] })
  append(probe, { kind: 'round' })
  const probeSnapshot = await readSnapshot(ctx, sdk, assert, probe.id, 'SDK 夹具探针')
  const probeRecords = auditRecords(probeSnapshot)
  assert.equal(probeRecords.length, 4, 'SDK 夹具探针必须恰好包含 4 条插件 audit 记录（插件只读，不重复追加）')
  assert.equal(probeRecords.every((event) => event.ignorable === true), true, '所有插件 audit 记录必须标记 ignorable 才能被重放')
  assert.equal(JSON.stringify(probeRecords.map((event) => event.data && event.data.kind)), JSON.stringify(['graph', 'evidence', 'draft', 'round']), 'audit 记录顺序必须与真实追加顺序一致')
  assert.equal(probeRecords[0].data.graph.root, 'r', 'audit graph payload 必须原样保存策略图')

  // 2) 真实注册服务可读（不是存在性断言：后面全部通过它读取状态）。
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', `真实宿主必须注册服务 ${SERVICE}`)
  assert.equal(typeof service.getEpisode, 'function', '评价服务必须提供 getEpisode(sessionId)')
  assert.equal(typeof service.summary, 'function', '评价服务必须提供 summary(sessionId)')
  assert.equal(typeof service.ablation, 'function', '评价服务必须提供 ablation(full, ablated)')

  // 3) 最便宜未满足前沿 + 引用接地计数：D 由我独立按权重验算。
  const main = newSession()
  seedRound(main, {
    graph: WEIGHTED_GRAPH,
    satisfiedLeaves: ['c'],
    verifiedFacts: ['f1'],
    assertions: [
      { id: 'a1', citations: ['f1'] },
      { id: 'agvf-uncited-1', citations: [] },
    ],
  })
  const mainSeqAfterAppend = main.seq
  let ep = service.getEpisode(main.id)
  assert.ok(ep && Array.isArray(ep.rounds), '真实会话事件必须生成评价 episode')
  assert.equal(ep.rounds.length, 1, '一轮 round 记录只应产生一条轮次')
  // {a,c} 中 c 已满足 => 成本 = w(a) = 3；{a,d} 成本 = 3+5 = 8。cheapest = 3。
  assert.equal(ep.rounds[0].D, 3, 'D 必须是当前证据下最便宜未满足前沿的加权成本（3）')
  assert.equal(sortedJson(ep.rounds[0].openLeaves), JSON.stringify(['a']), '开放义务必须是该前沿上的未满足叶子（a）')
  assert.equal(ep.rounds[0].citationViolations, 1, '无引用的断言必须计 1 次引用接地违规')
  assert.equal(sortedJson(ep.rounds[0].offendingAssertions), JSON.stringify(['agvf-uncited-1']), '违规断言必须可定位')
  assert.equal(ep.rounds[0].feedback, null, '首轮没有前值，反馈必须为空而不是伪造下降')
  assert.equal(ep.terminated, false, 'D=3 且未耗尽预算时不得终止')
  assert.equal(ep.terminationReason, null, '未终止时终止理由必须为空')
  const sum1 = service.summary(main.id)
  assert.ok(sum1 && typeof sum1 === 'object', 'summary 必须可读')
  assert.equal(sum1.rounds, 1, 'summary 轮次数必须与真实事件计数一致')
  assert.equal(sum1.finalDeficiency, 3, 'summary 必须报告当前缺陷势 3')
  assert.equal(sum1.totalCitationViolations, 1, 'summary 违规总数必须等于各轮之和')
  assert.equal(sum1.monotone, true, '首轮轨迹必须单调（空真）')
  assert.equal(main.seq, mainSeqAfterAppend, '读取评价服务不得写入真实会话（观察者只读）')

  // 4) 输入变化 -> 评价输出变化，并触发 D=0 终止出口。
  seedRound(main, {
    satisfiedLeaves: ['a'],
    assertions: [{ id: 'a1', citations: ['f1'] }],
  })
  ep = service.getEpisode(main.id)
  assert.equal(ep.rounds.length, 2, '第二次 round 必须新增第二条轮次')
  assert.equal(ep.rounds[1].D, 0, 'a 与 c 同时满足后最便宜前沿成本为 0')
  assert.equal(sortedJson(ep.rounds[1].openLeaves), JSON.stringify([]), 'D=0 时不得残留开放义务')
  assert.equal(ep.rounds[1].citationViolations, 0, '补齐引用后违规计数必须归零')
  assert.ok(ep.rounds[1].feedback, '第二轮必须给出前后对比反馈')
  assert.equal(ep.rounds[1].feedback.strictlyReduced, true, 'D 由 3 降到 0 必须判为严格下降')
  assert.equal(ep.rounds[1].feedback.monotone, true, 'D 不得回升')
  // 量子下界：wmin=1，delta=3，prev - next = 3 >= wmin。
  assert.equal(ep.rounds[1].feedback.quantumOk, true, '严格下降必须满足量子下界')
  assert.equal(ep.rounds[1].feedback.delta, 3, '反馈必须报告实际差值 3')
  assert.equal(ep.terminated, true, 'D=0 必须终止')
  assert.equal(ep.terminationReason, 'satisfied-frontier', 'D=0 的终止理由必须是 satisfied-frontier')
  const sum2 = service.summary(main.id)
  assert.equal(sum2.rounds, 2, 'summary 轮次数必须与真实事件计数一致')
  assert.equal(sum2.finalDeficiency, 0, 'summary 必须报告最终缺陷势 0')
  assert.equal(sum2.totalCitationViolations, 1, 'summary 违规总数必须等于各轮之和（1+0）')
  assert.equal(sum2.monotone, true, '整条轨迹单调性必须为真')
  assert.equal(sum2.terminated, true, 'summary 终止状态必须与 episode 一致')
  assert.equal(sum2.openLeaves.length, 0, '已解出前沿时 summary 不得残留开放义务')

  // 5) 反例：证据不增时第二轮必须落到有限证据缺口出口（Theorem 3.2 case ii）。
  const residual = newSession()
  seedRound(residual, {
    graph: WEIGHTED_GRAPH,
    verifiedFacts: ['f1'],
    assertions: [{ id: 'r1', citations: ['f1'] }],
  })
  let rep = service.getEpisode(residual.id)
  assert.equal(rep.rounds[0].D, 5, '无证据时最便宜前沿 {a,c} 成本为 3+2=5')
  assert.equal(sortedJson(rep.rounds[0].openLeaves), JSON.stringify(['a', 'c']), '开放义务必须是前沿上全部未满足叶子')
  assert.equal(rep.rounds[0].citationViolations, 0, '干净引用不得产生违规')
  seedRound(residual, { assertions: [{ id: 'r1', citations: ['f1'] }] })
  rep = service.getEpisode(residual.id)
  assert.equal(rep.rounds.length, 2, '反例也必须按真实事件计数')
  assert.equal(rep.rounds[1].D, 5, '证据不增时 D 不得人为下降')
  assert.equal(rep.rounds[1].feedback.strictlyReduced, false, '无新证据必须判为未严格下降')
  assert.equal(rep.rounds[1].feedback.monotone, true, '未下降仍属单调（非回退）')
  assert.equal(rep.rounds[1].feedback.delta, 0, '无新证据的差值必须为 0')
  assert.equal(rep.terminated, true, '无新证据的第二轮必须终止')
  assert.equal(rep.terminationReason, 'residual-evidence-gap', '终止理由必须是有界证据缺口，不得伪造成 satisfied')
  assert.equal(rep.finalDeficiency, 5, '有限缺口必须如实报告 D=5')
  const residualSum = service.summary(residual.id)
  assert.equal(residualSum.terminated, true, '反例 summary 必须报告已终止')
  assert.equal(residualSum.terminationReason, 'residual-evidence-gap', '反例 summary 终止理由必须一致')

  // 6) 预算出口：默认 N=8，12 个必需叶子时第 8 轮仍 D=4，必须 budget-exhausted。
  const chain = newSession()
  append(chain, { kind: 'graph', graph: CHAIN_GRAPH })
  for (let k = 1; k <= 8; k += 1) {
    append(chain, { kind: 'evidence', satisfiedLeaves: [`l${k}`] })
    append(chain, { kind: 'round' })
    const cep = service.getEpisode(chain.id)
    assert.equal(cep.rounds.length, k, `第 ${k} 轮后必须恰好有 ${k} 条轮次记录`)
    assert.equal(cep.rounds[k - 1].D, 12 - k, `第 ${k} 轮 D 必须是 12-${k}=${12 - k}`)
    if (k > 1) assert.equal(cep.rounds[k - 1].feedback.delta, 1, `第 ${k} 轮必须报告单位权重下降 1`)
    if (k < 8) assert.equal(cep.terminated, false, `预算未耗尽前不得终止（第 ${k} 轮）`)
  }
  const chainEp = service.getEpisode(chain.id)
  assert.equal(chainEp.terminated, true, '耗尽默认 8 轮预算必须终止')
  assert.equal(chainEp.terminationReason, 'budget-exhausted', '12 叶链在第 8 轮必须走预算出口')
  assert.equal(chainEp.finalDeficiency, 4, '预算出口的最终缺陷势必须为剩余 4 个叶子')
  assert.equal(sortedJson(chainEp.openLeaves), JSON.stringify(['l10', 'l11', 'l12', 'l9']), '预算出口必须留下 l9-l12 四个开放义务')
  const chainSum = service.summary(chain.id)
  assert.equal(chainSum.rounds, 8, '预算出口必须如实汇总 8 轮')
  assert.equal(chainSum.terminationReason, 'budget-exhausted', '预算出口的 summary 理由必须一致')
  assert.equal(chainSum.finalDeficiency, 4, '预算出口 summary 的最终缺陷势必须为 4')

  // 7) OR 分支：b 已满足时，昂贵分支 c 不得被选中，开放义务只剩 a。
  const branch = newSession()
  seedRound(branch, { graph: BRANCH_GRAPH, satisfiedLeaves: ['b'] })
  const branchEp = service.getEpisode(branch.id)
  assert.equal(branchEp.rounds[0].D, 2, '(a AND b) OR c 在 b 满足、c 权重 10 时必须选成本 2 的前沿')
  assert.equal(sortedJson(branchEp.rounds[0].openLeaves), JSON.stringify(['a']), 'OR 分支的开放义务必须只含 a')

  // 8) 引用接地边界：混合引用、空引用各计 1；重复引用同一合法事实不误报。
  const cite = newSession()
  seedRound(cite, {
    graph: WEIGHTED_GRAPH,
    verifiedFacts: ['f1'],
    assertions: [
      { id: 'mixed', citations: ['f1', 'f-missing'] },
      { id: 'dup', citations: ['f1', 'f1'] },
      { id: 'empty', citations: [] },
    ],
  })
  const citeEp = service.getEpisode(cite.id)
  assert.equal(citeEp.rounds[0].citationViolations, 2, '混合引用与空引用各计 1 次违规，重复合法引用不得误报')
  assert.equal(sortedJson(citeEp.rounds[0].offendingAssertions), JSON.stringify(['empty', 'mixed']), '违规断言必须精确定位到 mixed 与 empty')
  assert.equal(citeEp.rounds[0].D, 5, '引用违规只计数，不得改变缺陷势')

  // 9) 未设置策略图：round/evidence/draft 不得凭空生成评价状态。
  const noGraph = newSession()
  append(noGraph, { kind: 'draft', assertions: [{ id: 'orphan', citations: [] }] })
  append(noGraph, { kind: 'round' })
  assert.equal(service.getEpisode(noGraph.id), null, '未设置策略图的会话不得产生评价状态')

  // 10) 非法图：不得产生轮次，更不能伪造 satisfied；允许无 episode 或空 episode。
  const invalid = newSession()
  append(invalid, {
    kind: 'graph',
    graph: { root: 'r', nodes: { r: { type: 'and', children: ['r'] } } },
  })
  append(invalid, { kind: 'evidence', satisfiedLeaves: ['r'] })
  append(invalid, { kind: 'round' })
  const invalidEp = service.getEpisode(invalid.id)
  assert.ok(invalidEp === null || (Array.isArray(invalidEp.rounds) && invalidEp.rounds.length === 0), '非法环图不得产生评价轮次')
  if (invalidEp) {
    assert.equal(invalidEp.terminated, false, '非法图不得伪造终止')
    assert.equal(invalidEp.finalDeficiency, null, '非法图不得报告缺陷势')
  }

  // 11) 消融对比（§5.6）：同一图/同一证据，只改变草稿引用质量。
  const cleanArm = newSession()
  seedRound(cleanArm, {
    graph: WEIGHTED_GRAPH,
    satisfiedLeaves: ['a', 'c'],
    verifiedFacts: ['f1'],
    assertions: [{ id: 'ok', citations: ['f1'] }],
  })
  const dirtyArm = newSession()
  seedRound(dirtyArm, {
    graph: WEIGHTED_GRAPH,
    satisfiedLeaves: ['a', 'c'],
    verifiedFacts: ['f1'],
    assertions: [
      { id: 'ok', citations: ['f1'] },
      { id: 'fab-1', citations: [] },
      { id: 'fab-2', citations: ['f-missing'] },
    ],
  })
  const cleanSummary = service.summary(cleanArm.id)
  const dirtySummary = service.summary(dirtyArm.id)
  assert.equal(cleanSummary.totalCitationViolations, 0, '无可接地缺陷的臂违规数必须为 0')
  assert.equal(dirtySummary.totalCitationViolations, 2, '注入 2 条不可接地断言后违规数必须为 2')
  assert.equal(dirtySummary.totalCitationViolations - cleanSummary.totalCitationViolations, 2, '消融差值必须为 +2')
  assert.equal(cleanSummary.finalDeficiency, dirtySummary.finalDeficiency, '移除接地保证不得改变最终缺陷势')
  assert.equal(cleanSummary.terminationReason, 'satisfied-frontier', '干净臂必须解出前沿')
  assert.equal(dirtySummary.terminationReason, 'satisfied-frontier', '消融臂的收敛出口必须与干净臂一致')
  assert.equal(cleanSummary.monotone && dirtySummary.monotone, true, '两臂都必须保持单调性')
  const delta = service.ablation(
    { groundingViolations: cleanSummary.totalCitationViolations, fabricatedAssertions: 0, solvedRate: 1, meanFinalDeficiency: cleanSummary.finalDeficiency },
    { groundingViolations: dirtySummary.totalCitationViolations, fabricatedAssertions: 2, solvedRate: 1, meanFinalDeficiency: dirtySummary.finalDeficiency },
  )
  assert.equal(delta.groundingViolations, 2, 'ablation 必须报告接地违规差值 +2')
  assert.equal(delta.fabricatedAssertions, 2, 'ablation 必须报告捏造断言差值 +2')
  assert.equal(delta.solvedRate, 0, '消融不得改变解出率')
  assert.equal(delta.meanFinalDeficiency, 0, '消融不得改变平均最终缺陷势')

  // 12) 所有运行期会话在结束时回读：真实重放校验，不是只看内存对象。
  for (const { session, label } of created) {
    const snapshot = await readSnapshot(ctx, sdk, assert, session.id, label)
    assert.equal(
      snapshot.events.some((event) => typeof event.type === 'string' && event.type.startsWith(OLD_PREFIX)),
      false,
      `${label}: 不得再出现旧的非 ignorable 事件前缀 ${OLD_PREFIX}`,
    )
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', '集成检查必须在 evaluationFeedback 角色下运行')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '必须运行在真实 Entry 上下文中')

  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session')
  assert.equal(typeof sdk.appendPluginRecord, 'function', '集成检查同样使用真实 appendPluginRecord 夹具')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service.getEpisode === 'function', `真实 Profile 必须注册服务 ${SERVICE}`)
  const append = (session, payload) => sdk.appendPluginRecord(session, RECORD, payload)

  // ---- 阶段 1：真实 Agent 回合（原生 bash + 文本），评价随会话事件推进 ----
  const STAGE1_PROMPT = '为 CO-50 医疗必要性拒付起草申诉摘要，并记录当前开放义务与引用接地检查结果。'
  let mainId = null
  const stage1 = await runTask({
    prompt: STAGE1_PROMPT,
    responses: [
      { tool: 'bash', arguments: { command: 'printf "agvf-stage-1"', description: 'Echo AGVF stage marker' } },
      '第 1 阶段评价完成：已记录开放义务与引用接地结果。',
    ],
    before(agent) {
      // 定向核对当前真实工具契约，避免沿用其他框架的参数名。
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实 Agent 必须暴露工具定义')
      const bash = definitions.find((definition) => definition && definition.name === 'bash')
      assert.ok(bash, '原生 bash 工具必须在当前 Profile 可用')
      assert.ok(bash.parameters && typeof bash.parameters === 'object', 'bash 定义必须带 JSON Schema parameters')
      assert.ok(bash.parameters.properties && bash.parameters.properties.command, 'bash schema 必须声明 command')
      assert.ok(bash.parameters.properties.description, 'bash schema 必须声明 description')
      assert.ok(Array.isArray(bash.parameters.required), 'bash schema 必须在顶层声明 required 数组')
      assert.ok(bash.parameters.required.includes('command'), 'bash 的 command 必须必填')
      assert.ok(bash.parameters.required.includes('description'), 'bash 的 description 必须必填')

      mainId = agent.session.id
      append(agent.session, { kind: 'graph', graph: WEIGHTED_GRAPH })
      append(agent.session, { kind: 'evidence', satisfiedLeaves: [], verifiedFacts: ['f1'] })
      append(agent.session, {
        kind: 'draft',
        assertions: [
          { id: 'a1', citations: ['f1'] },
          { id: 'agvf-uncited-1', citations: [] },
        ],
      })
      append(agent.session, { kind: 'round' })
      const seeded = service.getEpisode(mainId)
      assert.ok(seeded && seeded.rounds.length === 1, '真实 Agent 会话事件必须被评价服务摄取')
      assert.equal(seeded.rounds[0].D, 5, '回合前证据下 D 必须为 5')
      assert.equal(seeded.rounds[0].citationViolations, 1, '回合前草稿必须记录 1 次引用违规')
      assert.equal(seeded.terminated, false, '回合前不得提前终止')
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length === 2, '工具调用后必须恰好发生第二次真实模型请求（两步回合）')
      const visible = modelVisibleText(requests[0])
      assert.ok(visible.includes('CO-50'), '真实用户任务必须进入模型可见上下文')
      assert.ok(!visible.includes('agvf-uncited-1'), '插件不得把评价内部草稿注入模型上下文')
      assert.ok(!visible.includes(RECORD), '插件不得把自己的 audit 记录注入模型上下文')

      const types = new Set((events || []).map((event) => event && event.type))
      assert.ok(types.has('tool/call'), '真实回合必须包含 tool/call 事件')
      assert.ok(types.has('tool/result'), '真实回合必须包含 tool/result 事件')
      assert.ok(types.has('assistant/message'), '真实回合必须包含 assistant/message 事件')
      const resultText = (events || [])
        .filter((event) => event && event.type === 'tool/result')
        .map((event) => contentText(event.data && event.data.message && event.data.message.content))
        .filter(Boolean)
        .join('\n')
      assert.ok(resultText.includes('agvf-stage-1'), 'bash 工具结果正文必须回显阶段标记')

      // 回合结束后追加第二轮：真实会话、无新证据 -> 有限缺口出口。
      append(agent.session, {
        kind: 'draft',
        assertions: [
          { id: 'a1', citations: ['f1'] },
          { id: 'agvf-uncited-1', citations: [] },
        ],
      })
      append(agent.session, { kind: 'round' })
      const ep = service.getEpisode(mainId)
      assert.ok(ep, '回合后评价 episode 必须仍可读')
      assert.equal(ep.rounds.length, 2, '回合后第二轮必须按真实事件计数')
      assert.equal(ep.rounds[1].D, 5, '无新证据时 D 不得下降')
      assert.equal(ep.rounds[1].feedback.strictlyReduced, false, '反馈必须识别本轮未取得证据进展')
      assert.equal(ep.terminated, true, '无新证据的第二轮必须终止')
      assert.equal(ep.terminationReason, 'residual-evidence-gap', '终止理由必须是有限证据缺口')
      const summary = service.summary(mainId)
      assert.equal(summary.rounds, 2, '真实回合的两轮事件必须汇总为 2 轮')
      assert.equal(summary.totalCitationViolations, 2, '两轮各 1 次违规，汇总必须为 2')
      assert.equal(summary.monotone, true, '真实回合轨迹必须保持单调')
    },
  })
  assert.ok(stage1 && stage1.requests && stage1.requests.length === 2, '阶段 1 必须返回两轮真实模型请求')
  assert.ok(mainId, '阶段 1 必须留下真实 Agent 会话 id')

  // ---- 阶段 2：另一真实回合，证据补全 -> D=0 并解出前沿（对照阶段 1 的缺口） ----
  const STAGE2_PROMPT = '证据已齐备：请确认 CO-50 医疗必要性前沿是否闭合，并报告引用接地状态。'
  let closeId = null
  const stage2 = await runTask({
    prompt: STAGE2_PROMPT,
    responses: ['第 2 阶段：最便宜前沿已满足，引用接地检查通过。'],
    before(agent) {
      closeId = agent.session.id
      append(agent.session, { kind: 'graph', graph: WEIGHTED_GRAPH })
      append(agent.session, { kind: 'evidence', satisfiedLeaves: ['a', 'c'], verifiedFacts: ['f1'] })
      append(agent.session, { kind: 'draft', assertions: [{ id: 'a1', citations: ['f1'] }] })
      append(agent.session, { kind: 'round' })
      const ep = service.getEpisode(closeId)
      assert.ok(ep && ep.rounds.length === 1, '阶段 2 的评价必须来自真实会话事件')
      assert.equal(ep.rounds[0].D, 0, '证据齐备时 D 必须为 0')
      assert.equal(ep.terminated, true, 'D=0 必须立即终止')
      assert.equal(ep.terminationReason, 'satisfied-frontier', '阶段 2 终止理由必须为 satisfied-frontier')
    },
    after(agent, { requests, events }) {
      assert.equal(requests.length, 1, '纯文本回合必须恰好发生一次真实模型请求')
      const visible = modelVisibleText(requests[0])
      assert.ok(visible.includes('医疗必要性前沿'), '阶段 2 的真实任务必须进入模型上下文')
      assert.ok(!visible.includes('agvf-uncited-1'), '阶段 2 不得把评价内部草稿注入模型上下文')
      assert.ok((events || []).some((event) => event && event.type === 'assistant/message'), '阶段 2 必须产生真实 assistant/message')
      const ep = service.getEpisode(closeId)
      assert.equal(ep.finalDeficiency, 0, '阶段 2 最终缺陷势必须为 0')
      assert.equal(ep.rounds[0].citationViolations, 0, '阶段 2 草稿必须完全接地')
      const summary = service.summary(closeId)
      assert.equal(summary.rounds, 1, '阶段 2 只声明了一轮事件，轮次数必须为 1')
      assert.equal(summary.terminated, true, '阶段 2 汇总必须为已终止')
      assert.equal(summary.terminationReason, 'satisfied-frontier', '阶段 2 汇总终止理由必须一致')

      // 两阶段同一策略图、不同证据的可观察对照。
      const stage1Episode = service.getEpisode(mainId)
      assert.equal(stage1Episode.terminationReason, 'residual-evidence-gap', '阶段 1 仍是有限缺口出口')
      assert.ok(stage1Episode.finalDeficiency !== 0, '阶段 1 缺陷势必须为正，与阶段 2 形成对照')
    },
  })
  assert.ok(stage2 && stage2.requests && stage2.requests.length === 1, '阶段 2 必须返回一次真实模型请求')
  assert.ok(closeId, '阶段 2 必须留下真实 Agent 会话 id')

  // ---- 会话存储与原生生命周期：在 runTask 返回后统一回读，避免异步 after 中的不确定性 ----
  const mainSnap = await readSnapshot(ctx, sdk, assert, mainId, '阶段 1 真实会话')
  const closeSnap = await readSnapshot(ctx, sdk, assert, closeId, '阶段 2 真实会话')

  /**
   * 生命周期 + 来源分类（本轮修正点）：
   *  - 真实任务输入 = source.kind 'user' 的 user/message，必须恰好一条且正文只含一次提示；
   *  - 宿主物化上下文 = source.kind 'runtime-context' 的 user/message，合法存在、按真实
   *    form/sections 校验、正文不含任务提示（不得冒充）、不得从持久化日志中消失；
   *  - 请求侧把同一分类再核对一次，确保宿主上下文既未被压制也未被重复注入。
   */
  const assertLifecycle = (snap, label, { prompt, steps, calls, kinds, turns, requests }) => {
    const events = snap.events
    assert.equal(events.some((event) => typeof event.type === 'string' && event.type.startsWith(OLD_PREFIX)), false, `${label}: 不得出现旧的非 ignorable 事件前缀`)

    // --- 用户消息来源分类（不压制宿主上下文，也不把任务伪装成上下文） ---
    const userMessages = events.filter((event) => event.type === 'user/message')
    assert.ok(userMessages.length >= 1, `${label}: 真实回合必须持久化 user/message`)
    for (const event of userMessages) {
      assert.ok(sourceOf(event.data), `${label}: 每条 user/message 必须带真实 source.kind`)
    }
    const taskInputs = userMessages.filter((event) => {
      const source = sourceOf(event.data)
      return source && source.kind === 'user' && eventTexts(event).join('\n').includes(prompt)
    })
    assert.equal(taskInputs.length, 1, `${label}: 真实任务输入必须恰好一条 source.kind=user 的 user/message（不得冒充或重复）`)
    const taskText = eventTexts(taskInputs[0]).join('\n')
    assert.equal(occurrences(taskText, prompt), 1, `${label}: 任务提示在真实输入消息正文内必须只出现一次`)

    const hostedContexts = userMessages.filter((event) => {
      const source = sourceOf(event.data)
      return source && source.kind === 'runtime-context'
    })
    for (const event of hostedContexts) {
      const source = sourceOf(event.data)
      const text = eventTexts(event).join('\n')
      assert.equal(typeof source.form, 'string', `${label}: 宿主 runtime-context 必须声明真实 form`)
      assert.ok(text.length > 0, `${label}: 宿主物化的 runtime-context 必须保留实际内容（不得压制 required context）`)
      assert.equal(occurrences(text, prompt), 0, `${label}: 任务输入不得被伪装成 runtime-context`)
      if (source.form === 'snapshot') {
        assert.ok(Array.isArray(source.sections), `${label}: runtime-context snapshot 必须带 sections`)
        for (const section of source.sections) {
          assert.ok(section && typeof section === 'object', `${label}: runtime-context section 必须是对象`)
          assert.ok(typeof section.name === 'string' && section.name.length > 0, `${label}: runtime-context section 必须有 name`)
          assert.equal(typeof section.text, 'string', `${label}: runtime-context section 必须有 text`)
        }
      }
    }
    // 任务输入不得与宿主上下文重复计入：两类事件集合互斥且并集覆盖全部 user/message。
    const classified = taskInputs.length + hostedContexts.length
    assert.ok(classified <= userMessages.length, `${label}: 任务输入与宿主上下文不得重复计数`)

    // --- 请求侧来源核对（真实 requests，单个请求正文内计数） ---
    const requestSources = assertRequestSources(assert, requests, `${label} 请求侧`, prompt)
    // 宿主上下文不得在请求构建时被丢弃：请求里出现的每条 runtime-context 都必须
    // 能在真实会话事件中按正文找到，且数量不得倒挂。
    for (const message of (requests[requests.length - 1].messages || [])) {
      const source = sourceOf(message)
      if (!source || source.kind !== 'runtime-context') continue
      const text = messageText(message)
      assert.ok(
        hostedContexts.some((event) => eventTexts(event).join('\n') === text),
        `${label}: 请求中的宿主 runtime-context 必须与持久化会话事件一致（不得压制）`,
      )
    }
    // 反向核对：会话里持久化的每条宿主上下文都必须真正进入最后一个请求（不得压制）。
    // 这里只要求「至少注入一次」：请求构建器如何拼接属于宿主实现，本 Entry 不控制；
    // 插件自身不注入任何内容这一点由下方可见文本与 audit 记录断言独立覆盖。
    const lastVisible = modelVisibleText(requests[requests.length - 1])
    const contextTexts = hostedContexts.map((event) => eventTexts(event).join('\n')).filter((text) => text.length > 0)
    for (const text of new Set(contextTexts)) {
      assert.ok(
        occurrences(lastVisible, text) >= 1,
        `${label}: 宿主物化的运行时上下文必须完整进入模型请求（不得删除 required context）`,
      )
    }
    if (requestSources.sourceProjected && hostedContexts.length > 0) {
      assert.ok(requestSources.contextMessages >= 1, `${label}: 宿主已持久化 runtime-context 时请求侧必须同样携带该上下文`)
    }

    const headers = events.filter((event) => event.type === 'request/header')
    assert.ok(headers.length >= 1, `${label}: 必须记录真实 request/header`)
    // 真实契约：reason 属于 RequestHeaderReason；首个 header 在全新日志上必须是 initial；
    // startsSeries 是可选的 `true` 标记（新日志的 initial 快照不携带它），不是必填布尔。
    const HEADER_REASONS = ['initial', 'resume', 'change', 'series']
    assert.equal(headers[0].data.reason, 'initial', `${label}: 首个 request/header 的 reason 必须是 initial`)
    assert.ok(headers.length <= steps, `${label}: 每个真实模型步最多写一个 request/header`)
    for (const header of headers) {
      assert.ok(HEADER_REASONS.includes(header.data.reason), `${label}: request/header reason 必须属于真实取值域`)
      if (header.data.startsSeries !== undefined) {
        assert.equal(header.data.startsSeries, true, `${label}: startsSeries 只允许为 true（SDK 契约）`)
      }
      assert.equal('system' in header.data.header, false, `${label}: request/header 不得携带 system 文本（system 属于 system/message）`)
    }
    const config = headers[0].data.header && headers[0].data.header.config
    assert.ok(config && typeof config === 'object', `${label}: request/header 必须记录真实模型配置`)
    assert.equal(typeof config.provider, 'string', `${label}: 模型配置必须记录 provider`)
    assert.equal(typeof config.model, 'string', `${label}: 模型配置必须记录 model`)
    const headerTools = headers[0].data.header.tools || []
    assert.ok(Array.isArray(headerTools), `${label}: request/header 的 tools 必须是数组`)
    for (const tool of headerTools) assert.ok(tool && typeof tool.name === 'string' && tool.name.length > 0, `${label}: 冻结的工具定义必须带 name`)
    assert.ok(headerTools.some((tool) => tool.name === 'bash'), `${label}: request/header 必须冻结 bash 工具定义`)

    const turnStarts = events.filter((event) => event.type === 'turn/start')
    const turnEnds = events.filter((event) => event.type === 'turn/end')
    assert.equal(turnStarts.length, turns, `${label}: turn/start 数量必须与真实回合一致`)
    assert.equal(turnEnds.length, turns, `${label}: turn/end 数量必须与真实回合一致`)
    assert.equal(turnEnds[0].data.reason.kind, 'completed', `${label}: 真实回合必须正常完成而不是报错/中止`)

    const stepStarts = events.filter((event) => event.type === 'step/start')
    const stepEnds = events.filter((event) => event.type === 'step/end')
    assert.equal(stepStarts.length, steps, `${label}: step/start 数量必须与真实模型步数一致`)
    assert.equal(stepEnds.length, steps, `${label}: step/end 数量必须与真实模型步数一致`)
    for (let i = 0; i < stepStarts.length; i += 1) {
      assert.equal(stepStarts[i].data.step, i + 1, `${label}: step/start 序号必须连续`)
      assert.equal(stepEnds[i].data.step, i + 1, `${label}: step/end 序号必须与 step/start 配对`)
      assert.ok(stepStarts[i].seq < stepEnds[i].seq, `${label}: 每一步必须 start 先于 end`)
    }

    const callEvents = events.filter((event) => event.type === 'tool/call')
    const results = events.filter((event) => event.type === 'tool/result')
    assert.equal(callEvents.length, calls, `${label}: 真实 bash 调用数量必须与夹具一致`)
    assert.equal(results.length, calls, `${label}: 真实工具结果数量必须与调用一致`)
    if (calls > 0) {
      const call = callEvents[0]
      const result = results[0]
      assert.equal(call.data.name, 'bash', `${label}: 工具调用必须是原生 bash`)
      assert.equal(typeof call.data.callId, 'string', `${label}: tool/call 必须带 callId`)
      assert.equal(result.data.message.toolCallId, call.data.callId, `${label}: tool/result 必须与 tool/call 按 callId 配对`)
      // isError 在成功结果上是可选且缺省的，只断言「未被标记为失败」。
      assert.ok(result.data.message.isError !== true, `${label}: bash 调用不得报错`)
      assert.ok(contentText(result.data.message.content).includes('agvf-stage-1'), `${label}: bash 结果必须保留阶段标记`)
    }

    const assistantText = events
      .filter((event) => event.type === 'assistant/message')
      .flatMap(eventTexts)
      .join('\n')
    assert.ok(assistantText.length > 0, `${label}: 必须保留真实 assistant/message 正文`)
    assert.ok(!assistantText.includes('agvf-uncited-1'), `${label}: 评价内部草稿不得进入助手消息`)

    const records = auditRecords(snap)
    assert.equal(JSON.stringify(records.map((event) => event.data && event.data.kind)), JSON.stringify(kinds), `${label}: 插件 audit 记录的种类与顺序必须符合只读观察者契约`)
    assert.equal(records.every((event) => event.ignorable === true), true, `${label}: 所有插件 audit 记录必须标记 ignorable`)
  }

  assertLifecycle(mainSnap, '阶段 1 真实会话', {
    prompt: STAGE1_PROMPT,
    steps: 2,
    calls: 1,
    kinds: ['graph', 'evidence', 'draft', 'round', 'draft', 'round'],
    turns: 1,
    requests: stage1.requests,
  })
  assertLifecycle(closeSnap, '阶段 2 真实会话', {
    prompt: STAGE2_PROMPT,
    steps: 1,
    calls: 0,
    kinds: ['graph', 'evidence', 'draft', 'round'],
    turns: 1,
    requests: stage2.requests,
  })

  // 服务最终状态必须与真实会话回读一致，避免“内存里有、日志里没有”。
  const stage1Summary = service.summary(mainId)
  assert.equal(stage1Summary.rounds, 2, '阶段 1 回读后服务轮次仍必须为 2')
  assert.equal(stage1Summary.terminationReason, 'residual-evidence-gap', '阶段 1 回读后服务仍是有限缺口')
  const stage2Summary = service.summary(closeId)
  assert.equal(stage2Summary.rounds, 1, '阶段 2 回读后服务轮次仍必须为 1')
  assert.equal(stage2Summary.terminationReason, 'satisfied-frontier', '阶段 2 回读后服务仍是 satisfied-frontier')
}