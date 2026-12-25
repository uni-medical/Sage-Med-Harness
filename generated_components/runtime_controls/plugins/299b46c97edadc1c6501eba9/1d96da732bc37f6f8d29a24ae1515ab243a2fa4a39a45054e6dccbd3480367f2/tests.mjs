// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict' // ALLOW: this is test-only
import {
  initOrchestration,
  decideNextStep,
  recordStepResult,
  findRecordedConcept,
  bordBoundry,
  isOutOfScope,
  makeConceptedContext,
  makeDateRangeContext,
  normalizeText,
  shouldTerminate,
} from './index.mjs'

let testUuidCounter = 0
const randomUUID = () => 'test-uuid-' + (++testUuidCounter)

const Q = 'How many diabetic patients were diagnosed last year?'
const conceptDabetic = { 'diabetic': { conceptId: 'CONCEPT_1234' } }

function freshState() {
  return initOrchestration({ query: Q, conceptMap: conceptDabetic })
}

test('positive', () => {
  const state = freshState()
  // 护栏触发：未解析概念直接请求 SQL 生成会被阻止
  const blocked = bordBoundry(state, 'sql')
  assert.equal(blocked.allowed, false)
  assert.match(blocked.reason, /concept/)
  // 规划默认顺序：语义解析先于 SQL
  const first = decideNextStep(state)
  assert.equal(first.kind, 'step')
  assert.equal(first.role, 'semantic')
  // 模拟越界请求在早期终止
  const oos = initOrchestration({ query: 'tell me the weather tomorrow', conceptMap: {} })
  assert.equal(oos.outOfScope, true)
  const decision = decideNextStep(oos)
  assert.equal(decision.kind, 'terminate')
  assert.equal(decision.stop, true)
  assert.ok(decision.reason.length > 0)
  // 模拟失败步触发带错误信息的重试
  const s2 = freshState()
  recordStepResult(s2, { role: 'semantic', status: 'error', error: 'MCP timeout' })
  const retry = decideNextStep(s2)
  assert.equal(retry.kind, 'retry')
  assert.equal(retry.role, 'semantic')
  assert.match(retry.reason, /MCP timeout/)
  assert.match(retry.inheritError, /MCP timeout/)
  // 上下文对象原样传递到下游
  const ctxC = makeConceptedContext('diabetic', { conceptId: 'Type 2 Diabetes Mellitus' })
  const s3 = initOrchestration({ query: Q, conceptMap: { diaberit: { conceptId: 'Type 2 Diabetes Mellitus' } } })
  recordStepResult(s3, { role: 'semantic', status: 'ok', output: { concepts: [ctxC] } })
  assert.deepEqual(findRecordedConcept(s3, 'diabetic'), ctxC)
  // 结构化时间范围被规范化并保留
  const dr = makeDateRangeContext('last year', { start: '2025-01-01', end: '2025-12-31' })
  assert.equal(dr.valid, true)
})

test('negative', () => {
  // 基线：关闭护栏时不阻止 SQL，直接按默认顺序也可推进
  const state = freshState()
  assert.equal(bordBoundry({ ...state, needConcepts: false }, 'sql').allowed, true)
  // 越界检测对正常问题不触发
  assert.equal(isOutOfScope(Q).outOfScope, false)
  // 失败步不重试的基线：当不经过 decideNextStep 重试，失败步被视为最终错误输出
  const s2 = initOrchestration({ query: Q, conceptMap: conceptDabetic, maxRetries: 0 })
  recordStepResult(s2, { role: 'semantic', status: 'error', error: 'MCP timeout' })
  const d = decideNextStep(s2)
  assert.equal(d.kind, 'terminate')
  // 关键护栏边界反例：仅越界条件变化
  const oos2 = initOrchestration({ query: 'How many diabetic patients were diagnosed last year?' })
  assert.equal(decideNextStep(oos2).kind, 'step')
  const term = shouldTerminate(oos2)
  assert.equal(term.terminate, false)
})

