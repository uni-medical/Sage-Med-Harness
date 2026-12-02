// LOCKED: false
/**
 * MedGuards KPCS 评估反馈插件的测试。
 *
 * 上半部分是纯确定性单元测试（node --test），覆盖 K/M/KPCS 计算、阶段分桶
 * 与工具契约；runtimeCheck 在真实 DSH 宿主上运行，验证服务经 reflect 可取、
 * 真实 Session 事件通道能把阶段计数送进统计，且非阶段事件不污染计数。
 *
 * 说明：参考句 "Continue heparin drip and apply zinc oxide moisture barrier."
 * 中并不包含标注关键词 "antibiotics"，因此按“标注关键词集合”的 n/m 语义，
 * 参考句自评并非 K=1 而是 2/3；这一点在下面的断言里如实固定下来。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  apply,
  bertScoreProxy,
  bleurtProxy,
  compareVerdicts,
  computeKpcs,
  containsKeyword,
  createEvaluator,
  createScoreTool,
  createStageTool,
  keywordCoverage,
  normalizeKeywords,
  rouge1,
  SERVICE_NAME,
  TOOL_NAMES,
  PROMPT_SECTION_NAME,
  tokenize,
} from './index.mjs'

const REFERENCE = 'Continue heparin drip and apply zinc oxide moisture barrier.'
const PARTIAL = 'Continue heparin drip.'
const KEYWORDS = ['heparin', 'zinc oxide', 'antibiotics']

/* ----------------------------- 关键词覆盖 ----------------------------- */

test('keywordCoverage 精确统计标注关键词命中比例 n/m', () => {
  const full = keywordCoverage(REFERENCE, KEYWORDS)
  assert.equal(full.m, 3)
  assert.equal(full.hits, 2, '参考句不含 antibiotics，只命中 2 个标注关键词')
  assert.equal(full.k, 2 / 3)

  const partial = keywordCoverage(PARTIAL, KEYWORDS)
  assert.equal(partial.hits, 1)
  assert.equal(partial.k, 1 / 3)

  const miss = keywordCoverage(PARTIAL, ['metformin'])
  assert.equal(miss.k, 0)

  // 空关键词集合没有可用证据，K=0（论文约定）
  assert.equal(keywordCoverage(PARTIAL, []).k, 0)
  // 空纠正句不可能命中任何关键词，且结果必须是有限数
  const empty = keywordCoverage('', KEYWORDS)
  assert.equal(empty.k, 0)
  assert.ok(Number.isFinite(empty.k))
})

test('containsKeyword 整词匹配、忽略大小写与首尾标点、避免前缀误命中', () => {
  assert.equal(containsKeyword(PARTIAL, 'heparin'), true)
  assert.equal(containsKeyword(PARTIAL.toUpperCase(), 'HEPARIN'), true)
  assert.equal(containsKeyword(REFERENCE, 'zinc oxide'), true)
  assert.equal(containsKeyword(REFERENCE, 'antibiotics'), false)
  assert.equal(containsKeyword('Start heparinoid therapy.', 'heparin'), false)
  assert.equal(containsKeyword(PARTIAL, '   '), false)
})

test('normalizeKeywords 去空白、去重、保序，并丢弃非字符串项', () => {
  assert.deepEqual(normalizeKeywords([' Heparin ', 'heparin', 'zinc oxide', '', 42, null]), ['heparin', 'zinc oxide'])
  assert.deepEqual(normalizeKeywords(null), [])
})

/* ------------------------------ 语义分量 ------------------------------ */

test('rouge1 是单字召回：分母为参考句 token 数', () => {
  assert.equal(tokenize(REFERENCE).length, 9)
  assert.equal(rouge1(REFERENCE, REFERENCE), 1)
  assert.equal(rouge1(PARTIAL, REFERENCE), 3 / 9)
  assert.equal(rouge1('', REFERENCE), 0)
  assert.equal(rouge1(PARTIAL, ''), 0)
  // 重数不应超过参考句中的出现次数
  assert.equal(rouge1('heparin heparin heparin', 'heparin drip'), 1 / 2)
})

