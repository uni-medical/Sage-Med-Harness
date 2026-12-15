// LOCKED: false
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {exposedMcpToolName, loadMcpExposureRules} from '../../core/catalog/qa-mcp-exposure.js'
import type {InstallPlanDetails, InstallOutcome} from '../../core/installer/engine/index.js'
import {assertJson, checkName, identifier, object, parseUnambiguousJson, selectedHarnessEntries, type ComponentUse, type HarnessManifest} from './manifest.js'

// Bind a selected catalog tool to the public name exposed by the pinned DSH MCP bridge.
export async function installedMcpTool(name: string, source: {repository: string; revision: string}, details: InstallPlanDetails) {
  const {tools, serverName} = details
  if (!serverName || !tools?.length) return
  const expected = details.expectedTool ?? name
  const raw = tools.includes(expected) ? expected : exposedMcpToolName(name, tools, await loadMcpExposureRules([{name, source}], details))
  return raw ? publicMcpName(serverName, raw) : undefined
}

export function publicMcpName(serverName: string, raw: string) {
  const joined = `mcp__${serverName}__${raw}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && joined.length <= 64) return joined
  return normalized.slice(0, 51) + '_' + createHash('sha256').update(serverName + '\0' + raw).digest('hex').slice(0, 12)
}

function successfulMcpReturn(content: unknown[]) {
  let hasPayload = false
  for (const block of content) {
    const item = block as {type?: string; text?: string} | null
    if (!item?.type) continue
    if (item.type !== 'text') {hasPayload = true; continue}
    if (typeof item.text !== 'string' || !item.text.trim()) continue
    hasPayload = true
    try {
      const data = JSON.parse(item.text)
      if (data && (data.isError === true || ['error', 'failed', 'failure'].includes(String(data.status).toLowerCase()) || data.success === false || data.error)) return false
    } catch { /* Text is a valid MCP payload. */ }
  }
  return hasPayload
}

interface Assembly {
  installations: Array<{entryId: string; outcome: InstallOutcome}>
  registeredTools?: Record<string, string[]>
}
export function unselectedMcpTools(assembly: Assembly): string[] {
  const keep = new Set(Object.values(assembly.registeredTools ?? {}).flat())
  const siblings = new Map<string, Set<string>>()
  const unresolved = new Set<string>()
  for (const {entryId, outcome} of assembly.installations) {
    const {serverName, tools} = outcome.plan.details
    if (outcome.plan.type !== 'mcp' || !serverName || outcome.status !== 'installed') continue
    if (!assembly.registeredTools?.[entryId]?.length) {unresolved.add(serverName); continue}
    const names = siblings.get(serverName) ?? new Set<string>()
    for (const raw of tools ?? []) names.add(publicMcpName(serverName, raw))
    siblings.set(serverName, names)
  }
  const hidden = new Set<string>()
  for (const [server, names] of siblings) if (!unresolved.has(server)) {
    for (const name of names) if (!keep.has(name)) hidden.add(name)
  }
  return [...hidden].sort()
}

type StageComponent = Omit<ComponentUse, 'purpose'> & {purpose?: string}

export function hasRequiredRuntimeControl(harness: HarnessManifest, rules: StageComponent[]): boolean {
  const required = new Set(rules.filter(row => row.use === 'required').map(row => row.entryId))
  return Object.values(harness.mechanisms).some(slot => slot.entries?.some(entry => required.has(entry.entryId)))
}

export function stageComponents(harness: HarnessManifest, stage?: string): StageComponent[] {
  if (stage !== undefined) identifier(stage)
  const rules = harness.review?.componentUse ?? []
  const named = harness.review?.stages ?? rules.flatMap(rule => rule.stage ? [rule.stage] : [])
  if (named.length) assert(stage && named.includes(stage), 'supply --stage matching the declared stages')
  const active = new Map(rules.filter(rule => rule.stage === undefined || rule.stage === stage).map(rule => [rule.entryId, rule]))
  return selectedHarnessEntries(harness).map(({entryId}) => active.get(entryId) ?? {entryId, use: 'optional'})
}

// Native DSH identifies the loaded Skill by name and installed resource directory in its tool result.
export function skillResourceDirectory(args: unknown, content: unknown[]): string | undefined {
  if (typeof args === 'string') {
    try {args = JSON.parse(args)} catch {return}
  }
  const name = (args as {name?: unknown} | null)?.name
  if (typeof name !== 'string' || !name) return
  const attribute = name.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
  const prefix = `<skill_content name="${attribute}">\n<skill_resources>\nBase directory for this skill: `
  for (const block of content) {
    const item = block as {type?: string; text?: string} | null
    const body = item?.text
    if (item?.type !== 'text' || typeof body !== 'string' || !body.startsWith(prefix) || !body.endsWith('\n</skill_instructions>\n</skill_content>')) continue
    const end = body.indexOf('\n', prefix.length)
    const opening = '\n<skill_instructions>\n'
    const start = body.indexOf(opening, end)
    if (end > prefix.length && start >= 0 && body.slice(start + opening.length, body.lastIndexOf('\n</skill_instructions>')).trim()) {
      return body.slice(prefix.length, end)
    }
  }
}

export function componentParticipation(rules: StageComponent[], assembly: Assembly, events: Array<Record<string, unknown>>) {
  if (!rules.length) return []
  const calls = new Map<string, {name: string; args: unknown}>()
  const toolCalls = new Map<string, string>(), skillCalls = new Map<string, string>()
  for (const event of events) {
    const data = event.data as {callId?: string; name?: string; arguments?: unknown; message?: {toolCallId?: string; isError?: boolean; content?: unknown}} | undefined
    if (event.type === 'tool/call' && data?.callId && data.name) calls.set(data.callId, {name: data.name, args: data.arguments})
    const msg = data?.message
    if (event.type !== 'tool/result' || !msg?.toolCallId) continue
    const call = calls.get(msg.toolCallId)
    calls.delete(msg.toolCallId)
    if (!call || msg.isError || !Array.isArray(msg.content)) continue
    if (call.name.startsWith('mcp__') && !successfulMcpReturn(msg.content)) continue
    if (!toolCalls.has(call.name)) toolCalls.set(call.name, msg.toolCallId)
    if (call.name === 'skill') {
      const directory = skillResourceDirectory(call.args, msg.content)
      if (directory && !skillCalls.has(directory)) skillCalls.set(directory, msg.toolCallId)
    }
  }
  const installations = new Map(assembly.installations.map(row => [row.entryId, row.outcome]))
  return rules.map(rule => {
    const install = installations.get(rule.entryId)
    // Earlier assembly receipts retain registered tool names inside each successful installation.
    const details = install?.status === 'installed' ? install.plan.details : undefined
    const tools = assembly.registeredTools?.[rule.entryId] ?? (details?.providerKind === 'generated-plugin' ? details.tools : undefined) ?? []
    const path = install?.plan.type === 'skill' && install.status === 'installed' ? install.installedPath : undefined
    const directory = path?.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    const tool = tools.find(name => toolCalls.has(name))
    const callId = directory ? skillCalls.get(directory) : tool && toolCalls.get(tool)
    let invocation: 'observed' | 'not-observed' | 'unverified' = 'unverified'
    if (directory || tools.length) invocation = callId ? 'observed' : 'not-observed'
    return {...rule, status: rule.checkId ? 'awaiting-check' as const : invocation,
      ...(rule.checkId ? {invocation} : {}), ...(callId ? {callId} : {})}
  })
}

export function readEvaluation(value: unknown, runId: string) {
  assertJson(value)
  const evaluation = object(value, ['runId', 'checks'])
  assert(evaluation.runId === runId, 'evaluation belongs to a different run')
  const checks = object(evaluation.checks)
  assert(Object.keys(checks).length > 0 && Object.keys(checks).length <= 150, 'invalid number of evaluation checks')
  for (const [id, passed] of Object.entries(checks)) {
    checkName(id)
    assert(typeof passed === 'boolean', 'evaluation checks must be boolean')
  }
  return {runId, checks: checks as Record<string, boolean>}
}

// Only a result tied to this tool's real call can constrain the delivered identifiers.
export function decisionConflict(events: Array<Record<string, unknown>>, guard: import('./manifest.js').DecisionGuard, answer: string): string | undefined {
  const calls = new Map<string, number>()
  let latest = -1
  let rejected: string[] | undefined
  for (const [index, event] of events.entries()) {
    const data = event.data as {name?: string; callId?: string; message?: {toolCallId?: string; isError?: boolean; content?: unknown}} | undefined
    if (event.type === 'tool/call' && data?.name === guard.tool && typeof data.callId === 'string') calls.set(data.callId, index)
    const msg = data?.message
    if (event.type !== 'tool/result' || typeof msg?.toolCallId !== 'string') continue
    const requested = calls.get(msg.toolCallId)
    calls.delete(msg.toolCallId)
    if (msg.isError || requested === undefined || requested < latest) continue
    latest = requested
    rejected = undefined
    if (!Array.isArray(msg.content)) continue
    for (const block of msg.content) {
      const text = (block as {text?: unknown} | null)?.text
      if (typeof text !== 'string' || !text) continue
      try {
        const result = parseUnambiguousJson(text) as Record<string, unknown> | null
        const list = result?.[guard.rejectedField]
        if (Array.isArray(list) && list.every(value => typeof value === 'string' && value.trim() || typeof value === 'number')) rejected = list.map(String)
      } catch {
        // Some native plugins publish named lists as field=[identifiers] in their text payload.
        if (/^\s*[\[{]/.test(text)) continue
        const field = [...text.matchAll(/(?:^|[\s;])([\w.-]+)=\[([^\]\n]*)\]/g)].find(match => match[1] === guard.rejectedField)
        if (field) rejected = field[2] ? field[2].split(',').map(value => value.trim()) : []
      }
      if (rejected) break
    }
  }
  if (!rejected) return 'Use ' + guard.tool + ' and read its returned ' + guard.rejectedField + ' list before delivering.'
  const ranked = JSON.parse(answer)[guard.outputList]
  if (!Array.isArray(ranked)) return 'Deliver ' + guard.outputList + ' as the requested list.'
  const canonical = (value: string) => ' ' + value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' '
  const blocked = rejected.map(canonical)
  for (const row of ranked) {
    const ids = guard.identifiers.map(field => row?.[field]).filter(value => typeof value === 'string' && value.trim() || typeof value === 'number')
    if (!ids.length) return 'Provide an available source identifier or label for each delivered choice.'
    // Prefer the caller's first stable identifier. A family name can also occur inside a rejected subtype.
    const id = String(ids[0]), key = canonical(id)
    const matches = blocked.some(item => item === key || /[0-9]/.test(id) && item.includes(key))
    if (key.trim() && matches) return 'The delivered list still contains a rejected identifier: ' + id
  }
}
