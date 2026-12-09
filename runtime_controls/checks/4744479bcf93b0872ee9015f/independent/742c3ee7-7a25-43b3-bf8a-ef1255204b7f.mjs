// LOCKED: false
/**
 * 独立验收：ChemCrow 文献检索上下文插件（contextMemory）。
 *
 * 数据：全新 DSH Profile 中已安装的真实插件服务与真实 Agent 回合；算法：
 * 只通过 ctx 的公开服务驱动状态，验证两个声明机制（工具清单提示、确定性检索
 * + 查询相关摘要 + 引用）在 assemble 与真实模型请求中的实际变化，并覆盖空状态
 * 与非法输入反例。不导入插件源码、不构造 fake ctx、不请求外部模型。
 */
const SERVICE = 'chemcrow-rag-context'
const TOOL_SECTION = 'chemcrow-rag-context:tools'
const RAG_CONTEXT = 'chemcrow-rag-context:retrieval'

// 第一段：同一 chunk 内两句，用于验证“按查询选取重叠最高的句子”的摘要机制。
const PARAGRAPHS = [
  'The weather was mild in the laboratory. Thiourea organocatalysts accelerate Diels-Alder reactions.',
  'Chromophore absorption maxima were predicted by a random forest model trained on solvent descriptors.',
  'Laboratory glassware cleaning requires distilled water and a drying oven.',
]
const WEATHER_SENTENCE = 'The weather was mild in the laboratory.'
const THIOUREA_SENTENCE = 'Thiourea organocatalysts accelerate Diels-Alder reactions.'
const GLASSWARE_SENTENCE = 'Laboratory glassware cleaning requires distilled water and a drying oven.'

/** 只读取消息 content 中的文本块，不递归收集对象字符串。 */
function messageText(message) {
  const content = message && message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map(messageText).join('\n')
}

function occurrences(text, needle) {
  let count = 0
  let index = text.indexOf(needle)
  while (index >= 0) {
    count += 1
    index = text.indexOf(needle, index + needle.length)
  }
  return count
}

/** 非空检索上下文条目；空文本不构成贡献，不能当作重复注入证据。 */
function retrievalEntries(assembly) {
  const contexts = assembly && Array.isArray(assembly.contexts) ? assembly.contexts : []
  return contexts.filter((entry) => entry && entry.name === RAG_CONTEXT
    && typeof entry.text === 'string' && entry.text.trim() !== '')
}

/** 工具清单必须在安装后可被调用方从运行时登记：生成的 Profile 补丁不带插件 config。 */
function toolRegistrar(service) {
  for (const name of ['setTools', 'registerTools', 'updateTools', 'configureTools']) {
    if (typeof service[name] === 'function') return (tools) => service[name](tools)
  }
  if (typeof service.addTool === 'function') {
    return (tools) => {
      for (const tool of tools) service.addTool(tool)
    }
  }
  return undefined
}

function toolSections(assembly) {
  const sections = assembly && Array.isArray(assembly.sections) ? assembly.sections : []
  return sections.filter((section) => section && section.name === TOOL_SECTION)
}

