// LOCKED: false
// 独立行为验收（真实宿主）：不导入旧源码纯函数、不硬编码 Entry hash、不创建假 ctx。
// 机制命题：(1) 经验记忆确定性地整合/去重/分析/精炼（低风险才合并，丢失关键 token 回滚）；
// (2) 程序记忆 = 活跃概览 + 被动文档，支持子串/正则检索、行号与上下文窗口；
// (3) 两种记忆都以 systemPrompt context/section 的动态 text 函数接入，状态变化立即出现在
//     真实装配结果与真实模型请求的可见正文中（属于上下文扩展，不是 ReAct 循环替换）。

const SERVICE = 'discoveryagent-memory'
const EMPIRICAL = 'discoveryagent-memory:empirical'
const PROCEDURAL = 'discoveryagent-memory:procedural'

function contribution(assembly, name) {
  const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : []
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : []
  const c = contexts.find(x => x && x.name === name)
  if (c) return { kind: 'context', entry: c }
  const s = sections.find(x => x && x.name === name)
  if (s) return { kind: 'section', entry: s }
  return undefined
}

function blockText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(b => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
}

function messageTexts(request) {
  return (request?.messages || []).map(m => ({
    role: m?.role,
    source: m?.source,
    text: blockText(m?.content),
    raw: m,
  }))
}

function sameLineCount(text, needle) {
  return text.split('\n').filter(l => l.includes(needle)).length
}

