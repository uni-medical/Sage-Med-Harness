// LOCKED: false
/**
 * EHRAgent 长期记忆与医学知识上下文机制（role: contextMemory）的独立宿主验收。
 *
 * 接入选择：本 Entry 是上下文/记忆扩展，保留原生 Agent 与原生 AgentFactory，不替换 agent-loop。
 * 因此检查绑定两件真实事情：
 *  1) 真实 Profile 上插件注册的记忆服务与提示条目本身的行为；
 *  2) 真实 Agent 回合中，模型实际收到的 system/context 正文随记忆库与问题变化。
 *
 * 依据：论文 3.1（B(q)=LLM([I;q])）、3.2（E(q)=argTopK max(sim(q,qi))，sim 为负 Levenshtein 距离，
 * K=4，用记忆中的成功案例替换固定 few-shot）、附录 E.6/E.7 的 Medical_Knowledge 与 Few_Shot_Examples 模板。
 * 期望集合由本文件独立的 Levenshtein 实现重新计算，不沿用自测断言的数值。
 */

const PREFIX = 'ehragent-context-memory'
const SERVICE = `${PREFIX}:memory`
/** 默认 TopK 来自论文与能力声明。 */
const TOP_K = 4
/** 对照问题：记忆库为空时不得出现任何 few-shot 代码。 */
const QUESTION = 'count the number of patients who were prescribed aspirin ec until 2 year ago'
const OTHER_QUESTION = 'what was the last length of icu stay of patient 28037'
const ACK = 'Acknowledged.'

/**
 * 记忆库夹具。问题串已小写且单空格，normalize 不改变它们，避免依赖插件内部归一化实现。
 * 与 QUESTION 的独立距离依次为 0、1、17、23、57、59，严格递增，TopK=4 的取舍无并列歧义。
 */
const ENTRIES = [
  {question: QUESTION, knowledge: 'aspirin ec is a drug recorded in prescriptions', code: 'answer = 11'},
  {question: 'count the number of patients who were prescribed aspirin ec until 1 year ago', knowledge: 'one year window on prescriptions', code: 'answer = 12'},
  {question: 'count the number of patients who were prescribed aspirin ec', knowledge: 'count distinct subjects in prescriptions', code: 'answer = 13'},
  {question: 'count the number of patients who were prescribed insulin', knowledge: 'insulin is also a drug in prescriptions', code: 'answer = 14'},
  {question: 'what was the last length of icu stay of patient 28037', knowledge: 'icustays INTIME and OUTTIME', code: 'answer = 95'},
  {question: 'show me patient 28020 length of stay of the last hospital stay', knowledge: 'admissions ADMITTIME and DISCHTIME', code: 'answer = 96'},
]

/** 宿主可注入的元数据；未提供注入入口时插件必须内置默认 EHR 元数据。 */
const METADATA = 'MIMIC-III: SUBJECT_ID identifies a patient, HADM_ID identifies a hospital admission, d_icd_diagnoses is a dictionary table for ICD9_CODE.'

const normalize = (value) => String(value).toLowerCase().replace(/\s+/g, ' ').trim()