test('BERTScore/BLEURT 确定性代词取值在 [0,1] 且与 ROUGE-1 不同', () => {
  const bert = bertScoreProxy(PARTIAL, REFERENCE)
  const bleurt = bleurtProxy(PARTIAL, REFERENCE)
  for (const value of [bert, bleurt]) {
    assert.ok(Number.isFinite(value), 'proxy score must be finite')
    assert.ok(value >= 0 && value <= 1, `proxy score ${value} must stay in [0,1]`)
  }
  assert.equal(bertScoreProxy(REFERENCE, REFERENCE), 1)
  assert.equal(bleurtProxy(REFERENCE, REFERENCE), 1)
  assert.equal(bertScoreProxy('', REFERENCE), 0)
  assert.equal(bleurtProxy('', REFERENCE), 0)
})

test('computeKpcs 是 α·K+(1-α)·M 且拒绝非法 α', () => {
  assert.equal(computeKpcs(1, 0.5, 0.5), 0.75)
  assert.equal(computeKpcs(0, 0.5, 0.5), 0.25)
  assert.equal(computeKpcs(1, 1), 1)
  assert.equal(computeKpcs(0.5, 0.5, 0), 0.5)
  assert.throws(() => computeKpcs(1, 1, 1.5), TypeError)
  assert.throws(() => computeKpcs(1, 1, Number.NaN), TypeError)
})

/* --------------------------- 评估服务与统计 --------------------------- */

test('evaluator.score 返回三项分量与均值 M，K 与 KPCS 自洽', () => {
  const evaluator = createEvaluator()
  assert.equal(evaluator.alpha, 0.5)
  const score = evaluator.score(PARTIAL, REFERENCE, KEYWORDS)
  assert.equal(score.alpha, 0.5)
  assert.equal(score.k, 1 / 3)
  assert.equal(score.rouge1, 3 / 9)
  assert.equal(score.m, (score.rouge1 + score.bertscore + score.bleurt) / 3)
  assert.equal(score.kpcs, 0.5 * score.k + 0.5 * score.m)
  assert.notEqual(score.m, score.rouge1, 'M 必须是三项均值而不是只取 ROUGE-1')
  assert.deepEqual(score.matchedKeywords, ['heparin'])
})

test('关键词命中与未命中之间 KPCS 差值等于 α', () => {
  const evaluator = createEvaluator()
  const hit = evaluator.score(PARTIAL, REFERENCE, ['heparin'])
  const miss = evaluator.score(PARTIAL, REFERENCE, ['metformin'])
  assert.equal(hit.k, 1)
  assert.equal(miss.k, 0)
  assert.equal(hit.m, miss.m)
  assert.ok(Math.abs(hit.kpcs - miss.kpcs - 0.5) < 1e-12)
})

test('阶段统计按会话隔离，共识/仲裁率按阶段计算，vote/debate 不入分母', () => {
  const evaluator = createEvaluator()
  const session = { id: 'session-a' }
  evaluator.observe(session, { type: 'medguards/consensus', stage: 'detection' })
  evaluator.observe(session, { type: 'medguards/consensus', data: { stage: 'localization' } })
  evaluator.observe(session, { type: 'medguards/consensus', stage: 'localization' })
  evaluator.observe(session, { type: 'medguards/arbitration', stage: 'detection' })
  evaluator.observe(session, { type: 'medguards/vote', stage: 'detection' })
  evaluator.observe(session, { type: 'medguards/debate', stage: 'detection' })
  assert.equal(evaluator.observe(session, { type: 'assistant/message' }), null)
  assert.equal(evaluator.observe(session, { type: 'medguards/note' }), null)

  const stats = evaluator.stats('session-a')
  assert.equal(stats.consensus, 3)
  assert.equal(stats.arbitration, 1)
  assert.equal(stats.votes, 1)
  assert.equal(stats.debates, 1)
  assert.equal(stats.total, 4)
  assert.equal(stats.selfConsistencyRate, 3 / 4)
  assert.equal(stats.arbitrationRate, 1 / 4)

  assert.equal(stats.stages.detection.consensus, 1)
  assert.equal(stats.stages.detection.arbitration, 1)
  assert.equal(stats.stages.detection.selfConsistencyRate, 0.5)
  assert.equal(stats.stages.localization.consensus, 2)
  assert.equal(stats.stages.localization.arbitration, 0)
  assert.equal(stats.stages.localization.selfConsistencyRate, 1)

  // 未观察过的会话必须返回零值而不是别的会话的数据
  const untouched = evaluator.stats('never-seen-session-id')
  assert.equal(untouched.consensus, 0)
  assert.equal(untouched.arbitration, 0)
  assert.equal(untouched.votes, 0)
  assert.equal(untouched.debates, 0)
  assert.equal(untouched.selfConsistencyRate, null)
  assert.equal(untouched.arbitrationRate, null)

  // 事件不会污染另一个会话
  evaluator.observe({ id: 'session-b' }, { type: 'medguards/consensus', stage: 'detection' })
  assert.equal(evaluator.stats('session-a').consensus, 3)
  assert.equal(evaluator.stats('session-b').consensus, 1)
})

