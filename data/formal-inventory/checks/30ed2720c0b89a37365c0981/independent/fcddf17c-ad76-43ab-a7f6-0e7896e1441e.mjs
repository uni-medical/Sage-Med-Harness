// LOCKED: false
/**
 * 独立验收：领域文档库 + 跨轮想法集上下文机制（contextMemory）。
 * 数据：已安装插件提供的真实服务 drugagent-ctx-library / drugagent-ctx-ideas 与真实 systemPrompt。
 * 算法：通过真实服务变更状态，核对下一次 assemble 与下一次真实模型请求中的实际文本变化；
 *       不导入旧源码纯函数，不构造 fake ctx，不请求外部模型。
 */
const PREFIX = 'drugagent-ctx-'
const NONCE = () => globalThis.crypto.randomUUID().slice(0, 8)

/** 只读取消息正文中的文本块，避免把来源元数据当成注入内容。 */
function messageText(message) {
  const content = message && message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => (typeof block === 'string' ? block : block && typeof block.text === 'string' ? block.text : ''))
    .filter(text => text !== '')
    .join('\n')
}

/** 单个请求中模型实际可见的正文：逐条消息取 content 文本块，保留原始换行。 */
function requestText(request) {
  const messages = (request && Array.isArray(request.messages)) ? request.messages : []
  return messages.map(messageText).join('\n')
}

