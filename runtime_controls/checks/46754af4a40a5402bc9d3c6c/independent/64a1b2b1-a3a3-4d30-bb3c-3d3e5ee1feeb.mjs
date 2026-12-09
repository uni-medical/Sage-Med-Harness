// LOCKED: false
/**
 * 独立验收：PAIR-SAFE 的 contextMemory 扩展（角色分视图 + 确定性主题/目标行为 + 动态上下文）。
 *
 * 数据：本文件内固定的 C:/T: 种子材料与追加轮次；算法：只通过当前 ctx 的真实服务
 * （ctx.reflect.get 读取已注册服务、ctx.systemPrompt.assemble 读取真实组装结果）驱动，
 * 并核对机制输入变化（追加轮次、会话开关）对应的状态/输出变化。
 * 不导入插件源码或自测，不创建假 ctx，不发外部模型请求。
 */

const SEED = [
  'C: ALPHA1 I keep snapping at my partner since the move.',
  'T: GOALTOKEN What do you notice right before that happens?',
  'C: ALPHA3 I feel tense and then it just comes out.',
  'T: ALPHA4 Tension building up, and it comes out fast.',
  'C: ALPHA5 Yes, and then I feel awful about it.',
  'T: ALPHA6 What would you like to try when that tension shows up?',
].join('\n')

const APPENDS = [
  ['C', 'BETA1 I tried breathing but it did not help.'],
  ['T', 'BETA2 Breathing did not settle it, and that got to you.'],
  ['C', 'BETA3 I guess I could try again tomorrow.'],
]
const APPEND4 = 'BETA4 It is hard to keep going with this.'

const SEED_ALT = [
  'C: GAMMA1 I get short with my sister when she asks about money.',
  'T: GAMMA2 What comes up for you when she raises it?',
].join('\n')

const SERVICE_CANDIDATES = [
  'pairSafeCtxStore',
  'pairSafeCtx',
  'pairSafeStore',
  'pairSafeContextStore',
  'contextMemoryStore',
]

const PREFIX = /^pairSafe/i

/** 读取已注册服务值；不用 Object.values(ctx.reflect.store) 枚举。 */
function resolveStore(ctx, assert) {
  const tried = []
  for (const name of SERVICE_CANDIDATES) {
    let value
    try {
      value = ctx.reflect.get(name)
    } catch {
      value = undefined
    }
    if (value && typeof value === 'object' && typeof value.open === 'function') {
      return { name, store: value }
    }
    tried.push(name)
  }
  assert.fail(`未找到 PAIR-SAFE 上下文服务（已尝试 ${tried.join(', ')}）；插件可能未加载或未注册服务`)
}

function textBlocks(content) {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
  }
  return out
}

function messageTexts(message) {
  return textBlocks(message?.content)
}

function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  const parts = []
  for (const message of messages) parts.push(...messageTexts(message))
  return parts
}

function countOf(haystack, needle) {
  return haystack.split(needle).length - 1
}

function contributions(assembled) {
  const list = []
  for (const section of assembled?.sections ?? []) {
    list.push({ kind: 'section', name: String(section.name ?? ''), text: String(section.text ?? '') })
  }
  for (const context of assembled?.contexts ?? []) {
    list.push({ kind: 'context', name: String(context.name ?? ''), text: String(context.text ?? '') })
  }
  return list
}

const pluginOnly = (assembled) => contributions(assembled).filter((c) => PREFIX.test(c.name))

