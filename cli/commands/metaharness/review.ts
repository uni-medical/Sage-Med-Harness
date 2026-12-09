// LOCKED: false
import assert from 'node:assert/strict'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {assertJson, mechanismNames, object, text, type HarnessReview, type MechanismName} from './manifest.js'

export interface FeedbackDecision {
  action: 'revise' | 'stop'
  reason: string
  target: 'harness' | 'ecosystem' | 'host'
  mechanisms: MechanismName[]
  expectedEffect?: string
  stopReason?: 'satisfied' | 'budget-exhausted' | 'blocked'
}

/** 数据：主 Agent 的反馈决策；算法：校验动作、改动对象和预期效果，主 Agent 的问题不能冒充子 Harness 修订。 */
export function parseFeedbackDecision(value: unknown): FeedbackDecision {
  assertJson(value)
  const d = object(value, ['action', 'reason', 'target', 'mechanisms', 'expectedEffect', 'stopReason'])
  assert(d.action === 'revise' || d.action === 'stop', 'decision action must be revise or stop')
  assert(d.target === 'harness' || d.target === 'ecosystem' || d.target === 'host', 'invalid decision target')
  text(d.reason, 'decision reason', 2000)
  assert(Array.isArray(d.mechanisms) && new Set(d.mechanisms).size === d.mechanisms.length && d.mechanisms.every(m => mechanismNames.includes(m)), 'invalid decision mechanisms')
  if (d.action === 'revise') {
    assert(d.target !== 'host', 'host changes require a new host deployment; record stop/blocked with the host diagnosis')
    text(d.expectedEffect, 'expected effect', 2000)
    assert(d.stopReason === undefined, 'revision cannot have a stop reason')
  } else {
    assert(d.stopReason === 'satisfied' || d.stopReason === 'budget-exhausted' || d.stopReason === 'blocked', 'stop requires a reason category')
    assert(d.expectedEffect === undefined, 'stop cannot claim a future revision effect')
  }
  return structuredClone(d) as unknown as FeedbackDecision
}

/** 数据：SDK 原始事件；算法：按调用 ID 去重，统计实际重复请求和失败压缩，未知用量不估计。 */
export function summarizeExecution(events: Array<Record<string, unknown>>) {
  const calls = new Map<string, {name: string; arguments: unknown}>(), results = new Map<string, boolean>()
  const failed = new Set<string>(), compactions = new Set<string>(), reported = new Set<string>()
  for (const [i, event] of events.entries()) {
    const d = (event.data ?? {}) as Record<string, any>
    if (event.type === 'tool/call') calls.set(d.callId ?? 'event-' + i, {name: d.name, arguments: d.arguments})
    if (event.type === 'tool/result' && d.message?.toolCallId) results.set(d.message.toolCallId, Boolean(d.message.isError))
    if (event.type === 'compaction/start') compactions.add(d.compactionId)
    if (event.type === 'compaction/summary' && d.usage) reported.add(d.compactionId)
    if (event.type === 'compaction/end' && d.error) failed.add(d.compactionId)
  }
  const repeated = new Map<string, number>()
  for (const call of calls.values()) {
    let args = call.arguments
    if (typeof args === 'string') {try {args = JSON.parse(args)} catch { /* 非 JSON 参数仍按原文统计。 */ }}
    const key = snapshotDigest({name: call.name, arguments: args ?? null})
    repeated.set(key, (repeated.get(key) ?? 0) + 1)
  }
  return {toolCalls: calls.size, toolErrors: [...results.values()].filter(Boolean).length,
    maxRepeatedToolCalls: Math.max(0, ...repeated.values()), compactions: compactions.size,
    failedCompactions: failed.size, failedCompactionsWithoutUsage: [...failed].filter(id => !reported.has(id)).length,
    scope: 'this-session-only', usageIsReportedLowerBound: true}
}

/** 数据：已保存的运行和事前阈值；算法：提供效率触发事实，保留未知状态，不替宿主选择算法或修改 YAML。 */
export function assessEfficiency(run: Record<string, any>, review?: HarnessReview | null) {
  const measured = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
  const metrics: Record<string, number | null> = {
    maxReportedTokens: run.usage?.accounting !== 'unavailable' ? measured(run.usage?.totalTokens) : null,
    maxElapsedMs: measured(run.elapsedMs),
    maxFailedCompactions: measured(run.diagnostics?.failedCompactions),
    maxRepeatedToolCalls: measured(run.diagnostics?.maxRepeatedToolCalls),
  }
  const triggers: Array<{metric: string; value: number; limit: number; mechanism: MechanismName}> = []
  const missing: string[] = []
  for (const [key, limit] of Object.entries(review?.limits ?? {})) {
    if (limit === null) continue
    const value = metrics[key]
    if (value === null || value === undefined) missing.push(key)
    else if (value > limit) triggers.push({metric: key, value, limit, mechanism: key === 'maxFailedCompactions' ? 'contextMemory' : 'orchestration'})
    else if (key === 'maxReportedTokens' && run.usage?.messagesWithoutUsage > 0) missing.push(key)
  }
  return {status: triggers.length ? 'triggered' : !review || missing.length ? 'unknown' : 'within-observed-limits',
    metrics, triggers, missing, scope: 'child-session-only', usageIsReportedLowerBound: true,
    hostDiagnosis: '主 Agent 的压缩和收尾应在主 Profile 与主提示词处理，修改子 Harness 不会改变主 Agent。'}
}
