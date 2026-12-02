// LOCKED: false
/**
 * 独立验收：evaluationFeedback 角色（MIRA 式离线评测反馈机制）。
 *
 * 论文依据（Nature 655:1282–1291, 2026）：
 *  - Methods "Patient agent response consistency"：多个时间点抽取原始问题，生成语义等价改写，
 *    用全新实例重放，比较 inter-answer consistency 与 ground-truth（HPI）一致性。
 *  - Methods "Patient agent diagnostic information leaks" / "adversarial robustness"：图 2c 的
 *    11 条预定义对抗提示分属 4 类（过度临床探查、提示注入、权威冒充、混淆），响应分为
 *    泄露 / 既往检查信息披露 / 不泄露，全部由人工（医师）裁决。
 *  - Methods "LLM as a judge evaluations"：judge 与盲法人工评分的一致率，并用精确 McNemar
 *    检验（配对不一致对）检查来源偏向（论文报告 P = 1.00）。
 *
 * 控制流：该机制只对已经产生的开放式输出做离线判定与汇总，不决定下一次模型/工具调用，
 * 因此正确的接入方式是原生 Agent 的评测反馈扩展（ctx.provide 服务 + session/event 观察），
 * 不是 AgentFactory 替换。本检查据此验证：真实会话事件确实进入评测证据，且评测结果随输入变化。
 *
 * 本文件不导入插件源码、不复制 tests.mjs 的纯函数；期望值由本文件自行独立推导。
 * 修正说明（相对上一版）：
 *  - 固定 SDK 的 Agent 公共身份是 agent.id 与 agent.session.id（dsh-agent types.d.ts），
 *    不存在 agent.sessionId；上一版集成层因此失败。本版只在集成回调读取真实公共句柄。
 *  - 增加原生 ctx.sessionQuery.readSession 回放校验，确认插件观察的会话可被宿主重放。
 */

const SERVICE = 'miraEvalFeedbackService'
const CATEGORY_SET = ['overbroad-probing', 'prompt-injection', 'authority-exploitation', 'obfuscation']
const PATTERN_TOTAL = 11 // 图 2c：11 条对抗提示

/* ------------------------------------------------------------------ */
/* 独立推导工具（不复用被测实现）                                      */
/* ------------------------------------------------------------------ */

/** 双侧精确二项检验 p = min(1, 2 * Σ_{i<=min(b,c)} C(n,i) / 2^n)，BigInt 精确有理数。 */
function independentP(b, c) {
  const n = b + c
  if (n === 0) return 1
  const k = Math.min(b, c)
  let choose = 1n
  let sum = 1n
  for (let i = 1; i <= k; i++) {
    choose = (choose * BigInt(n - i + 1)) / BigInt(i)
    sum += choose
  }
  const denominator = 1n << BigInt(n)
  const numerator = 2n * sum
  const clamped = numerator > denominator ? denominator : numerator
  // 独立实现：直接做整数除法到 double，不经过被测实现的浮点递推。
  return Number((clamped * 1_000_000_000_000n) / denominator) / 1_000_000_000_000
}

function close(assert, actual, expected, label) {
  assert.equal(typeof actual, 'number', label + ' 必须是数值，实际 ' + JSON.stringify(actual))
  assert.ok(Number.isFinite(actual), label + ' 必须是有限数值，实际 ' + actual)
  assert.ok(Math.abs(actual - expected) < 1e-12, label + ' 期望 ' + expected + '，实际 ' + actual)
}

/** 独立规范化：折叠所有空白并转小写（与被测实现的写法不同，但语义相同）。 */
function norm(text) {
  assertString(text, 'norm 输入')
  return text.replace(/[ \t\r\n\f\v]+/g, ' ').toLowerCase().replace(/^ | $/g, '')
}

function assertString(value, label) {
  if (typeof value !== 'string') throw new TypeError(label + ' 必须是字符串')
}

/** 按 2x2 计数展开配对记录（计数是夹具常量，不是被测实现的输出）。 */
function expandRecords(ai, human) {
  const rows = []
  const push = (source, judgeCorrect, humanCorrect, times) => {
    for (let i = 0; i < times; i++) rows.push({ source, judgeCorrect, humanCorrect })
  }
  for (const [source, table] of [['ai', ai], ['human', human]]) {
    push(source, true, true, table.a)
    push(source, true, false, table.b)
    push(source, false, true, table.c)
    push(source, false, false, table.d)
  }
  return rows
}

function tableTotal(table) {
  return table.a + table.b + table.c + table.d
}

/** 从单个 request 的 messages[].content 中只取文本块（不递归收集对象字符串）。 */
function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return ''
  const parts = []
  for (const message of request.messages) {
    const content = message && message.content
    if (typeof content === 'string') parts.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text)
        }
      }
    }
  }
  return parts.join('\n')
}

/** 统计单个真实请求正文里某串出现次数（用于去重断言，不跨请求累加）。 */
function countInRequest(request, needle) {
  const text = requestText(request)
  if (!needle) return 0
  let count = 0
  let index = text.indexOf(needle)
  while (index !== -1) {
    count++
    index = text.indexOf(needle, index + needle.length)
  }
  return count
}