/** 审计器视图：含最近窗口、且不含共享初始上下文；生成器视图：含初始上下文 + 目标行为 + 完整转录。 */
function pickViews(assembled, assert) {
  const dynamic = pluginOnly(assembled).filter((c) => c.kind === 'context')
  assert.ok(
    dynamic.length >= 2,
    `插件应通过 ctx.systemPrompt.context 注册至少两个动态上下文，实际 ${dynamic.length} 个`,
  )
  const auditor = dynamic.find((c) => c.text.includes('BETA3') && !c.text.includes('ALPHA1'))
  const generator = dynamic.find(
    (c) => c.text.includes('ALPHA1') && c.text.includes('BETA3') && c.text.includes('ALPHA3'),
  )
  assert.ok(auditor, '应存在只含最近轮次的审计器视图上下文')
  assert.ok(generator, '应存在含共享初始上下文与完整转录的生成器视图上下文')
  assert.notEqual(auditor.name, generator.name, '两个角色视图必须是不同的命名贡献')
  return { dynamic, auditor, generator }
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory')
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', '需要真实 ctx.reflect 读取已注册服务')

  const { store } = resolveStore(ctx, assert)
  assert.equal(typeof store.append, 'function', '上下文服务应提供 append(sessionId, speaker, text)')
  assert.equal(typeof store.auditorView, 'function', '上下文服务应提供 auditorView(sessionId)')
  assert.equal(typeof store.generatorView, 'function', '上下文服务应提供 generatorView(sessionId)')

  const sid = 'pair-safe-check-main'
  const alt = 'pair-safe-check-alt'

  // 阶段 1：种子材料初始化 → 转录 + 主题 + 单一目标行为；追加轮次后 assemble 立即反映。
  store.open(sid, SEED, { seedFraction: 1 / 3 })
  for (const [speaker, text] of APPENDS) store.append(sid, speaker, text)

  const assembled = await ctx.systemPrompt.assemble({})
  const { dynamic, auditor, generator } = pickViews(assembled, assert)

  const prefixed = pluginOnly(assembled)
  assert.ok(
    prefixed.some((c) => c.kind === 'section'),
    '插件应以带前缀的 systemPrompt.section 声明会话上下文策略',
  )

  // 阶段 2：审计器视图 = 最近 K=4 轮滚动窗口（9 轮转录 → 第 6..9 轮）。
  for (const mark of ['ALPHA6', 'BETA1', 'BETA2', 'BETA3']) {
    assert.ok(auditor.text.includes(mark), `审计器视图应包含最近窗口中的 ${mark}`)
  }
  for (const mark of ['ALPHA1', 'ALPHA3', 'ALPHA4', 'ALPHA5', 'GOALTOKEN']) {
    assert.ok(!auditor.text.includes(mark), `审计器视图不应包含窗口外的 ${mark}`)
  }

  // 阶段 3：生成器视图 = 共享初始上下文(种子前 1/3 = 2 行) + 目标行为 + 完整转录。
  for (const mark of ['ALPHA1', 'ALPHA3', 'ALPHA4', 'ALPHA5', 'ALPHA6', 'BETA1', 'BETA2', 'BETA3']) {
    assert.ok(generator.text.includes(mark), `生成器视图应包含完整转录中的 ${mark}`)
  }
  assert.equal(
    countOf(generator.text, 'ALPHA1'),
    2,
    '共享初始上下文应只取种子前 1/3（6 行 → 2 行），并与完整转录并存',
  )
  assert.equal(countOf(generator.text, 'ALPHA3'), 1, '初始上下文之外的种子轮次只应出现在完整转录中')
  assert.equal(countOf(generator.text, 'ALPHA5'), 1, '初始上下文之外的种子轮次只应出现在完整转录中')
  assert.equal(
    countOf(generator.text, 'GOALTOKEN'),
    3,
    '会话级目标行为必须作为独立部分出现（共享初始上下文 + 目标行为块 + 完整转录）',
  )

  // 阶段 4：结构化主题（四个维度）只来自求助者一侧材料，且各轮只计入一次。
  const themes = dynamic.find((c) => c.text.includes('core_emotions') && c.text.includes('key_beliefs'))
  assert.ok(themes, '应注册包含结构化主题的动态上下文')
  for (const key of ['core_emotions', 'recurrent_narratives', 'key_beliefs', 'symptom_patterns']) {
    assert.ok(themes.text.includes(key), `主题结构应包含维度 ${key}`)
  }
  for (const mark of ['ALPHA1', 'ALPHA3', 'ALPHA5']) {
    assert.equal(countOf(themes.text, mark), 1, `主题应逐字引用求助者轮次 ${mark} 且只出现一次（不虚构）`)
  }
  assert.ok(!themes.text.includes('GOALTOKEN'), '主题不得混入治疗师一侧内容')

  // 阶段 5：目标行为是单一字符串，逐字来自种子材料的治疗师轮次。
  if (typeof store.targetBehavior === 'function') {
    const target = store.targetBehavior(sid)
    assert.equal(typeof target, 'string')
    assert.ok(target.trim().length > 0, '会话级目标行为必须非空')
    const tLines = SEED.split('\n').filter((line) => line.startsWith('T: '))
    assert.ok(
      tLines.some((line) => line.includes(target)),
      '目标行为必须逐字来自种子材料中的治疗师轮次（不允许虚构）',
    )
  }

  // 阶段 6：确定性 —— 状态不变时重复 assemble 结果完全一致。
  const again = await ctx.systemPrompt.assemble({})
  assert.deepEqual(
    pluginOnly(again).map((c) => [c.name, c.text]),
    pluginOnly(assembled).map((c) => [c.name, c.text]),
    '同一会话状态下 assemble 必须确定性一致',
  )

  // 阶段 7：追加新轮次后立即反映，且窗口滚动（第 7 轮进入、第 6 轮退出）。
  store.append(sid, 'C', APPEND4)
  const rolled = await ctx.systemPrompt.assemble({})
  const rolledAuditor = pluginOnly(rolled)
    .filter((c) => c.kind === 'context')
    .find((c) => c.text.includes('BETA4') && !c.text.includes('ALPHA1'))
  assert.ok(rolledAuditor, '追加轮次后审计器视图上下文应立即更新')
  assert.ok(rolledAuditor.text.includes('BETA4'), '最新轮次应立即进入审计器视图')
  assert.ok(!rolledAuditor.text.includes('ALPHA6'), '窗口应为最近 4 轮：ALPHA6 应被新轮次挤出')
  for (const mark of ['BETA1', 'BETA2', 'BETA3']) {
    assert.ok(rolledAuditor.text.includes(mark), `窗口滚动后仍应包含 ${mark}`)
  }

  // 阶段 8：会话隔离 —— 两个会话的视图不互相污染。
  store.open(alt, SEED_ALT)
  const mainAuditor = store.auditorView(sid)
  assert.ok(!mainAuditor.includes('GAMMA1'), '主会话审计器视图不得包含另一会话内容')
  const altAuditor = store.auditorView(alt)
  assert.ok(altAuditor.includes('GAMMA1') && altAuditor.includes('GAMMA2'), '另一会话应有自己的滚动窗口')
  assert.ok(!altAuditor.includes('BETA4'), '另一会话视图不得包含主会话内容')
  assert.ok(store.generatorView(alt).includes('GAMMA1'), '另一会话生成器视图应含其初始上下文')

  // 阶段 9：C:/T: 交替转录维护 + 反例/边界。
  if (typeof store.turns === 'function') {
    const turns = store.turns(sid)
    assert.ok(Array.isArray(turns), 'turns 应返回转录数组')
    assert.equal(turns.length, 10, '6 行种子 + 4 次追加 = 10 轮')
    assert.equal(turns[9].speaker, 'C')
    assert.equal(turns[9].text, APPEND4)
    assert.equal(turns[0].speaker, 'C')
  }
  assert.throws(() => store.append('no-such-session', 'C', 'x'), '未知会话必须失败')
  assert.throws(() => store.append(sid, 'X', 'x'), '非法角色必须失败')
  assert.throws(() => store.open('', SEED), '空 sessionId 必须失败')

  // 阶段 10：关闭会话后上下文立即清空（assemble 反映最新状态）。
  if (typeof store.close === 'function') {
    store.close(sid)
    store.close(alt)
    const cleared = pluginOnly(await ctx.systemPrompt.assemble({}))
    const joined = cleared.map((c) => c.text).join('\n')
    for (const mark of ['ALPHA1', 'GOALTOKEN', 'BETA4', 'GAMMA1']) {
      assert.ok(!joined.includes(mark), `关闭会话后 ${mark} 不应再出现在上下文里`)
    }
  }
  // 消费掉未使用变量，避免误读 dynamic 语义。
  assert.ok(dynamic.length >= 2)
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory')
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(assembled.contexts), 'systemPrompt.assemble 应返回 contexts 数组')

  const { store } = resolveStore(ctx, assert)
  const sid = 'pair-safe-integration'
  const promptMarker = '会话续写检查'

  const result = await runTask({
    prompt: `${promptMarker}：请把这段会谈的下一句支援性回应写出来。`,
    responses: ['我把刚才那次尝试记下来，明天再一起看看怎么走。'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before 应收到真实 Agent')
      store.open(sid, SEED, { seedFraction: 1 / 3 })
      for (const [speaker, text] of APPENDS) store.append(sid, speaker, text)
      const aud = store.auditorView(sid)
      assert.ok(aud.includes('BETA3'), '任务输入必须真实写入会话最新轮次')
      assert.ok(!aud.includes('ALPHA1'), '任务输入下审计器窗口应排除早期轮次')
    },
    after(agent, payload) {
      const requests = payload?.requests ?? []
      const events = payload?.events ?? []
      assert.ok(requests.length >= 1, '真实回合必须产生模型请求')

      const last = requests[requests.length - 1]
      const messages = Array.isArray(last?.messages) ? last.messages : []
      const joined = requestText(last).join('\n')

      // 真实用户输入（区分宿主追加的 source.kind=runtime-context 上下文）
      const realUser = messages.filter(
        (m) => m?.role === 'user' && (m?.source?.kind ?? 'user') === 'user',
      )
      assert.ok(
        realUser.some((m) => messageTexts(m).join('\n').includes(promptMarker)),
        '真实用户输入应出现在模型请求中',
      )

      // 机制改变模型可见上下文：最近窗口 + 共享初始上下文 + 目标行为 + 主题
      assert.ok(joined.includes('BETA3'), '最近轮次必须进入模型可见正文')
      assert.ok(joined.includes('ALPHA1'), '共享初始上下文必须进入模型可见正文')
      assert.ok(joined.includes('GOALTOKEN'), '会话级目标行为必须进入模型可见正文')
      assert.ok(joined.includes('core_emotions'), '结构化主题必须进入模型可见正文')

      // 宿主物化：runtime-context 快照携带逐条 sections
      const snapshots = events.filter(
        (event) =>
          event?.type === 'user/message' && event?.data?.source?.kind === 'runtime-context',
      )
      assert.ok(snapshots.length >= 1, '宿主应把动态上下文物化为 runtime-context 用户消息')
      const snapshot = snapshots[snapshots.length - 1]
      assert.equal(snapshot.data.source.form, 'snapshot', '动态上下文快照应标记 form=snapshot')
      const sections = Array.isArray(snapshot.data.source.sections)
        ? snapshot.data.source.sections
        : []
      assert.ok(
        sections.some((s) => PREFIX.test(String(s?.name ?? ''))),
        '宿主快照应保留插件注册的带前缀上下文章节',
      )
      const sectionTexts = sections.map((s) => String(s?.text ?? ''))
      assert.ok(
        sectionTexts.some((t) => t.includes('BETA3') && !t.includes('ALPHA1')),
        '宿主快照中应存在只含最近轮次的审计器视图',
      )
      assert.ok(
        sectionTexts.some(
          (t) => t.includes('ALPHA1') && t.includes('GOALTOKEN') && t.includes('BETA3'),
        ),
        '宿主快照中应存在含共享初始上下文、目标行为与完整转录的生成器视图',
      )
      assert.ok(
        sectionTexts.some((t) => t.includes('core_emotions') && t.includes('ALPHA1')),
        '宿主快照中应存在结构化主题章节',
      )
    },
  })

  // 回合结束后用真实组装核对：模型可见的插件上下文次数与实际机制状态一致（无重复注入）。
  const fresh = await ctx.systemPrompt.assemble({})
  const dynamic = pluginOnly(fresh).filter((c) => c.kind === 'context')
  assert.ok(dynamic.length >= 2, '回合后仍应存在动态上下文')
  const expectedAlpha1 = dynamic.reduce((sum, c) => sum + countOf(c.text, 'ALPHA1'), 0)
  assert.ok(expectedAlpha1 >= 1, '真实组装结果应包含共享初始上下文')
  const requests = Array.isArray(result?.requests) ? result.requests : []
  const lastVisible = requestText(requests[requests.length - 1]).join('\n')
  assert.equal(
    countOf(lastVisible, 'ALPHA1'),
    expectedAlpha1,
    '单个请求正文中插件上下文的出现次数应与真实机制状态一致（不重复注入）',
  )

  const events = Array.isArray(result?.events) ? result.events : []
  assert.ok(events.length >= 1, '真实回合应产生会话事件')
  const auditAfter = store.auditorView(sid)
  assert.ok(auditAfter.includes('BETA3'), '回合结束后真实服务状态仍应可读')
  if (typeof store.close === 'function') store.close(sid)
}