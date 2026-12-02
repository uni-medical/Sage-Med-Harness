// LOCKED: false
// Independent admission review for the PHA-style persistent session-memory Entry
// (harness role: contextMemory; declared service: phaSessionMemory).
//
// Mechanism under test (paper: "anatomy of a personal health agent", PHA step 4,
// memory update; design principle PHA.3 low user burden):
//   - a deterministic, per-session memory store with four entity categories
//     (agent insight, user-stated goal, identified barrier, preference);
//   - caller-driven recordTurn with validation, case-insensitive dedupe,
//     per-category capacity limit, whitespace normalisation and truncation;
//   - revision/turn counters advancing only for accepted turns;
//   - the current memory injected through ctx.systemPrompt.context at every
//     assemble, so a recorded update appears in the next real model request;
//   - a read-only inspection service registered for the host.
//
// runtimeCheck runs against the installed Entry in the admission profile and
// drives the real ctx.sessions / ctx.agents / ctx.systemPrompt services. It does
// not import plugin source, generated self-tests or the old Entry version.
//
// integrationCheck runs in a fresh real DSH Profile with a real Agent turn driven
// by deterministic model responses (runTask) and asserts that the memory actually
// reaches the model-visible prompt of the session that recorded it, and only that
// session.

const SERVICE_NAME = 'phaSessionMemory'
const CONTEXT_NAME = 'phaSessionMemory'
const ROLE = 'contextMemory'
const CWD = process.cwd()

const MARKER_GOAL = 'PHA-ACCEPT-GOAL-2026-11-23'
const MARKER_INSIGHT = 'PHA-ACCEPT-INSIGHT-2026-11-23'
const MARKER_PREFERENCE = 'PHA-ACCEPT-PREFERENCE-2026-11-23'
const MARKER_FOREIGN = 'PHA-FOREIGN-SESSION-2026-11-23'
const INTEG_GOAL = 'PHA-INTEG-GOAL-2026-11-23'
const INTEG_INSIGHT = 'PHA-INTEG-INSIGHT-2026-11-23'

/** Model-visible text only: messages[].content text blocks (raw DSH requests). */
function messageText (content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function requestText (request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  const parts = []
  for (const message of messages) {
    if (!message) continue
    const text = messageText(message.content)
    if (text) parts.push(text)
  }
  return parts.join('\n\n')
}

function countLiteral (text, literal) {
  return String(text).split(literal).length - 1
}

function lastAssistantText (events) {
  const list = Array.isArray(events) ? events : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const event = list[index]
    if (!event || event.type !== 'assistant/message') continue
    const data = event.data || {}
    const message = data.message || data
    return messageText(message && message.content)
  }
  return ''
}

