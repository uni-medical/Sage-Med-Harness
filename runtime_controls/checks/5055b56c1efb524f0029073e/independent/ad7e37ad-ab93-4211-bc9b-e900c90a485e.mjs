// LOCKED: false
/**
 * 独立验收：Kosmos 结构化世界模型上下文插件（role=contextMemory）。
 *
 * 论文依据（Kosmos, arXiv:2511.02824v2 §2.1 / §3.2）：
 *   - 跨并行 agent 共享的结构化世界模型；每个条目包含任务类型、发现摘要、证据链接（notebook / 文献）
 *     与来源；报告中的每条陈述都能回溯到代码或一次文献。
 *   - 每次组装提示时，把当前与世界模型相关的条目渲染为模型可见的上下文文本。
 *   - 世界模型不调用模型，也不替 Agent 决定工具调用；它只改变模型看到的上下文。
 * 因此本 Entry 只允许“扩展 contextMemory”，不做 ReAct 循环替换；验收只断言真实提示/真实模型请求
 * 与真实服务状态之间的因果对应，以及去重、修订历史和非法输入边界。
 *
 * 服务名来自插件声明的唯一前缀（kosmosWorldModel + Store）。读取用 ctx.reflect.get(服务名)；
 * 不使用 Object.values(ctx.reflect.store) 枚举。
 */
const SERVICE_KEY = 'kosmosWorldModelStore'

