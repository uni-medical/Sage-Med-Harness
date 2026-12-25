// LOCKED: false
import assert from 'node:assert/strict'

// Names exposed by the DSH host contract, shared with the analysis prompt.
export const mechanismHooks = ['agents', 'systemPrompt', 'session', 'session/event', 'tools', 'sandboxPolicy', 'permissions', 'userApproval', 'compaction', 'sessions', 'agent', 'step', 'turn', 'tool', 'model', 'prompt', 'permission', 'context', 'messages', 'events']
export function knownHook(hook: string) {
  const name = hook.replace(/^ctx\./, '')
  return /^[\w-]+(?:[./][\w-]+)*$/.test(name) && mechanismHooks.some(root => name === root || name.startsWith(root + '.') || name.startsWith(root + '/'))
}

export const mechanismNames = ['orchestration', 'contextMemory', 'permissions', 'evaluationFeedback'] as const
export type MechanismName = typeof mechanismNames[number]
export type HarnessRole = 'environment' | MechanismName
export function isHarnessRole(value: unknown): value is HarnessRole {
  return value === 'environment' || mechanismNames.some(role => role === value)
}
export interface EntryHarness {role: HarnessRole; replaces?: string[]}
export const mechanismPlugins: Record<MechanismName, readonly string[]> = {
  orchestration: ['@deepseek-ai/dsh-agent-loop'],
  contextMemory: ['@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-session-persistence-jsonl'],
  permissions: ['@deepseek-ai/dsh-sandbox-policy', '@deepseek-ai/dsh-permission-presets', '@deepseek-ai/dsh-user-approval'],
  evaluationFeedback: ['@deepseek-ai/dsh-session-persistence-jsonl'],
}
/** 数据：Entry 的装配声明；算法：保持组件类型不变，验证用途与可替换的原生机制。 */
export function parseEntryHarness(value: unknown, type = 'dsh-plugin'): EntryHarness {
  assert(type === 'dsh-plugin' && value && typeof value === 'object' && !Array.isArray(value), 'harness metadata requires a dsh-plugin')
  const h = value as EntryHarness
  assert(Object.keys(h).every(k => ['role', 'replaces'].includes(k)) && isHarnessRole(h.role), 'invalid Harness role')
  if (h.replaces !== undefined) {
    assert(Array.isArray(h.replaces) && new Set(h.replaces).size === h.replaces.length && h.replaces.length <= 3, 'invalid replaced plugins')
    assert(h.role !== 'environment' && h.replaces.every(p => mechanismPlugins[h.role as MechanismName].includes(p)), 'replacement is outside the declared mechanism')
  }
  return structuredClone(h)
}