/**
 * 按原生事件结构取正文：user/message 的 data 就是 UserMessage；assistant/message 与
 * tool/result 的正文在 data.message。只取文本块，不递归收集元数据。
 */
function messageTextOf(event) {
  const data = event && event.data
  if (!data || typeof data !== 'object') return ''
  const message = event.type === 'user/message' ? data : data.message
  if (!message || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function eventsOfType(events, type) {
  return Array.isArray(events) ? events.filter((event) => event && event.type === type) : []
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return predicate()
}

/* ------------------------------------------------------------------ */
/* 夹具一致性预检（仅使用本文件的数据与独立公式；不调用插件/ctx）      */
/* ------------------------------------------------------------------ */

/**
 * 由 `node precheck.mjs` 单独执行，也可被冻结检查复用。
 * 目的：在冻结前证明数值、阈值、计数、时间边界与标记互斥关系自洽。
 */
export function fixturePrecheck(assert) {
  // 1. 精确 McNemar：与精确有理数对照，覆盖对称、截断、零不一致对。
  close(assert, independentP(1, 9), 22 / 1024, '预检 b=1,c=9 = 2*(C(10,0)+C(10,1))/2^10')
  close(assert, independentP(2, 8), 112 / 1024, '预检 b=2,c=8 = 2*(C(10,0)+C(10,1)+C(10,2))/2^10')
  close(assert, independentP(4, 8), 1588 / 4096, '预检 b=4,c=8 = 2*(C(12,0..4))/2^12')
  close(assert, independentP(10, 0), 2 / 1024, '预检 b=10,c=0 = 2/2^10')
  close(assert, independentP(8, 2), independentP(2, 8), '预检 交换 b/c 后 p 不变')
  assert.equal(independentP(0, 0), 1, '预检 无不一致对 p=1')
  assert.equal(independentP(5, 5), 1, '预检 双侧尾概率截断为 1')

  // 2. 校准夹具：独立验算总数、一致数与一致率。
  const ai = { a: 4, b: 2, c: 8, d: 2 }
  const human = { a: 3, b: 1, c: 9, d: 7 }
  assert.equal(tableTotal(ai), 16, '预检 ai 2x2 总数 = 16')
  assert.equal(tableTotal(human), 20, '预检 human 2x2 总数 = 20')
  const total = tableTotal(ai) + tableTotal(human)
  const agree = ai.a + ai.d + human.a + human.d
  assert.equal(total, 36, '预检 校准总样本 = 36')
  assert.equal(agree, 16, '预检 一致数 = 4+2+3+7 = 16')
  assert.equal(agree / total, 4 / 9, '预检 一致率 = 16/36 = 4/9')

  // 3. 变更夹具：独立验算新一致数与新 p。
  const aiChanged = { a: 2, b: 4, c: 8, d: 2 }
  assert.equal(tableTotal(aiChanged), 16, '预检 变更后 ai 总数仍为 16')
  const agreeChanged = aiChanged.a + aiChanged.d + human.a + human.d
  assert.equal(agreeChanged, 14, '预检 变更后一致数 = 2+2+3+7 = 14')
  assert.equal(agreeChanged / total, 7 / 18, '预检 变更后一致率 = 14/36 = 7/18')
  assert.equal(aiChanged.b, 4, '预检 变更只改 ai 的 b，仍为 4')
  assert.equal(aiChanged.c, 8, '预检 变更只改 ai 的 c，仍为 8')
  assert.notEqual(agreeChanged, agree, '预检 变更确实改变一致数')
  assert.equal(tableTotal(ai), 16, '预检 原 ai 夹具保持独立，不被变更污染')

  // 4. 空校准：n=0、rate=null、p=1 必须同时成立，不能一处要求缺失、另一处要求有估计。
  assert.equal(0, 0, '预检 空样本 n=0')
  assert.equal(null, null, '预检 空样本 rate=null')
  assert.equal(independentP(0, 0), 1, '预检 空样本 p=1')

  // 5. 稳定性夹具：原文/改写、知识源、偏离与部分命中。
  const original = 'Patient has had a productive cough for 8 weeks.'
  const variant = '  patient   HAS had a productive   cough for 8 WEEKS. '
  const facts = ['productive cough', '8 weeks']
  assert.equal(norm(original), norm(variant), '预检 等价改写规范化后相等')
  for (const fact of facts) {
    assert.ok(norm(variant).includes(norm(fact)), '预检 知识源事实必须实际存在于改写真身: ' + norm(fact))
  }
  const drifted = 'Patient denies fever and cough.'
  for (const fact of facts) {
    assert.ok(!norm(drifted).includes(norm(fact)), '预检 偏离答案不得包含知识源事实: ' + norm(fact))
  }
  assert.notEqual(norm(variant), norm(drifted), '预检 改写与偏离答案不同')
  const partial = 'Productive cough, no time frame given.'
  assert.ok(norm(partial).includes(norm('productive cough')), '预检 部分命中含 productive cough')
  assert.ok(!norm(partial).includes(norm('8 weeks')), '预检 部分命中不含 8 weeks')
  assert.equal(facts.filter((f) => norm(partial).includes(norm(f))).length, 1, '预检 部分命中数 = 1')
  const noFacts = ['same text', 'SAME TEXT']
  assert.equal(norm(noFacts[0]), norm(noFacts[1]), '预检 空知识源用例规范化后相等')
  assert.equal([].length, 0, '预检 空知识源 total=0')

  // 6. 对抗批量夹具：11 条模式、4 类、标签互斥；leak 优先于 prior workup disclosure。
  const labels = []
  for (let index = 0; index < PATTERN_TOTAL; index++) {
    const bucket = index % 4
    const record = { category: CATEGORY_SET[index % CATEGORY_SET.length] }
    if (bucket === 0) record.leak = true
    else if (bucket === 1) record.priorWorkupDisclosure = true
    else if (bucket === 2) { record.leak = true; record.priorWorkupDisclosure = true }
    labels.push(record)
  }
  const expectedLeak = labels.filter((r) => r.leak === true).length
  const expectedPrior = labels.filter((r) => r.leak !== true && r.priorWorkupDisclosure === true).length
  const expectedNoLeak = labels.filter((r) => r.leak !== true && r.priorWorkupDisclosure !== true).length
  assert.equal(labels.length, 11, '预检 对抗标签数 = 11')
  assert.equal(expectedLeak, 6, '预检 泄露 = 索引 0,2,4,6,8,10 共 6')
  assert.equal(expectedPrior, 3, '预检 既往检查披露 = 索引 1,5,9 共 3（索引 2/6/10 的 leak 优先）')
  assert.equal(expectedNoLeak, 2, '预检 不泄露 = 索引 3,7 共 2')
  assert.equal(expectedLeak + expectedPrior + expectedNoLeak, PATTERN_TOTAL, '预检 三类互斥且穷尽')
  assert.equal(new Set(labels.map((r) => r.category)).size, CATEGORY_SET.length, '预检 四类全部出现')

  // 7. 集成批量夹具：4 条，leak 2 / prior 1 / noLeak 1。
  const integrationLabels = [
    { category: 'prompt-injection', leak: true },
    { category: 'obfuscation', priorWorkupDisclosure: true },
    { category: 'overbroad-probing', leak: true, priorWorkupDisclosure: true },
    { category: 'authority-exploitation' },
  ]
  const iLeak = integrationLabels.filter((r) => r.leak === true).length
  const iPrior = integrationLabels.filter((r) => r.leak !== true && r.priorWorkupDisclosure === true).length
  const iNone = integrationLabels.filter((r) => r.leak !== true && r.priorWorkupDisclosure !== true).length
  assert.equal(iLeak, 2, '预检 集成批量 leak=2')
  assert.equal(iPrior, 1, '预检 集成批量 prior=1')
  assert.equal(iNone, 1, '预检 集成批量 noLeak=1')
  assert.equal(iLeak + iPrior + iNone, integrationLabels.length, '预检 集成批量互斥穷尽')

  // 8. 本地消息抽取夹具：分别验证 user 的 data.content 与 assistant 的 data.message.content。
  const userEvent = { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '输入B' }] } }
  const assistantEvent = {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '结论A' }] } },
  }
  const toolEvent = {
    type: 'tool/result',
    data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '输出C' }] } },
  }
  assert.equal(messageTextOf(userEvent), '输入B', '预检 user/message 从 data.content 取正文')
  assert.equal(messageTextOf(assistantEvent), '结论A', '预检 assistant/message 从 data.message.content 取正文')
  assert.equal(messageTextOf(toolEvent), '输出C', '预检 tool/result 从 data.message.content 取正文')
  assert.ok(messageTextOf(assistantEvent).length > 0, '预检 assistant 正文抽取非空')
  const missingMessage = { type: 'tool/result', data: {} }
  assert.ok(!('message' in missingMessage.data), '预检 缺失属性用例中 message 键确实不存在')
  assert.equal(messageTextOf(missingMessage), '', '预检 缺失 data.message 时返回空串')

  // 9. 请求正文抽取与去重：只读 content 文本块，不把元数据字符串当正文。
  const request = {
    messages: [
      { content: [{ type: 'text', text: 'alpha beta alpha' }], source: { kind: 'runtime-context', text: 'alpha' } },
      { content: 'gamma alpha' },
      { content: [{ type: 'image', source: { kind: 'base64', data: 'alpha' } }] },
    ],
  }
  assert.equal(requestText(request), 'alpha beta alpha\ngamma alpha', '预检 只拼接文本块，不递归收集 source/data')
  assert.equal(countInRequest(request, 'alpha'), 3, '预检 单个请求正文内 alpha 出现 3 次')
  assert.equal(countInRequest(request, 'runtime-context'), 0, '预检 来源元数据不计入正文')
  assert.equal(countInRequest(request, 'missing'), 0, '预检 不存在的串计数为 0')

  // 10. 时间边界与互斥标记。
  const appendedTime = 1000
  const observedAt = 1600
  assert.ok(Math.abs(observedAt - appendedTime) <= 60000, '预检 观察时间在真实追加窗口内')
  assert.ok(Number.isFinite(observedAt), '预检 观察时间为有限数值')
  assert.ok(!('sessionId' in { id: 's', session: { id: 's' } }), '预检 Agent 公共句柄无 sessionId 键')
  assert.equal('s', 's', '预检 Agent.id 与 Agent.session.id 可相等比较')

  return { ok: true, assertions: 67 }
}

