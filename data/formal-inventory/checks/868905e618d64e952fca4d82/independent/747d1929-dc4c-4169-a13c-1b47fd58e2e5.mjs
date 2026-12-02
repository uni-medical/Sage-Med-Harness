// LOCKED: false
/**
 * 独立验收：EvoMDT contextMemory 层。
 *
 * 论文机制依据（EvoMDT, npj Digit Med 2026;9:124, Knowledge base construction / Multi-agent EvoMDT）：
 * - 原子规则知识库：每条规则带 (source_id, anchor, version) 溯源三元组与不可变版本哈希；
 * - 混合检索：语义检索权重 0.8、关键词（BM25 式）权重 0.2，返回排序、去重片段 + 溯源三元组；
 * - 每个角色输出结构化中间结论（结论 + 置信度 + 证据列表）；
 * - Coordinator 记录接受/拒绝项、冲突类型与安全优先裁决理由，供审计与复用。
 *
 * 本 Entry 声明的是 context/prompt 扩展（不替换 ReAct 控制流），因此验收重点为：
 * 机制状态是否真实改变 system-prompt 段与结构化 JSON 上下文，并进入真实 Agent 请求。
 */

const SERVICE_NAME = 'evomdtContextMemoryService'
const SECTION_MARKER = 'EvoMDT context-memory evidence layer'
const NAME_PREFIX = 'evomdtContextMemory'
const WEIGHT_TOLERANCE = 1e-9

// 语义命中：查询词频与文档完全一致 => 余弦 1.0，但文档短，BM25 词频饱和收益低。
const DOC_SEMANTIC = {
  sourceId: 'CHECK-HCC-2025',
  anchor: 'sec-3.2-table-1',
  version: '2025.1',
  text: 'hcc resection entecavir',
}
// 关键词命中：hcc 词频高 + 文档长，BM25 分数更高，余弦被长度归一化拉低。
const DOC_KEYWORD = {
  sourceId: 'CHECK-HCC-TF-2025',
  anchor: 'sec-3.3',
  version: '2025.1',
  text: `${Array.from({length: 13}, () => 'hcc').join(' ')} resection entecavir`,
}
const DOC_FILLER_A = {sourceId: 'CHECK-FILLER-A', anchor: 'sec-9.1', version: '2025.1', text: 'resection entecavir'}
const DOC_FILLER_B = {sourceId: 'CHECK-FILLER-B', anchor: 'sec-9.2', version: '2025.1', text: 'resection entecavir'}
const DOC_DECOY = {sourceId: 'CHECK-MELANOMA', anchor: 'sec-1.1', version: '2025.1', text: 'melanoma braf inhibitor pembrolizumab'}
const RULES = [DOC_SEMANTIC, DOC_KEYWORD, DOC_FILLER_A, DOC_FILLER_B, DOC_DECOY]
const QUERY = 'hcc resection entecavir'
const ROLE_CONCLUSION = 'resectable single HCC lesion with preserved liver function: resection plus antiviral therapy'
const TRACE_RATIONALE = 'safety-first tiebreak: preserved liver function supports resection over bridging'
const EVIDENCE = {sourceId: DOC_SEMANTIC.sourceId, anchor: DOC_SEMANTIC.anchor, version: DOC_SEMANTIC.version}

const triplet = (item) => `${item.sourceId}|${item.anchor}|${item.version}`
const byTriplet = (items) => {
  const map = new Map()
  for (const item of items) map.set(triplet(item), item)
  return map
}
const occurrences = (haystack, needle) => haystack.split(needle).length - 1

/** 只从模型请求的 messages[].content 文本块取正文，不递归收集对象字符串或来源元数据。 */
function requestText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') {
      parts.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** 事件正文按事件类型读取：user/message 的 data 即 UserMessage，assistant/message 正文在 data.message.content。 */
