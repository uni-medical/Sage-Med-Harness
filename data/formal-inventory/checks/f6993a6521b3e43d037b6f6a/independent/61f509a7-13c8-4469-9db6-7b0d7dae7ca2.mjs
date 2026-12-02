// LOCKED: false
// 独立准入验收：pgxai evidence memory（contextMemory 扩展）。
//
// 论文依据（npj Digit. Med. 2026, s41746-026-02590-w）：
//  - "Storing and continuous updates": 所有注释、聚合证据表与推荐按 PMID 与
//    gene–drug–phenotype 三元组存入集中库；每周扫描新文献后按
//    retrieval → extraction → annotation → structuring → recommendation 增量重跑。
//  - "Evidence aggregation": 按等位基因聚类，产出主要效应、支持/冲突 PMID、
//    证据类型与 High/Moderate/Weak 定性等级。
//  - "Recommendation generation": 生成器必须读取结构化证据块而不是原始全文，
//    该块由上游阶段装配后注入 prompt。
//
// 该 Entry 声明为 contextMemory 扩展（不替换原生 ReAct，也不实现论文的
// perceive–reason–act 控制器）：它提供证据存储、动态 prompt 上下文注入，以及
// stale 标记 + 阶段顺序 + 审计日志的刷新簿记。验收只针对这些声明机制，不把
// nextStage() 当作已驱动的控制循环——阶段推进仍由调用方/原生循环驱动。
//
// 两个阶段都使用真实 DSH Profile 中已安装的实例：通过
// ctx.reflect.get('pgxaiEvidenceMemoryStore') 取得服务，通过真实
// ctx.systemPrompt.assemble / runTask 观察注入效果。不导入旧源码、不构造 fake ctx。
//
// 输入变化与预期输出（手工推导，不取自实现）：
//  - 注释 *6: pmid A(Clinical,High) + B(In Vitro,Moderate) + D(Clinical,Weak,conflicting)
//    ⇒ 支持 [A,B]，冲突 [D]，类型 [Clinical,In vitro]，该等位基因等级 Weak（保守合并），
//      entry.level = 最弱等位基因等级。
//  - 已知 PMID 集合与来件完全相同 ⇒ hasNew=false、无受影响三元组、阶段不被重置。
//  - 出现新 PMID ⇒ hasNew=true、新 PMID 精确列出、受影响三元组 stale=true、
//    5 个阶段全部回到 pending，nextStage 从 retrieval 按固定顺序推进到 recommendation。
//  - 注入块随存储即时变化（同一宿主内多次 assemble），且每个请求正文中同一块只出现一次。

const ROLE = 'contextMemory'
const SERVICE = 'pgxaiEvidenceMemoryStore'
const CONTEXT = 'pgxaiEvidenceMemoryEvidenceBlock'
const STAGES = ['retrieval', 'extraction', 'annotation', 'structuring', 'recommendation']

const GENE = 'PGXAUXPROBE'
const DRUG = 'pgxaux-probe-drug'
const PHENOTYPE = 'poor metabolizer'
const TRIPLET_KEY = 'pgxauxprobe|pgxaux-probe-drug|poor metabolizer'

const INT_GENE = 'PGXAUXINTGENE'
const INT_DRUG = 'pgxaux-int-drug'
const INT_PHENOTYPE = 'poor metabolizer'

/** 逐行规范化：用于在真实请求正文内定位单条证据行，而不是折叠整段文本。 */
const linesOf = (text) => String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)

/** DSH 消息的 content 是块数组；只读取文本块。 */
const contentText = (content) => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('\n')
}

/** 真实用户输入只统计 source.kind==='user'；宿主 runtime-context 单列，避免混算。 */
const userTexts = (request) => request.messages.filter((message) => message.role === 'user' && message.source?.kind === 'user').map((message) => contentText(message.content))
const runtimeContextTexts = (request) => request.messages.filter((message) => message.role === 'user' && message.source?.kind === 'runtime-context').map((message) => contentText(message.content))

