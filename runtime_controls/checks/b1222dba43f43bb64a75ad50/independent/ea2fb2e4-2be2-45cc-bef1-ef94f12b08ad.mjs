// LOCKED: false
/**
 * 独立验收：LabOS/STELLA 的自演化记忆（Template Library + Tool Ocean）作为 DSH contextMemory 机制。
 *
 * 论文依据：成功推理工作流模板库动态更新、工具/代码/数据库/API 资源库（Tool Ocean）由
 * 工具创建代理识别、测试、集成；两者当前可用摘要注入 system prompt，使后续推理可见最新状态。
 *
 * 控制流程：本机制不决定下一次模型/工具调用，也不替换 ReAct；它扩展原生 Agent 的上下文
 * （systemPrompt.section 常驻段落 + systemPrompt.context 动态运行时上下文）。真实驱动入口是
 * 每次 assemble 时调用的动态 text 函数，因此验收以真实 ctx 服务修改状态后 assemble/真实模型
 * 请求正文的变化为准。
 *
 * 只使用宿主已加载的真实服务（ctx.reflect.get）与真实 Agent 回合，不导入插件源码、不创建假 ctx。
 */

const PREFIX = 'labosMem:'
const SERVICE = 'labosMemService'
const TEMPLATE_SIG = 'nk-killing-screen'
const FUSION_SIG = 'cell-fusion-assay'
const IMAGING_SIG = 'imaging-fusion-validation'
const KIND = {code: 'pathway-enricher', database: 'pathway-db', api: 'tcga-survival'}
const IT_SIG = 'integration-nk-screen'
const IT_TOOL = 'integration-enricher'
const IT_REJECTED = 'integration-rejected-db'

function pluginParts(assembly) {
  const sections = (assembly?.sections ?? []).filter((s) => typeof s.name === 'string' && s.name.startsWith(PREFIX))
  const contexts = (assembly?.contexts ?? []).filter((c) => typeof c.name === 'string' && c.name.startsWith(PREFIX))
  return {sections, contexts}
}

function byMarker(parts, marker) {
  return parts.sections.find((s) => typeof s.text === 'string' && s.text.includes(marker))
}

function blockText(block) {
  if (typeof block === 'string') return block
  if (!block || typeof block !== 'object') return ''
  if (block.type === 'text' && typeof block.text === 'string') return block.text
  return ''
}