function eventText(event) {
  const parts = []
  const push = (content) => {
    if (typeof content === 'string') parts.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  if (event?.type === 'assistant/message') {
    push(event.data?.message?.content)
    push(event.data?.content)
  } else {
    push(event?.data?.content)
  }
  return parts.join('\n')
}

function findSections(assembled) {
  return (assembled?.sections ?? []).filter(
    (section) => typeof section?.name === 'string' && section.name.startsWith(NAME_PREFIX),
  )
}

function findContexts(assembled) {
  return (assembled?.contexts ?? []).filter(
    (context) => typeof context?.name === 'string' && context.name.startsWith(NAME_PREFIX),
  )
}

function readService(ctx) {
  const fromReflect = typeof ctx?.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined
  return fromReflect ?? ctx?.[SERVICE_NAME]
}

/** 真实宿主 Phase：使用已安装实例注册的真实服务与真实 systemPrompt 装配结果，不重新 apply、不建假 ctx。 */
export async function runtimeCheck(ctx, assert, {role} = {}) {
  assert.equal(role, 'contextMemory', 'entry role must be contextMemory')
  assert.ok(ctx && typeof ctx === 'object', 'real host ctx is required')
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'real host systemPrompt service is required')

  const service = readService(ctx)
  assert.ok(service && typeof service === 'object', `plugin must register ${SERVICE_NAME} on the real host context`)
  for (const method of ['addRules', 'search', 'registerRoleOutput', 'recordTrace', 'snapshot', 'renderSectionText', 'renderContextText']) {
    assert.equal(typeof service[method], 'function', `context memory service must expose ${method}()`)
  }

  const assembledBefore = await ctx.systemPrompt.assemble({})
  const sectionsBefore = findSections(assembledBefore)
  const contextsBefore = findContexts(assembledBefore)
  assert.equal(sectionsBefore.length, 1, 'exactly one plugin-prefixed system-prompt section must be registered')
  assert.equal(contextsBefore.length, 1, 'exactly one plugin-prefixed dynamic context must be registered')
  assert.ok(sectionsBefore[0].name.startsWith(`${NAME_PREFIX}.`), 'section name must carry the plugin prefix')
  assert.ok(contextsBefore[0].name.startsWith(`${NAME_PREFIX}.`), 'context name must carry the plugin prefix')
  assert.notEqual(sectionsBefore[0].name, contextsBefore[0].name, 'section and context must be separately named')
  assert.equal(typeof sectionsBefore[0].text, 'string')
  assert.ok(sectionsBefore[0].text.includes(SECTION_MARKER), 'section must render the context-memory evidence layer')
  const contextBefore = JSON.parse(contextsBefore[0].text)
  assert.ok(Array.isArray(contextBefore.roles) && Array.isArray(contextBefore.trace), 'context must start as structured JSON state')

  // 原子规则知识库：写入规则，核对来源锚点/版本/哈希与三元组去重。
  const ruleCountBefore = service.ruleCount()
  const added = service.addRules(RULES.map((rule) => ({...rule})))
  assert.equal(added, RULES.length, 'all distinct provenance triplets must be stored')
  assert.equal(service.ruleCount(), ruleCountBefore + RULES.length, 'rule count must grow by the number of added rules')
  assert.equal(
    service.addRules([{...DOC_SEMANTIC, text: 'a different text for the same triplet'}]),
    0,
    'a duplicate provenance triplet must not be stored twice',
  )
  assert.equal(service.ruleCount(), ruleCountBefore + RULES.length, 'a rejected duplicate must not change the rule count')

  // 确定性混合检索：分别用单权重运行取出归一化语义分 S 与关键词分 K，再独立验算 0.8/0.2 混合分。
  const semanticOnly = service.search(QUERY, {semanticWeight: 1, keywordWeight: 0, topK: 10})
  const keywordOnly = service.search(QUERY, {semanticWeight: 0, keywordWeight: 1, topK: 10})
  assert.ok(semanticOnly.length > 0 && keywordOnly.length > 0, 'retrieval must return snippets for a matching query')
  assert.equal(semanticOnly[0].sourceId, DOC_SEMANTIC.sourceId, 'semantic ranking must put the exact-token document first')
  assert.equal(keywordOnly[0].sourceId, DOC_KEYWORD.sourceId, 'keyword ranking must put the high-tf document first')
  assert.notEqual(semanticOnly[0].sourceId, keywordOnly[0].sourceId, 'corpus must separate semantic and keyword rankings')

  const semanticScores = byTriplet(semanticOnly)
  const keywordScores = byTriplet(keywordOnly)
  assert.ok(semanticScores.get(triplet(DOC_SEMANTIC)).score > 0.99, 'identical term distribution must score near 1.0 in cosine')
  assert.ok(keywordScores.get(triplet(DOC_KEYWORD)).score > keywordScores.get(triplet(DOC_SEMANTIC)).score, 'keyword winner must score above the semantic winner on keyword weight')

  const combined = service.search(QUERY, {topK: 10})
  assert.ok(combined.length > 1, 'combined retrieval must return multiple snippets')
  for (const item of combined) {
    const key = triplet(item)
    const s = semanticScores.get(key)
    const k = keywordScores.get(key)
    assert.ok(s && k, `combined result ${key} must also be produced by the single-weight runs`)
    // 公开 search() 结果只暴露合成分，因此用单权重运行独立取出归一化语义分 S 与关键词分 K，
    // 再核对声明的 0.8 / 0.2 混合（不在检查里重算检索内部实现）。
    const weighted = (0.8 * s.score + 0.2 * k.score) / 1.0
    assert.ok(
      Math.abs(item.score - weighted) < WEIGHT_TOLERANCE,
      `default hybrid score for ${key} must equal (0.8*S + 0.2*K)/(0.8+0.2) (expected ${weighted}, actual ${item.score})`,
    )
  }
  assert.equal(combined[0].sourceId, DOC_SEMANTIC.sourceId, 'default weights must let the semantic winner rank first')

  const mixed = service.search(QUERY, {semanticWeight: 1, keywordWeight: 3, topK: 10})
  for (const item of mixed) {
    const s = semanticScores.get(triplet(item))
    const k = keywordScores.get(triplet(item))
    assert.ok(s && k)
    const expected = (1 * s.score + 3 * k.score) / 4
    assert.ok(
      Math.abs(item.score - expected) < WEIGHT_TOLERANCE,
      `custom weights must normalise by their sum for ${triplet(item)} (expected ${expected}, actual ${item.score})`,
    )
  }
  assert.ok(keywordScores.get(triplet(DOC_KEYWORD)).score <= 1 + WEIGHT_TOLERANCE, 'normalised keyword score must be bounded by 1')

  // 溯源三元组、版本哈希与去重。
  const keys = combined.map(triplet)
  assert.equal(new Set(keys).size, keys.length, 'retrieval must deduplicate provenance triplets')
  for (const item of combined) {
    assert.equal(typeof item.hash, 'string', 'snippet must carry a version hash')
    assert.match(item.hash, /^[0-9a-f]{64}$/, 'version hash must be a sha256 hex digest')
    assert.equal(typeof item.text, 'string', 'snippet must carry the atomic rule text')
  }
  const repeated = service.search(QUERY, {topK: 10})
  assert.deepEqual(repeated.map((item) => triplet(item)), keys, 'retrieval must be deterministic for identical state')
  assert.deepEqual(repeated.map((item) => item.score), combined.map((item) => item.score), 'deterministic retrieval must reproduce scores')
  const hashes = new Set(combined.map((item) => item.hash))
  assert.equal(hashes.size, combined.length, 'distinct provenance/text pairs must not share a version hash')

  const declaredHash = combined[0].hash
  assert.equal(
    service.addRules([{...DOC_SEMANTIC, hash: declaredHash}]),
    0,
    'a rule whose declared hash matches the stored content hash must validate (then be deduplicated)',
  )
  assert.throws(
    () => service.addRules([{...DOC_SEMANTIC, text: 'tampered text', hash: declaredHash}]),
    RangeError,
    'a declared hash that does not match source/anchor/version/text must be rejected',
  )
  assert.throws(() => service.addRules('not-an-array'), TypeError, 'rules must be validated as an array')
  assert.throws(() => service.addRules([{...DOC_SEMANTIC, anchor: ''}]), RangeError, 'empty anchor must be rejected')
  assert.throws(() => service.addRules([{sourceId: 'x', anchor: 'y', version: 'z'}]), TypeError, 'missing rule text must be rejected')

  // topK / minScore / 权重边界。
  assert.equal(service.search(QUERY, {topK: 2}).length, 2, 'topK must cap the snippet count')
  assert.equal(service.search(QUERY, {minScore: 1.0001}).length, 0, 'minScore above the normalised maximum must return nothing')
  const filtered = service.search(QUERY, {minScore: 0.5})
  assert.ok(filtered.length > 0 && filtered.length < combined.length, 'minScore must drop low-scoring snippets')
  assert.ok(filtered.every((item) => item.score >= 0.5), 'every kept snippet must respect minScore')
  assert.throws(() => service.search(''), RangeError, 'empty query must be rejected')
  assert.throws(() => service.search(QUERY, {semanticWeight: 0, keywordWeight: 0}), RangeError, 'zero weights must be rejected')
  assert.throws(() => service.search(QUERY, {semanticWeight: -1}), RangeError, 'negative weights must be rejected')
  assert.throws(() => service.search(QUERY, {topK: 0}), RangeError, 'topK must be a positive integer')

  // 角色中间结论：结论 + 置信度 + 证据三元组列表。
  const registered = service.registerRoleOutput({
    role: 'treatment',
    conclusion: ROLE_CONCLUSION,
    confidence: 0.71,
    evidence: [{...EVIDENCE}],
  })
  assert.equal(registered.role, 'treatment')
  assert.equal(registered.confidence, 0.71)
  assert.equal(registered.evidence.length, 1)
  assert.equal(registered.evidence[0].sourceId, DOC_SEMANTIC.sourceId)
  assert.throws(
    () => service.registerRoleOutput({role: 'diagnostic', conclusion: 'x', confidence: 1.5, evidence: []}),
    RangeError,
    'confidence above 1 must be rejected',
  )
  assert.throws(
    () => service.registerRoleOutput({role: 'diagnostic', conclusion: 'x', confidence: 0.4, evidence: 'nope'}),
    TypeError,
    'evidence list must be an array',
  )
  assert.throws(
    () => service.registerRoleOutput({role: 'diagnostic', conclusion: '', confidence: 0.4, evidence: []}),
    RangeError,
    'empty conclusion must be rejected',
  )

  // 协调者轨迹：接受/拒绝项、冲突类型、安全优先裁决理由。
  const traced = service.recordTrace({
    conflictType: 'risk',
    rationale: TRACE_RATIONALE,
    accepted: ['resection plus antiviral therapy'],
    rejected: ['transplant bridging'],
  })
  assert.equal(traced.conflictType, 'risk')
  assert.deepEqual(traced.accepted, ['resection plus antiviral therapy'])
  assert.deepEqual(traced.rejected, ['transplant bridging'])
  assert.throws(() => service.recordTrace({conflictType: 'bogus', rationale: 'r'}), RangeError, 'unknown conflict type must be rejected')
  assert.throws(() => service.recordTrace({conflictType: 'none', rationale: 'r', accepted: 'x'}), TypeError, 'accepted list must be an array')
  assert.throws(() => service.recordTrace({conflictType: 'none', rationale: ''}), RangeError, 'empty rationale must be rejected')

  // 机制状态必须真实改变装配后的提示段与结构化 JSON 上下文（状态驱动的 prompt 内容）。
  const assembledAfter = await ctx.systemPrompt.assemble({})
  const sectionsAfter = findSections(assembledAfter)
  const contextsAfter = findContexts(assembledAfter)
  assert.equal(sectionsAfter.length, 1, 'section registration must not duplicate after state changes')
  assert.equal(contextsAfter.length, 1, 'context registration must not duplicate after state changes')
  assert.notEqual(sectionsAfter[0].text, sectionsBefore[0].text, 'evidence/role/trace state must change the rendered section')
  const sectionText = sectionsAfter[0].text
  assert.ok(sectionText.includes(QUERY), 'rendered section must expose the last retrieval query')
  assert.ok(sectionText.includes(DOC_SEMANTIC.sourceId), 'rendered section must expose the retrieved source id')
  assert.ok(sectionText.includes(DOC_SEMANTIC.anchor), 'rendered section must expose the provenance anchor')
  assert.ok(sectionText.includes(DOC_SEMANTIC.version), 'rendered section must expose the source version')
  assert.equal(
    occurrences(sectionText, `(${DOC_SEMANTIC.sourceId} | ${DOC_SEMANTIC.anchor} | ${DOC_SEMANTIC.version})`),
    1,
    'the rendered section must list one snippet line per provenance triplet, without repeating it',
  )
  assert.ok(sectionText.includes(ROLE_CONCLUSION), 'rendered section must expose the role intermediate conclusion')
  assert.ok(sectionText.includes(TRACE_RATIONALE), 'rendered section must expose the coordinator rationale')

  const state = JSON.parse(contextsAfter[0].text)
  assert.equal(state.lastQuery, QUERY, 'structured context must record the last query')
  assert.equal(state.lastResults[0].sourceId, DOC_SEMANTIC.sourceId, 'structured context must record the ranked results')
  assert.ok(state.lastResults.every((item) => typeof item.hash === 'string'), 'structured context must record version hashes')
  assert.ok(state.rules.length >= RULES.length, 'structured context must record the knowledge base rule inventory')
  assert.equal(state.roles.find((entry) => entry.role === 'treatment')?.conclusion, ROLE_CONCLUSION)
  assert.equal(state.roles.find((entry) => entry.role === 'treatment')?.confidence, 0.71)
  assert.equal(state.trace[0].conflictType, 'risk')
  assert.equal(state.trace[0].rationale, TRACE_RATIONALE)

  const snapshot = service.snapshot()
  assert.equal(snapshot.lastQuery, QUERY, 'service snapshot must persist the auditable state')
  assert.equal(snapshot.lastResults[0].sourceId, DOC_SEMANTIC.sourceId)
  assert.equal(snapshot.roles.find((entry) => entry.role === 'treatment')?.confidence, 0.71)
  assert.equal(snapshot.trace[0].accepted[0], 'resection plus antiviral therapy')
  assert.equal(typeof service.renderSectionText(), 'string')
  assert.equal(service.renderContextText(), contextsAfter[0].text, 'the context render must equal the persisted structured state')
}