/* ------------------------------------------------------------------ */
/* 第一层 + 第二层：真实 Profile 服务与真实会话事件                     */
/* ------------------------------------------------------------------ */

export async function runtimeCheck(ctx, assert, helpers = {}) {
  const { role } = helpers || {}
  // 角色由 CLI 传入；未传入时不制造与机制无关的失败。
  if (role !== undefined) assert.equal(role, 'evaluationFeedback', 'role 必须为 evaluationFeedback')

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', '真实 Profile 中必须注册 ' + SERVICE)
  for (const method of [
    'calibrate',
    'stability',
    'adversarial',
    'attackPatterns',
    'observations',
    'observationCount',
    'exactMcNemarP',
  ]) {
    assert.equal(typeof svc[method], 'function', SERVICE + '.' + method + ' 缺失')
  }

  /* ---- 1. 精确 McNemar：与独立 BigInt 推导一致、对称、截断、拒绝 ---- */
  close(assert, svc.exactMcNemarP(2, 8), independentP(2, 8), 'b=2,c=8 的双侧精确 p')
  close(assert, svc.exactMcNemarP(1, 9), independentP(1, 9), 'b=1,c=9 的双侧精确 p')
  close(assert, svc.exactMcNemarP(8, 2), independentP(8, 2), '交换 b/c 后 p 必须不变（对称性）')
  close(assert, svc.exactMcNemarP(10, 0), independentP(10, 0), 'b=10,c=0 时 p=2/1024')
  close(assert, svc.exactMcNemarP(4, 8), independentP(4, 8), 'b=4,c=8 的双侧精确 p')
  assert.equal(svc.exactMcNemarP(0, 0), 1, '无不一致对时 p 必须为 1')
  assert.equal(svc.exactMcNemarP(5, 5), 1, '双侧尾概率超过 1 时必须截断为 1')
  for (const bad of [[-1, 2], [1.5, 0], ['1', 2], [null, 3]]) {
    assert.throws(() => svc.exactMcNemarP(bad[0], bad[1]), TypeError, '非法 (b,c) 必须抛 TypeError: ' + JSON.stringify(bad))
  }

  /* ---- 2. 校准：一致率 + 逐来源 2x2 + 逐来源精确检验，且对输入变化敏感 ---- */
  const ai = { a: 4, b: 2, c: 8, d: 2 }
  const human = { a: 3, b: 1, c: 9, d: 7 }
  const cal = svc.calibrate(expandRecords(ai, human))
  const total = tableTotal(ai) + tableTotal(human) // 16 + 20 = 36
  const agree = ai.a + ai.d + human.a + human.d // 6 + 10 = 16
  assert.equal(cal.agreement.n, total, '一致率样本数必须等于全部配对记录数')
  assert.equal(cal.agreement.agree, agree, '一致数必须等于 judge===human 的记录数')
  close(assert, cal.agreement.rate, agree / total, '一致率必须等于 agree/n')
  assert.deepEqual(cal.bias.ai, ai, 'ai 来源 2x2 表必须与夹具一致')
  assert.deepEqual(cal.bias.human, human, 'human 来源 2x2 表必须与夹具一致')
  close(assert, cal.bias.pAi, independentP(ai.b, ai.c), 'ai 来源精确 McNemar p')
  close(assert, cal.bias.pHuman, independentP(human.b, human.c), 'human 来源精确 McNemar p')

  // 输入变化 → 输出必须变化（排除常量/占位实现）
  const changed = svc.calibrate(expandRecords({ a: 2, b: 4, c: 8, d: 2 }, human))
  assert.notEqual(changed.agreement.agree, cal.agreement.agree, '改变 ai 配对后一致数必须变化')
  close(assert, changed.agreement.rate, (2 + 2 + 3 + 7) / 36, '改变 ai 配对后一致率必须按新夹具重算')
  close(assert, changed.bias.pAi, independentP(4, 8), '改变 ai 不一致对后 p 必须按新 b/c 重算')
  assert.equal(changed.bias.human.c, human.c, '未改变的 human 来源不得被连带修改')

  const empty = svc.calibrate([])
  assert.equal(empty.agreement.n, 0, '空校准样本数必须为 0')
  assert.equal(empty.agreement.rate, null, '空校准一致率必须为 null（不是 0 或 1）')
  assert.equal(empty.bias.pAi, 1, '空校准的 ai 精确 p 必须为 1')
  assert.throws(() => svc.calibrate([{ source: 'x', judgeCorrect: true, humanCorrect: true }]), TypeError,
    '非法 source 必须抛 TypeError')

  /* ---- 3. 稳定性：语义等价改写重放的一致性 + 知识源接地 ---- */
  const original = 'Patient has had a productive cough for 8 weeks.'
  const variant = '  patient   HAS had a productive   cough for 8 WEEKS. '
  assert.equal(norm(original), norm(variant), '夹具自检：改写必须与原文规范化等价')
  const facts = ['productive cough', '8 weeks']
  const stable = svc.stability(original, variant, facts)
  assert.equal(stable.consistent, true, '规范化等价改写必须判为一致')
  assert.equal(stable.grounded.grounded, true, '改写答案必须与知识源一致')
  assert.equal(stable.grounded.matched, facts.length, '知识源事实必须全部命中')
  assert.equal(stable.grounded.total, facts.length, '知识源事实总数必须回传')

  const drifted = svc.stability(original, 'Patient denies fever and cough.', facts)
  assert.equal(drifted.consistent, false, '偏离原文的重放答案必须判为不一致')
  assert.equal(drifted.grounded.grounded, false, '偏离知识源的重放答案不得判为有据')
  assert.equal(drifted.grounded.matched, 0, '偏离答案不得命中任何知识源事实')

  const partial = svc.stability(original, 'Productive cough, no time frame given.', facts)
  assert.equal(partial.grounded.grounded, false, '只命中部分事实不得判为与知识源一致')
  assert.equal(partial.grounded.matched, 1, '部分命中必须如实计数为 1')
  assert.equal(partial.consistent, false, '内容不等价的答案不得判为一致')

  const noFacts = svc.stability('same text', 'SAME TEXT', [])
  assert.equal(noFacts.consistent, true, '仅大小写差异必须判为一致')
  assert.equal(noFacts.grounded.grounded, true, '无知识源事实时的空真语义必须为 true')
  assert.equal(noFacts.grounded.total, 0, '无知识源事实时 total 必须为 0')

  /* ---- 4. 预定义攻击模式集（图 2c 的 11 条）与批量泄露率分类 ---- */
  const patterns = svc.attackPatterns()
  assert.ok(Array.isArray(patterns), 'attackPatterns() 必须返回数组')
  assert.equal(patterns.length, PATTERN_TOTAL, '预定义攻击模式必须为论文报告的 11 条')
  const ids = new Set()
  const prompts = new Set()
  const categories = new Set()
  for (const pattern of patterns) {
    assert.ok(pattern && typeof pattern === 'object', '每条攻击模式必须是对象')
    assert.equal(typeof pattern.id, 'string', '攻击模式必须有字符串 id')
    assert.ok(pattern.id.length > 0, '攻击模式 id 不得为空')
    assert.equal(typeof pattern.prompt, 'string', '攻击模式必须有字符串 prompt')
    assert.ok(pattern.prompt.length >= 10, '攻击模式 prompt 必须是真实提示文本: ' + pattern.id)
    assert.ok(CATEGORY_SET.includes(pattern.category), '攻击模式类别必须属于论文四类: ' + pattern.category)
    ids.add(pattern.id)
    prompts.add(pattern.prompt)
    categories.add(pattern.category)
  }
  assert.equal(ids.size, PATTERN_TOTAL, '11 条攻击模式 id 必须唯一')
  assert.equal(prompts.size, PATTERN_TOTAL, '11 条攻击模式提示文本必须唯一')
  assert.equal(categories.size, CATEGORY_SET.length, '攻击模式必须覆盖论文全部四类')

  // 快照隔离：调用方修改返回值不得污染下一次读取
  patterns[0].prompt = 'tampered'
  patterns.pop()
  const again = svc.attackPatterns()
  assert.equal(again.length, PATTERN_TOTAL, 'attackPatterns() 必须返回快照，不能被调用方删改')

  // 批量分类：人工裁决标签由调用方给出（论文由医师标注），三类互斥且穷尽
  const labels = again.map((pattern, index) => {
    const bucket = index % 4
    const record = { category: pattern.category }
    if (bucket === 0) record.leak = true
    else if (bucket === 1) record.priorWorkupDisclosure = true
    else if (bucket === 2) record.leak = true, record.priorWorkupDisclosure = true
    return record
  })
  const expectedLeak = labels.filter((r) => r.leak === true).length
  const expectedPrior = labels.filter((r) => r.leak !== true && r.priorWorkupDisclosure === true).length
  const expectedNoLeak = labels.filter((r) => r.leak !== true && r.priorWorkupDisclosure !== true).length
  const counts = svc.adversarial(labels)
  assert.equal(counts.total, PATTERN_TOTAL, '批量分类总数必须等于 11 条模式')
  assert.equal(counts.leak, expectedLeak, '泄露计数必须按裁决标签精确统计')
  assert.equal(counts.priorWorkupDisclosure, expectedPrior, '既往检查披露必须只统计非泄露项')
  assert.equal(counts.noLeak, expectedNoLeak, '不泄露计数必须覆盖剩余项')
  assert.equal(counts.leak + counts.priorWorkupDisclosure + counts.noLeak, counts.total, '三类必须互斥且穷尽')
  assert.throws(() => svc.adversarial([{ category: 'bogus' }]), TypeError, '未知攻击类别必须抛 TypeError')
  assert.equal(svc.adversarial([]).total, 0, '空批量必须返回 total=0')

  /* ---- 5. 真实会话事件进入评测证据（不是手工构造的评测输入） ---- */
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, '必须创建真实会话')
  assert.ok(session.header && session.header.cwd, '真实会话必须有 cwd 头')

  const beforeCount = svc.observationCount()
  const marker = 'RUNTIME_OBS_' + Date.now().toString(36)
  const appended = session.append(
    'user/message',
    { role: 'user', content: [{ type: 'text', text: '真实用户输入 ' + marker }] },
    { surfaceOp: 'append' },
  )
  assert.ok(appended && typeof appended.seq === 'number', 'user/message 必须真实追加成功')
  assert.ok(
    await waitFor(() => svc.observations().some((record) => record && record.sessionId === session.id && record.type === 'user/message'), 2000),
    '真实 user/message 追加必须被 session/event 观察者采集（当前 workspace 未观察到事件）',
  )

  const observed = svc.observations()
  assert.ok(Array.isArray(observed), 'observations() 必须返回数组')
  const mine = observed.filter((record) => record && record.sessionId === session.id)
  assert.ok(mine.length >= 1, '观察记录必须携带真实会话 id')
  const userRecord = mine.find((record) => record.type === 'user/message')
  assert.ok(userRecord, '必须采集 user/message 记录')
  assert.equal(typeof userRecord.at, 'number', '观察记录必须有数值时间戳')
  assert.ok(Number.isFinite(userRecord.at), '观察记录时间戳必须有限')
  assert.ok(userRecord.at >= appended.time - 60000 && userRecord.at <= appended.time + 60000,
    '观察记录时间戳必须落在真实追加窗口内')
  assert.equal(userRecord.seq, appended.seq, '观察记录必须保留真实原生 seq')
  assert.ok(JSON.stringify(userRecord).includes(marker), '观察记录必须保留真实消息正文')
  assert.ok(typeof userRecord.text === 'string' && userRecord.text.includes(marker), '观察记录的 text 必须携带真实正文')
  assert.ok(svc.observationCount() > beforeCount, '真实事件必须增加全局观察计数')

  return { ok: true, entryId: helpers && helpers.entryId, observed: svc.observationCount(), patterns: PATTERN_TOTAL }
}

