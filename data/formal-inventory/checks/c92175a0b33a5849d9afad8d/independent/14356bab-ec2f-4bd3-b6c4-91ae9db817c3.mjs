// LOCKED: false
/**
 * 独立验收：DrugMCTS 分层科学上下文账本（role=contextMemory 的宿主扩展）。
 *
 * 论文依据：A1 retrieval → A2 molecule analysis → A3 molecule selection →
 * A4 interaction analysis → A5 protein selection → A6 end 是顺序依赖的动作空间
 * （§2.3/§2.4），且科学数据 → 混合数据 → 通用数据的转换是确定性文本化流水线
 * （§2.2）。本 Entry 只做“上下文/记忆扩展”：注册带唯一前缀的 systemPrompt
 * 协议 section 与动态 context，把 A1..A6 阶段记录累积成可核验账本，并提供
 * 分子属性报告、口袋段落、文献去重与 token 预算快照。它不实现 MCTS 控制算法。
 *
 * 因此验收只走真实宿主服务与真实 Agent 回合，验证：机制输入变化确实改变
 * 组装后的提示与真实模型可见请求；A1..A6 排序、账本计数、属性覆盖、口袋/
 * 文献格式化、预算裁剪、动态重读、检索内容进入真实请求，以及清空后的跨任务
 * 隔离。纯函数细节由安装自测负责；这里不导入旧源码，不构造假 ctx。
 */

const SERVICE = 'drugmcts-layered-context:ledger'
const SECTION = 'drugmcts-layered-context:protocol'

const STAGES = [
  'A1_retrieval',
  'A2_molecule_analysis',
  'A3_molecule_selection',
  'A4_interaction_analysis',
  'A5_protein_selection',
  'A6_end',
]

const STAGE_LABELS = {
  A1_retrieval: '## A1 Retrieval',
  A2_molecule_analysis: '## A2 Molecule Analysis',
  A3_molecule_selection: '## A3 Molecule Selection',
  A4_interaction_analysis: '## A4 Interaction Analysis',
  A5_protein_selection: '## A5 Protein Selection',
  A6_end: '## A6 End',
}

const RETRIEVAL_TEXT = 'A1 candidate molecules: CCO, CCC'
const SELECTION_TEXT = 'A3 reference molecules: CCO, CCC'
const PROTEIN_TEXT = 'A5 selected target protein: CXCR3'
const END_TEXT = 'A6 rollout terminated at the end node'
const EMPTY_NOTICE = 'is empty'

const MOLECULE_INPUT = {
  smiles: 'CCO',
  properties: {
    chiralCenters: 0,
    murckoScaffold: '',
    functionalGroups: ['hydroxyl', 'alkyl'],
    molecularWeight: 46.06844,
    logP: -0.31,
  },
}

const POCKET_INPUT = {
  proteinId: 'CXCR3',
  pdbId: '8K2W',
  volume: 512.345,
  contacts: [
    {residue: 'TYR-60', interactionType: 'hydrogen bond', distance: 2.876},
    {residue: 'PHE-112', interactionType: 'hydrophobic'},
  ],
}

const LITERATURE_INPUT = [
  {pmid: '123', title: 'A', abstract: 'first'},
  {pmid: '123', title: 'duplicate title', abstract: 'second'},
  {title: 'No PMID', abstract: 'third'},
]

/** 只读取消息 content 的文本块，不递归收集元数据字符串。 */
function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** 单个真实模型请求的模型可见正文（messages[].content 的文本块）。 */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map((message) => textOfContent(message && message.content)).join('\n')
}

function occurrenceCount(haystack, needle) {
  if (typeof haystack !== 'string' || needle === '') return 0
  return haystack.split(needle).length - 1
}

function contextOf(assembled, name) {
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : []
  return contexts.find((candidate) => candidate && candidate.name === name)
}

/** 逐项核对 A1..A6 的实际位置，要求严格递增且全部出现（不是只查首尾）。 */
function assertStageOrder(assert, text, label) {
  let previous = -1
  for (const stage of STAGES) {
    const stageLabel = STAGE_LABELS[stage]
    const index = text.indexOf(stageLabel)
    assert.ok(index >= 0, label + ': assembled text must contain ' + stageLabel)
    assert.ok(index > previous, label + ': ' + stageLabel + ' must follow the previous stage in A1..A6 order')
    previous = index
  }
}