/** 独立 Levenshtein：完整矩阵实现，不导入插件源码。 */
function distance(a, b) {
  const s = normalize(a)
  const t = normalize(b)
  let prev = Array.from({length: t.length + 1}, (_, j) => j)
  for (let i = 1; i <= s.length; i += 1) {
    const cur = [i]
    for (let j = 1; j <= t.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[t.length]
}

/** 按负 Levenshtein 距离排序；同分时按插入顺序，和论文 argTopK 的稳定语义一致。 */
function ranking(entries, question) {
  return entries
    .map((entry, index) => ({index, distance: distance(question, entry.question)}))
    .sort((x, y) => (x.distance - y.distance) || (x.index - y.index))
}

/** 只读取模型可见正文：messages[].content 的文本块，不递归 source 等元数据。 */
function visibleText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  const parts = []
  for (const message of messages) {
    const content = message?.content
    if (typeof content === 'string') {
      parts.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n\n')
}

function occurrences(haystack, needle) {
  let count = 0
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) count += 1
  return count
}

/** 记忆服务的真实契约（能力声明中的 add/remove/clear/size/snapshot 加检索）。 */
function requireMemoryService(ctx, assert) {
  const service = ctx.get ? ctx.get(SERVICE) : undefined
  assert.ok(service, `插件必须在真实宿主上下文提供 ${SERVICE} 服务`)
  for (const method of ['add', 'remove', 'clear', 'size', 'snapshot', 'retrieve']) {
    assert.equal(typeof service[method], 'function', `记忆服务缺少 ${method}()`)
  }
  return service
}

/** 医学知识整合段必须携带当前问题与 EHR 元数据（论文 3.1 的 I 与 q）。 */
function assertKnowledgeBlock(text, question, assert, {injected}) {
  assert.ok(text.includes(`Question: ${question}`), `医学知识段必须包含当前问题：${question}`)
  assert.ok(text.includes('Knowledge:'), '医学知识段必须保留论文 Medical_Knowledge 模板的 Knowledge: 收尾标记')
  if (injected) {
    assert.ok(text.includes(METADATA), '宿主通过记忆服务注入的 EHR 元数据必须进入模型可见正文')
  } else {
    // 没有任何元数据时知识段只剩模板文字，等于机制失效；默认元数据取论文附录 E.6 的 MIMIC-III 表/列词表。
    const tokens = ['SUBJECT_ID', 'HADM_ID', 'ICUSTAY_ID', 'chartevents', 'labevents', 'prescriptions', 'admissions', 'procedures_icd', 'd_icd_diagnoses']
    const hits = tokens.filter((token) => text.includes(token))
    assert.ok(hits.length >= 2, '未提供元数据注入入口时，插件必须内置默认 EHR 元数据（MIMIC-III 表/列语义），当前只命中：' + JSON.stringify(hits))
  }
}

/**
 * 真实 Profile 行为：记忆服务的状态语义、独立核算的 TopK 检索、以及无当前问题时的提示装配。
 */
export async function runtimeCheck(ctx, assert, {role} = {}) {
  assert.equal(role, 'contextMemory')
  assert.ok(ctx?.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '真实宿主必须提供 systemPrompt.assemble')
  const service = requireMemoryService(ctx, assert)

  service.clear()
  assert.equal(service.size(), 0, 'clear() 后记忆库必须为空')
  for (const entry of ENTRIES) service.add({question: entry.question, knowledge: entry.knowledge, code: entry.code})
  assert.equal(service.size(), ENTRIES.length, '逐条 add 后 size 必须等于写入条数')
  const snapshot = service.snapshot()
  assert.equal(snapshot.length, ENTRIES.length, 'snapshot 长度必须等于记忆库规模')
  assert.deepEqual(snapshot.map((entry) => normalize(entry.question)), ENTRIES.map((entry) => normalize(entry.question)), 'snapshot 必须按插入顺序保留全部三元组的问题')
  assert.deepEqual(snapshot.map((entry) => entry.code), ENTRIES.map((entry) => entry.code), 'snapshot 必须保留成功案例的 code')

  // 期望集合由独立距离计算得出，不读取插件自测的数值。
  const order = ranking(ENTRIES, QUESTION)
  assert.deepEqual(order.map((item) => item.distance), [0, 1, 17, 23, 57, 59], '夹具距离必须严格递增，TopK 边界才无并列歧义')
  const expectedTop2 = [ENTRIES[order[0].index].question, ENTRIES[order[1].index].question]
  const top2 = service.retrieve(QUESTION, 2)
  assert.ok(Array.isArray(top2) && top2.length === 2, 'retrieve(q, 2) 必须返回 2 条案例')
  assert.deepEqual(top2.map((entry) => normalize(entry.question)), expectedTop2, 'retrieve 必须按负 Levenshtein 距离返回最相似的 2 条案例')
  assert.deepEqual(service.retrieve(QUESTION, 0), [], 'retrieve(q, 0) 必须返回空集合')
  assert.equal(service.retrieve(QUESTION, ENTRIES.length + 3).length, ENTRIES.length, 'k 超过库规模时只能返回全部案例')

  service.remove(0)
  assert.equal(service.size(), ENTRIES.length - 1, 'remove(index) 必须真正移除一条案例')
  assert.ok(!service.snapshot().some((entry) => entry.code === ENTRIES[0].code), 'remove 必须移除对应三元组')

  // 真实宿主在回合组装时不会提供 question 字段（AssembleContext 只有 scope/signal 及模型选择）。
  // 没有当前问题时，正确实现不得把记忆库整体倒进提示。
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(assembled && Array.isArray(assembled.sections) && Array.isArray(assembled.contexts), 'assemble 必须返回 sections/contexts')
  const registered = [...assembled.sections, ...assembled.contexts]
  const prefixed = registered.filter((entry) => typeof entry?.name === 'string' && entry.name.startsWith(PREFIX))
  assert.ok(prefixed.length >= 1, `必须注册至少一个以 ${PREFIX} 为前缀的提示条目`)
  assert.equal(new Set(prefixed.map((entry) => entry.name)).size, prefixed.length, '提示条目名必须唯一')
  for (const entry of prefixed) assert.equal(typeof entry.text, 'string', '提示条目装配后的 text 必须是字符串')
  const leak = prefixed.map((entry) => entry.text).join('\n')
  for (const entry of ENTRIES) assert.ok(!leak.includes(entry.code), `无当前问题时不得注入记忆案例 ${entry.code}`)

  service.clear()
  assert.equal(service.size(), 0, '清理后记忆库必须为空')
}

/**
 * 另一个全新真实 Profile：用 runTask 驱动真实 Agent 回合，验证机制真的改写了模型收到的上下文。
 * 单项失败只记录不中断，一次性暴露全部缺陷，避免第一处断言掩盖其余机制缺陷。
 * 阶段：空记忆对照 -> 写入 6 条成功案例（TopK 只取 4 条）-> 清空 -> 更换问题。
 */
export async function integrationCheck(ctx, assert, {role, runTask} = {}) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof runTask, 'function', '集成检查必须使用真实 runTask')
  const service = requireMemoryService(ctx, assert)
  const injected = typeof service.setMetadata === 'function'
  service.clear()
  if (injected) service.setMetadata(METADATA)
  assert.equal(service.size(), 0, '配置元数据不得凭空写入案例')

  const failures = []
  /** 单项行为检查：失败只记录，继续暴露其余缺陷。 */
  const record = async (label, body) => {
    try {
      return await body()
    } catch (error) {
      failures.push(`${label}：${error?.message ?? String(error)}`)
      return undefined
    }
  }
  /** 运行一个真实回合并取回首个模型请求的可见正文。 */
  const turn = async (label, prompt, before) => {
    const result = await record(`${label}·真实 runTask`, () => runTask({prompt, responses: [ACK], ...(before ? {before} : {})}))
    if (!result) return undefined
    return record(`${label}·首个请求`, () => {
      assert.ok(result.requests.length >= 1, '真实回合必须产生至少一次模型请求')
      return {text: visibleText(result.requests[0]), result}
    })
  }

  // 阶段 1：空记忆。医学知识段必须随问题出现，但不得有任何 few-shot 案例。
  const control = await turn('空记忆对照', QUESTION)
  if (control) {
    await record('空记忆对照·医学知识段', () => assertKnowledgeBlock(control.text, QUESTION, assert, {injected}))
    await record('空记忆对照·无 few-shot', () => assert.equal(occurrences(control.text, 'answer = '), 0, '空记忆库不得注入任何 few-shot 代码'))
  }

  // 阶段 2：真实服务写入 6 条成功案例，只有最相似的 TopK=4 条能进入模型正文。
  const order = ranking(ENTRIES, QUESTION)
  const expected = order.slice(0, TOP_K).map((item) => ENTRIES[item.index])
  const excluded = order.slice(TOP_K).map((item) => ENTRIES[item.index])
  let seededSize = -1
  const seeded = await turn('TopK 记忆注入', QUESTION, () => {
    for (const entry of ENTRIES) service.add({question: entry.question, knowledge: entry.knowledge, code: entry.code})
    seededSize = service.size()
  })
  await record('TopK 记忆注入·写入条数', () => assert.equal(seededSize, ENTRIES.length, 'before(agent) 必须通过真实记忆服务写入 6 条案例'))
  if (seeded) {
    await record('TopK 记忆注入·注入数量', () => assert.equal(occurrences(seeded.text, 'answer = '), TOP_K, `单个请求正文必须恰好注入 TopK=${TOP_K} 条案例`))
    for (const entry of expected) {
      await record(`TopK 记忆注入·必须包含 ${entry.code}`, () => {
        assert.ok(seeded.text.includes(entry.code), `最相似案例 ${entry.code} 必须进入模型正文（独立距离 ${distance(QUESTION, entry.question)}）`)
        assert.ok(seeded.text.includes(entry.question), `few-shot 必须携带案例问题文本：${entry.question}`)
        assert.ok(seeded.text.includes(entry.knowledge), `few-shot 必须携带案例 knowledge：${entry.code}`)
      })
    }
    for (const entry of excluded) {
      await record(`TopK 记忆注入·不得包含 ${entry.code}`, () => assert.ok(!seeded.text.includes(entry.code), `TopK 之外的最不相似案例 ${entry.code} 不得注入（独立距离 ${distance(QUESTION, entry.question)}）`))
    }
    await record('TopK 记忆注入·回合结束', () => assert.ok(seeded.result.events.some((event) => event.type === 'turn/end'), '写入记忆后的真实回合必须正常结束'))
    await record('TopK 记忆注入·医学知识段', () => assertKnowledgeBlock(seeded.text, QUESTION, assert, {injected}))
    await record('TopK 记忆注入·库状态', () => assert.equal(service.size(), ENTRIES.length, '回合结束后记忆库状态必须与写入一致'))
  }

  // 阶段 3：清空后同一问题的组装必须立即回到无案例状态。
  await record('清空记忆·clear', () => {
    service.clear()
    assert.equal(service.size(), 0, 'clear() 后记忆库必须为空')
  })
  const cleared = await turn('清空记忆', QUESTION)
  if (cleared) {
    await record('清空记忆·医学知识段', () => assertKnowledgeBlock(cleared.text, QUESTION, assert, {injected}))
    await record('清空记忆·无案例', () => assert.equal(occurrences(cleared.text, 'answer = '), 0, '清空记忆库后不得再注入案例'))
  }

  // 阶段 4：更换问题后医学知识段必须跟随当前问题，且不保留上一个问题的案例。
  await record('更换问题·clear', () => {
    service.clear()
    assert.equal(service.size(), 0, '更换问题前记忆库必须为空')
  })
  const other = await turn('更换问题', OTHER_QUESTION)
  if (other) {
    await record('更换问题·医学知识段', () => assertKnowledgeBlock(other.text, OTHER_QUESTION, assert, {injected}))
    await record('更换问题·无旧问题', () => assert.ok(!other.text.includes(QUESTION), '新回合的知识段不得带入上一个问题'))
    await record('更换问题·无案例', () => assert.equal(occurrences(other.text, 'answer = '), 0, '没有写入案例时不得注入案例'))
  }

  assert.ok(failures.length === 0, '集成阶段未满足真实宿主行为（共 ' + failures.length + ' 项）：\n- ' + failures.join('\n- '))
}