test('recordComparison 把工具比较结果记到指定阶段', () => {
  const evaluator = createEvaluator()
  const session = { id: 'session-tool' }
  evaluator.recordComparison(session, 'detection', 'consensus')
  evaluator.recordComparison(session, 'detection', 'arbitration')
  const stats = evaluator.stats('session-tool')
  assert.equal(stats.consensus, 1)
  assert.equal(stats.arbitration, 1)
  assert.equal(stats.selfConsistencyRate, 0.5)
  assert.throws(() => evaluator.recordComparison(session, 'detection', 'bogus'), TypeError)
})

test('createEvaluator 支持 α 配置与注入的打分器', () => {
  const evaluator = createEvaluator({
    alpha: 0.8,
    scorers: { bertScore: () => 0.5, bleurt: () => 0.25 },
  })
  const score = evaluator.score(PARTIAL, REFERENCE, ['heparin'])
  assert.equal(score.alpha, 0.8)
  assert.equal(score.bertscore, 0.5)
  assert.equal(score.bleurt, 0.25)
  assert.equal(score.m, (3 / 9 + 0.5 + 0.25) / 3)
  assert.equal(score.kpcs, 0.8 * 1 + 0.2 * score.m)
})

/* ------------------------------ 工具契约 ------------------------------ */

test('score 工具暴露 reference/corrected/keywords 三个必填参数', async () => {
  const evaluator = createEvaluator()
  const tool = createScoreTool(evaluator)
  assert.equal(tool.name, TOOL_NAMES.score)
  assert.deepEqual(tool.parameters.required, ['reference', 'corrected', 'keywords'])
  const value = await tool.execute({ reference: REFERENCE, corrected: PARTIAL, keywords: ['heparin'] })
  assert.equal(value.k, 1)
  assert.equal(value.kpcs, evaluator.score(PARTIAL, REFERENCE, ['heparin']).kpcs)
  const rendered = tool.output.render({}, value)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /KPCS=0\./)
  // 非法参数必须拒绝而不是给出静默零分
  await assert.rejects(() => tool.execute({ reference: '', corrected: PARTIAL, keywords: [] }), TypeError)
  await assert.rejects(() => tool.execute({ reference: REFERENCE, corrected: PARTIAL, keywords: 'heparin' }), TypeError)
})

test('stage 工具比较两个代理判定并返回调用会话的统计', async () => {
  const evaluator = createEvaluator()
  const tool = createStageTool(evaluator)
  assert.equal(tool.name, TOOL_NAMES.stage)
  assert.deepEqual(tool.parameters.required, ['agent1', 'agent2'])
  const exec = { agent: { session: { id: 'agent-session' } } }
  const agreed = await tool.execute({ agent1: 'INCORRECT', agent2: 'incorrect' }, exec)
  assert.equal(agreed.decision, 'consensus')
  assert.equal(agreed.stage, 'detection')
  const disagreed = await tool.execute({ stage: 'localization', agent1: 'INCORRECT', agent2: 'CORRECT' }, exec)
  assert.equal(disagreed.decision, 'arbitration')
  assert.equal(disagreed.stage, 'localization')

  const stats = evaluator.stats('agent-session')
  assert.equal(stats.consensus, 1)
  assert.equal(stats.arbitration, 1)
  assert.equal(stats.stages.detection.selfConsistencyRate, 1)
  assert.equal(stats.stages.localization.selfConsistencyRate, 0)
  assert.equal(compareVerdicts(' CORRECT ', 'correct'), 'consensus')
})

