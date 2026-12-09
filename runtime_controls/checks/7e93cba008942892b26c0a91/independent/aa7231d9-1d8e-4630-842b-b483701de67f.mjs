// LOCKED: false
/**
 * 独立宿主行为验收：epilepsyCtxMemory 会话级上下文记忆。
 *
 * 机制依据（论文 Methods / Conversational AI）：
 * - 每个会话维护结构化状态：对话历史、患者上下文、路由标志、审核结果、查询元数据；
 * - 对话历史按固定滑动窗口截断（默认最近 200 条）；
 * - 图像消息在进入上下文前替换为描述性文本占位符（默认 "[image omitted: <alt>]"）；
 * - 状态按会话隔离，其他会话读取不到本会话内容；
 * - 通过 ctx.systemPrompt.section 注册带 epilepsyCtxMemory 前缀的段落，text 为
 *   assembleContext 回调，每次 assemble 从当前状态实时生成。
 *
 * 本文件只驱动真实宿主服务：插件提供的 store 服务、SystemPrompt 注册表、真实 Agent。
 */

const SERVICE_NAME = 'epilepsyCtxMemoryStore'
const SECTION_PREFIX = 'epilepsyCtxMemory'
const WINDOW = 200
const TURNS = 200

function pad3(n) {
  return String(n).padStart(3, '0')
}

function token(n) {
  return `[h-${pad3(n)}]`
}

function requireStore(ctx, assert) {
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get must exist')
  const store = ctx.reflect.get(SERVICE_NAME)
  assert.ok(store, `plugin must publish service ${SERVICE_NAME}`)
  assert.equal(typeof store.appendMessage, 'function', 'store exposes appendMessage(sessionId, message)')
  assert.equal(typeof store.updateState, 'function', 'store exposes updateState(sessionId, patch)')
  return store
}

function sectionOf(assembly) {
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : []
  return sections.find((s) => typeof s?.name === 'string' && s.name.startsWith(SECTION_PREFIX))
}