function requireService (ctx, assert) {
  assert.equal(typeof ctx.reflect?.get, 'function', '真实 ctx.reflect.get 必须可用')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service, `已安装 Entry 必须通过 ctx.provide/${SERVICE_NAME} 注册检查服务`)
  for (const method of ['recordTurn', 'snapshot', 'render']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} 必须是函数`)
  }
  return service
}

/**
 * runtimeCheck(ctx, assert, {entryId, role})
 * Drives the installed Entry through real host services only.
 */
export async function runtimeCheck (ctx, assert, { role } = {}) {
  assert.equal(role, ROLE, '本 Entry 的 harness 角色必须是 contextMemory')
  const service = requireService(ctx, assert)
  assert.equal(typeof ctx.sessions?.create, 'function', '真实 ctx.sessions.create 必须可用')

  const sessionA = ctx.sessions.create(undefined, { meta: { cwd: CWD } })
  const sessionB = ctx.sessions.create(undefined, { meta: { cwd: CWD } })
  assert.ok(sessionA && typeof sessionA.id === 'string' && sessionA.id.length > 0, '真实会话必须带 id')
  assert.ok(sessionB && typeof sessionB.id === 'string' && sessionB.id.length > 0, '真实会话必须带 id')
  assert.notEqual(sessionA.id, sessionB.id, '测试会话必须彼此独立')

  // 1. A fresh session starts with empty memory and zero counters.
  assert.equal(service.render(sessionA.id), '', '新会话不得渲染任何记忆文本')
  const emptySnapshot = service.snapshot(sessionA.id)
  assert.equal(emptySnapshot.revision, 0, '新会话修订号必须为 0')
  assert.equal(emptySnapshot.turns, 0, '新会话回合数必须为 0')
  assert.equal(emptySnapshot.items.length, 0, '新会话不得包含条目')

  // 2. One turn records all four declared entity categories.
  const firstTurn = service.recordTurn(sessionA.id, {
    items: [
      { category: 'insight', text: 'deep sleep share 12.7 percent', source: 'ds' },
      { category: 'goal', text: '  Sleep   8 hours  ', source: 'user' },
      { category: 'barrier', text: 'late meetings', source: 'hc' },
      { category: 'preference', text: 'prefers morning walks', source: 'user' },
    ],
  })
  assert.equal(firstTurn.ok, true, '合法回合必须被接受')
  assert.equal(firstTurn.added, 4, '四个类别的四条记录都必须写入')
  assert.equal(firstTurn.skipped, 0, '首次写入不得跳过条目')

  const snapshotA1 = service.snapshot(sessionA.id)
  assert.equal(snapshotA1.items.length, 4, '快照必须包含四条记录')
  assert.equal(snapshotA1.revision, 1, '接受的回合必须推进修订号')
  assert.equal(snapshotA1.turns, 1, '接受的回合必须推进回合数')
  const categories = snapshotA1.items.map((item) => item.category).sort()
  assert.deepEqual(categories, ['barrier', 'goal', 'insight', 'preference'], '四类实体必须全部落库')
  const goalItem = snapshotA1.items.find((item) => item.category === 'goal')
  assert.ok(goalItem, '目标条目必须存在')
  assert.equal(goalItem.text, 'Sleep 8 hours', '文本必须去除首尾空白并折叠内部空白')

  const renderedA = service.render(sessionA.id)
  assert.ok(renderedA.includes('- insight:'), '渲染必须按 insight 分组')
  assert.ok(renderedA.includes('- goal:'), '渲染必须按 goal 分组')
  assert.ok(renderedA.includes('- barrier:'), '渲染必须按 barrier 分组')
  assert.ok(renderedA.includes('- preference:'), '渲染必须按 preference 分组')
  assert.ok(renderedA.includes('[ds] deep sleep share 12.7 percent'), '渲染必须保留来源证据')
  assert.ok(renderedA.includes('[user] Sleep 8 hours'), '渲染必须保留用户来源')
  assert.ok(renderedA.includes('[hc] late meetings'), '渲染必须保留教练来源')
  assert.ok(renderedA.includes('[user] prefers morning walks'), '渲染必须保留偏好')

  // 3. Dedupe is case-insensitive and does not grow the store.
  const duplicateTurn = service.recordTurn(sessionA.id, {
    items: [
      { category: 'goal', text: 'sleep 8 HOURS' },
      { category: 'goal', text: 'SLEEP 8 hours' },
    ],
  })
  assert.equal(duplicateTurn.ok, true, '重复条目所在回合仍应被接受')
  assert.equal(duplicateTurn.added, 0, '重复目标不得再次写入')
  assert.equal(duplicateTurn.skipped, 2, '两条重复目标都必须被跳过')
  assert.equal(service.snapshot(sessionA.id).items.length, 4, '去重后条目数不得增长')
  assert.equal(service.snapshot(sessionA.id).revision, 2, '接受的去重回合仍推进修订号')

  // 4. Invalid items reject the turn atomically and do not mutate state.
  const invalidTurn = service.recordTurn(sessionA.id, {
    items: [
      { category: 'goal', text: 'walk daily' },
      { category: 'symptom', text: 'headache' },
      { category: 'goal', text: '   ' },
      null,
    ],
  })
  assert.equal(invalidTurn.ok, false, '含非法条目的回合必须被拒绝')
  assert.equal(invalidTurn.added, 0, '被拒绝的回合不得写入任何条目')
  assert.ok(Array.isArray(invalidTurn.errors) && invalidTurn.errors.length >= 3, '必须逐条报告非法条目')
  assert.equal(service.snapshot(sessionA.id).items.length, 4, '被拒绝的回合不得留下部分写入')
  assert.equal(service.snapshot(sessionA.id).revision, 2, '被拒绝的回合不得推进修订号')

  // 5. Sessions are isolated.
  assert.equal(service.render(sessionB.id), '', '另一个新会话必须为空')
  service.recordTurn(sessionB.id, { items: [{ category: 'goal', text: 'walk 10000 steps' }] })
  assert.ok(service.render(sessionB.id).includes('walk 10000 steps'), '会话 B 必须只看到自己的目标')
  assert.ok(!service.render(sessionB.id).includes('deep sleep share 12.7 percent'), '会话 B 不得看到会话 A 的洞察')
  assert.ok(!service.render(sessionA.id).includes('walk 10000 steps'), '会话 A 不得看到会话 B 的目标')
  assert.equal(service.snapshot(sessionA.id).items.length, 4, '跨会话写入不得改变会话 A')

  // 6. Overlong text is truncated to the declared 400 characters.
  const longText = 'x'.repeat(500)
  service.recordTurn(sessionB.id, { items: [{ category: 'insight', text: longText }] })
  const longItem = service.snapshot(sessionB.id).items.find((item) => item.text.startsWith('x'))
  assert.ok(longItem, '截断后的超长条目必须存在')
  assert.equal(longItem.text.length, 400, '超长文本必须截断到 400 字符')

  // 7. Per-category capacity is 24 and the oldest entries are evicted.
  const capacityItems = Array.from({ length: 25 }, (_, index) => ({
    category: 'barrier',
    text: `capacity-${index}`,
  }))
  service.recordTurn(sessionB.id, { items: capacityItems })
  const barriers = service.snapshot(sessionB.id).items.filter((item) => item.category === 'barrier')
  assert.equal(barriers.length, 24, '单类别容量上限必须是 24')
  assert.ok(!barriers.some((item) => item.text === 'capacity-0'), '最旧条目必须被淘汰')
  assert.ok(barriers.some((item) => item.text === 'capacity-24'), '最新条目必须保留')
  assert.equal(service.snapshot(sessionB.id).items.filter((item) => item.category === 'goal').length, 1,
    '容量淘汰只作用于超限类别')

  // 8. clear removes the whole session bucket.
  assert.equal(service.clear(sessionB.id), true, '已存在的会话必须可以被清除')
  assert.equal(service.render(sessionB.id), '', '清除后必须渲染为空')
  assert.equal(service.snapshot(sessionB.id).items.length, 0, '清除后不得保留条目')

  // 9. Real host assembly: a real Agent's session memory must be injected into
  //    the assembled prompt and must update on the next assemble.
  assert.equal(typeof ctx.agents?.create, 'function', '真实 agents.create 必须可用以建立会话作用域')
  const handle = await ctx.agents.create({
    sessionId: globalThis.crypto.randomUUID(),
    meta: { cwd: CWD },
  })
  try {
    const agent = handle && handle.agent
    assert.ok(agent && agent.session && typeof agent.session.id === 'string', '真实 Agent 必须带 session')
    const recorded = service.recordTurn(agent.session.id, {
      items: [
        { category: 'goal', text: MARKER_GOAL, source: 'user' },
        { category: 'insight', text: MARKER_INSIGHT, source: 'ds' },
      ],
    })
    assert.equal(recorded.added, 2, '真实 Agent 会话必须接受两条记忆')

    const assembled = await ctx.systemPrompt.assemble({ agent })
    const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : []
    const entry = contexts.find((item) => item && item.name === CONTEXT_NAME)
    assert.ok(entry, 'assemble({agent}) 必须包含 phaSessionMemory 动态上下文')
    assert.ok(String(entry.text || '').includes(MARKER_GOAL), '动态上下文必须携带当前会话的目标记忆')
    assert.ok(String(entry.text || '').includes(MARKER_INSIGHT), '动态上下文必须携带当前会话的智能体洞察')

    const updated = service.recordTurn(agent.session.id, {
      items: [{ category: 'preference', text: MARKER_PREFERENCE, source: 'user' }],
    })
    assert.equal(updated.added, 1, '后续回合必须接受新的偏好')
    const reassembled = await ctx.systemPrompt.assemble({ agent })
    const nextContexts = Array.isArray(reassembled && reassembled.contexts) ? reassembled.contexts : []
    const nextEntry = nextContexts.find((item) => item && item.name === CONTEXT_NAME)
    assert.ok(nextEntry, '再次 assemble({agent}) 必须仍包含 phaSessionMemory 动态上下文')
    assert.ok(String(nextEntry.text || '').includes(MARKER_PREFERENCE), 'recordTurn 后的下一次 assemble 必须立即反映新偏好')
  } finally {
    await handle.dispose()
  }
}

/**
 * integrationCheck(ctx, assert, {entryId, role, runTask})
 * Real Agent turns in a fresh Profile; the mechanism must change the model-visible
 * prompt of the recording session and must not leak into another session.
 */
export async function integrationCheck (ctx, assert, { role, runTask } = {}) {
  assert.equal(role, ROLE, '本 Entry 的 harness 角色必须是 contextMemory')
  assert.equal(typeof runTask, 'function', '集成阶段必须由宿主提供 runTask')
  const service = requireService(ctx, assert)

  // Phase 1: a memory recorded in a foreign session must not reach this turn.
  const foreign = ctx.sessions.create(undefined, { meta: { cwd: CWD } })
  assert.ok(foreign && typeof foreign.id === 'string' && foreign.id.length > 0, '真实会话必须带 id')
  const foreignTurn = service.recordTurn(foreign.id, {
    items: [{ category: 'goal', text: MARKER_FOREIGN, source: 'user' }],
  })
  assert.equal(foreignTurn.ok, true, '外来会话必须接受自己的记忆')
  assert.ok(service.render(foreign.id).includes(MARKER_FOREIGN), '外来会话必须持有自己的记忆')

  await runTask({
    prompt: '继续记录本轮健康目标，并说明下一步。',
    responses: ['本轮没有新增记忆。'],
    before (agent) {
      const sessionId = agent && agent.session && agent.session.id
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'runTask 必须提供真实 Agent 会话')
      assert.equal(service.render(sessionId), '', '新任务会话不得渲染其他会话的记忆')
      assert.equal(service.snapshot(sessionId).items.length, 0, '新任务会话不得继承其他会话的条目')
      assert.notEqual(sessionId, foreign.id, '任务会话必须与外来会话不同')
    },
    after (agent, { requests }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实 Agent 回合必须产生模型请求')
      const visible = requestText(requests[0])
      assert.ok(visible.length > 0, '首个模型请求必须包含模型可见文本')
      assert.ok(!visible.includes(MARKER_FOREIGN), '其他会话的记忆不得进入本会话的模型请求')
      assert.equal(service.snapshot(agent.session.id).items.length, 0, '本会话的服务状态必须保持为空')
    },
  })

  // Phase 2: memory recorded for the task session must be visible to the model,
  // exactly once in the single request, and reflected by the service state.
  const observed = { snapshot: null }
  await runTask({
    prompt: '结合已记录的目标与洞察，给出下一步建议。',
    responses: ['已结合记录的目标与洞察给出下一步建议。'],
    before (agent) {
      const sessionId = agent.session.id
      const recorded = service.recordTurn(sessionId, {
        items: [
          { category: 'goal', text: INTEG_GOAL, source: 'user' },
          { category: 'insight', text: INTEG_INSIGHT, source: 'ds' },
        ],
      })
      assert.equal(recorded.ok, true, '任务会话必须接受目标与洞察')
      assert.equal(recorded.added, 2, '两条记忆都必须写入')
      observed.snapshot = service.snapshot(sessionId)
    },
    after (agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实 Agent 回合必须产生模型请求')
      const visible = requestText(requests[0])
      assert.ok(visible.includes(INTEG_GOAL), '真实模型请求必须包含本会话记录的用户目标')
      assert.ok(visible.includes(INTEG_INSIGHT), '真实模型请求必须包含本会话记录的智能体洞察')
      assert.equal(countLiteral(visible, INTEG_GOAL), 1, '同一请求正文中目标记忆只能出现一次')
      assert.equal(countLiteral(visible, INTEG_INSIGHT), 1, '同一请求正文中洞察记忆只能出现一次')

      const snapshot = service.snapshot(agent.session.id)
      assert.equal(snapshot.items.length, 2, '服务状态必须与注入的两条记忆一致')
      assert.ok(observed.snapshot && observed.snapshot.items.length === 2, '回合前快照必须已含两条记忆')

      const assistant = lastAssistantText(events)
      assert.ok(assistant.includes('下一步建议'), '真实回合必须记录确定性模型回复')
    },
  })
}