function prefixed(assembly) {
  const sections = (assembly && Array.isArray(assembly.sections) ? assembly.sections : [])
    .filter(entry => typeof entry.name === 'string' && entry.name.startsWith(PREFIX))
    .map(entry => ({ kind: 'section', name: entry.name, text: entry.text }))
  const contexts = (assembly && Array.isArray(assembly.contexts) ? assembly.contexts : [])
    .filter(entry => typeof entry.name === 'string' && entry.name.startsWith(PREFIX))
    .map(entry => ({ kind: 'context', name: entry.name, text: entry.text }))
  return [...sections, ...contexts]
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof entryId, 'string')
  const lib = ctx.reflect.get('drugagent-ctx-library')
  const ideas = ctx.reflect.get('drugagent-ctx-ideas')
  assert.ok(lib && typeof lib.addDoc === 'function' && typeof lib.removeDoc === 'function'
    && typeof lib.listDocs === 'function' && typeof lib.searchDocs === 'function', '真实宿主中应提供文档库服务')
  assert.ok(ideas && typeof ideas.addIdea === 'function' && typeof ideas.reportIdea === 'function'
    && typeof ideas.pruneIdeas === 'function' && typeof ideas.listIdeas === 'function'
    && typeof ideas.bestIdea === 'function', '真实宿主中应提供想法集服务')

  const nonce = NONCE()
  const assemble = async () => {
    const assembly = await ctx.systemPrompt.assemble({})
    const entries = prefixed(assembly)
    const all = entries.map(entry => entry.text).join('\n')
    return { assembly, entries, all }
  }

  const base = await assemble()
  assert.equal(base.entries.length, 2, '机制应注册恰好两条带唯一前缀的 prompt 贡献（文档库 + 想法集）')
  assert.notEqual(base.entries[0].name, base.entries[1].name)
  assert.ok(base.entries.every(entry => typeof entry.text === 'string'), '前缀贡献应提供真实文本')
  assert.equal(base.assembly.sections.filter(s => s.name.startsWith(PREFIX)).length, 1)
  assert.equal(base.assembly.contexts.filter(c => c.name.startsWith(PREFIX)).length, 1)

  // 三类文档条目：各自带独立标记，验证注入内容而不仅是服务存在。
  const acq = lib.addDoc({ id: `rt-acq-${nonce}`, title: `RT Acquisition ${nonce}`, body: `raw dataset access rtacq${nonce}`, category: 'data-acquisition', keywords: [`rtacq${nonce}`] })
  const fea = lib.addDoc({ id: `rt-fea-${nonce}`, title: `RT Featurizer ${nonce}`, body: `morgan fingerprint rtfea${nonce}`, category: 'featurization', keywords: [`rtfea${nonce}`] })
  const dom = lib.addDoc({ id: `rt-dom-${nonce}`, title: `RT DomainModel ${nonce}`, body: `protein language model rtdom${nonce}`, category: 'domain-model', keywords: [`rtdom${nonce}`] })
  for (const doc of [acq, fea, dom]) {
    assert.equal(doc.id, doc.id.trim())
    assert.equal(doc.title, doc.title.trim())
  }

  const added = await assemble()
  const docEntry = added.entries.find(entry => entry.text.includes(fea.title))
  assert.ok(docEntry, '新加入的领域文档应出现在下一次 assemble 的实际输出中')
  const docLines = docEntry.text.split('\n')
  for (const doc of [acq, fea, dom]) {
    assert.equal(docLines.filter(line => line.includes(doc.title)).length, 1,
      `文档 ${doc.title} 应在文档库贡献中出现且恰好一次`)
  }
  assert.ok(docLines.some(line => line.includes('rtacq' + nonce)), '文档正文应被渲染')
  const grouped = docEntry.text
  assert.ok(grouped.includes('[data-acquisition]') && grouped.includes('[featurization]') && grouped.includes('[domain-model]'),
    '三类文档应按类别分组渲染')
  assert.ok(grouped.indexOf('[data-acquisition]') < grouped.indexOf('[featurization]')
    && grouped.indexOf('[featurization]') < grouped.indexOf('[domain-model]'), '类别分组应按声明顺序稳定排列')

  // 检索：类别、关键词、交集与反例，按实际返回条数核对。
  const keywordHits = lib.searchDocs({ keywords: [`rtfea${nonce}`] })
  assert.equal(keywordHits.length, 1)
  assert.equal(keywordHits[0].id, fea.id)
  assert.equal(keywordHits[0].category, 'featurization')
  const categoryHits = lib.searchDocs({ category: 'domain-model' })
  assert.ok(categoryHits.length >= 1)
  assert.ok(categoryHits.every(doc => doc.category === 'domain-model'))
  assert.ok(categoryHits.some(doc => doc.id === dom.id))
  assert.equal(lib.searchDocs({ category: 'featurization', keywords: [`rtacq${nonce}`] }).length, 0)
  assert.equal(lib.searchDocs({ keywords: [`rtmissing${nonce}`] }).length, 0)

  // 想法集：pending → success(score) → 注入文本更新；failure → 淘汰。
  const ideaA = ideas.addIdea({ id: `rt-idea-a-${nonce}`, text: `RT plan alpha ${nonce}` })
  assert.equal(ideaA.status, 'pending')
  assert.equal(ideaA.score, null)
  const pending = await assemble()
  const ideaEntry = pending.entries.find(entry => entry.text.includes(`RT plan alpha ${nonce}`))
  assert.ok(ideaEntry, '新想法应出现在下一次 assemble 的实际输出中')
  assert.notEqual(ideaEntry.name, docEntry.name, '想法集与文档库应是两条独立贡献')
  assert.ok(ideaEntry.text.split('\n').some(line => line.includes(`RT plan alpha ${nonce}`) && line.includes('[pending]') && line.includes('score=-')))

  ideas.reportIdea(ideaA.id, { status: 'success', score: 0.4321, note: `rt-note-${nonce}` })
  const successAssembled = await assemble()
  const successLine = successAssembled.all.split('\n').find(line => line.includes(`RT plan alpha ${nonce}`))
  assert.ok(successLine, '成功报告后想法行应仍被注入')
  assert.ok(successLine.includes('[success]'))
  assert.ok(successLine.includes('score=0.4321'))
  assert.ok(successLine.includes(`(rt-note-${nonce})`))
  assert.equal(successLine.includes('[pending]'), false)

  const ideaB = ideas.addIdea({ id: `rt-idea-b-${nonce}`, text: `RT plan beta ${nonce}` })
  ideas.reportIdea(ideaB.id, { status: 'failure', note: `rt-fail-${nonce}` })
  const pruned = ideas.pruneIdeas()
  assert.deepEqual(pruned, [ideaB.id], '淘汰应只删除失败条目')
  assert.equal(ideas.listIdeas().some(idea => idea.id === ideaB.id), false)
  const best = ideas.bestIdea()
  assert.ok(best)
  assert.equal(best.id, ideaA.id)
  assert.equal(best.score, 0.4321)
  const prunedAssembled = await assemble()
  assert.equal(prunedAssembled.all.split('\n').filter(line => line.includes(`RT plan beta ${nonce}`)).length, 0,
    '被淘汰的想法不应继续注入')

  // 删除文档后，下一次 assemble 立即不再包含该条目。
  assert.equal(lib.removeDoc(acq.id), true)
  assert.equal(lib.removeDoc(acq.id), false)
  const removedAssembled = await assemble()
  assert.equal(removedAssembled.all.split('\n').filter(line => line.includes(acq.title)).length, 0)
  assert.equal(removedAssembled.all.split('\n').filter(line => line.includes(fea.title)).length, 1)

  // 边界与拒绝路径，并核对拒绝不改动状态。
  const docCount = lib.listDocs().length
  const ideaCount = ideas.listIdeas().length
  assert.throws(() => lib.addDoc({ title: 'x', body: 'y', category: `bogus-${nonce}` }), RangeError)
  assert.throws(() => lib.addDoc({ title: '   ', body: 'y', category: 'featurization' }), TypeError)
  assert.throws(() => lib.addDoc({ id: fea.id, title: 'dup', body: 'dup', category: 'featurization' }), Error)
  assert.throws(() => ideas.addIdea({ text: '   ' }), TypeError)
  assert.throws(() => ideas.reportIdea(ideaA.id, { status: 'maybe' }), RangeError)
  assert.throws(() => ideas.reportIdea(`rt-missing-${nonce}`, { status: 'success' }), Error)
  assert.equal(lib.listDocs().length, docCount, '被拒绝的写入不得改变文档库状态')
  assert.equal(ideas.listIdeas().length, ideaCount, '被拒绝的报告不得改变想法集状态')

  const stable = await assemble()
  assert.equal(stable.all, removedAssembled.all, '无状态变更时渲染应确定')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof entryId, 'string')
  assert.equal(typeof runTask, 'function')
  const lib = ctx.reflect.get('drugagent-ctx-library')
  const ideas = ctx.reflect.get('drugagent-ctx-ideas')
  assert.ok(lib && typeof lib.addDoc === 'function' && typeof lib.searchDocs === 'function')
  assert.ok(ideas && typeof ideas.addIdea === 'function' && typeof ideas.reportIdea === 'function')

  // 阶段 0：真实装配服务中的前缀贡献。
  const base = await ctx.systemPrompt.assemble({})
  assert.equal(base.sections.filter(s => s.name.startsWith(PREFIX)).length, 1)
  assert.equal(base.contexts.filter(c => c.name.startsWith(PREFIX)).length, 1)

  const nonce = NONCE()
  const docId = `it-doc-${nonce}`
  const ideaId = `it-idea-${nonce}`
  const docTitle = `IT Domain Doc ${nonce}`
  const docBody = `integration featurization note ${nonce}`
  const ideaText = `IT Planner Idea ${nonce}`
  const state = { rejection: 'not-run', search: -1, firstText: '' }

  // 阶段 1：真实 Agent 回合前通过真实服务写入文档与想法，核对它们进入该回合模型可见正文。
  await runTask({
    prompt: '请依据当前注入的领域文档与想法集，说明下一步实验计划。',
    responses: ['已依据注入的领域文档与想法集记录下一步计划。'],
    before: agent => {
      assert.equal(typeof agent.id, 'string')
      assert.ok(agent.session && agent.session.id === agent.id, '集成阶段应操作真实原生 Agent')
      lib.addDoc({ id: docId, title: docTitle, body: docBody, category: 'featurization', keywords: [`itmark${nonce}`] })
      ideas.addIdea({ id: ideaId, text: ideaText })
      state.search = lib.searchDocs({ keywords: [`itmark${nonce}`] }).length
      assert.equal(state.search, 1)
      try {
        lib.addDoc({ title: 'bad', body: 'bad', category: `bad-${nonce}` })
      } catch (error) {
        state.rejection = error instanceof RangeError ? 'range' : String(error)
      }
    },
    after: (agent, { requests, events }) => {
      assert.equal(requests.length, 1)
      const text = requestText(requests[requests.length - 1])
      state.firstText = text
      const lines = text.split('\n')
      assert.equal(lines.filter(line => line.includes(docTitle)).length, 1, '文档应进入本轮模型请求且仅一次')
      assert.equal(lines.filter(line => line.includes(ideaText)).length, 1, '想法应进入本轮模型请求且仅一次')
      assert.ok(lines.some(line => line.includes(ideaText) && line.includes('[pending]')), '首轮想法应标记为待验证')
      assert.ok(lines.some(line => line.includes(docTitle) && line.includes(docBody)), '文档标题与正文应同时注入')
      assert.ok(text.includes('[featurization]'), '注入文本应保留类别分组')
      assert.ok(events.some(event => event.type === 'turn/start') && events.some(event => event.type === 'turn/end'))
      const userMessages = events.filter(event => event.type === 'user/message')
      assert.ok(userMessages.some(event => messageText(event.data).includes('下一步实验计划')), '真实用户输入应进入会话事件')
      const assistantMessages = events.filter(event => event.type === 'assistant/message')
      assert.ok(assistantMessages.some(event => messageText(event.data && event.data.message).includes('已依据注入的领域文档')))
      assert.equal(state.rejection, 'range', '非法类别应被真实服务以 RangeError 拒绝')
    },
  })

  // 阶段 2：下一真实回合前通过真实服务更新想法状态并删除文档，核对下一请求正文随之变化。
  await runTask({
    prompt: '想法已有执行结果，请按最新状态更新后续计划。',
    responses: ['已按成功报告与文档变更更新后续计划。'],
    before: () => {
      const updated = ideas.reportIdea(ideaId, { status: 'success', score: 0.93, note: `it-note-${nonce}` })
      assert.equal(updated.status, 'success')
      assert.equal(updated.score, 0.93)
      assert.equal(lib.removeDoc(docId), true)
      assert.equal(lib.listDocs().some(doc => doc.id === docId), false)
      assert.equal(ideas.bestIdea().id, ideaId)
    },
    after: (agent, { requests }) => {
      assert.equal(requests.length, 1)
      const text = requestText(requests[requests.length - 1])
      const lines = text.split('\n')
      assert.notEqual(text, state.firstText, '状态变更后下一真实请求的正文应发生变化')
      assert.equal(lines.filter(line => line.includes(docTitle)).length, 0, '被删除文档不应出现在下一轮请求')
      assert.equal(lines.filter(line => line.includes(ideaText)).length, 1)
      const ideaLine = lines.find(line => line.includes(ideaText))
      assert.ok(ideaLine.includes('[success]'), '下一轮请求应反映成功报告')
      assert.ok(ideaLine.includes('score=0.93'), '下一轮请求应反映报告分数')
      assert.ok(ideaLine.includes(`(it-note-${nonce})`), '下一轮请求应反映报告备注')
      assert.equal(ideaLine.includes('[pending]'), false)
    },
  })

  // 阶段 3：真实装配服务与真实服务状态的最终一致性核对。
  const final = await ctx.systemPrompt.assemble({})
  const finalText = prefixed(final).map(entry => entry.text).join('\n')
  assert.ok(finalText.includes(`[success] score=0.93 (it-note-${nonce})`))
  assert.equal(ideas.listIdeas().some(idea => idea.id === ideaId), true)
}