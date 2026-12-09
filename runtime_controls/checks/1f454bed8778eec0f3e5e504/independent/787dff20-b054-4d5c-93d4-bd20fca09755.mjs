// LOCKED: false
/**
 * 独立验收：EVADE 视图上下文记忆（role=contextMemory）。
 *
 * 论文依据（arXiv:2608.18833，Algorithm 1 / Eq. 6）：先在全图上作答，再由自提议 ROI
 * 放大出第二个视图，用跨视图一致性（闭式精确匹配、开放题 token-overlap F1 阈值）作为
 * 证据门，而不是重读文本；不一致时合并两个视图再做调和判定。
 *
 * 本 Entry 的声明边界：只维护查询级多视图记忆、答案规范化与跨视图比较，并把当前上下文
 * 摘要注入真实 prompt；不调用模型、不做图像解码、不生成答案。因此这里验证的是该记忆/
 * 比较层在真实宿主中的行为：服务状态变化 -> 真实 systemPrompt.assemble 的 section 文本
 * 变化 -> 真实 Agent 回合的模型可见 system prompt 变化；以及反例（缺视图、闭式不一致、
 * 开放题阈值翻转、上下文关闭/替换、非法输入）。
 *
 * 纯逻辑函数（normalizeAnswer / resolveRegion / padBox / zoomTargetSize）由安装自测负责，
 * 独立检查不从插件源码导入。
 */

const SERVICE_NAME = 'evadeViewContextMemory'
const SECTION_NAME = 'evadeViewContext.views'
const PREFIX = 'evadeViewContext'
const PLACEHOLDER = 'no active view context'

/** 只读 content 中的文本块，不递归收集整个对象。 */
function textBlocks(content) {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts
}

/** 单个真实请求中指定 role 的可见正文。 */
function roleText(request, role) {
  const parts = []
  for (const message of request?.messages ?? []) {
    if (!message || message.role !== role) continue
    parts.push(...textBlocks(message.content))
  }
  return parts.join('\n')
}

/** 从真实 assemble 结果取本 Entry 注册的 section。 */
function findSection(assembly) {
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : []
  return (
    sections.find((s) => s && s.name === SECTION_NAME) ??
    sections.find((s) => s && typeof s.name === 'string' && s.name.startsWith(PREFIX))
  )
}

function sectionNames(assembly) {
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : []
  return sections.map((s) => s?.name)
}

/** 会话事件中 user/message 的正文（user/message 的 data 就是 UserMessage）。 */
function userEventText(event) {
  const data = event?.data
  return textBlocks(data?.content).join('\n')
}

