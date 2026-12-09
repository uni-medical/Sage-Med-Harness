// Independent acceptance check for dsh-plugin:user/added/a4d3ff6a07c20da3e83f9cbf
// Role: contextMemory — versioned experience/artifact ledger mounted as a dynamic
// system-prompt context and exposed as a host service.
//
// Every value below is derived from the paper/plugin contract at run time by an
// independently written canonical-JSON + SHA-256 implementation; no plugin
// helper is imported and no historical run copy is consulted.

import { createHash } from 'node:crypto'

const SERVICE = 'medrsi-experience-ledger-ledger'
const DELTA = 0.005 // paper: balanced-accuracy delta (0.5 percentage points)
const K = 3 // paper: K=3 trial cohorts before a registration decision

// ---------------------------------------------------------------------------
// Independent canonicalisation / hashing (mirrors the documented semantics:
// object keys sorted, undefined object members dropped, array undefined -> null,
// non-finite numbers rejected, strings/booleans/numbers JSON-encoded).
// ---------------------------------------------------------------------------
function canonical(value) {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number')
    return JSON.stringify(value)
  }
  if (type === 'string' || type === 'boolean') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item === undefined ? null : item)).join(',')}]`
  if (type === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  throw new TypeError(`unsupported canonical value: ${type}`)
}
function sha256(value) {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}

// ---------------------------------------------------------------------------
// Small local helpers
// ---------------------------------------------------------------------------
function countMark(text, label, value) {
  let n = 0
  let from = 0
  const needle = `${label} ${value}`
  for (;;) {
    const at = text.indexOf(needle, from)
    if (at < 0) return n
    const after = text.charAt(at + needle.length)
    if (!/[0-9]/.test(after)) n += 1
    from = at + needle.length
  }
}

function requireCount(assert, text, label, value, where) {
  const actual = countMark(text, label, value)
  assert.equal(actual, 1, `${where}: 台账正文应恰有一次 "${label} ${value}"，实际 ${actual} 次`)
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && part.type === 'text' && typeof part.text === 'string') return part.text
      return ''
    })
    .join('\n')
}

function singleRequestText(request) {
  return Array.isArray(request.messages) ? request.messages.map((m) => contentText(m.content)).join('\n') : ''
}

function requestText(requests) {
  return requests.map(singleRequestText).join('\n')
}

function eventText(events, type) {
  return events
    .filter((event) => event && (event.type === type || event.kind === type))
    .map((event) => {
      const data = event.data || {}
      // user/message: data 就是 UserMessage（正文在 data.content）
      // assistant/message: 正文在 data.message.content
      const direct = contentText(data.content)
      const nested = contentText(data.message && data.message.content)
      return [direct, nested].filter(Boolean).join('\n')
    })
    .filter(Boolean)
    .join('\n')
}

function assembleContexts(assembly) {
  return Array.isArray(assembly && assembly.contexts) ? assembly.contexts : []
}

function ledgerContext(assembly, assert, where) {
  const matches = assembleContexts(assembly).filter((entry) => entry && entry.name === SERVICE)
  assert.equal(matches.length, 1, `${where}: 组装结果应恰有一个名为 ${SERVICE} 的上下文段，实际 ${matches.length} 个`)
  assert.equal(typeof matches[0].text, 'string', `${where}: 台账上下文 text 应为字符串`)
  assert.ok(matches[0].text.length > 0, `${where}: 台账上下文不得为空`)
  return matches[0]
}

const near = (a, b, eps = 1e-12) => Math.abs(a - b) <= eps

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const FULL_RECORD = {
  caseId: 'accept-case-1',
  toolCalls: [
    { tool: 'optic-disc-seg', version: '1.0.0', args: { eye: 'OD' } },
    { tool: 'vcdr-measure', version: '1.0.0' },
  ],
  measurements: [
    { name: 'vCDR', value: 0.62, unit: 'ratio' },
    { name: 'discDiameterPx', value: 1720, unit: 'px' },
  ],
  evidenceSummaries: ['cup boundary uncertain', 42, 'disc margin blurred superiorly'],
  prediction: 'suspect',
}
const FULL_RECORD_NORMALIZED = {
  caseId: 'accept-case-1',
  toolCalls: [
    { tool: 'optic-disc-seg', version: '1.0.0', args: { eye: 'OD' } },
    { tool: 'vcdr-measure', version: '1.0.0', args: null },
  ],
  measurements: [
    { name: 'vCDR', value: 0.62, unit: 'ratio' },
    { name: 'discDiameterPx', value: 1720, unit: 'px' },
  ],
  evidenceSummaries: ['cup boundary uncertain', 'disc margin blurred superiorly'],
  prediction: 'suspect',
}
const MINIMAL_RECORD = { caseId: 'accept-case-2' }
const MINIMAL_RECORD_NORMALIZED = {
  caseId: 'accept-case-2',
  toolCalls: [],
  measurements: [],
  evidenceSummaries: [],
  prediction: null,
}

function artifactBody(candidateId, round) {
  return {
    candidateId,
    code: 'export function vcdr(cupDiameter, discDiameter) { if (!(discDiameter > 0)) throw new Error("bad disc"); return cupDiameter / discDiameter }',
    weightsRef: 'weights/seg-v1.safetensors',
    inputSchema: { type: 'object', required: ['cupDiameter', 'discDiameter'] },
    outputSchema: { type: 'object', required: ['vcdr'] },
    callingDescription: `Compute vertical cup-to-disc ratio from cup and disc diameters (${candidateId}).`,
    dependencies: [{ name: 'optic-disc-seg', version: '1.0.0' }],
    developmentRecord: { round, motivatingCases: ['accept-case-1'], route: 'tool-composition' },
  }
}

const TRIAL = (ledger, hash, deltaP, deltaC) => ledger.recordTrial(hash, { deltaP, deltaC })

// ---------------------------------------------------------------------------
// Phase 1: runtime behaviour inside a real host profile
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(entryId && typeof entryId === 'string', '缺少 entryId')
  assert.equal(role, 'contextMemory', 'Entry 声明的角色应为 contextMemory')

  // 1) 服务注册与按宿主根上下文幂等挂载 -------------------------------------
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '宿主应提供 systemPrompt.assemble')
  assert.equal(typeof ctx.reflect.get, 'function', '宿主应提供 ctx.reflect.get')
  const ledger = ctx.reflect.get(SERVICE)
  assert.ok(ledger, `宿主中应已注册服务 ${SERVICE}`)
  assert.equal(ctx.reflect.get(SERVICE), ledger, '同一宿主根上下文重复读取应得到同一台账实例（幂等挂载）')
  for (const method of ['addRound', 'addArtifact', 'recordTrial', 'decide', 'snapshot', 'renderText']) {
    assert.equal(typeof ledger[method], 'function', `台账服务应暴露 ${method}()`)
  }

  const base = ledger.snapshot()
  assert.ok(Array.isArray(base.rounds), 'snapshot.rounds 应为数组')
  assert.ok(Array.isArray(base.registry), 'snapshot.registry 应为数组')
  assert.ok(Number.isInteger(base.artifacts) && base.artifacts >= 0, 'snapshot.artifacts 应为非负整数')
  assert.ok(Number.isInteger(base.archived) && base.archived >= 0, 'snapshot.archived 应为非负整数')

  const assembly0 = await ctx.systemPrompt.assemble({})
  const entry0 = ledgerContext(assembly0, assert, '初始组装')
  requireCount(assert, entry0.text, 'rounds recorded:', base.rounds.length, '初始台账')
  requireCount(assert, entry0.text, 'frozen artifacts:', base.artifacts, '初始台账')
  requireCount(assert, entry0.text, 'stable registry entries:', base.registry.length, '初始台账')
  requireCount(assert, entry0.text, 'archived rejected candidates:', base.archived, '初始台账')

  const assembly0b = await ctx.systemPrompt.assemble({})
  const entry0b = ledgerContext(assembly0b, assert, '重复组装')
  assert.equal(entry0b.text, entry0.text, '无状态变化时重复组装应给出同一台账正文（不多挂一段）')
  assert.equal(assembleContexts(assembly0b).filter((e) => e && e.name === SERVICE).length, 1, '重复组装不得产生第二段台账上下文')

  // 2) 执行记录规范化：独立规范化 + 独立 SHA-256 -----------------------------
  const beforeRoundCount = ledger.snapshot().rounds.length
  assert.throws(
    () =>
      ledger.addRound({
        round: beforeRoundCount,
        records: [{ caseId: 'bad-case', measurements: [{ name: 'x', value: Number.POSITIVE_INFINITY }] }],
      }),
    /finite|number/i,
    '含非有限测量值的记录必须被拒绝',
  )
  assert.equal(ledger.snapshot().rounds.length, beforeRoundCount, '非法记录不得写入台账')

  const roundEntry = ledger.addRound({ round: beforeRoundCount, records: [FULL_RECORD, MINIMAL_RECORD] })
  assert.equal(roundEntry.records.length, 2, '一轮应写入两条执行记录')
  const full = roundEntry.records[0]
  assert.equal(full.caseId, FULL_RECORD_NORMALIZED.caseId)
  assert.equal(full.toolCalls.length, 2)
  assert.equal(full.toolCalls[0].args.eye, 'OD')
  assert.equal(full.toolCalls[1].args, null, '缺省 args 应规范化为 null')
  assert.equal(full.measurements[0].value, 0.62)
  assert.equal(full.measurements[0].unit, 'ratio')
  assert.equal(full.evidenceSummaries.length, 2, '非字符串证据摘要应被丢弃')
  assert.deepEqual(full.evidenceSummaries, FULL_RECORD_NORMALIZED.evidenceSummaries)
  assert.equal(full.prediction, 'suspect')
  assert.equal(full.recordHash, sha256(FULL_RECORD_NORMALIZED), '完整记录哈希应与独立规范化 SHA-256 一致')

  const minimal = roundEntry.records[1]
  assert.deepEqual(minimal.toolCalls, [], '缺省 toolCalls 应为空数组')
  assert.deepEqual(minimal.measurements, [], '缺省 measurements 应为空数组')
  assert.deepEqual(minimal.evidenceSummaries, [], '缺省 evidenceSummaries 应为空数组')
  assert.equal(minimal.prediction, null, '缺省 prediction 应为 null')
  assert.equal(minimal.recordHash, sha256(MINIMAL_RECORD_NORMALIZED), '最小记录哈希应与独立规范化 SHA-256 一致')
  assert.equal(ledger.snapshot().rounds.length, beforeRoundCount + 1, '合法记录应写入恰好一轮')

  // 3) 工件冻结：完整包字段、版本哈希、不可变、内容敏感 ---------------------
  const beforeArtifacts = ledger.snapshot().artifacts
  const body = artifactBody('cand-vcdr-1', beforeRoundCount)

  assert.throws(() => ledger.addArtifact({ ...body, code: undefined }), /code/i, '缺少 code 的工件必须被拒绝')
  assert.equal(ledger.snapshot().artifacts, beforeArtifacts, '非法工件不得写入台账')

  const artifact = ledger.addArtifact(body)
  assert.equal(artifact.candidateId, 'cand-vcdr-1')
  assert.equal(artifact.versionHash, sha256(body), '工件版本哈希应为完整冻结包的独立规范化 SHA-256')
  assert.equal(artifact.weightsRef, body.weightsRef)
  assert.equal(artifact.callingDescription, body.callingDescription)
  assert.equal(artifact.inputSchema.type, 'object')
  assert.equal(artifact.outputSchema.required[0], 'vcdr')
  assert.equal(artifact.dependencies[0].version, '1.0.0')
  assert.equal(artifact.developmentRecord.route, 'tool-composition')
  assert.ok(Object.isFrozen(artifact), '冻结工件必须不可变')

  const reordered = {
    developmentRecord: body.developmentRecord,
    dependencies: body.dependencies,
    outputSchema: body.outputSchema,
    inputSchema: body.inputSchema,
    callingDescription: body.callingDescription,
    code: body.code,
    weightsRef: body.weightsRef,
    candidateId: body.candidateId,
  }
  assert.equal(sha256(reordered), artifact.versionHash, '版本哈希必须与键顺序无关')

  const variant = ledger.addArtifact(artifactBody('cand-vcdr-1b', beforeRoundCount))
  assert.notEqual(variant.versionHash, artifact.versionHash, '内容不同必须产生不同版本哈希')
  assert.throws(() => ledger.addArtifact({ ...body }), /already frozen/, '同一内容重复冻结必须被拒绝')
  assert.equal(ledger.snapshot().artifacts, beforeArtifacts + 2, '两次合法冻结应写入恰好两个工件')

  // 4) 动态 systemPrompt：服务状态改变后组装文本同步改变 --------------------
  const entry1 = ledgerContext(await ctx.systemPrompt.assemble({}), assert, '记录与冻结后组装')
  requireCount(assert, entry1.text, 'rounds recorded:', beforeRoundCount + 1, '动态台账（记录后）')
  requireCount(assert, entry1.text, 'frozen artifacts:', beforeArtifacts + 2, '动态台账（冻结后）')
  requireCount(assert, entry1.text, 'stable registry entries:', base.registry.length, '动态台账（未注册）')
  requireCount(assert, entry1.text, 'archived rejected candidates:', base.archived, '动态台账（未归档）')
  assert.notEqual(entry1.text, entry0.text, '写入记录/工件后台账正文必须变化')
  assert.equal(entry1.text, ledger.renderText(), '模型可见的台账正文应等于服务 renderText() 的当前输出')
  if (beforeRoundCount < K) {
    assert.ok(entry1.text.includes(`round ${beforeRoundCount}: 2 execution records`), '台账正文应列出最近一轮的执行记录条数')
  }

  // 5) 注册判定：K=3、mean ΔP > δ、mean ΔC <= 0 ----------------------------
  const lastRegistered = () => (ledger.snapshot().registry.length ? ledger.snapshot().registry[ledger.snapshot().registry.length - 1].versionHash : null)
  const predecessorForFirst = lastRegistered()

  // 5a) 未满 K 个队列：pending，不注册也不归档
  const pendingEarly = TRIAL(ledger, artifact.versionHash, 0.02, 0)
  assert.equal(pendingEarly.trials.length, 1)
  assert.equal(pendingEarly.versionHash, artifact.versionHash, '追加试验不得改变工件版本哈希')
  const pendingDecision = ledger.decide(artifact.versionHash, { delta: DELTA, requiredCohorts: K })
  assert.equal(pendingDecision.decision, 'pending', '不足 K 个试验队列时应 pending')
  assert.equal(pendingDecision.meanDeltaP, null)
  assert.equal(pendingDecision.meanDeltaC, null)
  assert.equal(pendingDecision.cohorts, 1)
  assert.equal(ledger.snapshot().registry.length, base.registry.length, 'pending 不得写入稳定注册表')
  assert.equal(ledger.snapshot().archived, base.archived, 'pending 不得归档')
  const trialReturn = TRIAL(ledger, artifact.versionHash, 0.006, -0.1)
  assert.equal(trialReturn.trials.length, 2)
  assert.equal(ledger.decide(artifact.versionHash, { delta: DELTA, requiredCohorts: K }).decision, 'pending')
  TRIAL(ledger, artifact.versionHash, 0.009, 0)

  // 5b) 论文示例式持续增益：0.02 / 0.006 / 0.009 → mean 0.035/3（> δ），mean ΔC = -0.1/3 <= 0
  const register1 = ledger.decide(artifact.versionHash, { delta: DELTA, requiredCohorts: K })
  assert.equal(register1.decision, 'register', 'K 个队列平均收益高于 δ 且成本不增时应注册')
  assert.equal(register1.cohorts, K)
  assert.ok(near(register1.meanDeltaP, (0.02 + 0.006 + 0.009) / K), `mean ΔP 应为已录入三条试验的算术均值，实际 ${register1.meanDeltaP}`)
  assert.ok(near(register1.meanDeltaC, (0 + -0.1 + 0) / K), `mean ΔC 应为已录入三条试验的算术均值，实际 ${register1.meanDeltaC}`)
  assert.ok(register1.meanDeltaP > DELTA, '示例增益必须严格高于 δ')
  assert.ok(register1.meanDeltaC <= 0, '成本变化不得增加')
  // 旧检查把该用例的期望写成 (0.012+0.006+0.009)/3=0.009，但录入的首条试验是 0.02；
  // 0.009 只能来自未录入的 0.012，属于验收数据与期望自相矛盾。实现按实际录入的 K 条求均值。
  assert.ok(!near(register1.meanDeltaP, 0.009), '均值必须由实际录入的试验计算，而不是由未录入的假设值推出')
  assert.equal(ledger.snapshot().registry.length, base.registry.length + 1, 'register 应写入恰好一个稳定注册表条目')
  const reg1 = ledger.snapshot().registry[ledger.snapshot().registry.length - 1]
  assert.equal(reg1.versionHash, artifact.versionHash)
  assert.equal(reg1.predecessor, predecessorForFirst, '首次注册的前驱应为冻结时刻注册表末条（此处为 base 末条）')

  // 5c) 边界：均值恰好高于 δ 且成本不增 → register；注册表前驱链指向上一注册版本
  const boundary = ledger.addArtifact(artifactBody('cand-vcdr-boundary', beforeRoundCount))
  for (let i = 0; i < K; i += 1) TRIAL(ledger, boundary.versionHash, 0.0055, 0)
  const register2 = ledger.decide(boundary.versionHash, { delta: DELTA, requiredCohorts: K })
  assert.equal(register2.decision, 'register', '均值 0.0055 严格高于 δ=0.005 时应注册')
  assert.ok(register2.meanDeltaP > DELTA)
  assert.ok(near(register2.meanDeltaP, 0.0055), `边界用例均值应为 0.0055，实际 ${register2.meanDeltaP}`)
  assert.equal(register2.meanDeltaC, 0)
  assert.equal(ledger.snapshot().registry.length, base.registry.length + 2, '注册表应累计两个条目')
  const reg2 = ledger.snapshot().registry[ledger.snapshot().registry.length - 1]
  assert.equal(reg2.versionHash, boundary.versionHash)
  assert.equal(reg2.predecessor, artifact.versionHash, '第二次注册的前驱必须指向上一次注册的版本哈希')

  // 5d) 成本增加：收益高于 δ 但 mean ΔC > 0 → discard（成本约束优先）
  const costly = ledger.addArtifact(artifactBody('cand-vcdr-costly', beforeRoundCount))
  const costlyTrials = [
    [0.03, 0.2],
    [0.02, 0.1],
    [0.02, 0.1],
  ]
  for (const [dP, dC] of costlyTrials) TRIAL(ledger, costly.versionHash, dP, dC)
  const costDecision = ledger.decide(costly.versionHash, { delta: DELTA, requiredCohorts: K })
  assert.equal(costDecision.decision, 'discard', '平均成本增加时必须丢弃')
  assert.ok(costDecision.meanDeltaP > DELTA, '该反例的收益本应足以注册，以隔离成本约束')
  assert.ok(costDecision.meanDeltaC > 0, '该反例的平均成本变化应为正')
  assert.ok(near(costDecision.meanDeltaC, (0.2 + 0.1 + 0.1) / K))
  assert.equal(ledger.snapshot().archived, base.archived + 1, 'discard 应归档恰好一个候选')
  assert.equal(ledger.snapshot().registry.length, base.registry.length + 2, 'discard 不得改变稳定注册表')

  // 5e) 增益低于 δ → discard
  const below = ledger.addArtifact(artifactBody('cand-vcdr-below', beforeRoundCount))
  for (const dP of [0.001, 0.002, 0.001]) TRIAL(ledger, below.versionHash, dP, 0)
  const belowDecision = ledger.decide(below.versionHash, { delta: DELTA, requiredCohorts: K })
  assert.equal(belowDecision.decision, 'discard', '平均增益不高于 δ 时必须丢弃')
  assert.ok(belowDecision.meanDeltaP < DELTA)
  assert.ok(near(belowDecision.meanDeltaP, 0.004 / K), `低于 δ 用例均值应为 0.001333...，实际 ${belowDecision.meanDeltaP}`)
  assert.equal(ledger.snapshot().archived, base.archived + 2, '低于 δ 的候选应归档')

  // 5f) 发现期收益衰减（负增益）→ discard
  const fading = ledger.addArtifact(artifactBody('cand-vcdr-fading', beforeRoundCount))
  for (const dP of [-0.023, -0.054, -0.031]) TRIAL(ledger, fading.versionHash, dP, 0)
  const fadingDecision = ledger.decide(fading.versionHash, { delta: DELTA, requiredCohorts: K })
  assert.equal(fadingDecision.decision, 'discard', '收益衰减为负时必须丢弃')
  assert.ok(fadingDecision.meanDeltaP < 0)
  assert.ok(near(fadingDecision.meanDeltaP, (-0.023 - 0.054 - 0.031) / K), `衰减用例均值应为 -0.036，实际 ${fadingDecision.meanDeltaP}`)
  assert.equal(ledger.snapshot().archived, base.archived + 3, '衰减候选应归档')

  // 5g) 只有 K-1 个队列：pending，不归档、不改注册表
  const pendingOnly = ledger.addArtifact(artifactBody('cand-vcdr-pending', beforeRoundCount))
  TRIAL(ledger, pendingOnly.versionHash, 0.05, 0)
  TRIAL(ledger, pendingOnly.versionHash, 0.04, 0)
  const stillPending = ledger.decide(pendingOnly.versionHash, { delta: DELTA, requiredCohorts: K })
  assert.equal(stillPending.decision, 'pending', 'K-1 个队列仍应 pending')
  assert.equal(stillPending.meanDeltaP, null)
  assert.equal(ledger.snapshot().archived, base.archived + 3, 'pending 不得归档')
  assert.equal(ledger.snapshot().registry.length, base.registry.length + 2, 'pending 不得改变注册表')

  // 5h) 未知版本的操作必须被拒绝
  const unknownHash = 'f'.repeat(64)
  assert.throws(() => ledger.recordTrial(unknownHash, { deltaP: 0.01, deltaC: 0 }), /unknown artifact/i)
  assert.throws(() => ledger.decide(unknownHash, { delta: DELTA, requiredCohorts: K }), /unknown artifact/i)
  assert.throws(() => ledger.recordTrial(artifact.versionHash, { deltaP: Number.NaN, deltaC: 0 }), /finite|number/i, '非法试验数值必须被拒绝')

  // 6) 最终台账正文：注册/归档计数、版本哈希前缀与前驱链 -------------------
  const entry2 = ledgerContext(await ctx.systemPrompt.assemble({}), assert, '判定后组装')
  const finalSnapshot = ledger.snapshot()
  assert.equal(finalSnapshot.rounds.length, base.rounds.length + 1)
  assert.equal(finalSnapshot.artifacts, base.artifacts + 7, '共应冻结 7 个工件（含被拒候选）')
  assert.equal(finalSnapshot.registry.length, base.registry.length + 2)
  assert.equal(finalSnapshot.archived, base.archived + 3)

  requireCount(assert, entry2.text, 'rounds recorded:', finalSnapshot.rounds.length, '最终台账')
  requireCount(assert, entry2.text, 'frozen artifacts:', finalSnapshot.artifacts, '最终台账')
  requireCount(assert, entry2.text, 'stable registry entries:', finalSnapshot.registry.length, '最终台账')
  requireCount(assert, entry2.text, 'archived rejected candidates:', finalSnapshot.archived, '最终台账')
  assert.notEqual(entry2.text, entry1.text, '注册/归档后模型可见台账正文必须再次变化')
  assert.equal(entry2.text, ledger.renderText(), '最终模型可见台账正文应等于服务当前 renderText()')

  assert.ok(
    entry2.text.includes(`predecessor ${artifact.versionHash.slice(0, 12)}`),
    '稳定注册表文本应显示第二次注册指向前一次注册版本（版本前驱链）',
  )
  for (const rejected of [costly, below, fading, pendingOnly]) {
    assert.ok(!entry2.text.includes(rejected.versionHash.slice(0, 12)), '被拒/待定候选不得出现在稳定注册表文本中')
  }

  // 7) 失败路径不得改变已有状态 ----------------------------------------------
  assert.equal(ledger.snapshot().rounds.length, finalSnapshot.rounds.length)
  assert.throws(
    () => ledger.addRound({ round: -1, records: [] }),
    /non-negative integer/i,
    '负数轮次必须被拒绝',
  )
  assert.equal(ledger.snapshot().rounds.length, finalSnapshot.rounds.length, '拒绝非法轮次后状态不得变化')
  assert.throws(() => ledger.addArtifact({ ...body, dependencies: [{ name: 'optic-disc-seg' }] }), /version/i)
  assert.equal(ledger.snapshot().artifacts, finalSnapshot.artifacts, '拒绝非法依赖后工件数不得变化')

  return {
    service: SERVICE,
    rounds: finalSnapshot.rounds.length,
    artifacts: finalSnapshot.artifacts,
    registry: finalSnapshot.registry.length,
    archived: finalSnapshot.archived,
  }
}

// ---------------------------------------------------------------------------
// Phase 2: integration inside a fresh real profile with a real agent turn
// ---------------------------------------------------------------------------
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(entryId && typeof entryId === 'string', '缺少 entryId')
  assert.equal(role, 'contextMemory', 'Entry 声明的角色应为 contextMemory')
  assert.equal(typeof runTask, 'function', '缺少真实 runTask 驱动入口')
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '宿主应提供 systemPrompt.assemble')

  const ledger = ctx.reflect.get(SERVICE)
  assert.ok(ledger, `宿主中应已注册服务 ${SERVICE}`)

  // ---- 阶段 A：真实服务写入 → 真实 Agent 回合 → 请求正文反映台账 ----------
  const stageABase = ledger.snapshot()
  const stageARecord = {
    caseId: 'integration-case-A',
    toolCalls: [{ tool: 'optic-disc-seg', version: '1.0.0', args: { eye: 'OS' } }],
    measurements: [{ name: 'vCDR', value: 0.58, unit: 'ratio' }],
    evidenceSummaries: ['integration stage A'],
    prediction: 'control',
  }
  const stageAArtifact = artifactBody('cand-integration-A', stageABase.rounds.length)
  let expectedA = null
  let agentSeen = null

  const responseA = 'STAGE-A-ACK: ledger context observed.'
  await runTask({
    prompt: 'STAGE-A: report the ledger snapshot you were given.',
    responses: [responseA],
    before(agent) {
      agentSeen = agent
      assert.ok(agent && typeof agent.followup === 'function' && typeof agent.cancel === 'function', 'before() 应收到真实 Agent 实例')
      assert.equal(ctx.reflect.get(SERVICE), ledger, 'Agent 回合所在根上下文应复用同一台账服务实例')

      const written = ledger.addRound({ round: stageABase.rounds.length, records: [stageARecord] })
      assert.equal(written.records[0].recordHash, sha256(stageARecord), '阶段 A 记录哈希应与独立规范化 SHA-256 一致')
      const frozen = ledger.addArtifact(stageAArtifact)
      assert.ok(Object.isFrozen(frozen))
      for (const [dP, dC] of [
        [0.012, 0],
        [0.006, -0.1],
        [0.009, 0],
      ]) {
        ledger.recordTrial(frozen.versionHash, { deltaP: dP, deltaC: dC })
      }
      const decision = ledger.decide(frozen.versionHash, { delta: DELTA, requiredCohorts: K })
      assert.equal(decision.decision, 'register', '阶段 A 的三条论文示例式队列应触发 register')
      assert.ok(near(decision.meanDeltaP, (0.012 + 0.006 + 0.009) / K), `阶段 A mean ΔP 应为 0.009，实际 ${decision.meanDeltaP}`)
      expectedA = ledger.snapshot()
    },
    after(agent, { requests, events }) {
      assert.equal(agent, agentSeen, 'after() 应收到同一 Agent 实例')
      assert.ok(Array.isArray(requests) && requests.length >= 1, '应至少产生一个真实模型请求')
      assert.ok(Array.isArray(events) && events.length > 0, '应收到会话事件')

      // 运行时上下文按请求投影：每个请求正文只应出现一次台账快照。
      for (const [index, request] of requests.entries()) {
        const text = singleRequestText(request)
        const expectedRegistry = expectedA.registry.length
        requireCount(assert, text, 'rounds recorded:', expectedA.rounds.length, `阶段 A 第 ${index + 1} 个请求正文`)
        requireCount(assert, text, 'frozen artifacts:', expectedA.artifacts, `阶段 A 第 ${index + 1} 个请求正文`)
        requireCount(assert, text, 'stable registry entries:', expectedRegistry, `阶段 A 第 ${index + 1} 个请求正文`)
        requireCount(assert, text, 'archived rejected candidates:', expectedA.archived, `阶段 A 第 ${index + 1} 个请求正文`)

        const registered = expectedA.registry[expectedA.registry.length - 1]
        assert.ok(text.includes(registered.versionHash.slice(0, 12)), '阶段 A 请求正文应包含新注册版本哈希前缀')
        const prev = expectedA.registry.length > 1 ? expectedA.registry[expectedA.registry.length - 2].versionHash : null
        assert.ok(
          text.includes(`predecessor ${prev ? prev.slice(0, 12) : 'none'}`),
          '阶段 A 请求正文应显示注册版本的前驱链',
        )
      }

      const userText = eventText(events, 'user/message')
      assert.ok(userText.includes('STAGE-A'), '会话事件应记录真实用户输入')
      const assistantText = eventText(events, 'assistant/message')
      assert.ok(assistantText.includes(responseA), '会话事件应记录确定性模型响应')
      assert.ok(
        events.some(
          (event) =>
            (event.type === 'turn/end' || event.kind === 'turn/end') &&
            event.data &&
            event.data.reason &&
            event.data.reason.kind === 'completed',
        ),
        '阶段 A 回合应以 completed 结束',
      )
    },
  })

  // ---- 阶段 B：新回合中继续写入并被丢弃 → 请求正文同步更新且不含被拒哈希 ----
  const stageBBase = ledger.snapshot()
  const responseB = 'STAGE-B-ACK: rejection recorded.'
  let expectedB = null

  await runTask({
    prompt: 'STAGE-B: report the ledger snapshot after the rejection.',
    responses: [responseB],
    before() {
      assert.equal(ctx.reflect.get(SERVICE), ledger, '新回合仍应复用同一台账服务实例（宿主根级挂载）')
      const fading = ledger.addArtifact(artifactBody('cand-integration-B', stageBBase.rounds.length))
      for (const [dP, dC] of [
        [0.03, 0],
        [-0.01, 0],
        [-0.02, 0],
      ]) {
        ledger.recordTrial(fading.versionHash, { deltaP: dP, deltaC: dC })
      }
      const decision = ledger.decide(fading.versionHash, { delta: DELTA, requiredCohorts: K })
      assert.equal(decision.decision, 'discard', '发现期收益衰减的候选应被丢弃')
      assert.ok(near(decision.meanDeltaP, 0), `阶段 B mean ΔP 应为 0，实际 ${decision.meanDeltaP}`)
      expectedB = ledger.snapshot()
      assert.equal(expectedB.registry.length, stageBBase.registry.length, '丢弃不得改变稳定注册表')
      assert.equal(expectedB.archived, stageBBase.archived + 1, '丢弃应归档一个候选')
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '阶段 B 应至少产生一个真实模型请求')
      for (const [index, request] of requests.entries()) {
        const text = singleRequestText(request)
        requireCount(assert, text, 'rounds recorded:', expectedB.rounds.length, `阶段 B 第 ${index + 1} 个请求正文`)
        requireCount(assert, text, 'frozen artifacts:', expectedB.artifacts, `阶段 B 第 ${index + 1} 个请求正文`)
        requireCount(assert, text, 'stable registry entries:', expectedB.registry.length, `阶段 B 第 ${index + 1} 个请求正文`)
        requireCount(assert, text, 'archived rejected candidates:', expectedB.archived, `阶段 B 第 ${index + 1} 个请求正文`)

        assert.ok(
          text.includes(expectedB.registry[expectedB.registry.length - 1].versionHash.slice(0, 12)),
          '阶段 B 请求正文仍应保留已注册版本（上一回合状态在 Profile 级台账中延续）',
        )
        assert.ok(!text.includes('cand-integration-B'), '被拒候选标识不得进入模型请求正文')
      }

      assert.ok(eventText(events, 'user/message').includes('STAGE-B'), '阶段 B 会话事件应记录用户输入')
      assert.ok(eventText(events, 'assistant/message').includes(responseB), '阶段 B 会话事件应记录确定性模型响应')
    },
  })

  // 两个回合都发生在同一宿主根上下文；台账状态跨回合累计。
  const finalSnapshot = ledger.snapshot()
  assert.equal(finalSnapshot.registry.length, expectedA.registry.length, '阶段 B 的丢弃不得改变阶段 A 建立的稳定注册表')
  assert.equal(finalSnapshot.archived, expectedB.archived, '阶段 B 的归档计数应保留在台账中')
  assert.ok(finalSnapshot.artifacts >= stageABase.artifacts + 2, '两个阶段冻结的工件都应保留在同一台账中')

  return {
    service: SERVICE,
    stageA: { rounds: expectedA.rounds.length, artifacts: expectedA.artifacts, registry: expectedA.registry.length },
    stageB: { rounds: expectedB.rounds.length, artifacts: expectedB.artifacts, archived: expectedB.archived },
  }
}