const findContext = (assembly) => (Array.isArray(assembly?.contexts) ? assembly.contexts : []).find((entry) => entry.name === CONTEXT)

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 需要真实 DSH 宿主上下文')
  assert.equal(role, ROLE, '本 Entry 声明为 contextMemory 角色')
  assert.match(String(entryId), /^dsh-plugin:user\/added\/[a-f0-9]{24}$/, 'entryId 必须是当前版本的真实 Entry 标识')
  assert.equal(typeof ctx.reflect?.get, 'function', '宿主必须提供 ctx.reflect.get 读取已注册服务')

  const store = ctx.reflect.get(SERVICE)
  assert.ok(store && typeof store === 'object', '已安装 Profile 必须发布 ' + SERVICE + '；缺失通常表示插件加载失败')
  for (const method of ['addDocument', 'getDocument', 'listDocuments', 'upsertEntry', 'getEntry', 'entriesForPair', 'markStage', 'markStale', 'clearStale', 'listAudit', 'ingestLiterature', 'nextStage', 'renderBlock']) {
    assert.equal(typeof store[method], 'function', SERVICE + '.' + method + ' 必须可调用')
  }

  // ---- 机制 2（先验）：结构化证据块的动态注入 ----
  const emptyAssembly = await ctx.systemPrompt.assemble({})
  const emptyContext = findContext(emptyAssembly)
  assert.ok(emptyContext, '已安装插件必须在真实 prompt 注册 ' + CONTEXT)
  assert.equal(String(emptyContext.text).includes(GENE), false, '存储为空时不得注入该 gene 的证据块')

  // ---- 机制 1：以 PMID 为键的文档存储 ----
  const doc = { pmid: '970001', gene: GENE, drug: DRUG, text: 'Probe abstract: reduced activity in carriers.' }
  const added = store.addDocument(doc)
  assert.deepEqual({ pmid: added.pmid, created: added.created }, { pmid: '970001', created: true }, '新 PMID 必须登记为新建文档')
  const reread = store.getDocument('970001')
  assert.ok(reread, '必须能按 PMID 取回文档')
  assert.equal(reread.text, doc.text, '文档正文必须原样保存')
  assert.equal(store.getDocument(970001)?.pmid, '970001', '数字 PMID 与字符串 PMID 必须指向同一记录')
  const repeated = store.addDocument({ ...doc, text: 'revised abstract' })
  assert.equal(repeated.created, false, '重复 PMID 不得新建第二条文档')
  assert.equal(store.getDocument('970001').text, 'revised abstract', '重复登记必须更新正文')
  assert.equal(store.listDocuments().filter((item) => item.pmid === '970001').length, 1, '文档列表按 PMID 去重')

  // ---- 机制 1：gene–drug–phenotype 三元组，按等位基因聚合 ----
  const entry = store.upsertEntry({
    gene: GENE,
    drug: DRUG,
    phenotype: PHENOTYPE,
    annotations: [
      { allele: '*6', pmid: 970001, effect: 'reduced activity', evidenceType: 'Clinical', level: 'High' },
      { allele: '*6', pmid: 970002, effect: 'reduced activity', evidenceType: 'In vitro', level: 'Moderate' },
      { allele: '*9', pmid: 970003, effect: 'no function', evidenceType: 'Clinical', level: 'High' },
      { allele: '*6', pmid: 970004, effect: 'no difference', evidenceType: 'Clinical', level: 'Weak', conflicting: true },
    ],
    recommendation: '  reduce dose under monitoring  ',
  })
  assert.equal(entry.key, TRIPLET_KEY, '三元组键必须按 gene/drug/phenotype 规范化')
  assert.equal(entry.recommendation, 'reduce dose under monitoring', '推荐必须去除首尾空白后保存')
  assert.equal(entry.level, 'Weak', '三元组等级取各等位基因聚合等级中的最弱者')
  const star6 = entry.aggregated.find((record) => record.allele === '*6')
  assert.ok(star6, '聚合记录必须包含 *6')
  assert.deepEqual(star6.supportingPmids, ['970001', '970002'], '*6 支持 PMID 必须去重并排序')
  assert.deepEqual(star6.conflictingPmids, ['970004'], '*6 冲突 PMID 必须与支持 PMID 分开')
  assert.deepEqual(star6.evidenceTypes, ['Clinical', 'In vitro'], '证据类型必须按等位基因聚合')
  assert.equal(star6.level, 'Weak', 'High+Moderate+Weak 必须保守合并为 Weak（阈值独立验算）')
  const star9 = entry.aggregated.find((record) => record.allele === '*9')
  assert.equal(star9.level, 'High', '仅有 High 证据的等位基因必须为 High')

  assert.equal(store.getEntry('  pgxauxprobe ', 'PGXAUX-PROBE-DRUG', 'Poor Metabolizer')?.key, TRIPLET_KEY, '三元组查询必须忽略大小写与首尾空白')
  assert.deepEqual(store.entriesForPair(GENE, DRUG).map((item) => item.key), [TRIPLET_KEY], 'gene–drug 对必须索引其三元组')
  assert.equal(store.getEntry(GENE, DRUG, 'ultrarapid metabolizer'), null, '未知表型不得返回其它表型的证据')
  assert.equal(store.renderBlock(GENE, DRUG, 'ultrarapid metabolizer'), null, '未知三元组不得渲染证据块')

  // ---- 机制 2：动态注入反映当前结构化证据 ----
  const assembly = await ctx.systemPrompt.assemble({})
  const context = findContext(assembly)
  assert.ok(context, 'assemble 必须包含 ' + CONTEXT)
  const injected = String(context.text)
  const injectedLines = linesOf(injected)
  for (const token of [GENE, DRUG, PHENOTYPE, 'Evidence level: Weak', '*6', '*9', 'Clinical', 'In vitro', '970001', '970004', 'reduce dose under monitoring']) {
    assert.ok(injected.includes(token), '注入的结构化证据块必须包含 ' + token)
  }
  const evidenceLevelLine = injectedLines.find((line) => line.startsWith('Evidence level:'))
  assert.equal(evidenceLevelLine, 'Evidence level: Weak', '证据等级行必须与聚合结果一致')
  const alleleLine = injectedLines.find((line) => line.startsWith('- *6:'))
  assert.ok(alleleLine, '注入块必须为每个等位基因给出单行聚合证据')
  assert.ok(alleleLine.includes('level=Weak'), '*6 行必须携带保守合并后的等级')
  assert.ok(alleleLine.includes('supporting=970001,970002'), '*6 行必须携带全部支持 PMID')
  assert.ok(alleleLine.includes('conflicting=970004'), '*6 行必须携带冲突 PMID')

  // ---- 机制 3：增量刷新（stale + 阶段顺序 + 审计） ----
  for (const stage of STAGES) store.markStage(GENE, DRUG, PHENOTYPE, stage, 'completed')
  assert.equal(store.nextStage(GENE, DRUG, PHENOTYPE), null, '全部阶段完成后必须没有待执行阶段')

  const auditBefore = store.listAudit().length
  const known = store.ingestLiterature({ gene: GENE, drug: DRUG, pmids: [970001, 970002, 970003, 970004] })
  assert.equal(known.hasNew, false, '来件 PMID 全部已知时不得判为新证据')
  assert.deepEqual(known.newPmids, [], '已知 PMID 不得进入新增列表')
  assert.deepEqual(known.affected, [], '无新证据时不得使任何三元组失效')
  assert.equal(store.getEntry(GENE, DRUG, PHENOTYPE).stale, false, '无新证据时不得标记 stale')
  assert.equal(store.nextStage(GENE, DRUG, PHENOTYPE), null, '无新证据时不得重置已完成阶段')
  assert.equal(store.listAudit().length, auditBefore + 1, '每次扫描必须写入一条审计记录')

  const fresh = store.ingestLiterature({ gene: GENE, drug: DRUG, pmids: [970001, 970004, 970005] })
  assert.equal(fresh.hasNew, true, '出现未见 PMID 时必须判为新证据')
  assert.deepEqual(fresh.newPmids, ['970005'], '新增 PMID 必须精确列出（不含已知值）')
  assert.deepEqual(fresh.affected, [TRIPLET_KEY], '新证据必须只使受影响的 gene–drug 三元组失效')
  const staleEntry = store.getEntry(GENE, DRUG, PHENOTYPE)
  assert.equal(staleEntry.stale, true, '受影响三元组必须标记 stale')
  assert.deepEqual(STAGES.map((stage) => staleEntry.stageStatus[stage]), STAGES.map(() => 'pending'), 'stale 后 5 个阶段必须全部回到 pending')

  const auditRecord = store.listAudit().at(-1)
  assert.equal(auditRecord.type, 'literature-scan', '审计必须记录文献扫描类型')
  assert.deepEqual(auditRecord.newPmids, ['970005'], '审计必须记录新增 PMID')
  assert.deepEqual(auditRecord.affected, [TRIPLET_KEY], '审计必须记录受影响三元组')

  const observedStages = []
  for (;;) {
    const stage = store.nextStage(GENE, DRUG, PHENOTYPE)
    if (stage === null) break
    observedStages.push(stage)
    store.markStage(GENE, DRUG, PHENOTYPE, stage, 'completed')
    assert.equal(store.getEntry(GENE, DRUG, PHENOTYPE).stageStatus[stage], 'completed', '阶段完成状态必须写入三元组')
  }
  assert.deepEqual(observedStages, STAGES, '增量重跑必须按 retrieval→extraction→annotation→structuring→recommendation 顺序推进')

  const current = store.getEntry(GENE, DRUG, PHENOTYPE)
  const refreshed = store.upsertEntry({
    gene: GENE,
    drug: DRUG,
    phenotype: PHENOTYPE,
    annotations: [...current.annotations, { allele: '*6', pmid: 970005, effect: 'reduced activity', evidenceType: 'Clinical', level: 'Moderate' }],
  })
  assert.equal(refreshed.revision, current.revision + 1, '重跑后的注释写入必须递增修订号')
  assert.equal(refreshed.level, 'Weak', '新 Moderate 证据不得抬高已被 Weak 证据覆盖的总体等级')
  const refreshedAssembly = await ctx.systemPrompt.assemble({})
  const refreshedInjected = String(findContext(refreshedAssembly)?.text ?? '')
  const refreshedLines = linesOf(refreshedInjected)
  const refreshedAlleleLine = refreshedLines.find((line) => line.startsWith('- *6:'))
  assert.ok(refreshedAlleleLine, '刷新后注入块必须仍含 *6 行')
  assert.ok(refreshedAlleleLine.includes('supporting=970001,970002,970005'), '新 PMID 必须进入注入块的支持列表')

  const cleared = store.clearStale(GENE, DRUG, PHENOTYPE)
  assert.equal(cleared.stale, false, '完成重跑后 stale 必须可清除')
  assert.equal(store.nextStage(GENE, DRUG, PHENOTYPE), null, '清除 stale 不得复活已完成阶段')

  // ---- 反例 / 边界 ----
  assert.throws(() => store.addDocument({ pmid: 'not-a-pmid', gene: GENE, drug: DRUG, text: 'x' }), TypeError, '非法 PMID 必须被拒绝')
  assert.throws(() => store.upsertEntry({ gene: GENE, drug: DRUG, phenotype: PHENOTYPE, annotations: [{ allele: '*6', pmid: 970006, level: 'VeryHigh' }] }), TypeError, '非法等级必须被拒绝')
  assert.throws(() => store.markStage(GENE, DRUG, PHENOTYPE, 'bogus-stage', 'completed'), TypeError, '未知阶段必须被拒绝')
  assert.throws(() => store.markStage(GENE, DRUG, PHENOTYPE, 'retrieval', 'unknown-status'), TypeError, '非法阶段状态必须被拒绝')
  assert.throws(() => store.ingestLiterature({ gene: GENE, drug: DRUG, pmids: ['abc'] }), TypeError, '非法 PMID 列表必须被拒绝')
  assert.throws(() => store.upsertEntry({ gene: GENE, drug: DRUG, phenotype: PHENOTYPE, recommendation: '' }), TypeError, '空推荐字符串必须被拒绝')

  const unknownPairAudit = store.listAudit().length
  const unknownPair = store.ingestLiterature({ gene: 'PGXAUXUNKNOWN', drug: 'no-such-drug', pmids: [980001] })
  assert.equal(unknownPair.hasNew, true, '无历史记录时任何 PMID 都是新证据')
  assert.deepEqual(unknownPair.affected, [], '没有任何三元组时不得虚构受影响键')
  assert.equal(store.listAudit().length, unknownPairAudit + 1, '未知 gene–drug 对的扫描也必须留审计')
  assert.equal(store.nextStage('PGXAUXUNKNOWN', 'no-such-drug', PHENOTYPE), 'retrieval', '未知三元组从 retrieval 开始')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck 需要真实 DSH 宿主上下文')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要宿主 runTask')
  assert.equal(role, ROLE, '本 Entry 声明为 contextMemory 角色')
  assert.match(String(entryId), /^dsh-plugin:user\/added\/[a-f0-9]{24}$/, 'entryId 必须是当前版本的真实 Entry 标识')

  const store = ctx.reflect.get(SERVICE)
  assert.ok(store && typeof store === 'object', '真实 Profile 必须发布 ' + SERVICE)

  // ---- 回合 1：真实服务写入证据 → 模型请求中的宿主 runtime-context 携带该结构化块 ----
  const firstTurn = await runTask({
    prompt: 'Summarize the stored pharmacogenomic evidence block for ' + INT_GENE + ' and state the evidence level.',
    responses: ['Stored evidence summary recorded.'],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string', 'before 必须收到真实 Agent 句柄')
      const written = store.upsertEntry({
        gene: INT_GENE,
        drug: INT_DRUG,
        phenotype: INT_PHENOTYPE,
        annotations: [{ allele: '*6', pmid: 990001, effect: 'reduced activity', evidenceType: 'Clinical', level: 'High' }],
        recommendation: 'start at 50% of standard dose',
      })
      assert.equal(written.level, 'High', '写入单一 High 证据后三元组等级必须为 High')
    },
    after: async (agent, { requests, events }) => {
      assert.equal(requests.length, 1, '该回合只声明一条确定性模型响应，应恰好产生一次模型请求')
      const request = requests[0]
      const inputs = userTexts(request)
      assert.equal(inputs.length, 1, '真实用户输入必须只有提交的这一条 prompt（不按 runtime-context 计数）')
      assert.ok(inputs[0].includes(INT_GENE), '模型请求必须携带提交的 prompt 正文')

      const runtimeTexts = runtimeContextTexts(request)
      assert.ok(runtimeTexts.length >= 1, '宿主必须以 source.kind=runtime-context 的 user/message 注入运行时上下文')
      const block = runtimeTexts.join('\n\n')
      const blockLines = linesOf(block)
      const geneLines = blockLines.filter((line) => line.startsWith('Gene: ') && line.includes(INT_GENE))
      assert.equal(geneLines.length, 1, '同一请求正文中同一结构化证据块只能出现一次')
      for (const token of [INT_DRUG, INT_PHENOTYPE, '*6', '990001', 'start at 50% of standard dose']) {
        assert.ok(block.includes(token), '真实模型请求的运行时上下文必须携带 ' + token)
      }
      assert.equal(blockLines.find((line) => line.startsWith('Evidence level:')), 'Evidence level: High', '证据等级必须来自真实服务状态')
      const alleleLine = blockLines.find((line) => line.startsWith('- *6:'))
      assert.ok(alleleLine, '运行时上下文必须含 *6 聚合证据行')
      assert.ok(alleleLine.includes('supporting=990001'), '*6 行必须列出支持 PMID')
      assert.ok(alleleLine.includes('conflicting=none'), '无冲突证据时该行必须按渲染格式标记 conflicting=none')

      // 持久化事件：user/message 的 data 就是 UserMessage，正文在 data.content。
      const contextEvents = events.filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'runtime-context')
      assert.ok(contextEvents.length >= 1, '会话必须持久化 runtime-context 的 user/message 事件')
      const persisted = contextEvents.map((event) => contentText(event.data.content)).join('\n\n')
      assert.ok(persisted.includes('start at 50% of standard dose'), '持久化的运行时上下文必须含结构化证据')
      const realUserEvents = events.filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'user')
      assert.equal(realUserEvents.length, 1, '真实用户输入事件必须唯一，且不与宿主上下文混算')
    },
  })
  assert.ok(firstTurn.requests.length === 1, '第一个真实回合必须只产生一次模型请求')

  // ---- 增量刷新：登记新文献 → stale → 按阶段顺序重跑 → 清除 stale ----
  for (const stage of STAGES) store.markStage(INT_GENE, INT_DRUG, INT_PHENOTYPE, stage, 'completed')
  assert.equal(store.nextStage(INT_GENE, INT_DRUG, INT_PHENOTYPE), null, '增量开始前三元组应已完成')
  const auditBefore = store.listAudit().length
  const scan = store.ingestLiterature({ gene: INT_GENE, drug: INT_DRUG, pmids: [990001, 990002] })
  assert.equal(scan.hasNew, true, '新 PMID 必须触发增量刷新')
  assert.deepEqual(scan.newPmids, ['990002'], '只有未见 PMID 计入新增')
  assert.deepEqual(scan.affected, ['pgxauxintgene|pgxaux-int-drug|poor metabolizer'], '只应影响登记的 gene–drug 三元组')
  assert.equal(store.getEntry(INT_GENE, INT_DRUG, INT_PHENOTYPE).stale, true, '刷新扫描必须标记 stale')
  assert.equal(store.nextStage(INT_GENE, INT_DRUG, INT_PHENOTYPE), 'retrieval', 'stale 后必须从 retrieval 重新开始')
  assert.equal(store.listAudit().length, auditBefore + 1, '真实扫描必须写入审计')

  // ---- 回合 2：重跑后等级下降/新冲突 PMID 必须改变模型可见上下文 ----
  const secondTurn = await runTask({
    prompt: 'Report the refreshed evidence level for ' + INT_GENE + ' after the incremental re-run.',
    responses: ['Refreshed evidence level recorded.'],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string', 'before 必须收到真实 Agent 句柄')
      const current = store.getEntry(INT_GENE, INT_DRUG, INT_PHENOTYPE)
      const rerun = store.upsertEntry({
        gene: INT_GENE,
        drug: INT_DRUG,
        phenotype: INT_PHENOTYPE,
        annotations: [...current.annotations, { allele: '*6', pmid: 990002, effect: 'reduced activity', evidenceType: 'Clinical', level: 'Weak', conflicting: true }],
        recommendation: 'start at 50% of standard dose',
      })
      assert.equal(rerun.level, 'Weak', '冲突的 Weak 证据必须把三元组等级降为 Weak')
      for (;;) {
        const stage = store.nextStage(INT_GENE, INT_DRUG, INT_PHENOTYPE)
        if (stage === null) break
        store.markStage(INT_GENE, INT_DRUG, INT_PHENOTYPE, stage, 'completed')
      }
      const cleared = store.clearStale(INT_GENE, INT_DRUG, INT_PHENOTYPE)
      assert.equal(cleared.stale, false, '重跑完成后必须能清除 stale')
    },
    after: async (agent, { requests, events }) => {
      assert.equal(requests.length, 1, '第二个真实回合只应产生一次模型请求')
      const block = runtimeContextTexts(requests[0]).join('\n\n')
      assert.ok(block.length > 0, '第二个回合必须仍收到宿主运行时上下文')
      const blockLines = linesOf(block)
      assert.equal(blockLines.find((line) => line.startsWith('Evidence level:')), 'Evidence level: Weak', '重跑后的等级必须进入模型可见上下文')
      const alleleLine = blockLines.find((line) => line.startsWith('- *6:'))
      assert.ok(alleleLine, '重跑后必须仍有 *6 聚合证据行')
      assert.ok(alleleLine.includes('conflicting=990002'), '新冲突 PMID 必须出现在支持/冲突列表中')
      assert.ok(alleleLine.includes('supporting=990001'), '原有支持 PMID 必须保留')
      assert.equal(blockLines.filter((line) => line.startsWith('Gene: ') && line.includes(INT_GENE)).length, 1, '刷新后同一请求仍不得重复注入同一块')
      assert.equal(userTexts(requests[0]).length, 1, '第二个回合的真实用户输入仍必须唯一')
      const persisted = events.filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'runtime-context').map((event) => contentText(event.data.content)).join('\n\n')
      assert.ok(persisted.includes('conflicting=990002'), '持久化事件必须记录刷新后的证据')
    },
  })
  assert.ok(secondTurn.requests.length === 1, '第二个真实回合必须只产生一次模型请求')

  // 刷新审计确实累积，而不是只写一次。
  const scans = store.listAudit().filter((record) => record.type === 'literature-scan' && record.gene === INT_GENE)
  assert.equal(scans.length, 1, '本回合只登记一次新文献扫描')
  assert.deepEqual(scans[0].newPmids, ['990002'], '审计中的新增 PMID 必须与扫描输入一致')
}