/**
 * 真实 Agent 回合 Phase：先用真实服务写入状态，再由确定性模型驱动真实回合，
 * 核对机制确实进入模型请求并持久化到真实事件与会话状态。不请求外部模型，也不证明医学效果。
 */
export async function integrationCheck(ctx, assert, {role, runTask} = {}) {
  assert.equal(role, 'contextMemory', 'entry role must be contextMemory')
  assert.equal(typeof runTask, 'function', 'integration phase requires the real runTask helper')

  const service = readService(ctx)
  assert.ok(service && typeof service.search === 'function', `plugin must register ${SERVICE_NAME} on the real host context`)

  const PROVENANCE = {sourceId: 'EVOMDT-LIVE-HCC-2026', anchor: 'sec-4.1-table-2', version: '2026.9'}
  const RULE_TEXT = 'hcc bclc stage a single lesion preserved liver function resection entecavir antiviral therapy'
  const CONCLUSION = 'resection plus entecavir is preferred for this resectable single lesion'
  const RATIONALE = 'safety-first tiebreak: preserved liver function makes resection feasible'
  const QUERY = 'hcc resection entecavir liver function'
  const PROMPT = '请基于本会话的检索证据，给出该肝细胞癌病例的手术与抗病毒决策，并说明协调者裁决理由。'
  const REPLY = '依据检索证据与协调者裁决：优先手术切除联合恩替卡韦抗病毒治疗。'

  service.addRules([{...PROVENANCE, text: RULE_TEXT}])
  const hits = service.search(QUERY)
  assert.ok(hits.length > 0, 'real retrieval must return the seeded atomic rule')
  const hit = hits[0]
  assert.equal(hit.sourceId, PROVENANCE.sourceId, 'retrieval must return the seeded provenance source')
  assert.equal(hit.anchor, PROVENANCE.anchor)
  assert.match(hit.hash, /^[0-9a-f]{64}$/, 'retrieved snippet must carry a version hash')
  service.registerRoleOutput({
    role: 'treatment',
    conclusion: CONCLUSION,
    confidence: 0.74,
    evidence: [{sourceId: PROVENANCE.sourceId, anchor: PROVENANCE.anchor, version: PROVENANCE.version}],
  })
  service.recordTrace({conflictType: 'risk', rationale: RATIONALE, accepted: ['resection'], rejected: ['bridging therapy']})

  const result = await runTask({
    prompt: PROMPT,
    responses: [REPLY],
    before(agent) {
      assert.ok(agent && typeof agent.session?.id === 'string' && agent.session.id, 'before() must receive a real session-backed Agent')
      const again = service.search(QUERY)
      assert.ok(again.length > 0, 'real retrieval must remain available inside the live turn')
      assert.equal(again[0].sourceId, PROVENANCE.sourceId, 'retrieval must stay bound to the seeded provenance')
      const snapshot = service.snapshot()
      assert.equal(snapshot.roles.find((entry) => entry.role === 'treatment')?.conclusion, CONCLUSION)
      assert.equal(snapshot.trace.at(-1)?.rationale, RATIONALE)
    },
    after(agent, {requests, events}) {
      assert.ok(requests.length >= 1, 'the agent turn must issue a real model request')
      const first = requestText(requests[0])
      assert.ok(first.includes(SECTION_MARKER), 'the context-memory section must reach the first model request')
      assert.equal(occurrences(first, SECTION_MARKER), 1, 'the section must be injected exactly once into one request')
      assert.ok(first.includes(PROVENANCE.sourceId), 'the retrieved evidence source must reach the model request')
      assert.ok(first.includes(PROVENANCE.anchor), 'the provenance anchor must reach the model request')
      assert.ok(first.includes(PROVENANCE.version), 'the provenance version must reach the model request')
      assert.ok(first.includes(QUERY), 'the recorded retrieval query must reach the model request')
      assert.ok(first.includes(CONCLUSION), 'the role intermediate conclusion must reach the model request')
      assert.ok(first.includes(RATIONALE), 'the coordinator rationale must reach the model request')
      const contextual = requests.map(requestText).join('\n')
      assert.ok(contextual.includes('"lastResults"'), 'structured JSON context state must be admitted to the model history')
      assert.ok(contextual.includes('"trace"'), 'structured JSON audit trace must be admitted to the model history')

      const last = events.filter((event) => event.type === 'assistant/message').at(-1)
      assert.ok(last, 'the turn must persist a real assistant/message event')
      assert.ok(eventText(last).includes('手术切除'), 'the assistant reply body must be persisted in the real event')

      const snapshot = service.snapshot()
      assert.equal(snapshot.lastResults[0].sourceId, PROVENANCE.sourceId, 'persisted state must match the retrieved snippet')
      assert.equal(snapshot.roles.find((entry) => entry.role === 'treatment')?.conclusion, CONCLUSION)
      assert.equal(snapshot.trace.at(-1)?.conflictType, 'risk')
      assert.equal(snapshot.trace.at(-1)?.rationale, RATIONALE)
    },
  })

  assert.ok(result.requests.length >= 1, 'integration result must retain the real model requests')
  assert.ok(requestText(result.requests[0]).includes(PROVENANCE.sourceId), 'integration result must retain the injected provenance')
  assert.ok(result.events.some((event) => event.type === 'turn/start'), 'a real turn must start')
  assert.ok(result.events.some((event) => event.type === 'turn/end'), 'a real turn must settle')
}