export async function runtimeCheck(ctx, assert, {entryId, role} = {}) {
  assert.equal(role, 'contextMemory', 'Entry role must be contextMemory')
  assert.ok(entryId, 'host must pass the current entry id')
  assert.ok(ctx && typeof ctx.systemPrompt === 'object' && typeof ctx.systemPrompt.assemble === 'function', 'runtimeCheck needs the real DSH systemPrompt service')
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'runtimeCheck needs the real DSH reflection service')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, 'installed plugin must provide the prefixed ledger service ' + SERVICE)
  for (const method of ['append', 'appendMoleculeReport', 'appendPocketParagraph', 'appendLiterature', 'snapshot', 'summary', 'entries', 'clear']) {
    assert.equal(typeof service[method], 'function', 'ledger service must expose ' + method)
  }
  assert.equal(service.stages.join(','), STAGES.join(','), 'action stages must follow the A1..A6 DrugMCTS order')

  service.clear()
  const empty = await ctx.systemPrompt.assemble({})
  const sections = empty.sections.filter((candidate) => candidate && candidate.name === SECTION)
  assert.equal(sections.length, 1, 'the uniquely prefixed protocol section must be registered exactly once')
  const section = sections[0]
  assert.match(section.text, /Scientific data/, 'section must state the scientific-data tier')
  assert.match(section.text, /Hybrid scientific-general data/, 'section must state the hybrid scientific-general tier')
  assert.match(section.text, /General data/, 'section must state the general-data tier')
  assert.match(section.text, /Never invent property values/, 'section must forbid fabricating scientific values')

  const contexts = empty.contexts.filter((candidate) => candidate && candidate.name === SERVICE)
  assert.equal(contexts.length, 1, 'the dynamic ledger context must be registered exactly once under its unique name')
  assert.match(contexts[0].text, /empty/, 'cleared ledger must assemble to the empty notice, not stale text')

  // 刻意乱序写入全部六个动作阶段：组装必须按 A1..A6 排，而不是按追加顺序。
  const report = service.appendMoleculeReport('A2_molecule_analysis', MOLECULE_INPUT)
  assert.equal(report.stage, 'A2_molecule_analysis', 'appendMoleculeReport must record the requested stage')
  assert.equal(report.meta && report.meta.kind, 'molecule-report', 'molecule report record must be tagged with its transform kind')
  const pocket = service.appendPocketParagraph('A4_interaction_analysis', POCKET_INPUT)
  assert.equal(pocket.meta && pocket.meta.kind, 'pocket', 'pocket record must be tagged with its transform kind')
  const literature = service.appendLiterature('A4_interaction_analysis', LITERATURE_INPUT)
  assert.equal(literature.meta && literature.meta.count, 2, 'literature dedup must collapse the duplicate PMID before recording')
  service.append('A6_end', END_TEXT, {kind: 'end'})
  service.append('A5_protein_selection', PROTEIN_TEXT, {kind: 'protein'})
  service.append('A1_retrieval', RETRIEVAL_TEXT, {kind: 'retrieval'})
  service.append('A3_molecule_selection', SELECTION_TEXT, {kind: 'selection'})

  const assembled = await ctx.systemPrompt.assemble({})
  const context = contextOf(assembled, SERVICE)
  assert.ok(context, 'ledger context must remain registered after appends')
  const text = context.text
  assert.match(text, /Layered context ledger: 7 record\(s\)/, 'context must report the real record count')
  assert.match(text, /stages present: A1_retrieval, A2_molecule_analysis, A3_molecule_selection, A4_interaction_analysis, A5_protein_selection, A6_end/, 'context must report every present stage')
  assert.match(text, /missing stages: none/, 'a complete ledger must report no gap')
  assertStageOrder(assert, text, 'runtime')

  assert.match(text, /Molecule: CCO/, 'molecule report must reach the assembled prompt')
  assert.match(text, /Murcko scaffold: unknown/, 'a supplied-but-empty property must render unknown, not a fabricated value')
  assert.match(text, /functional groups: hydroxyl, alkyl/, 'list property must be rendered deterministically')
  assert.match(text, /Coverage: 4\/10 properties resolved, 6 unknown\./, 'coverage must count the supplied properties exactly')
  assert.match(text, /logP: -0\.31/, 'numeric property must be rendered deterministically')
  assert.match(text, /Binding pocket of CXCR3 \(PDB 8K2W\)\./, 'pocket record must be rendered as a descriptive paragraph')
  assert.match(text, /TYR-60 via hydrogen bond at 2\.88 A/, 'pocket contact must keep the supplied distance')
  assert.match(text, /PHE-112 via hydrophobic/, 'contact without a distance must still be described')
  assert.match(text, /Pocket volume: 512\.35 A\^3/, 'pocket volume must be rendered')
  assert.match(text, /PMID 123 - A: first/, 'literature snippet must be rendered')
  assert.match(text, /PMID unknown - No PMID: third/, 'literature without a PMID must still be rendered')
  assert.equal(occurrenceCount(text, 'PMID 123'), 1, 'duplicate PMID must appear once inside one assembled context')
  assert.equal(occurrenceCount(text, RETRIEVAL_TEXT), 1, 'one appended record must appear once per assembled context')
  assert.equal(occurrenceCount(text, PROTEIN_TEXT), 1, 'A5 record must appear once')

  const entries = service.entries()
  assert.equal(entries.length, 7, 'ledger must hold one record per accepted append')
  assert.deepEqual(entries.map((entry) => entry.stage), ['A2_molecule_analysis', 'A4_interaction_analysis', 'A4_interaction_analysis', 'A6_end', 'A5_protein_selection', 'A1_retrieval', 'A3_molecule_selection'], 'ledger must preserve append order independently of the assembled order')
  assert.deepEqual(entries.map((entry) => entry.seq), [0, 1, 2, 3, 4, 5, 6], 'ledger sequence numbers must be contiguous')

  const summary = service.summary()
  assert.equal(summary.total, 7, 'summary total must count every appended record')
  assert.equal(summary.counts.A1_retrieval, 1, 'summary A1 count')
  assert.equal(summary.counts.A2_molecule_analysis, 1, 'summary A2 count')
  assert.equal(summary.counts.A4_interaction_analysis, 2, 'summary A4 count must include pocket and literature records')
  assert.equal(summary.counts.A6_end, 1, 'summary must count the end action')
  assert.deepEqual(summary.missingStages, [], 'summary must report no missing stage once A1..A6 are recorded')

  const plainSnapshot = service.snapshot()
  assert.equal(plainSnapshot.truncated, false, 'default snapshot must not truncate')
  assert.ok(text.includes(plainSnapshot.text), 'default snapshot body must match the assembled stage text')
  const clipped = service.snapshot({tokenBudget: 80})
  assert.equal(clipped.truncated, true, 'a small budget must mark the snapshot truncated')
  assert.ok(clipped.text.length <= 80, 'truncated snapshot must respect the supplied budget, got ' + clipped.text.length)
  assert.match(clipped.text, /\[truncated\]$/, 'truncated snapshot must end with the truncation marker')
  assert.ok(text.includes(clipped.text.replace(/\n\[truncated\]$/, '')), 'truncated snapshot must be a prefix of the assembled stage text')

  let rejected = false
  try {
    service.append('A9_unknown', 'x')
  } catch {
    rejected = true
  }
  assert.equal(rejected, true, 'unknown stage must be rejected by the real service')
  assert.throws(() => service.append('A1_retrieval', '   '), /non-empty/, 'blank entry text must be rejected')
  assert.throws(() => service.appendMoleculeReport('A2_molecule_analysis', {smiles: 'C C', properties: {}}), /alphabet/, 'invalid SMILES must be rejected before formatting')
  assert.throws(() => service.appendPocketParagraph('A4_interaction_analysis', {proteinId: 'X', contacts: [{interactionType: 'hb'}]}), /residue/, 'a contact without a residue must be rejected')
  assert.throws(() => service.appendLiterature('A4_interaction_analysis', []), /no literature/, 'empty literature input must be rejected')
  assert.throws(() => service.snapshot({tokenBudget: -1}), /non-negative/, 'negative token budget must be rejected')
  assert.equal(service.summary().total, 7, 'rejected inputs must not mutate the ledger')

  service.clear()
  const afterClear = await ctx.systemPrompt.assemble({})
  const cleared = contextOf(afterClear, SERVICE)
  assert.ok(cleared, 'ledger context must stay registered after clear')
  assert.match(cleared.text, /empty/, 'dynamic context must re-read the ledger on each assemble, not cache the previous text')
  assert.ok(!cleared.text.includes(RETRIEVAL_TEXT), 'cleared records must disappear from the assembled prompt')
  assert.ok(!cleared.text.includes(STAGE_LABELS.A6_end), 'cleared stages must disappear from the assembled prompt')
  assert.equal(service.summary().total, 0, 'clear must reset the real ledger state')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask} = {}) {
  assert.equal(role, 'contextMemory', 'Entry role must be contextMemory')
  assert.ok(entryId, 'host must pass the current entry id')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assert.ok(ctx && typeof ctx.systemPrompt === 'object', 'integrationCheck needs the real DSH context')
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'integrationCheck needs the real DSH reflection service')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, 'installed plugin must expose ' + SERVICE + ' in the integration Profile')
  service.clear()
  const beforeAnyTurn = await ctx.systemPrompt.assemble({})
  const emptyContext = contextOf(beforeAnyTurn, SERVICE)
  assert.ok(emptyContext, 'dynamic ledger context must be registered before the Agent turn')
  assert.match(emptyContext.text, /empty/, 'ledger must start empty for the integration task')

  // 第 1 回合：A2 先入账、A1 后入账，真实请求中仍必须是 A1 在前。
  const stage1 = await runTask({
    prompt: '读取分层科学上下文协议，报告账本中已记录的阶段。',
    responses: ['已读取当前账本，其记录为分子分析与检索阶段。'],
    before: () => {
      service.appendMoleculeReport('A2_molecule_analysis', MOLECULE_INPUT)
      service.append('A1_retrieval', RETRIEVAL_TEXT, {kind: 'retrieval'})
    },
    after: (agent, {requests, events}) => {
      assert.equal(requests.length, 1, 'the first task must make exactly one deterministic model request')
      const request = requestText(requests[0])
      assert.match(request, /Layered scientific context protocol/, 'the registered protocol section must reach the model-visible prompt')
      assert.match(request, /## A1 Retrieval/, 'the A1 retrieval record must reach the model-visible prompt')
      assert.match(request, /## A2 Molecule Analysis/, 'the A2 analysis record must reach the model-visible prompt')
      assert.ok(request.indexOf(STAGE_LABELS.A1_retrieval) < request.indexOf(STAGE_LABELS.A2_molecule_analysis), 'recorded stages must be ordered A1 before A2 in the real request')
      assert.match(request, /Layered context ledger: 2 record\(s\)/, 'the real request must report the actual record count')
      assert.match(request, /Murcko scaffold: unknown/, 'the model must see unknown for an unsupplied property')
      assert.match(request, /Coverage: 4\/10 properties resolved, 6 unknown\./, 'the model must see the exact property coverage')
      assert.equal(occurrenceCount(request, RETRIEVAL_TEXT), 1, 'the appended A1 record must appear exactly once in one request body')
      const assistant = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(assistant, 'the task must persist an assistant message')
      assert.equal(textOfContent(assistant.data.message.content), '已读取当前账本，其记录为分子分析与检索阶段。', 'persisted assistant text must be the deterministic response')
    },
  })
  assert.ok(stage1 && Array.isArray(stage1.requests) && stage1.requests.length === 1, 'runTask must return the real model requests')

  const summaryAfterFirst = service.summary()
  assert.equal(summaryAfterFirst.total, 2, 'the real ledger must hold both records written in the first task')
  assert.equal(summaryAfterFirst.counts.A1_retrieval, 1, 'A1 must be recorded once')
  assert.equal(summaryAfterFirst.counts.A2_molecule_analysis, 1, 'A2 must be recorded once')
  assert.deepEqual(summaryAfterFirst.missingStages, ['A3_molecule_selection', 'A4_interaction_analysis', 'A5_protein_selection', 'A6_end'], 'the gap report must list exactly the stages missing after the first task')

  // 第 2 回合：故意逆序追加 A6/A5/A3 与 A4 两条记录；真实请求里必须按 A1..A6 排。
  const stage2 = await runTask({
    prompt: '继续按分层上下文协议汇总相互作用分析与蛋白选择证据。',
    responses: ['已汇总相互作用分析证据：CXCR3 口袋接触与文献摘要均已入账。'],
    before: () => {
      service.appendPocketParagraph('A4_interaction_analysis', POCKET_INPUT)
      service.appendLiterature('A4_interaction_analysis', LITERATURE_INPUT)
      service.append('A6_end', END_TEXT, {kind: 'end'})
      service.append('A5_protein_selection', PROTEIN_TEXT, {kind: 'protein'})
      service.append('A3_molecule_selection', SELECTION_TEXT, {kind: 'selection'})
    },
    after: (agent, {requests, events}) => {
      assert.equal(requests.length, 1, 'the second task must make exactly one deterministic model request')
      const request = requestText(requests[0])
      assert.match(request, /Binding pocket of CXCR3 \(PDB 8K2W\)\./, 'the newly appended pocket paragraph must appear in the next real turn')
      assert.match(request, /TYR-60 via hydrogen bond at 2\.88 A/, 'the pocket contact detail must reach the model')
      assert.match(request, /Pocket volume: 512\.35 A\^3/, 'the pocket volume must reach the model')
      assert.match(request, /PMID 123 - A: first/, 'the literature snippet must reach the model')
      assert.equal(occurrenceCount(request, 'PMID 123'), 1, 'deduplicated literature must appear once in one request body')
      assert.ok(request.includes(RETRIEVAL_TEXT), 'earlier stage records must persist into the later turn')
      assert.equal(occurrenceCount(request, RETRIEVAL_TEXT), 1, 'the accumulated A1 record must still appear exactly once in one request body')
      assert.ok(request.includes(SELECTION_TEXT), 'the A3 selection record must reach the model')
      assert.ok(request.includes(PROTEIN_TEXT), 'the A5 protein-selection record must reach the model')
      assert.ok(request.includes(END_TEXT), 'the A6 end record must reach the model')
      assertStageOrder(assert, request, 'integration')
      assert.match(request, /Layered context ledger: 7 record\(s\)/, 'the second request must report the accumulated record count')
      assert.match(request, /missing stages: none/, 'the second request must report that no stage is missing')
      const assistant = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(assistant, 'the second task must persist an assistant message')
      assert.equal(textOfContent(assistant.data.message.content), '已汇总相互作用分析证据：CXCR3 口袋接触与文献摘要均已入账。', 'the second deterministic response must be persisted')
    },
  })
  assert.ok(stage2 && Array.isArray(stage2.requests) && stage2.requests.length === 1, 'runTask must return the second real request')

  const summaryAfterSecond = service.summary()
  assert.equal(summaryAfterSecond.total, 7, 'the ledger must accumulate across real turns: 2 + 5 records')
  assert.equal(summaryAfterSecond.counts.A4_interaction_analysis, 2, 'A4 must hold the pocket and the deduplicated literature record')
  assert.equal(summaryAfterSecond.counts.A6_end, 1, 'A6 must be recorded once')
  assert.deepEqual(summaryAfterSecond.missingStages, [], 'no stage may be reported missing after the second task')

  // 第 3 回合：清空后，下一个真实请求必须即时反映空账本，旧记录不得跨任务泄漏。
  const stage3 = await runTask({
    prompt: '清空后确认当前分层上下文账本状态。',
    responses: ['账本已清空，当前没有阶段记录。'],
    before: () => {
      service.clear()
      assert.equal(service.summary().total, 0, 'clear must reset the real ledger before the third turn')
    },
    after: (agent, {requests, events}) => {
      assert.equal(requests.length, 1, 'the third task must make exactly one deterministic model request')
      const request = requestText(requests[0])
      assert.ok(request.includes(EMPTY_NOTICE), 'the cleared ledger notice must reach the model-visible request')
      assert.ok(!request.includes(RETRIEVAL_TEXT), 'cleared A1 text must not leak into the next task request')
      assert.ok(!request.includes(SELECTION_TEXT), 'cleared A3 text must not leak into the next task request')
      assert.ok(!request.includes(STAGE_LABELS.A2_molecule_analysis), 'cleared stage headings must not leak into the next task request')
      assert.ok(!request.includes(STAGE_LABELS.A6_end), 'the cleared end stage must not leak into the next task request')
      const assistant = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(assistant, 'the third task must persist an assistant message')
      assert.equal(textOfContent(assistant.data.message.content), '账本已清空，当前没有阶段记录。', 'the third deterministic response must be persisted')
    },
  })
  assert.ok(stage3 && Array.isArray(stage3.requests) && stage3.requests.length === 1, 'runTask must return the third real request')

  assert.equal(service.summary().total, 0, 'the ledger must stay empty after the isolation task')
  const afterClear = await ctx.systemPrompt.assemble({})
  const cleared = contextOf(afterClear, SERVICE)
  assert.ok(cleared, 'dynamic context must stay registered after clear')
  assert.match(cleared.text, /empty/, 'clearing the ledger must immediately change the assembled context')
  assert.ok(!cleared.text.includes(RETRIEVAL_TEXT), 'cleared records must not remain in the assembled prompt')
}