function messageText(message) {
  if (!message || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(blockText).filter((text) => text !== '').join('\n')
}

/** 单个请求内、真实消息 content 文本块中的计数；不递归收集对象字符串，不跨请求累计。 */
function requestText(request) {
  return (request?.messages ?? []).map(messageText).join('\n')
}

function occurrences(haystack, needle) {
  if (!haystack || !needle) return 0
  return haystack.split(needle).length - 1
}

function counts(names, label) {
  const seen = new Set()
  for (const name of names) {
    if (seen.has(name)) throw new Error(`${label} 注册名重复：${name}`)
    seen.add(name)
  }
  return seen
}

export async function runtimeCheck(ctx, assert, {entryId, role} = {}) {
  assert.ok(ctx && typeof ctx === 'object', '需要真实 DSH ctx')
  assert.equal(role, 'contextMemory', '角色应为 contextMemory')
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', '需要真实 systemPrompt.assemble')

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', `已安装插件须发布 ${SERVICE}（加载失败或服务名变更时给出此失败）`)
  assert.ok(svc.templateLibrary && typeof svc.templateLibrary.register === 'function', 'Template Library 服务缺失')
  assert.ok(svc.toolOcean && typeof svc.toolOcean.register === 'function', 'Tool Ocean 服务缺失')

  const lib = svc.templateLibrary
  const ocean = svc.toolOcean
  assert.equal(lib.size(), 0, '全新 Profile 中模板库应为空')
  assert.equal(ocean.size(), 0, '全新 Profile 中 Tool Ocean 应为空')

  // 1) 初始注入：空状态摘要真实出现在系统提示中。
  const empty = await ctx.systemPrompt.assemble({})
  const emptyParts = pluginParts(empty)
  assert.ok(emptyParts.sections.length >= 2, `须注册至少两个 ${PREFIX} 段落，实际 ${emptyParts.sections.length}`)
  const emptyTpl = byMarker(emptyParts, 'Template Library')
  const emptyTool = byMarker(emptyParts, 'Tool Ocean')
  assert.ok(emptyTpl, '找不到模板库提示段落（Template Library）')
  assert.ok(emptyTool, '找不到 Tool Ocean 提示段落')
  assert.ok(emptyTpl.text.includes('empty'), '空模板库应渲染空状态，实际：' + emptyTpl.text.slice(0, 200))
  assert.ok(emptyTool.text.includes('empty'), '空 Tool Ocean 应渲染空状态，实际：' + emptyTool.text.slice(0, 200))
  counts(emptyParts.sections.map((s) => s.name), 'section')
  counts(emptyParts.contexts.map((c) => c.name), 'context')

  // 2) 模板注册 / 同签名版本递增 / 命中计数。
  const v1 = lib.register({
    signature: TEMPLATE_SIG,
    title: 'NK killing screen',
    steps: ['load CRISPRa screen', 'rank genes'],
    tags: ['NK', 'immunology'],
  })
  assert.equal(v1.version, 1, '首次注册应从 v1 开始')
  assert.equal(v1.hits, 0, '新模板命中计数应为 0')
  assert.ok(typeof v1.id === 'string' && v1.id.length > 0, '模板应有稳定 id')
  assert.deepEqual(v1.tags, ['nk', 'immunology'], '标签应规范化去重为小写')
  assert.equal(lib.size(), 1, '注册后模板数应为 1')

  assert.equal(lib.recordHit(TEMPLATE_SIG).hits, 1, '命中计数应递增到 1')
  assert.equal(lib.recordHit(TEMPLATE_SIG).hits, 2, '命中计数应递增到 2')

  const v2 = lib.register({
    signature: TEMPLATE_SIG,
    title: 'NK screen refined',
    steps: ['load CRISPRa screen', 'rank genes', 'validate CEACAM6'],
    tags: ['NK'],
  })
  assert.equal(v2.version, 2, '同签名再注册应版本递增到 2，而不是新增条目')
  assert.equal(v2.id, v1.id, '同签名更新应保留模板 id')
  assert.equal(v2.hits, 2, '动态更新应保留既有命中计数')
  assert.equal(lib.size(), 1, '同签名更新后模板数仍应为 1（覆盖而非重复）')

  const fusion = lib.register({
    signature: FUSION_SIG,
    title: 'Cell fusion assay',
    steps: ['transfect FAST', 'image fusion'],
    tags: ['imaging'],
  })
  assert.equal(fusion.version, 1, '不同签名应新增 v1 模板')
  assert.equal(lib.size(), 2, '不同签名后模板数应为 2')

  // 3) 模板检索：关键词 + 标签过滤；反例必须为空。
  const killingHits = lib.search('killing')
  assert.equal(killingHits.length, 1, '关键词 killing 应只命中 NK 模板')
  assert.equal(killingHits[0].signature, TEMPLATE_SIG, '关键词命中应为 NK 模板')
  assert.ok(killingHits[0].score > 0 && killingHits[0].score <= 1, '检索分数应在 (0,1]')
  assert.equal(lib.search('killing', {tags: ['imaging']}).length, 0, '标签过滤不匹配时不得命中')
  const fusionHits = lib.search('cell fusion', {tags: ['imaging']})
  assert.equal(fusionHits.length, 1, 'cell fusion + imaging 应命中融合模板')
  assert.equal(fusionHits[0].signature, FUSION_SIG, '标签过滤后应为融合模板')

  // 4) 输入边界：空签名、空步骤、非法标签类型、空查询均拒绝。
  assert.throws(() => lib.register({signature: '', title: 'x', steps: ['y']}), TypeError, '空签名须拒绝')
  assert.throws(() => lib.register({signature: 's', title: 'x', steps: []}), TypeError, '空步骤须拒绝')
  assert.throws(() => lib.register({signature: 's', title: 'x', steps: ['y'], tags: 'x'}), TypeError, '非数组标签须拒绝')
  assert.throws(() => lib.search(''), TypeError, '空检索词须拒绝')

  const imaging = lib.register({
    signature: IMAGING_SIG,
    title: 'Cell fusion imaging validation',
    steps: ['quantify fusion index'],
    tags: ['imaging'],
  })
  assert.equal(lib.size(), 3, '第三个模板后模板数应为 3')
  const twoFusion = lib.search('cell fusion', {tags: ['imaging']})
  assert.equal(twoFusion.length, 2, '两个融合模板都应有 imaging 标签')
  const limited = lib.search('cell fusion', {tags: ['imaging'], limit: 1})
  assert.equal(limited.length, 1, 'limit=1 应只返回 1 条')

  // 5) Tool Ocean 注册三类资源 + 默认 candidate + 能力标签规范化。
  const codeTool = ocean.register({name: KIND.code, kind: 'code', capabilities: ['pathway'], description: 'pathway over-representation'})
  assert.equal(codeTool.kind, 'code', 'code 类资源应接受')
  assert.equal(codeTool.state, 'candidate', '新资源默认 candidate')
  assert.equal(codeTool.uses, 0, '新资源使用计数为 0')
  const dbTool = ocean.register({name: KIND.database, kind: 'database', capabilities: ['Pathway', 'pathway']})
  assert.equal(dbTool.kind, 'database', 'database 类资源应接受')
  assert.deepEqual(dbTool.capabilities, ['pathway'], '能力标签应规范化去重')
  const apiTool = ocean.register({name: KIND.api, kind: 'API', capabilities: ['tcga'], description: 'survival analysis'})
  assert.equal(apiTool.kind, 'api', 'api 类资源应接受（大小写不敏感）')
  assert.equal(ocean.size(), 3, '三条资源后 Tool Ocean 数应为 3')

  // 6) 输入边界：非法类型 / 非法状态 / 空名称必须拒绝。
  assert.throws(() => ocean.register({name: 'x', kind: 'not-a-kind'}), TypeError, '未知资源类型须拒绝')
  assert.throws(() => ocean.register({name: 'x', kind: 'tool', state: 'bogus'}), TypeError, '未知状态须拒绝')
  assert.throws(() => ocean.register({name: '', kind: 'tool'}), TypeError, '空名称须拒绝')
  assert.throws(() => ocean.search('pathway', {kind: 'bogus'}), TypeError, '检索时的非法类型须拒绝')

  // 7) 按类型与标签检索；拒绝项不参与检索。
  assert.equal(ocean.search('pathway').length, 2, 'pathway 应命中 code 与 database 两类资源')
  assert.equal(ocean.search('pathway', {kind: 'database'}).length, 1, 'kind=database 过滤后应只剩 1 条')
  assert.equal(ocean.search('pathway', {kind: 'database'})[0].id, dbTool.id, 'kind 过滤结果应为 database 资源')

  assert.equal(ocean.setState(dbTool.id, 'tested').state, 'tested', '状态应可从 candidate 流转到 tested')
  assert.equal(ocean.setState(dbTool.id, 'rejected').state, 'rejected', '状态应可流转到 rejected')
  assert.equal(ocean.get(dbTool.id).state, 'rejected', '拒绝状态应被持久记录')
  assert.equal(ocean.search('pathway').length, 1, 'rejected 资源不得出现在检索结果中')
  assert.equal(ocean.search('pathway')[0].id, codeTool.id, '检索结果应只剩 code 资源')
  assert.equal(ocean.search('pathway', {kind: 'database'}).length, 0, '按类型检索也不得返回 rejected 资源')
  assert.throws(() => ocean.setState(codeTool.id, 'nope'), TypeError, '非法状态流转须拒绝')

  assert.equal(ocean.setState(codeTool.id, 'tested').state, 'tested', 'code 资源应可到 tested')
  assert.equal(ocean.setState(codeTool.id, 'integrated').state, 'integrated', 'code 资源应可到 integrated')
  assert.equal(ocean.recordUse(codeTool.id).uses, 1, '使用计数应递增到 1')
  assert.equal(ocean.recordUse(codeTool.id).uses, 2, '使用计数应递增到 2')
  const ranked = ocean.search('pathway')
  assert.equal(ranked[0].id, codeTool.id, '使用计数高者应排在前面')
  assert.equal(ranked[0].uses, 2, '检索结果应反映使用计数')
  assert.equal(ocean.list({kind: 'api'}).length, 1, '按类型 list 应只剩 api 资源')
  assert.equal(ocean.list({kind: 'api'})[0].name, KIND.api, '按类型 list 结果应为 api 资源')

  // 8) 注入内容随真实状态变化：assemble 每次重算，未拒绝项与最新版本可见，拒绝项不可见。
  const after = await ctx.systemPrompt.assemble({})
  const afterParts = pluginParts(after)
  const tplSection = byMarker(afterParts, 'Template Library')
  const toolSection = byMarker(afterParts, 'Tool Ocean')
  assert.ok(tplSection, '状态更新后仍应有模板库段落')
  assert.ok(toolSection, '状态更新后仍应有 Tool Ocean 段落')
  assert.ok(tplSection.text.includes('NK screen refined'), '注入内容应显示动态更新后的标题')
  assert.ok(/\bv2\b/.test(tplSection.text), '注入内容应显示版本字段 v2')
  assert.ok(/hits\s*=\s*2\b/.test(tplSection.text), '注入内容应显示命中计数')
  for (const signature of [TEMPLATE_SIG, FUSION_SIG, IMAGING_SIG]) {
    assert.ok(tplSection.text.includes(signature), '注入内容应包含模板签名 ' + signature)
  }
  assert.ok(toolSection.text.includes(KIND.code), '注入内容应包含 code 资源')
  assert.ok(toolSection.text.includes('integrated'), '注入内容应反映 integrated 状态')
  assert.ok(/uses\s*=\s*2\b/.test(toolSection.text), '注入内容应反映使用计数')
  assert.ok(toolSection.text.includes(KIND.api), '注入内容应包含 api 资源')
  assert.ok(!toolSection.text.includes(KIND.database), 'rejected 资源不得注入上下文')

  // 段落与上下文命名唯一前缀；若宿主提供 context 通道，其内容须同样反映状态。
  const names = [...afterParts.sections.map((s) => s.name), ...afterParts.contexts.map((c) => c.name)]
  counts(names, '系统提示贡献')
  assert.ok(afterParts.sections.every((s) => s.name.startsWith(PREFIX)), '所有段落名应以 ' + PREFIX + ' 开头')
  for (const c of afterParts.contexts) {
    assert.ok(c.name.startsWith(PREFIX), 'context 名应以 ' + PREFIX + ' 开头')
    assert.ok(c.text.includes('Template Library') || c.text.includes('Tool Ocean'), 'context 通道内容应是模板库或工具库摘要')
  }

  // 9) 再修改状态后再次 assemble：同一段落文本必须变化（动态而非一次性快照）。
  const beforeHit = tplSection.text
  lib.recordHit(TEMPLATE_SIG)
  const next = await ctx.systemPrompt.assemble({})
  const nextTpl = byMarker(pluginParts(next), 'Template Library')
  assert.ok(nextTpl, '再次 assemble 应仍能定位模板段落')
  assert.ok(/hits\s*=\s*3\b/.test(nextTpl.text), '命中后注入内容应更新为 hits=3，实际：' + nextTpl.text.slice(0, 300))
  assert.notEqual(nextTpl.text, beforeHit, '状态变化后再次 assemble 的段落文本必须变化')

  // 10) 移除与缺失键边界。
  assert.equal(lib.remove(IMAGING_SIG), true, '移除存在的模板应返回 true')
  assert.equal(lib.size(), 2, '移除后模板数应为 2')
  const final = await ctx.systemPrompt.assemble({})
  const finalTpl = byMarker(pluginParts(final), 'Template Library')
  assert.ok(finalTpl, '移除后仍应能定位模板段落')
  assert.ok(!finalTpl.text.includes(IMAGING_SIG), '已移除模板不得继续注入')
  assert.equal(lib.get('missing-signature'), null, '缺失签名的读取应返回 null')
  assert.equal(lib.recordHit('missing-signature'), null, '缺失签名的计数应返回 null')
  assert.equal(ocean.get('missing-id'), null, '缺失资源的读取应返回 null')
  assert.equal(ocean.recordUse('missing-id'), null, '缺失资源的使用计数应返回 null')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask} = {}) {
  assert.ok(ctx && typeof ctx === 'object', '需要真实 DSH ctx')
  assert.equal(role, 'contextMemory', '角色应为 contextMemory')
  assert.equal(typeof runTask, 'function', '需要 runTask 执行真实 Agent 回合')

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && svc.templateLibrary && svc.toolOcean, `集成 Profile 中须加载 ${SERVICE}`)

  let rejectedId
  const first = await runTask({
    prompt: '用当前可用的模板与工具概括下一步分析计划。',
    responses: ['第一次集成回合完成。'],
    before: async (agent) => {
      assert.equal(typeof agent?.whenIdle, 'function', 'before 应收到真实完整 Agent 句柄')
      assert.equal(agent.session?.id, agent.id, 'Agent 应绑定真实会话')
      svc.templateLibrary.register({
        signature: IT_SIG,
        title: 'Integration NK screen',
        steps: ['load screen', 'rank genes'],
        tags: ['integration'],
      })
      svc.toolOcean.register({name: IT_TOOL, kind: 'code', capabilities: ['ranking']})
      const rejected = svc.toolOcean.register({name: IT_REJECTED, kind: 'database', capabilities: ['pathway']})
      rejectedId = rejected.id
      assert.equal(svc.toolOcean.setState(rejectedId, 'rejected').state, 'rejected', '集成前置状态流转失败')
      const assembled = await ctx.systemPrompt.assemble({})
      const parts = pluginParts(assembled)
      assert.ok(byMarker(parts, 'Integration NK screen'), '任务开始前注入内容应已包含注册模板')
      assert.ok((byMarker(parts, 'Tool Ocean')?.text ?? '').includes(IT_TOOL), '任务开始前注入内容应已包含注册工具')
    },
    after: async (agent, {requests, events}) => {
      assert.ok(requests.length >= 1, '真实回合应产生模型请求')
      const body = requestText(requests[0])
      assert.ok(body.includes('Integration NK screen'), '模型首请求正文应包含模板库摘要，实际片段：' + body.slice(0, 400))
      assert.ok(body.includes(IT_SIG), '模型首请求正文应包含模板签名')
      assert.ok(body.includes(IT_TOOL), '模型首请求正文应包含 Tool Ocean 条目')
      assert.ok(/\bcandidate\b/.test(body), '模型首请求应反映 candidate 状态')
      assert.ok(!body.includes(IT_REJECTED), 'rejected 资源不得出现在模型首请求正文中')
      const copies = occurrences(body, 'Integration NK screen')
      assert.ok(copies >= 1 && copies <= 2, `单请求正文中模板摘要出现次数应为 1..2（section/context 两个通道），实际 ${copies}`)
      const assistantText = events
        .filter((e) => e.type === 'assistant/message')
        .map((e) => messageText(e.data?.message))
        .join('\n')
      assert.ok(assistantText.includes('第一次集成回合完成。'), '真实会话应记录助手回复')
      const state = await ctx.systemPrompt.assemble({})
      assert.ok(byMarker(pluginParts(state), 'Template Library')?.text.includes('Integration NK screen'), '回合后宿主状态应保留模板')
    },
  })
  assert.ok(first && first.requests.length >= 1, '第一次 runTask 应返回真实请求')

  const second = await runTask({
    prompt: '模板与工具状态刚更新，说明当前可复用的工作流与已集成工具。',
    responses: ['第二次集成回合完成。'],
    before: async (agent) => {
      assert.equal(typeof agent?.followup, 'function', 'before 应收到真实 Agent')
      svc.templateLibrary.register({
        signature: IT_SIG,
        title: 'Integration NK screen refined',
        steps: ['load screen', 'rank genes', 'validate target'],
        tags: ['integration'],
      })
      const [tool] = svc.toolOcean.list({kind: 'code'})
      assert.ok(tool && tool.name === IT_TOOL, '应能在真实服务中定位已注册 code 资源')
      assert.equal(svc.toolOcean.setState(tool.id, 'tested').state, 'tested', '状态应先流转到 tested')
      assert.equal(svc.toolOcean.setState(tool.id, 'integrated').state, 'integrated', '状态应再流转到 integrated')
      assert.equal(svc.toolOcean.recordUse(tool.id).uses, 1, '使用计数应递增')
    },
    after: async (agent, {requests, events}) => {
      assert.ok(requests.length >= 1, '第二次真实回合应产生模型请求')
      const body = requestText(requests[0])
      assert.ok(body.includes('Integration NK screen refined'), '第二次请求应包含更新后的模板标题')
      assert.ok(/\bv2\b/.test(body), '第二次请求应反映版本字段递增')
      assert.ok(/\bintegrated\b/.test(body), '第二次请求应反映 integrated 状态')
      assert.ok(/uses\s*=\s*1\b/.test(body), '第二次请求应反映使用计数')
      assert.ok(!body.includes(IT_REJECTED), 'rejected 资源仍不得注入')
      assert.notEqual(body, requestText(first.requests[0]), '两次真实状态不同，模型可见正文应随之不同')
      const copies = occurrences(body, 'Integration NK screen refined')
      assert.ok(copies >= 1 && copies <= 2, `单请求正文中新模板摘要出现次数应为 1..2，实际 ${copies}`)
      assert.ok(events.some((e) => e.type === 'assistant/message'), '第二次回合应有真实助手消息事件')
      const state = await ctx.systemPrompt.assemble({})
      const toolText = byMarker(pluginParts(state), 'Tool Ocean')?.text ?? ''
      assert.ok(toolText.includes(IT_TOOL) && toolText.includes('integrated'), '宿主当前注入应显示已集成工具')
      assert.ok(!toolText.includes(IT_REJECTED), '宿主当前注入不得显示 rejected 资源')
    },
  })
  assert.ok(second && second.requests.length >= 1, '第二次 runTask 应返回真实请求')
}