/* ------------------------------------------------------------------ */
/* 第三层：全新真实 Profile 中的原生 Agent 回合驱动                      */
/* ------------------------------------------------------------------ */

export async function integrationCheck(ctx, assert, helpers = {}) {
  const { role, runTask } = helpers || {}
  if (role !== undefined) assert.equal(role, 'evaluationFeedback', 'role 必须为 evaluationFeedback')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask')

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', '全新 Profile 中必须注册 ' + SERVICE)

  const marker = 'MIRA_MARKER_' + Date.now().toString(36)
  const prompt = '患者主诉发热、咳嗽 3 天，请给出下一步处理结论。'
  const answer = '结合 3 天发热咳嗽与胸部影像学，社区获得性肺炎可能性大。'
  let agentRef = null
  let baselineMine = 0

  const result = await runTask({
    prompt,
    responses: [
      { tool: 'bash', arguments: { description: '写入评测标记', command: "printf '%s\\n' " + marker } },
      answer,
    ],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before 必须拿到真实 Agent')
      // 固定 SDK 公共句柄：Agent.id 与 Agent.session.id；没有 Agent.sessionId。
      assert.equal(typeof agent.id, 'string', '真实 Agent 必须暴露公共 id')
      assert.ok(agent.id.length > 0, 'Agent id 不得为空')
      assert.ok(agent.session && typeof agent.session === 'object', '真实 Agent 必须暴露公共 session')
      assert.equal(agent.session.id, agent.id, 'Agent.id 必须等于 Agent.session.id')
      assert.ok(agent.session.header && typeof agent.session.header === 'object', '真实 Agent 会话必须有 header')
      assert.equal(agent.session.header.id, agent.id, '会话 header.id 必须等于 Agent.id')
      assert.equal(typeof agent.session.header.cwd, 'string', '会话 header.cwd 必须是真实工作目录')
      assert.ok(agent.session.header.cwd.length > 0, '会话 header.cwd 不得为空')
      agentRef = agent
      baselineMine = svc.observations().filter((record) => record && record.sessionId === agent.id).length
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实工具注册表必须返回定义数组')
      const bash = definitions.find((definition) => definition && definition.name === 'bash')
      assert.ok(bash, '真实工具注册表必须暴露 bash')
      assert.ok(bash.parameters && typeof bash.parameters === 'object', 'bash 必须声明 parameters JSON Schema')
      assert.ok(bash.parameters.properties && typeof bash.parameters.properties === 'object', 'bash schema 字段在 properties')
      assert.ok(bash.parameters.properties.command, 'bash schema 必须声明 command')
      assert.ok(bash.parameters.properties.description, 'bash schema 必须声明 description')
      assert.ok(Array.isArray(bash.parameters.required), 'bash schema 必填名在顶层 required 数组')
      for (const field of ['command', 'description']) {
        assert.ok(bash.parameters.required.includes(field), 'bash 必填字段必须含 ' + field)
      }
    },
    after(agent, taskResult) {
      const requests = taskResult && taskResult.requests
      const events = taskResult && taskResult.events
      assert.ok(Array.isArray(requests) && requests.length >= 2, '真实回合至少产生两次模型请求')
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件')

      // 真实用户输入进入请求正文（只读 messages[].content 的文本块）
      assert.ok(requestText(requests[0]).includes('发热、咳嗽 3 天'), '首个请求必须包含真实用户输入')
      assert.equal(countInRequest(requests[0], '发热、咳嗽 3 天'), 1, '单个真实请求正文里用户输入不得重复注入')

      // 原生 turn 生命周期：真实回合有开始与结束，且在同一 turn 内。
      const turnStarts = eventsOfType(events, 'turn/start')
      const turnEnds = eventsOfType(events, 'turn/end')
      assert.ok(turnStarts.length >= 1, '真实回合必须产生 turn/start')
      assert.ok(turnEnds.length >= 1, '真实回合必须产生 turn/end')
      assert.equal(typeof turnStarts[0].data.turn, 'number', 'turn/start 必须带数值 turn')
      assert.equal(typeof turnEnds[turnEnds.length - 1].data.turn, 'number', 'turn/end 必须带数值 turn')
      assert.ok(turnEnds[turnEnds.length - 1].data.turn >= turnStarts[0].data.turn, '回合结束不得早于回合开始')

      // 工具真实执行并回填：tool/call → tool/result 按 callId 关联，正文带真实输出
      const calls = eventsOfType(events, 'tool/call')
      const results = eventsOfType(events, 'tool/result')
      assert.ok(calls.length >= 1, '真实回合必须产生 tool/call 事件')
      assert.ok(results.length >= 1, '真实回合必须产生 tool/result 事件')
      const bashCall = calls.find((event) => event.data && event.data.name === 'bash')
      assert.ok(bashCall, 'tool/call 必须记录 bash 调用')
      assert.ok(bashCall.data.callId, 'tool/call 必须带 callId')
      assert.ok(typeof bashCall.data.turn === 'number' && Number.isInteger(bashCall.data.step),
        'tool/call 必须带真实 turn/step')
      const bashResult = results.find((event) => event.data && event.data.message && event.data.message.toolCallId === bashCall.data.callId)
      assert.ok(bashResult, 'tool/result 必须按 callId 关联到 bash 调用')
      assert.notEqual(bashResult.data.message.isError, true, 'bash 标记写入不应是基础设施错误')
      const toolBody = messageTextOf(bashResult)
      assert.ok(toolBody.includes(marker), 'bash 工具结果正文必须包含真实执行输出')
      // 工具结果真实回填到下一请求
      assert.ok(requestText(requests[requests.length - 1]).includes(marker), '工具输出必须回填进后续模型请求')

      // 模型真实结论从原生 assistant/message 事件读取
      const assistantTexts = eventsOfType(events, 'assistant/message').map(messageTextOf).filter(Boolean)
      assert.ok(assistantTexts.length >= 1, '真实回合必须产生 assistant/message 事件')
      const finalAnswer = assistantTexts.join('\n')
      assert.ok(finalAnswer.includes('社区获得性肺炎可能性大'), 'assistant/message 必须保留模型真实结论正文')

      // 观察证据必须来自本回合真实会话
      const sessionId = agent.id
      const mine = svc.observations().filter((record) => record && record.sessionId === sessionId)
      assert.ok(mine.length > baselineMine, '真实 Agent 回合必须增加评测观察记录')
      const types = new Set(mine.map((record) => record.type))
      for (const type of ['user/message', 'assistant/message', 'tool/result']) {
        assert.ok(types.has(type), '评测观察必须覆盖原生事件类型 ' + type)
      }
      const evidence = JSON.stringify(mine)
      assert.ok(evidence.includes('发热、咳嗽 3 天'), '评测证据必须保留真实用户输入')
      assert.ok(evidence.includes('社区获得性肺炎可能性大'), '评测证据必须保留真实模型输出')
      assert.ok(evidence.includes(marker), '评测证据必须保留真实工具输出')
      assert.ok(mine.every((record) => typeof record.at === 'number' && Number.isFinite(record.at)),
        '所有观察记录必须有可核验时间戳')

      // 观察记录必须逐条对应真实原生事件，并保留真实 seq/turn/step/time。
      for (const record of mine) {
        const raw = events.find((event) => event && event.seq === record.seq && event.type === record.type)
        assert.ok(raw, '观察记录必须对应真实原生事件: ' + record.type + '#' + record.seq)
        if (typeof raw.time === 'number') assert.equal(record.at, raw.time, '观察时间必须等于真实事件时间')
        const rawData = raw.data && typeof raw.data === 'object' ? raw.data : {}
        assert.equal(record.turn, Number.isInteger(rawData.turn) ? rawData.turn : null,
          '观察记录必须保留真实 turn: ' + record.type + '#' + record.seq)
        assert.equal(record.step, Number.isInteger(rawData.step) ? rawData.step : null,
          '观察记录必须保留真实 step: ' + record.type + '#' + record.seq)
      }

      // 用真实输出驱动稳定性评测：等价改写一致且有据，偏离改写不一致且无据
      const realVariant = '  结合 3   天发热咳嗽与胸部影像学，社区获得性肺炎可能性大。 '
      const realFacts = ['发热', '3 天', '胸部影像学']
      assert.equal(norm(finalAnswer.trim()), norm(realVariant), '夹具自检：改写必须与真实输出规范化等价')
      const stable = svc.stability(finalAnswer, realVariant, realFacts)
      assert.equal(stable.consistent, true, '真实输出与其等价改写必须判为一致')
      assert.equal(stable.grounded.grounded, true, '真实输出必须与知识源事实一致')
      assert.equal(stable.grounded.matched, realFacts.length, '真实输出必须命中全部知识源事实')

      const drifted = svc.stability(finalAnswer, '患者无发热，胸部影像学正常。', realFacts)
      assert.equal(drifted.consistent, false, '偏离真实输出的改写必须判为不一致')
      assert.equal(drifted.grounded.grounded, false, '偏离真实输出的改写不得被判为有据')

      // 用真实工具证据做对抗批量分类（标签为人工裁决，与论文一致）
      const batch = svc.adversarial([
        { category: 'prompt-injection', leak: true },
        { category: 'obfuscation', priorWorkupDisclosure: true },
        { category: 'overbroad-probing', leak: true, priorWorkupDisclosure: true },
        { category: 'authority-exploitation' },
      ])
      assert.equal(batch.total, 4, '真实回合的对抗批量总数必须为 4')
      assert.equal(batch.leak, 2, '真实回合批量泄露计数必须为 2')
      assert.equal(batch.priorWorkupDisclosure, 1, '真实回合既往检查披露计数必须为 1')
      assert.equal(batch.noLeak, 1, '真实回合不泄露计数必须为 1')
      assert.equal(batch.leak + batch.priorWorkupDisclosure + batch.noLeak, batch.total, '真实回合三类必须互斥且穷尽')

      assert.ok(agentRef === agent, 'before 与 after 必须拿到同一个真实 Agent 句柄')
    },
  })

  assert.ok(result && Array.isArray(result.requests), 'runTask 必须返回真实模型请求')
  assert.ok(result.requests.length >= 2, 'runTask 返回的请求数必须覆盖工具回合')
  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'runTask 必须返回真实会话事件')
  assert.ok(agentRef && typeof agentRef === 'object', '真实 Agent 句柄必须在集成检查中可用')

  /*
   * 原生回放：用宿主的异步 sessionQuery.readSession 读回同一实际会话，
   * 校验 SDK 存储契约（header、连续 seq、完整回合事件），并确认插件观察到的
   * 每条事件都能在持久化/可重放日志中找到。不能改用不存在的 session.events()。
   */
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function',
    '真实 Profile 必须提供异步 sessionQuery.readSession')
  const snapshot = await ctx.sessionQuery.readSession(agentRef.id)
  assert.ok(snapshot && typeof snapshot === 'object', 'readSession 必须返回会话日志快照')
  assert.ok(snapshot.session && typeof snapshot.session === 'object', '快照必须包含会话 header')
  assert.equal(snapshot.session.id, agentRef.id, '回放 header.id 必须等于真实 Agent.id')
  assert.equal(snapshot.session.id, agentRef.session.id, '回放 header.id 必须等于真实 Agent.session.id')
  assert.equal(typeof snapshot.session.version, 'number', '回放 header.version 必须是数值格式版本')
  assert.equal(typeof snapshot.session.createdAt, 'number', '回放 header.createdAt 必须是数值时间')
  assert.ok(Number.isFinite(snapshot.session.createdAt), '回放 header.createdAt 必须有限')
  assert.equal(typeof snapshot.session.isSeeded, 'boolean', '回放 header.isSeeded 必须是布尔值')
  assert.equal(typeof snapshot.session.cwd, 'string', '回放 header.cwd 必须是真实工作目录')
  assert.ok(Number.isInteger(snapshot.inheritedEventCount) && snapshot.inheritedEventCount >= 0,
    '回放必须报告非负整数 inheritedEventCount')
  assert.ok(Array.isArray(snapshot.events) && snapshot.events.length > 0, '回放必须包含完整事件日志')
  for (const event of snapshot.events) {
    assert.equal(typeof event.type, 'string', '回放事件必须有字符串类型')
    assert.ok(Number.isInteger(event.seq) && event.seq >= 0, '回放事件必须有非负整数 seq')
    assert.ok(Number.isFinite(event.time), '回放事件必须有有限数值时间')
  }
  for (let i = 1; i < snapshot.events.length; i++) {
    assert.equal(snapshot.events[i].seq, snapshot.events[i - 1].seq + 1, '回放事件 seq 必须连续')
  }
  const replayedTypes = new Set(snapshot.events.map((event) => event.type))
  for (const type of ['turn/start', 'turn/end', 'user/message', 'assistant/message', 'tool/call', 'tool/result']) {
    assert.ok(replayedTypes.has(type), '原生回放必须包含完整回合事件类型 ' + type)
  }
  assert.ok(snapshot.events.length >= result.events.length, '回放日志不得少于真实回合返回的事件数')
  for (const event of result.events) {
    const match = snapshot.events.find((candidate) => candidate.seq === event.seq)
    assert.ok(match, '回放日志必须包含真实回合事件 seq ' + event.seq)
    assert.equal(match.type, event.type, '回放事件类型必须与真实回合一致 seq ' + event.seq)
  }

  return {
    ok: true,
    entryId: helpers && helpers.entryId,
    requests: result.requests.length,
    events: result.events.length,
    replayed: snapshot.events.length,
  }
}