// 记忆正文必须真实出现在模型可见正文里，且来源是宿主装配（system 段或 runtime-context 消息），
// 且每个宿主通道内不得重复注入。
function assertMaterialized(assert, texts, needle, where) {
  const carriers = texts.filter(t => t.text.includes(needle))
  assert.ok(carriers.length >= 1, where + ' 必须出现在模型可见正文中')
  for (const c of carriers) {
    const hosted = c.role === 'system' || c.source?.kind === 'runtime-context'
    assert.ok(hosted, where + ' 必须来自宿主装配的 system/runtime-context，实际 role=' + c.role + ' source=' + JSON.stringify(c.source))
    assert.equal(sameLineCount(c.text, needle), 1, where + ' 在同一条消息内不得重复注入')
  }
  assert.ok(carriers.filter(c => c.role === 'system').length <= 1, where + ' 在 system 段最多出现一次')
  assert.ok(carriers.filter(c => c.source?.kind === 'runtime-context').length <= 1, where + ' 在 runtime-context 通道最多出现一次')
  return carriers
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', '该 Entry 必须按 contextMemory 角色验收')
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '需要真实宿主 ctx.systemPrompt')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', '插件必须注册服务 ' + SERVICE + '（entry=' + entryId + '）')
  for (const m of ['integrateRound', 'analyze', 'refine', 'grep', 'setActive', 'setPassive', 'getEmpirical']) {
    assert.equal(typeof service[m], 'function', '插件服务必须提供 ' + m)
  }

  // ---- 装配基线：两条贡献（经验 context、程序 section）都必须是真实文本 ----
  const base = service.getEmpirical()
  assert.ok(Array.isArray(base), 'getEmpirical 必须返回条目数组')
  const n0 = base.length
  const asm0 = await ctx.systemPrompt.assemble({})
  const emp0 = contribution(asm0, EMPIRICAL)
  assert.ok(emp0, '装配结果必须含 ' + EMPIRICAL)
  assert.equal(typeof emp0.entry.text, 'string')
  const proc0 = contribution(asm0, PROCEDURAL)
  assert.ok(proc0, '装配结果必须含 ' + PROCEDURAL)
  assert.equal(typeof proc0.entry.text, 'string')

  // ---- 整合：新报告条目进入状态并立即改变装配文本（动态 text 函数） ----
  const probeA = 'low-z AUROC reached 0.971 with 46 features.'
  const r1 = service.integrateRound(probeA, { round: 41 })
  assert.equal(r1.length, n0 + 1, '新内容必须追加为 1 条')
  assert.ok(r1.some(e => e.text === probeA && e.round === 41), '条目必须保留文本与轮次')
  const asm1 = await ctx.systemPrompt.assemble({})
  const emp1 = contribution(asm1, EMPIRICAL)
  assert.ok(emp1.entry.text.includes('0.971'), '状态变化必须立刻反映到装配结果')
  assert.ok(emp1.entry.text.includes('r41'), '条目必须带来源/轮次标记')
  assert.notEqual(emp1.entry.text, emp0.entry.text, '装配文本必须随状态变化')
  assert.equal(sameLineCount(emp1.entry.text, probeA), 1, '同一请求正文内条目只出现一次')

  // ---- 去重：同一规范化文本重复上报只保留 1 条，且不重复注入正文 ----
  const n1 = service.getEmpirical().length
  assert.equal(service.integrateRound(probeA, { round: 41 }).length, n1, '同轮重复上报必须去重')
  assert.equal(service.integrateRound(probeA, { round: 42, source: 'reviewer' }).length, n1, '同一规范化文本不得按来源重复累积')
  const asmDup = await ctx.systemPrompt.assemble({})
  assert.equal(sameLineCount(contribution(asmDup, EMPIRICAL).entry.text, probeA), 1, '去重后正文仍只出现一次')

  // ---- 完整性：每条不同文本都必须保留（不得因去重丢内容） ----
  const nearA = 'median premium rose to 2200 dollars in 2023'
  const nearB = 'median premium rose to 2200 dollars in 2023 overall'
  service.integrateRound(nearA, { round: 42 })
  const afterNearA = service.getEmpirical()
  assert.equal(afterNearA.length, n1 + 1, '不同文本必须各留 1 条')
  service.integrateRound(nearB, { round: 43 })
  const list2 = service.getEmpirical()
  assert.equal(list2.length, n1 + 2, '近似但不同的文本必须都保留')
  const iA = list2.findIndex(e => e.text === nearA)
  const iB = list2.findIndex(e => e.text === nearB)
  assert.ok(iA >= 0 && iB >= 0 && iA !== iB, '两条近似条目必须都在状态中')

  // ---- 分析：近似重复必须被标记且不得判为可自动合并的低风险；关键数字受保护 ----
  const cands2 = service.analyze()
  assert.ok(Array.isArray(cands2) && cands2.length > 0, 'analyze 必须产出候选')
  assert.ok(!cands2.some(c => c.kind === 'exact-duplicate'), '文本唯一时不得虚报精确重复')
  const near = cands2.find(c => c.kind === 'near-duplicate' && Array.isArray(c.indices) && c.indices.includes(iA) && c.indices.includes(iB))
  assert.ok(near, 'analyze 必须识别近似重复')
  assert.ok(['medium', 'high'].includes(near.risk), '近似重复不得判为低风险，实际 ' + near.risk)
  assert.ok(Array.isArray(near.mustPreserve) && near.mustPreserve.includes('num:2200'), '必须保护数字 2200')

  // ---- 精炼：非低风险一律跳过且原样保留 ----
  const refined = service.refine(cands2)
  const kept = refined.entries
  assert.equal(kept.filter(e => e.text === nearA).length, 1, '近似条目 A 必须原样保留')
  assert.equal(kept.filter(e => e.text === nearB).length, 1, '近似条目 B 必须原样保留')
  assert.ok(refined.skipped.some(s => s.candidate && s.candidate.kind === 'near-duplicate'), '近似重复候选必须被跳过')
  assert.ok(refined.skipped.some(s => String(s.reason).includes(near.risk)), '跳过必须记录真实风险等级')
  const asm2 = await ctx.systemPrompt.assemble({})
  const asm2Text = contribution(asm2, EMPIRICAL).entry.text
  // nearA 是 nearB 的子串：两条近似条目各渲染一行，共 2 行，且 nearB 只出现一次。
  assert.equal(sameLineCount(asm2Text, 'median premium rose to 2200 dollars in 2023'), 2, '跳过合并后装配文本必须保留两条近似条目')
  assert.equal(sameLineCount(asm2Text, nearB), 1, '较长的近似条目不得重复注入')

  // ---- 低风险合并：短条目并入前一条，内容不丢失 ----
  const prevText = kept[kept.length - 1].text
  const shortEntry = 'short note here'
  service.integrateRound(shortEntry, { round: 45 })
  const beforeMerge = service.getEmpirical()
  const shortIdx = beforeMerge.findIndex(e => e.text === shortEntry)
  assert.equal(shortIdx, beforeMerge.length - 1, '短条目必须是最后一条，便于合并')
  const shortCand = service.analyze().find(c => c.kind === 'short-entry' && c.indices.includes(shortIdx))
  assert.ok(shortCand, 'analyze 必须识别可合并短条目')
  assert.equal(shortCand.risk, 'low', '无数字短条目应为低风险')
  const merged = service.refine([shortCand])
  assert.equal(merged.entries.length, beforeMerge.length - 1, '低风险短条目合并必须减少 1 条')
  assert.ok(merged.applied.length === 1, '必须记录 1 项已应用的合并')
  const mergedEntry = merged.entries[merged.entries.length - 1]
  assert.ok(mergedEntry.text.includes(prevText) && mergedEntry.text.includes(shortEntry), '合并后必须同时保留前一条与短条目内容')
  const asm3 = await ctx.systemPrompt.assemble({})
  assert.ok(contribution(asm3, EMPIRICAL).entry.text.includes(shortEntry), '合并结果必须反映到装配文本')

  // ---- 回滚反证：若合并会丢失数字关键信息，必须整体撤销且条目不丢 ----
  service.integrateRound('alpha', { round: 46, source: 'probe' })
  service.integrateRound('beta 99', { round: 46, source: 'probe' })
  const list3 = service.getEmpirical()
  const iAlpha = list3.findIndex(e => e.text === 'alpha')
  const iBeta = list3.findIndex(e => e.text === 'beta 99')
  assert.ok(iAlpha >= 0 && iBeta >= 0 && iAlpha < iBeta, '回滚夹具索引必须有效且有序')
  const rolled = service.refine([{ kind: 'exact-duplicate', indices: [iAlpha, iBeta], risk: 'low', mustPreserve: [], reason: 'independent negative control' }])
  assert.equal(rolled.entries.length, list3.length, '丢失关键 token 的合并必须整体回滚')
  assert.ok(rolled.entries.some(e => e.text === 'beta 99'), '回滚后含数字条目必须仍在')
  assert.ok(rolled.skipped.some(s => String(s.reason).includes('lose key tokens')), '回滚必须记录 lose key tokens 原因')

  // ---- 程序记忆：活跃概览 + 被动文档，动态渲染 ----
  const passive = 'line one\ntrain_gnn_cv.py trains the GAT model\nline three\nline four'
  const active = 'active overview v3: run experiments/scripts/train_gnn_cv.py'
  service.setActive(active)
  service.setPassive(passive)
  const asm4 = await ctx.systemPrompt.assemble({})
  const proc4 = contribution(asm4, PROCEDURAL)
  assert.ok(proc4.entry.text.includes(active), '程序记忆必须含活跃概览')
  assert.ok(proc4.entry.text.includes(String(passive.length) + ' chars'), '程序记忆必须含被动文档实时长度')
  assert.notEqual(proc4.entry.text, proc0.entry.text, '程序记忆文本必须随状态变化')

  // ---- 检索：子串命中首条、行号 1-based、上下文窗口、边界裁剪 ----
  const hits = service.grep('train_gnn_cv', { before: 1, after: 1 })
  assert.equal(hits.length, 1, '子串检索必须只命中 1 行')
  assert.equal(hits[0].line, 2, '行号必须为 2（1-based）')
  assert.deepEqual(hits[0].context, ['line one', 'train_gnn_cv.py trains the GAT model', 'line three'], '上下文窗口必须为命中行 ±1')
  const startHits = service.grep('line one', { before: 5, after: 0 })
  assert.equal(startHits.length, 1)
  assert.equal(startHits[0].line, 1)
  assert.deepEqual(startHits[0].context, ['line one'], '起点边界必须裁剪到第 1 行')

  // ---- 检索：正则模式、maxHits 上限、非法正则拒绝 ----
  service.setPassive('a1\na2\na3')
  const rx = service.grep('a\\d', { regex: true, maxHits: 2 })
  assert.equal(rx.length, 2, 'maxHits 必须限制正则命中数')
  assert.equal(rx[0].line, 1)
  assert.equal(rx[1].line, 2)
  assert.throws(() => service.grep('(', { regex: true }), '非法正则必须抛错而不是静默返回空')

  // ---- 边界输入：空/无效报告不得改变状态 ----
  const nBeforeNull = service.getEmpirical().length
  const nullRes = service.integrateRound(null)
  assert.ok(Array.isArray(nullRes), '空输入必须返回数组')
  assert.equal(nullRes.length, nBeforeNull, '空输入不得追加条目')
  assert.equal(service.getEmpirical().length, nBeforeNull, '空输入后状态长度不变')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory', '该 Entry 必须按 contextMemory 角色验收')
  assert.equal(typeof runTask, 'function', '需要真实宿主 runTask（entry=' + entryId + '）')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service.integrateRound === 'function', '插件服务必须可用')

  const turnAMarker = 'Turn A: low-z AUROC 0.971 with 46 features'
  const turnBMarker = 'Turn B: AUROC 0.958 for the photometry-only MLP'
  const overview = 'overview: memory probe for entry check'
  const passive = 'probe line one\ntrain_gnn_cv.py trains the GAT model\nprobe line three'
  const toolOutput = 'probe-42'
  const seen = { definitions: 0 }

  const first = await runTask({
    prompt: '请执行一次真实命令，然后汇总已注入的记忆。',
    responses: [
      { tool: 'bash', arguments: { description: 'memory probe command', command: 'printf "probe-%s\\n" "$((6*7))"' } },
      '已执行命令并核验注入的记忆。',
    ],
    before: async (agent) => {
      const defs = await ctx.tools.definitions(agent)
      assert.ok(Array.isArray(defs) && defs.length > 0, '必须存在真实工具定义（不是描述符）')
      const bash = defs.find(d => d && d.name === 'bash')
      assert.ok(bash, '原生 bash 工具必须真实可用')
      const params = bash.parameters || {}
      assert.equal(params.type, 'object', 'bash 参数必须是 JSON Schema object')
      assert.ok(params.properties && params.properties.description && params.properties.command, 'bash 必须要求 description 与 command')
      assert.ok(Array.isArray(params.required) && params.required.includes('description') && params.required.includes('command'), 'bash 必填字段必须是 description+command')
      seen.definitions = defs.length

      service.setActive(overview)
      service.setPassive(passive)
      service.integrateRound(turnAMarker, { round: 71 })
    },
    after: async (agent, { requests, events }) => {
      assert.ok(requests.length >= 2, '工具调用后必须再有一次模型请求，实际 ' + requests.length)
      assert.ok(seen.definitions > 0, 'before 阶段必须读到真实工具定义')

      const firstTexts = messageTexts(requests[0])
      assertMaterialized(assert, firstTexts, turnAMarker, '经验记忆')
      assertMaterialized(assert, firstTexts, overview, '程序记忆活跃概览')
      assertMaterialized(assert, firstTexts, String(passive.length) + ' chars', '程序记忆被动文档长度')

      const toolTexts = messageTexts(requests[1])
      assert.ok(toolTexts.some(t => JSON.stringify(t.raw || {}).includes(toolOutput)), '工具结果必须回灌进第二次请求')
      assertMaterialized(assert, toolTexts, turnAMarker, '第二次请求的经验记忆')
      assertMaterialized(assert, toolTexts, overview, '第二次请求的程序概览')

      const resultEvents = events.filter(e => e.type === 'tool/result')
      assert.ok(resultEvents.length >= 1, '必须产生真实 tool/result 事件')
      assert.ok(resultEvents.some(e => JSON.stringify(e.data).includes(toolOutput)), 'bash 必须真实执行并返回 probe-42')
      assert.ok(!resultEvents.some(e => JSON.stringify(e.data).includes('"isError":true')), 'bash 不得以错误状态结束')
      assert.ok(events.some(e => e.type === 'turn/end'), '本轮必须正常结束')

      const snapshot = await ctx.sessionQuery.readSession(agent.id)
      assert.ok(snapshot && Array.isArray(snapshot.events), 'readSession 必须返回可回放事件')
      assert.equal(snapshot.inheritedEventCount, 0, '新会话不得继承历史事件')
      assert.ok(snapshot.events.some(e => e.type === 'user/message'), '持久化事件必须含用户消息')
      assert.ok(snapshot.events.some(e => e.type === 'assistant/message'), '持久化事件必须含助手消息')
    },
  })
  assert.ok(first.requests.length >= 2, '第一轮必须至少两次模型请求')

  // ---- 跨轮累积：新轮次进入记忆，重复上报不得重复注入 ----
  service.integrateRound(turnBMarker, { round: 72 })
  service.integrateRound(turnBMarker, { round: 72 })
  assert.equal(service.getEmpirical().filter(e => e.text === turnBMarker).length, 1, '重复上报必须只保留 1 条')

  await runTask({
    prompt: '请确认累积记忆后继续。',
    responses: ['已确认累积记忆。'],
    after: async (agent, { requests }) => {
      assert.equal(requests.length, 1, '纯文本响应只需一次请求，实际 ' + requests.length)
      const texts = messageTexts(requests[0])
      assertMaterialized(assert, texts, turnAMarker, '第二轮请求中的第一轮记忆')
      assertMaterialized(assert, texts, turnBMarker, '第二轮请求中的新增记忆')
      assertMaterialized(assert, texts, overview, '第二轮请求中的程序概览')

      const snapshot = await ctx.sessionQuery.readSession(agent.id)
      assert.ok(snapshot.events.some(e => e.type === 'assistant/message'), '第二轮必须持久化助手消息')
      assert.ok(snapshot.events.some(e => e.type === 'user/message'), '第二轮会话必须记录真实用户输入')
    },
  })
}