/** 单次 assemble 恰好一个非空检索上下文条目。 */
async function assembleRetrieval(ctx, assert, label) {
  const assembly = await ctx.systemPrompt.assemble({})
  const entries = retrievalEntries(assembly)
  assert.equal(entries.length, 1, label + ': assemble 应恰好产生一个非空检索上下文条目（不得重复注入或缺失）')
  return {assembly, text: entries[0].text}
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory')
  assert.ok(entryId, '检查需要真实 Entry 标识')
  assert.equal(typeof ctx.reflect.get, 'function', '需要使用真实 ctx.reflect.get 读取已注册服务')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', '已安装插件必须在真实宿主中注册服务 ' + SERVICE)

  const registerTools = toolRegistrar(service)
  assert.equal(typeof registerTools, 'function',
    '已安装服务必须暴露运行时工具清单登记入口（setTools/addTool 等）；apply 期 config 在生成的 Profile 中不可达，静态工具清单机制否则无法被真实调用方触发')

  // 机制 1：静态工具清单上下文 —— 空清单不贡献文本，登记后渲染名称/描述/输入/输出。
  let assembly = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(assembly.sections) && Array.isArray(assembly.contexts), 'assemble 必须返回真实 sections/contexts')
  assert.equal(retrievalEntries(assembly).length, 0, '未登记文档和查询时检索上下文不得贡献文本')

  registerTools([{
    name: 'SMILES2Weight',
    description: 'compute the molecular weight of a SMILES string',
    input: 'SMILES',
    output: 'g/mol',
  }])
  assembly = await ctx.systemPrompt.assemble({})
  let tools = toolSections(assembly)
  assert.equal(tools.length, 1, '工具清单必须是唯一命名的系统提示 section ' + TOOL_SECTION)
  const toolText1 = String(tools[0].text)
  assert.ok(toolText1.includes('SMILES2Weight'), '工具清单必须包含工具名称')
  assert.ok(toolText1.includes('compute the molecular weight'), '工具清单必须包含工具描述')
  assert.ok(toolText1.includes('SMILES') && toolText1.includes('g/mol'), '工具清单必须包含输入/输出格式')

  // 输入变化 → section 内容变化（新增第二个工具后两者都在）。
  registerTools([
    { name: 'SMILES2Weight', description: 'compute the molecular weight of a SMILES string', input: 'SMILES', output: 'g/mol' },
    { name: 'ReactionPlanner', description: 'plan a multi-step synthesis route', input: 'SMILES', output: 'procedure' },
  ])
  assembly = await ctx.systemPrompt.assemble({})
  tools = toolSections(assembly)
  assert.equal(tools.length, 1, '工具清单 section 不得重复注册')
  const toolText2 = String(tools[0].text)
  assert.ok(toolText2.includes('ReactionPlanner'), '新增工具必须出现在下一次 assemble 的工具清单中')
  assert.ok(toolText2.includes('multi-step synthesis route') && toolText2.includes('procedure'))
  assert.notEqual(toolText2, toolText1, '工具清单输入变化必须改变实际 assemble 输出')

  // 机制 2：确定性切分 + 词袋向量检索 + 查询相关摘要 + 引用。
  const chunks = service.addDocument('chemcrow-lit', PARAGRAPHS.join('\n\n'))
  assert.ok(typeof chunks === 'number' && chunks >= 3, '文档应按段落切分为多个 chunk，实际得到 ' + String(chunks))
  assembly = await ctx.systemPrompt.assemble({})
  assert.equal(retrievalEntries(assembly).length, 0, '仅有文档而无查询时不得产生检索上下文')

  service.setQuery('thiourea Diels-Alder organocatalyst')
  const hitA = await assembleRetrieval(ctx, assert, '查询 A')
  assert.ok(hitA.text.includes('[chemcrow-lit#0]'), '命中段落必须附带来源文档名与段落序号引用')
  assert.ok(hitA.text.includes(THIOUREA_SENTENCE), '摘要必须包含与查询重叠最高的句子')
  assert.ok(!hitA.text.includes(WEATHER_SENTENCE), '摘要必须只保留查询相关句子，而不是整段原文')

  // 同一 chunk、不同查询 → 摘要选择不同句子：证明摘要随查询重新计算。
  service.setQuery('weather was mild in the laboratory')
  const hitW = await assembleRetrieval(ctx, assert, '查询 W')
  assert.ok(hitW.text.includes('[chemcrow-lit#0]'), '同一段落仍被引用')
  assert.ok(hitW.text.includes(WEATHER_SENTENCE), '查询变化后应选取天气句子')
  assert.ok(!hitW.text.includes(THIOUREA_SENTENCE), '查询变化后不得再输出无关句子')
  assert.notEqual(hitW.text, hitA.text, '查询变化必须改变实际 assemble 输出')

  // 新增文档与查询立即反映，并保持逐文档段落编号。
  service.addDocument('solvent-descriptors', 'Random forest models trained on solvent descriptors predict chromophore absorption maxima.')
  service.setQuery('random forest solvent descriptors chromophore absorption')
  const hitD = await assembleRetrieval(ctx, assert, '查询 D')
  assert.ok(hitD.text.includes('[solvent-descriptors#0]'), '新文档必须立即以自己的文档名参与引用')
  assert.ok(hitD.text.includes('Random forest models trained on solvent descriptors predict chromophore absorption maxima.'))

  // 反例：非法文档名/查询必须以 TypeError 拒绝，且不得污染已组装状态。
  for (const invalid of [
    () => service.addDocument('', 'some text'),
    () => service.setQuery('   '),
  ]) {
    let thrown = false
    try {
      invalid()
    } catch (error) {
      thrown = error instanceof TypeError
    }
    assert.ok(thrown, '非法文档名或空查询必须以 TypeError 拒绝')
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory')
  assert.ok(entryId, '检查需要真实 Entry 标识')
  assert.equal(typeof runTask, 'function', '集成阶段需要真实 Agent runTask')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', '已安装插件必须在真实宿主中注册服务 ' + SERVICE)
  assert.equal(typeof toolRegistrar(service), 'function', '集成阶段需要运行时工具清单登记入口')
  const assembly = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(assembly.contexts), 'assemble 必须返回真实 contexts')

  // 回合 1：工具清单 + 检索上下文都必须进入模型实际收到的提示。
  await runTask({
    prompt: '依据当前检索上下文，指出哪类催化剂加速 Diels-Alder 反应，并保留引用。',
    responses: ['Thiourea organocatalysts accelerate Diels-Alder reactions（引用 chemcrow-lit#0）。'],
    before(agent) {
      const live = agent.ctx.reflect.get(SERVICE)
      assert.ok(live && typeof live === 'object', '真实 Agent 的 ctx 必须能读到插件服务')
      const register = toolRegistrar(live)
      assert.equal(typeof register, 'function', '真实 Agent 上下文中必须可登记工具清单')
      register([{
        name: 'SMILES2Weight',
        description: 'compute the molecular weight of a SMILES string',
        input: 'SMILES',
        output: 'g/mol',
      }])
      live.addDocument('chemcrow-lit', PARAGRAPHS.join('\n\n'))
      live.setQuery('thiourea Diels-Alder organocatalyst')
    },
    after(agent, result) {
      assert.ok(result.requests.length >= 1, '真实回合必须产生模型请求')
      const request = result.requests[0]
      const body = requestText(request)
      assert.ok(body.includes('SMILES2Weight'),
        '运行时登记的工具清单必须进入模型可见的系统提示（名称缺失）')
      assert.ok(body.includes('compute the molecular weight'),
        '工具清单描述必须进入模型可见的系统提示')
      assert.ok(body.includes('[chemcrow-lit#0]'), '检索引用必须对模型可见')
      assert.ok(body.includes(THIOUREA_SENTENCE), '查询相关摘要必须对模型可见')
      assert.ok(!body.includes(WEATHER_SENTENCE), '不得把无关句子作为摘要塞入提示')
      assert.equal(occurrences(body, '[chemcrow-lit#0]'), 1, '单个请求正文中引用只能出现一次（不得重复注入）')
      const carrier = request.messages.find((message) => messageText(message).includes('[chemcrow-lit#0]'))
      assert.ok(carrier, '必须存在承载检索上下文的消息')
      assert.ok(carrier.source && carrier.source.kind === 'runtime-context',
        '检索内容必须通过宿主 runtime-context 快照注入，而不是伪造的普通用户消息')
      const persisted = result.events.filter((event) => event.type === 'user/message'
        && event.data && event.data.source && event.data.source.kind === 'runtime-context'
        && messageText(event.data).includes('[chemcrow-lit#0]'))
      assert.ok(persisted.length >= 1, '检索快照必须持久化为真实 user/message 事件')
    },
  })

  // 回合 2：只改查询，下一次真实请求的检索内容必须随之改变。
  await runTask({
    prompt: '当前检索上下文最相关的实验观测是什么？',
    responses: ['检索上下文指向实验室玻璃器皿清洁段落。'],
    before(agent) {
      const live = agent.ctx.reflect.get(SERVICE)
      assert.ok(live && typeof live === 'object')
      live.setQuery('laboratory glassware cleaning distilled water')
    },
    after(agent, result) {
      assert.ok(result.requests.length >= 1, '第二个真实回合必须产生模型请求')
      const body = requestText(result.requests[0])
      assert.ok(body.includes('[chemcrow-lit#2]'), '查询变化后模型必须看到新的命中段落引用')
      assert.ok(body.includes(GLASSWARE_SENTENCE), '新查询的相关句子必须进入模型提示')
      assert.ok(!body.includes(THIOUREA_SENTENCE), '上一查询的摘要不得残留（新会话应按当前查询重新计算）')
      const carrier = result.requests[0].messages.find((message) => messageText(message).includes('[chemcrow-lit#2]'))
      assert.ok(carrier && carrier.source && carrier.source.kind === 'runtime-context',
        '第二个回合的检索内容同样必须是宿主 runtime-context 快照')
    },
  })
}