/** 按 source.kind 统计真实用户输入，区分宿主注入的 runtime-context。 */
function inputCounts(events) {
  const counts = {}
  for (const event of events ?? []) {
    if (event?.type !== 'user/message') continue
    const kind = event.data?.source?.kind ?? 'unknown'
    counts[kind] = (counts[kind] ?? 0) + 1
  }
  return counts
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory')

  const memory = ctx.reflect.get(SERVICE_NAME)
  assert.ok(memory, 'profile must expose the provided service ' + SERVICE_NAME)
  for (const method of ['begin', 'add', 'consistency', 'reconcile', 'end']) {
    assert.equal(typeof memory[method], 'function', 'service ' + SERVICE_NAME + ' must expose ' + method + '()')
  }

  // 真实宿主 assemble 每次重新求值 section provider。
  const readSection = async (label) => {
    const assembly = await ctx.systemPrompt.assemble({})
    const section = findSection(assembly)
    assert.ok(
      section && typeof section.text === 'string',
      label + ': registered system section ' + SECTION_NAME + ' missing; sections=' + JSON.stringify(sectionNames(assembly)),
    )
    return section.text
  }

  // 1) 基线：无活跃查询，section 仍注册且带唯一前缀的占位文本。
  const baselineAssembly = await ctx.systemPrompt.assemble({})
  const baseline = await readSection('baseline')
  const prefixed = (baselineAssembly.sections ?? []).filter((s) => typeof s?.name === 'string' && s.name.startsWith(PREFIX))
  assert.equal(prefixed.length, 1, 'exactly one uniquely prefixed section must be registered: ' + JSON.stringify(sectionNames(baselineAssembly)))
  assert.ok(baseline.includes(PLACEHOLDER), 'no active query must render the placeholder: ' + baseline.slice(0, 300))
  assert.ok(!/query=/.test(baseline), 'baseline must not claim an active query: ' + baseline.slice(0, 300))

  // 2) 闭式：全图 + 放大视图一致 -> 单次 assemble 反映视图数量、来源与规范化答案。
  memory.begin({ queryId: 'review-closed-1', question: 'is the lung normal?', kind: 'closed' })
  memory.add({ kind: 'global', answer: 'Yes.', confidence: 0.91 })
  const missingView = memory.consistency()
  assert.equal(missingView.agree, false, 'global-only context must not report cross-view agreement')
  assert.match(String(missingView.reason), /missing/i, 'global-only context must identify the missing view: ' + JSON.stringify(missingView))
  memory.add({ kind: 'zoom', answer: 'yes', confidence: 0.72 })
  const agree = memory.consistency()
  assert.equal(agree.agree, true, 'normalized closed answers Yes. / yes must agree: ' + JSON.stringify(agree))
  const active = await readSection('closed-agree')
  assert.match(active, /review-closed-1/, 'assembled prompt must carry the active query id: ' + active)
  assert.match(active, /views=2/, 'assembled prompt must report two views: ' + active)
  assert.match(active, /normalized="yes"/, 'assembled prompt must expose the normalized answer: ' + active)
  assert.match(active, /(^|\n)\s*-\s*global\b/, 'assembled prompt must name the global view source: ' + active)
  assert.match(active, /(^|\n)\s*-\s*zoom\b/, 'assembled prompt must name the zoom view source: ' + active)
  assert.notEqual(active, baseline, 'assembled prompt must change when the view context changes')

  // 3) 闭式反例 + 合并调和上下文。
  memory.begin({ queryId: 'review-closed-2', question: 'what is the finding?', kind: 'closed' })
  memory.add({ kind: 'global', answer: 'nodule', confidence: 0.64 })
  const replaced = await readSection('global-only')
  assert.ok(replaced.includes('review-closed-2'), 'new query context must be rendered: ' + replaced)
  assert.ok(!replaced.includes('review-closed-1'), 'begin() must replace the previous query context: ' + replaced)
  memory.add({ kind: 'zoom', answer: 'mass', confidence: 0.59 })
  const disagree = memory.consistency()
  assert.equal(disagree.agree, false, 'nodule / mass must not pass closed exact agreement: ' + JSON.stringify(disagree))
  const merged = memory.reconcile()
  assert.equal(merged.merged, true, 'disagreement must merge both views for reconciliation: ' + JSON.stringify(merged))
  assert.equal(merged.views.length, 2, 'merged context must carry both views: ' + JSON.stringify(merged.views))
  memory.add({ kind: 'reconcile', answer: 'mass', confidence: 0.83 })
  const reconciled = await readSection('reconcile-appended')
  assert.match(reconciled, /views=3/, 'reconcile view must be appended to the query context: ' + reconciled)
  assert.match(reconciled, /(^|\n)\s*-\s*reconcile\b/, 'assembled prompt must name the reconcile source: ' + reconciled)
  assert.match(reconciled, /normalized="mass"/, 'reconcile view answer must be normalized in the prompt: ' + reconciled)

  // 4) 开放题：同一对答案在不同阈值下结论翻转（并核对 F1 独立期望值 0.8）。
  memory.begin({ queryId: 'review-open-1', question: 'which region is affected?', kind: 'open' })
  memory.add({ kind: 'global', answer: 'left lung', confidence: 0.8 })
  memory.add({ kind: 'zoom', answer: 'left lung base', confidence: 0.7 })
  const loose = memory.consistency({ theta: 0.5 })
  const strict = memory.consistency({ theta: 0.99 })
  assert.equal(loose.agree, true, 'F1 0.8 must clear theta 0.5: ' + JSON.stringify(loose))
  assert.ok(typeof loose.f1 === 'number' && loose.f1 >= 0.5 && loose.f1 < 1, 'open agreement must report an F1 in [0.5,1): ' + JSON.stringify(loose))
  assert.equal(strict.agree, false, 'F1 0.8 must fail theta 0.99: ' + JSON.stringify(strict))

  // 5) 拒绝路径与生命周期：非法视图不落盘；关闭后回到占位并拒绝写入。
  memory.begin({ queryId: 'review-guard-1', question: 'is the lung normal?', kind: 'closed' })
  assert.throws(() => memory.add({ kind: 'bogus', answer: 'x', confidence: 0.5 }), TypeError, 'invalid view kind must be rejected')
  assert.throws(() => memory.add({ kind: 'global', answer: 'x', confidence: 1.5 }), RangeError, 'out-of-range confidence must be rejected')
  const guarded = await readSection('after-rejected')
  assert.match(guarded, /review-guard-1/, 'rejected views must keep the query context alive: ' + guarded)
  assert.match(guarded, /views=0/, 'rejected views must not be stored: ' + guarded)
  memory.end()
  const ended = await readSection('ended')
  assert.ok(ended.includes(PLACEHOLDER), 'closed context must render the placeholder: ' + ended)
  assert.throws(() => memory.add({ kind: 'global', answer: 'x', confidence: 0.5 }), /no active/i, 'closed context must reject further views')
  assert.throws(() => memory.consistency(), /no active/i, 'closed context must reject consistency checks')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory')

  const memory = ctx.reflect.get(SERVICE_NAME)
  assert.ok(memory, 'the fresh check profile must expose ' + SERVICE_NAME)
  assert.equal(typeof memory.begin, 'function', SERVICE_NAME + ' must expose begin()')

  // 阶段 A：全新 Profile 尚无视图上下文；真实 Agent 回合的模型可见 system prompt 带占位文本。
  const baselineAssembly = await ctx.systemPrompt.assemble({})
  const baselineSection = findSection(baselineAssembly)
  assert.ok(baselineSection && baselineSection.text.includes(PLACEHOLDER), 'fresh profile must render the placeholder section: ' + JSON.stringify(sectionNames(baselineAssembly)))

  const firstPrompt = 'Is the lung normal?'
  const first = await runTask({ prompt: firstPrompt, responses: ['Yes.'] })
  assert.equal(first.requests.length, 1, 'deterministic task must consume exactly one declared response: ' + first.requests.length)
  const firstSystem = roleText(first.requests[0], 'system')
  assert.ok(firstSystem.includes(baselineSection.text), 'real Agent system prompt must materialize the plugin section: ' + firstSystem.slice(-500))
  const firstCounts = inputCounts(first.events)
  assert.equal(firstCounts.user, 1, 'exactly one real user input must reach the session: ' + JSON.stringify(firstCounts))
  const firstUserEvents = first.events.filter((e) => e.type === 'user/message' && e.data?.source?.kind === 'user')
  assert.equal(firstUserEvents.length, 1, 'real user input event must keep source.kind=user')
  assert.equal(userEventText(firstUserEvents[0]), firstPrompt, 'real user input body must be preserved')
  assert.ok(first.events.some((e) => e.type === 'turn/start') && first.events.some((e) => e.type === 'turn/end'), 'real Agent turn must open and settle')
  const firstSystemEvents = first.events.filter((e) => e.type === 'system/message')
  const firstSystemEventText = firstSystemEvents.map((e) => textBlocks(e.data?.message?.content).join('\n')).join('\n')
  assert.ok(firstSystemEventText.includes(baselineSection.text), 'host must persist the assembled system prompt carrying the section')

  // 阶段 B：真实服务创建闭式视图上下文 -> 下一次真实 Agent 请求的 system prompt 变化。
  const observed = {}
  const secondPrompt = 'Re-read the stored view evidence for that image.'
  const second = await runTask({
    prompt: secondPrompt,
    responses: ['The whole-image and zoomed answers agree.'],
    before: () => {
      memory.begin({ queryId: 'integration-closed-42', question: 'is the lung normal?', kind: 'closed' })
      memory.add({ kind: 'global', answer: 'Yes.', confidence: 0.93 })
      observed.missingView = memory.consistency()
      memory.add({ kind: 'zoom', answer: 'yes', confidence: 0.71 })
      observed.agree = memory.consistency()
    },
  })
  assert.equal(observed.missingView.agree, false, 'real service must refuse agreement before the zoom view exists: ' + JSON.stringify(observed.missingView))
  assert.equal(observed.agree.agree, true, 'real service must agree on normalized closed answers: ' + JSON.stringify(observed.agree))
  assert.equal(second.requests.length, 1, 'deterministic task must consume exactly one declared response: ' + second.requests.length)
  const secondSystem = roleText(second.requests[0], 'system')
  assert.match(secondSystem, /integration-closed-42/, 'real model request must carry the active query id: ' + secondSystem.slice(-500))
  assert.match(secondSystem, /views=2/, 'real model request must carry the view count: ' + secondSystem.slice(-500))
  assert.match(secondSystem, /normalized="yes"/, 'real model request must carry the normalized answer: ' + secondSystem.slice(-500))
  assert.ok(!firstSystem.includes('integration-closed-42'), 'an earlier turn must not see a context created later')
  assert.ok(!roleText(second.requests[0], 'user').includes('integration-closed-42'), 'view context must enter the system section, not a user message')
  const secondCounts = inputCounts(second.events)
  assert.equal(secondCounts.user, 1, 'second real turn must keep exactly one user input: ' + JSON.stringify(secondCounts))

  // 阶段 C：开放题不一致 + 合并调和上下文 -> 生命周期替换，视图数变化。
  const thirdPrompt = 'Do the two views agree about the affected region?'
  const third = await runTask({
    prompt: thirdPrompt,
    responses: ['No, the zoomed view reports a different region.'],
    before: () => {
      memory.begin({ queryId: 'integration-open-43', question: 'which region is affected?', kind: 'open' })
      memory.add({ kind: 'global', answer: 'left lung', confidence: 0.62 })
      memory.add({ kind: 'zoom', answer: 'right lung base', confidence: 0.58 })
      observed.openGate = memory.consistency({ theta: 0.5 })
      observed.merged = memory.reconcile()
      memory.add({ kind: 'reconcile', answer: 'right lung base', confidence: 0.6 })
    },
  })
  assert.equal(third.requests.length, 1, 'deterministic task must consume exactly one declared response: ' + third.requests.length)
  assert.equal(observed.openGate.agree, false, 'left lung / right lung base must fail theta 0.5 (independent F1 0.4): ' + JSON.stringify(observed.openGate))
  assert.ok(typeof observed.openGate.f1 === 'number' && observed.openGate.f1 < 0.5, 'open gate must report sub-threshold F1: ' + JSON.stringify(observed.openGate))
  assert.equal(observed.merged.merged, true, 'disagreeing views must be merged for reconciliation: ' + JSON.stringify(observed.merged))
  const thirdSystem = roleText(third.requests[0], 'system')
  assert.match(thirdSystem, /integration-open-43/, 'real model request must carry the new query id: ' + thirdSystem.slice(-500))
  assert.match(thirdSystem, /views=3/, 'real model request must carry all three views: ' + thirdSystem.slice(-500))
  assert.match(thirdSystem, /(^|\n)\s*-\s*reconcile\b/, 'real model request must carry the reconcile view: ' + thirdSystem.slice(-500))
  assert.ok(!thirdSystem.includes('integration-closed-42'), 'begin() must replace the previous query context in the real prompt')
  const thirdCounts = inputCounts(third.events)
  assert.equal(thirdCounts.user, 1, 'third real turn must keep exactly one user input: ' + JSON.stringify(thirdCounts))
  assert.ok(third.events.some((e) => e.type === 'turn/start') && third.events.some((e) => e.type === 'turn/end'), 'third real turn must open and settle')
}