function textBlocksOf(request) {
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

function countOccurrences(haystack, needle) {
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

async function assembledText(ctx) {
  const assembly = await ctx.systemPrompt.assemble({})
  const sections = Array.isArray(assembly.sections) ? assembly.sections : []
  const contexts = Array.isArray(assembly.contexts) ? assembly.contexts : []
  return {
    sections,
    contexts,
    body: [...sections, ...contexts].map((part) => part?.text ?? '').join('\n'),
  }
}

/** 真实 Profile 中的机制检查：服务、渲染、去重、检索、修订历史、非法输入。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', '此 Entry 只登记为 contextMemory 扩展')
  assert.ok(ctx && typeof ctx === 'object', '真实 ctx 必需')
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '真实 systemPrompt 服务必需')
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 用于读取已注册服务')

  const svc = ctx.reflect.get(SERVICE_KEY)
  assert.ok(svc, `插件 ${entryId} 必须注册服务 ${SERVICE_KEY}（唯一前缀 kosmosWorldModel）`)
  for (const method of ['put', 'get', 'list', 'query', 'revisions']) {
    assert.equal(typeof svc[method], 'function', `世界模型服务必须提供 ${method}()，条目的写入/检索/修订可被真实调用`)
  }

  const nonce = globalThis.crypto.randomUUID().slice(0, 8)
  const otherNonce = globalThis.crypto.randomUUID().slice(0, 8)
  const marker = `WMCTX-${nonce}`
  const otherMarker = `WMCTXOTHER-${otherNonce}`
  const notebookRef = `nb://${nonce}/salvage.ipynb`
  const keyA = `wm-check-salvage-${nonce}`
  const keyB = `wm-check-perovskite-${otherNonce}`

  const baseline = await assembledText(ctx)
  assert.equal(countOccurrences(baseline.body, marker), 0, '检查标记不得预先存在于真实提示中')
  assert.ok(!svc.get(keyA), '检查开始前不应存在同键条目')

  // 写入：data-analysis 任务 + notebook 证据 + 来源。
  const created = svc.put({
    key: keyA,
    taskType: 'data-analysis',
    summary: `${marker} nucleotide salvage pathway is upregulated under hypothermia`,
    tags: ['metabolomics', 'brain'],
    evidence: [{ kind: 'notebook', ref: notebookRef, note: 'differential abundance' }],
    source: 'data-analysis-agent',
  })
  assert.equal(created.key, keyA)
  assert.equal(created.revision, 1, '首次写入必须是修订 1')
  assert.equal(created.taskType, 'data-analysis')
  assert.equal(created.evidence[0].ref, notebookRef, '证据链接必须原样保留，报告才能回溯')
  assert.equal(created.source, 'data-analysis-agent')

  // 第二条不同主题条目，用于验证“当前相关”而不是全量倾倒。
  const other = svc.put({
    key: keyB,
    taskType: 'literature-search',
    summary: `${otherMarker} annealing absolute humidity gates perovskite efficiency`,
    tags: ['materials'],
    evidence: [{ kind: 'paper', ref: `doi:10.1000/${nonce}` }],
  })
  assert.equal(other.revision, 1)

  // 真实提示组装：条目必须作为模型可见文本出现，且证据可回溯。
  let state = await assembledText(ctx)
  if (countOccurrences(state.body, marker) === 0) {
    assert.equal(typeof svc.setActiveQuery, 'function', '条目未进入提示且服务没有相关性驱动入口（setActiveQuery），动态上下文无法因输入而变化')
    svc.setActiveQuery('nucleotide salvage')
    state = await assembledText(ctx)
  }
  assert.equal(countOccurrences(state.body, marker), 1, '同一请求正文中条目摘要只能渲染一次（去重），且必须可见')
  assert.ok(state.body.includes(notebookRef), '模型可见上下文必须带证据链接，供报告回溯')
  assert.equal(countOccurrences(state.body, otherMarker), 0, '与当前焦点无关的条目不应被渲染')

  // 相关性变化 -> 提示内容变化（同一条状态，改变查询）。
  if (typeof svc.setActiveQuery === 'function') {
    svc.setActiveQuery('perovskite humidity')
    const switched = await assembledText(ctx)
    assert.equal(countOccurrences(switched.body, otherMarker), 1, '查询变化后另一主题条目必须出现一次')
    assert.equal(countOccurrences(switched.body, marker), 0, '查询变化后原条目的摘要必须从提示中消失')
    svc.setActiveQuery('nucleotide salvage')
  }

  // 同键更新：保留修订历史，提示展示新修订。
  const revisedSummary = `${marker} revised: salvage confirmed with precursor-product inversion`
  const revised = svc.put({ key: keyA, taskType: 'data-analysis', summary: revisedSummary })
  assert.equal(revised.revision, 2, '同键更新必须产生修订 2')
  assert.equal(revised.key, keyA, '同键更新不能改变键')
  const history = svc.revisions(keyA)
  assert.equal(history.length, 1, '修订历史必须保留上一版')
  assert.ok(history[0].summary.includes('nucleotide salvage pathway is upregulated'), '历史条目必须保留旧摘要')
  const afterRevision = await assembledText(ctx)
  assert.equal(countOccurrences(afterRevision.body, 'revised: salvage confirmed'), 1, '提示必须展示最新修订一次')
  assert.equal(countOccurrences(afterRevision.body, 'nucleotide salvage pathway is upregulated'), 0, '旧修订摘要不得继续作为当前条目录入提示')
  assert.equal(svc.get(keyA).revision, 2)
  assert.equal(svc.get(keyA).createdAt, created.createdAt, '修订必须保留 createdAt')

  // 关键词检索：命中与未命中都要真实可区分。
  const hits = svc.query(marker, 5)
  assert.ok(Array.isArray(hits) && hits.some((entry) => entry.key === keyA), '按关键词检索必须命中已写入条目')
  assert.equal(svc.query('zzzunmatchedqueryq', 5).length, 0, '无匹配关键词不得返回条目（该词不与其他条目的任意 token 重合）')
  assert.ok(svc.list().some((entry) => entry.key === keyB), 'list() 必须包含另一条条目')
  assert.ok(svc.size() >= 2, '世界模型规模必须反映写入条数')

  // 非法输入必须被拒绝（结构化条目契约）。
  assert.throws(() => svc.put({ key: '', taskType: 'other', summary: 'x' }), TypeError, '空键必须被拒绝')
  assert.throws(() => svc.put({ key: 'k', taskType: 'not-a-task-type', summary: 'x' }), TypeError, '未知任务类型必须被拒绝')
  assert.throws(() => svc.put({ key: 'k', taskType: 'other', summary: '' }), TypeError, '空摘要必须被拒绝')
  assert.throws(() => svc.put({ key: 'k', taskType: 'other', summary: 'x', evidence: [{ kind: 'paper' }] }), TypeError, '缺证据 ref 必须被拒绝')
}

/**
 * 全新真实 DSH Profile 中的集成检查：确定性模型响应驱动真实 Agent 回合，
 * 断言世界模型状态真实改变了模型可读上下文（而非普通 Agent 空跑）。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask')
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function')
  const svc = ctx.reflect.get(SERVICE_KEY)
  assert.ok(svc, `插件 ${entryId} 必须注册服务 ${SERVICE_KEY}`)

  const nonce = globalThis.crypto.randomUUID().slice(0, 8)
  const otherNonce = globalThis.crypto.randomUUID().slice(0, 8)
  const markerA = `WMINTA-${nonce}`
  const markerB = `WMINTB-${otherNonce}`
  const notebookRef = `nb://${nonce}/ecm-breakpoint.ipynb`
  const paperRef = `doi:10.1000/${nonce}`
  const keyA = `wm-int-ecm-${nonce}`
  const keyB = `wm-int-perovskite-${otherNonce}`

  // 回合 1：世界模型中写入 ECM 缺口定位条目；任务与查询都指向该主题。
  const first = await runTask({
    prompt: `报告共享世界模型中关于 ECM breakpoint pseudotime 的条目（键 ${keyA}）及其证据来源。`,
    responses: ['已根据世界模型条目报告：ECM 断点定位与 notebook 证据一致。'],
    before(agent) {
      assert.ok(agent && typeof agent.followup === 'function', 'before 收到真实 Agent 句柄')
      const entry = svc.put({
        key: keyA,
        taskType: 'data-analysis',
        summary: `${markerA} ECM composite score declines with a breakpoint at pseudotime 0.58`,
        tags: ['proteomics'],
        evidence: [{ kind: 'notebook', ref: notebookRef, note: 'segmented regression' }],
        source: 'data-analysis-agent',
      })
      assert.equal(entry.revision, 1)
      const other = svc.put({
        key: keyB,
        taskType: 'literature-search',
        summary: `${markerB} thermal annealing humidity gates perovskite device efficiency`,
        tags: ['materials'],
        evidence: [{ kind: 'paper', ref: paperRef }],
      })
      assert.equal(other.key, keyB)
      if (typeof svc.setActiveQuery === 'function') svc.setActiveQuery('ECM breakpoint pseudotime')
      assert.ok(svc.query(markerA, 5).some((e) => e.key === keyA), '写入后检索必须命中真实服务状态')
    },
    after(agent, { requests, events }) {
      assert.ok(requests.length >= 1, '真实 Agent 回合必须产生模型请求')
      const body = textBlocksOf(requests[0])
      assert.equal(countOccurrences(body, markerA), 1, '世界模型条目必须在首个真实请求正文中出现且仅一次')
      assert.ok(body.includes(notebookRef), '证据链接必须进入模型可见正文')
      assert.equal(countOccurrences(body, markerB), 0, '与本轮焦点无关的条目不得进入模型可见正文')
      assert.ok(events.some((event) => event.type === 'turn/end'), '回合必须真实结束')
      assert.ok(svc.get(keyA).revision === 1, '回合后世界模型条目状态必须仍可读取')
    },
  })

  // 回合 2：改变相关性与查询，模型可见上下文必须随之改变。
  const second = await runTask({
    prompt: `现在报告共享世界模型中关于 perovskite 退火湿度 的条目（键 ${keyB}）。`,
    responses: ['已报告钙钛矿退火湿度条目及其文献证据。'],
    before() {
      if (typeof svc.setActiveQuery === 'function') svc.setActiveQuery('perovskite annealing humidity')
      assert.ok(svc.query(markerB, 5).some((e) => e.key === keyB), '第二轮查询必须命中另一主题条目')
    },
    after(agent, { requests }) {
      assert.ok(requests.length >= 1)
      const body = textBlocksOf(requests[0])
      assert.equal(countOccurrences(body, markerB), 1, '切换关注点后新条目必须出现在真实请求正文')
      assert.ok(body.includes(paperRef), '文献证据链接必须进入模型可见正文')
      assert.equal(countOccurrences(body, markerA), 0, '切换关注点后旧条目摘要不得继续注入')
      assert.ok(svc.size() >= 2, '世界模型规模必须跨真实 Agent 回合保持')
    },
  })

  assert.ok(first.requests[0].messages.length > 0 && second.requests[0].messages.length > 0)
  // 真实事件：用户消息正文位于 event.data.content（user/message 的 data 就是 UserMessage）。
  const userMessage = first.events.find((event) => event.type === 'user/message')
  assert.ok(userMessage, '真实回合必须记录 user/message 事件')
  const userText = Array.isArray(userMessage.data?.content)
    ? userMessage.data.content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
    : ''
  assert.match(userText, /ECM breakpoint pseudotime/, '真实用户消息必须携带任务输入')
}