function expectSection(assembly, assert, label) {
  const section = sectionOf(assembly)
  assert.ok(section, `${label}: assembled prompt exposes a ${SECTION_PREFIX}* section`)
  assert.equal(typeof section.text, 'string', `${label}: section text is a string`)
  return section
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

function sessionStamp() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** 数据：真实 store 服务与真实 Agent 会话；算法：状态/窗口/占位符/隔离在真实提示组装中的表现。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof entryId, 'string')
  assert.ok(entryId.length > 0, 'entry id is provided by the host')
  assert.ok(ctx?.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble is required')
  assert.ok(ctx?.agents && typeof ctx.agents.create === 'function', 'ctx.agents.create is required')

  const store = requireStore(ctx, assert)
  const stamp = sessionStamp()

  // 真实 Agent/会话，使用公共 agents.create，用完释放句柄。
  const a = await ctx.agents.create({ sessionId: `ctxmem-a-${stamp}`, meta: { cwd: process.cwd() } })
  const b = await ctx.agents.create({ sessionId: `ctxmem-b-${stamp}`, meta: { cwd: process.cwd() } })
  try {
    const sidA = a.agent.id
    const sidB = b.agent.id
    assert.ok(typeof sidA === 'string' && sidA.length > 0, 'real agent exposes a session id')
    assert.notEqual(sidA, sidB)

    // 五个结构化状态域，都由当前会话作用域保存。
    store.updateState(sidA, {
      patientContext: { eegType: 'iEEG', sleepMonitoring: 'off' },
      routingFlags: { intent: 'data_query' },
      moderationResults: { last: 'safe' },
      queryMetadata: { window: 'night' },
    })
    for (let i = 0; i < TURNS; i += 1) {
      if (i === 5) {
        store.appendMessage(sidA, {
          role: 'user',
          content: [
            { type: 'text', text: `sleep plot attached ${token(i)}` },
            { type: 'image', alt: 'hypnogram' },
          ],
        })
      } else {
        store.appendMessage(sidA, { role: i % 2 === 0 ? 'user' : 'assistant', text: `turn ${token(i)}` })
      }
    }

    const asm1 = await ctx.systemPrompt.assemble({ scope: a.agent })
    const s1 = expectSection(asm1, assert, 'session A, full window')
    assert.ok(s1.text.length > 0, 'session A section is non-empty after seeding state')
    assert.ok(s1.text.includes('eegType=iEEG'), 'section carries patient context of the current session')
    assert.ok(s1.text.includes('sleepMonitoring=off'))
    assert.ok(s1.text.includes('intent=data_query'), 'section carries routing flags of the current session')
    assert.ok(s1.text.includes('last=safe'), 'section carries moderation results of the current session')
    assert.ok(s1.text.includes('window=night'), 'section carries query metadata of the current session')
    assert.equal((s1.text.match(/\[h-\d{3}\]/g) || []).length, 200, 'default sliding window renders exactly the 200 most recent messages')
    assert.ok(s1.text.includes(token(0)) && s1.text.includes(token(199)), 'full window contains oldest and newest message')
    assert.ok(/image omitted/.test(s1.text), 'image part is rendered as a descriptive text placeholder')
    assert.ok(s1.text.includes('hypnogram'), 'image placeholder keeps the alt description')

    // 状态更新必须在下一次真实 assemble 立即体现，而不是缓存或静态文本。
    store.updateState(sidA, { moderationResults: { last: 'blocked' } })
    const s2 = expectSection(await ctx.systemPrompt.assemble({ scope: a.agent }), assert, 'session A after state update')
    assert.ok(s2.text.includes('last=blocked'), 'state update appears in the very next real prompt assembly')
    assert.ok(!s2.text.includes('last=safe'), 'section is regenerated from current state, not cached')

    // 第 201 条消息到来时，最旧一条离开窗口，最新一条进入窗口。
    store.appendMessage(sidA, { role: 'user', text: `turn ${token(200)}` })
    const s3 = expectSection(await ctx.systemPrompt.assemble({ scope: a.agent }), assert, 'session A after overflow')
    assert.equal((s3.text.match(/\[h-\d{3}\]/g) || []).length, 200, 'sliding window stays bounded at 200 after overflow')
    assert.ok(s3.text.includes(token(200)), 'newest message enters the window')
    assert.ok(!s3.text.includes(token(0)), 'oldest message leaves the window')
    assert.ok(s3.text.includes(token(199)))

    // 会话隔离：B 的状态与 A 互不可见。
    store.updateState(sidB, {
      patientContext: { eegType: 'scalp' },
      routingFlags: { intent: 'general_chat' },
    })
    store.appendMessage(sidB, { role: 'user', text: `private ${token(300)}` })
    const sB = expectSection(await ctx.systemPrompt.assemble({ scope: b.agent }), assert, 'session B')
    assert.ok(sB.text.includes('eegType=scalp'))
    assert.ok(sB.text.includes(token(300)), 'session B section shows its own transcript')
    assert.ok(!sB.text.includes('iEEG'), 'session B assembly does not leak session A patient context')
    assert.ok(!sB.text.includes('hypnogram'), 'session B assembly does not leak session A history')

    const sA2 = expectSection(await ctx.systemPrompt.assemble({ scope: a.agent }), assert, 'session A re-read')
    assert.ok(!sA2.text.includes('eegType=scalp'), 'session A does not see session B state')
    assert.ok(!sA2.text.includes(token(300)), 'session A does not see session B history')
    assert.ok(sA2.text.includes('eegType=iEEG'))
  } finally {
    for (const handle of [a, b]) {
      try {
        await handle.dispose()
      } catch {
        // 释放失败不影响验收结论，句柄仍归真实宿主所有。
      }
    }
  }
}