test('apply 在最小上下文上提供服务、两个工具与系统提示片段', () => {
  const registered = []
  const provided = new Map()
  const sections = []
  let effect
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    tools: { register: (definition) => { registered.push(definition); return () => {} } },
    systemPrompt: { section: (section) => sections.push(section) },
    on: () => {},
    effect: (fn) => { effect = fn },
  }
  const service = apply(ctx, {})
  assert.equal(provided.get(SERVICE_NAME), service)
  assert.deepEqual(registered.map((tool) => tool.name), [TOOL_NAMES.score, TOOL_NAMES.stage])
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, PROMPT_SECTION_NAME)
  assert.ok(Number.isFinite(sections[0].order))
  assert.match(sections[0].text(), /KPCS/)
  assert.equal(typeof effect, 'function')
})

/* ---------------------------- 真实宿主检查 ---------------------------- */

/**
 * 在真实 DSH 宿主上验证：服务可经 reflect 取到、真实 Session 事件通道能把
 * medguards/* 阶段事件送进统计、非阶段事件与本会话之外的事件不污染计数。
 */
export async function runtimeCheck(ctx, assert) {
  const reflect = ctx && ctx.reflect
  const service = reflect && typeof reflect.get === 'function'
    ? reflect.get(SERVICE_NAME)
    : ctx && ctx[SERVICE_NAME]
  assert.ok(service, `plugin must provide ${SERVICE_NAME} in the session scope`)
  assert.equal(service.alpha, 0.5)

  const identical = service.score(REFERENCE, REFERENCE, KEYWORDS)
  assert.equal(identical.k, 2 / 3, 'reference prose lacks "antibiotics", so exact coverage is 2/3')
  assert.equal(identical.rouge1, 1)
  assert.ok(Math.abs(identical.m - (identical.rouge1 + identical.bertscore + identical.bleurt) / 3) < 1e-12)
  const partial = service.score(PARTIAL, REFERENCE, KEYWORDS)
  assert.equal(partial.k, 1 / 3)
  assert.equal(partial.rouge1, 3 / 9)
  assert.ok(partial.kpcs < identical.kpcs)
  assert.ok(Number.isFinite(service.score('', REFERENCE, []).kpcs))

  const created = ctx && ctx.sessions && typeof ctx.sessions.create === 'function'
    ? ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
    : null
  const session = created ?? { id: 'medguards-runtime-check' }
  const transport = created && typeof created.append === 'function' ? 'session/event' : 'service.observe'
  assert.ok(session && session.id, 'runtime check needs a session identity')

  const records = [
    ['medguards/consensus', 'detection'],
    ['medguards/consensus', 'localization'],
    ['medguards/consensus', 'localization'],
    ['medguards/arbitration', 'detection'],
    ['medguards/vote', 'detection'],
    ['medguards/debate', 'detection'],
  ]
  for (const [type, stage] of records) {
    if (transport === 'session/event') session.append(type, { stage })
    else service.observe(session, { type, stage })
  }
  if (transport === 'session/event') session.append('medguards/note', { ignored: true })

  const stats = service.stats(session.id)
  assert.equal(stats.consensus, 3, `consensus counted through ${transport}`)
  assert.equal(stats.arbitration, 1, 'arbitration counted')
  assert.equal(stats.votes, 1)
  assert.equal(stats.debates, 1)
  assert.equal(stats.selfConsistencyRate, 3 / 4)
  assert.equal(stats.arbitrationRate, 1 / 4)
  const detection = stats.stages && stats.stages.detection
  const localization = stats.stages && stats.stages.localization
  assert.ok(detection && localization, 'stats must expose per-stage buckets')
  assert.equal(detection.consensus, 1)
  assert.equal(detection.arbitration, 1)
  assert.equal(detection.selfConsistencyRate, 0.5)
  assert.equal(localization.consensus, 2)
  assert.equal(localization.arbitration, 0)
  assert.equal(localization.selfConsistencyRate, 1)

  const untouched = service.stats('medguards-unknown-session')
  assert.equal(untouched.consensus, 0)
  assert.equal(untouched.arbitration, 0)
  assert.equal(untouched.selfConsistencyRate, null)

  if (ctx && ctx.tools && typeof ctx.tools.definitions === 'function') {
    let definitions = []
    try {
      definitions = ctx.tools.definitions()
    } catch {
      definitions = []
    }
    if (Array.isArray(definitions) && definitions.length > 0) {
      const names = definitions.map((definition) => definition && definition.name)
      assert.ok(names.includes(TOOL_NAMES.score), 'KPCS score tool must be model-visible')
      assert.ok(names.includes(TOOL_NAMES.stage), 'stage consensus tool must be model-visible')
    }
  }
}