test('guard-and-context', () => {
  const state = freshState()
  assert.equal(findRecordedConcept(state, 'diabetic'), null)
  recordStepResult(state, { role: 'semantic', status: 'ok', output: { concepts: [makeConceptedContext('diabetic', { conceptId: 'CONCEPT_1234' })] } })
  assert.equal(findRecordedConcept(state, 'diabetic').conceptId, 'CONCEPT_1234')
  // SQL 生成在语义解析完成后放行
  const nextSql = bordBoundry(state, 'sql')
  assert.equal(nextSql.allowed, true)
  // 回答合成前必须先取数
  assert.equal(bordBoundry(state, 'response').allowed, false)
  // 数据检索完成后允许回答合成
  recordStepResult(state, { role: 'sql', status: 'ok', output: {} })
  assert.equal(bordBoundry(state, 'response').allowed, true)
})

test('planner-and-boundries', () => {
  // 显式计划顺序优先
  const planned = initOrchestration({ query: Q, conceptMap: {}, plan: ['semantic', 'sql', 'response'] })
  assert.equal(decideNextStep(planned).role, 'semantic')
  recordStepResult(planned, { role: 'semantic', status: 'ok', output: { concepts: [makeConceptedContext('diabetic', { conceptId: 'C1' })] } })
  assert.equal(decideNextStep(planned).role, 'sql')
  recordStepResult(planned, { role: 'sql', status: 'ok', output: {} })
  assert.equal(decideNextStep(planned).role, 'response')
  recordStepResult(planned, { role: 'response', status: 'ok', output: {} })
  assert.equal(decideNextStep(planned).kind, 'terminate')
  // 计划跳步：未做语义解析直接计划 SQL -> 护栏阻止
  const badPlan = initOrchestration({ query: Q, conceptMap: {}, plan: ['sql'] })
  const d = decideNextStep(badPlan)
  assert.equal(d.kind, 'blocked')
  // 归一化与非法输入
  assert.equal(normalizeText('  Last   YEAR '), 'last year')
  assert.throws(() => makeConceptedContext('x', null))
  assert.throws(() => makeDateRangeContext('x', null))
})

export async function runtimeCheck(ctx, assert) {
  const unique = randomUUID()
  const guard = ctx?.reflect?.get?.('orchesterPlanGuard') ?? ctx?.orchesterPlanGuard
  assert.ok(guard, 'orchesterPlanGuard service must be available')
  // 1. 初始化状态并验证护栏阻止
  guard.init(unique, { query: 'How many diabetic patients were diagnosed last year?', conceptMap: {} })
  const blocked = guard.next(unique)
  assert.equal(blocked.kind, 'step')
  assert.equal(blocked.role, 'semantic')
  // 2. 记录语义解析结果并验证上下文对象可读
  guard.record(unique, { role: 'semantic', status: 'ok', output: { concepts: [makeConceptedContext('diabetic', { conceptId: 'Type 2 Diabetes Mellitus' })] } })
  const found = guard.concept(unique, 'diabetic')
  assert.ok(found)
  assert.equal(found.conceptId, 'Type 2 Diabetes Mellitus')
  // 3. 越界输入早期终止
  const oosId = randomUUID()
  guard.init(oosId, { query: 'tell me the weather tomorrow', conceptMap: {} })
  const oos = guard.next(oosId)
  assert.equal(oos.kind, 'terminate')
  assert.ok(String(oos.reason).length > 0)
  // 4. 通过真实注册工具核对可观测宿主行为
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: unique, name: 'orchester-plan-guard', arguments: JSON.stringify({ sessionId: oosId, action: 'next' }) }],
    signal: new AbortController().signal,
  })
  const hit = batch.results.find((r) => r.callId === unique)
  assert.ok(hit)
  assert.equal(hit.result.isError, false, hit.result.error?.message)
  assert.equal(hit.result.value.kind, 'terminate')
  // 5. 释放会话状态
  guard.clear(unique)
  guard.clear(oosId)
}