/** 数据：真实 Profile 中的一次 Agent 回合与注入的会话状态；算法：状态变化实际改变模型可见提示。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof entryId, 'string')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires runTask')
  assert.ok(ctx?.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble is required')

  const store = requireStore(ctx, assert)
  const prompt = '我把睡眠图发给你了，请结合当前会话状态回答昨晚睡了多久。'
  const answer = '昨晚总睡眠 6 小时 7 分钟。'

  let seeded = false
  const before = (agent) => {
    assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before receives a real full agent')
    const sid = agent.id
    store.updateState(sid, {
      patientContext: { eegType: 'iEEG', sleepMonitoring: 'off' },
      routingFlags: { intent: 'data_query' },
      moderationResults: { last: 'safe' },
      queryMetadata: { window: 'night' },
    })
    for (let i = 0; i < TURNS - 1; i += 1) {
      store.appendMessage(sid, { role: i % 2 === 0 ? 'user' : 'assistant', text: `turn ${token(i)}` })
    }
    store.appendMessage(sid, {
      role: 'user',
      content: [
        { type: 'text', text: `sleep plot attached ${token(TURNS - 1)}` },
        { type: 'image', alt: 'hypnogram' },
      ],
    })
    store.appendMessage(sid, { role: 'user', text: `turn ${token(TURNS)}` })
    seeded = true
  }

  const after = async (agent, { requests, events } = {}) => {
    assert.ok(seeded, 'before() seeded real store state')
    assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'after receives the real agent')
    assert.ok(Array.isArray(requests) && requests.length >= 1, 'real model request captured')
    assert.ok(Array.isArray(events), 'real session events captured')

    const request = requests[0]
    assert.ok(Array.isArray(request?.messages) && request.messages.length > 0, 'model request carries messages')
    const systemTexts = []
    for (const msg of request.messages) {
      if (msg?.role !== 'system') continue
      if (msg.source && msg.source.kind !== 'system-prompt') continue
      const text = textOfContent(msg.content)
      if (text.length > 0) systemTexts.push(text)
    }
    assert.ok(systemTexts.length > 0, 'model request carries a system-prompt message from the plugin section')
    const systemText = systemTexts.join('\n')
    assert.ok(systemText.includes('eegType=iEEG'), 'model-visible system prompt carries this session patient context')
    assert.ok(systemText.includes('intent=data_query'), 'model-visible system prompt carries this session routing flags')
    assert.ok(systemText.includes('window=night'), 'model-visible system prompt carries this session query metadata')
    assert.equal((systemText.match(/\[h-\d{3}\]/g) || []).length, 200, 'model-visible section holds exactly the 200-message window')
    assert.ok(systemText.includes(token(TURNS)), 'newest message is model-visible')
    assert.ok(!systemText.includes(token(0)), 'message outside the window is absent from the model-visible section')
    assert.ok(/image omitted/.test(systemText) && systemText.includes('hypnogram'), 'image becomes descriptive text before the model sees it')

    const userText = request.messages
      .filter((msg) => msg?.role === 'user')
      .map((msg) => textOfContent(msg.content))
      .join('\n')
    assert.ok(userText.includes(prompt), 'real task prompt is present in the model request')

    const assistantText = events
      .filter((event) => event?.type === 'assistant/message')
      .map((event) => textOfContent(event.data?.message?.content))
      .join('\n')
    assert.ok(assistantText.includes(answer), 'deterministic assistant answer is recorded in the session event')

    const asm1 = await ctx.systemPrompt.assemble({ scope: agent })
    const sec1 = expectSection(asm1, assert, 'post-turn assembly')
    assert.ok(sec1.text.includes('eegType=iEEG'), 'real assembly after the turn matches the seeded state')

    store.updateState(agent.id, { patientContext: { sleepMonitoring: 'on' }, routingFlags: { intent: 'general_chat' } })
    const asm2 = await ctx.systemPrompt.assemble({ scope: agent })
    const sec2 = expectSection(asm2, assert, 'post-update assembly')
    assert.ok(sec2.text.includes('sleepMonitoring=on'), 'state change drives the next model-visible assembly')
    assert.ok(sec2.text.includes('intent=general_chat'))
    assert.ok(!sec2.text.includes('intent=data_query'), 'previous routing flag is replaced, not duplicated')
  }

  const result = await runTask({ prompt, responses: [answer], before, after })
  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask returned real requests')
  assert.ok(Array.isArray(result.events), 'runTask returned real session events')
}