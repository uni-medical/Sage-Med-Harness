// LOCKED: false
import {nativePluginBinding} from '../../core/catalog/dsh-native-entries.js'
import assert from 'node:assert/strict'
import {parseDocument, stringify} from 'yaml'
import type {ComponentType} from '../../core/catalog/marketplace-types.js'
import type {EntryInstallRequest} from '../../core/catalog/entry-index.js'

export type Json = null | boolean | number | string | Json[] | {[key: string]: Json}
export type JsonObject = {[key: string]: Json}
import {mechanismNames, parseEntryHarness, type MechanismName, type EntryHarness} from '../create/entry-harness.js'
export {mechanismNames, type MechanismName} from '../create/entry-harness.js'
export const MAX_HARNESS_ENTRIES = 100
export interface Mechanism {
  entries?: HarnessEntry[]; entryConfig?: Record<string, JsonObject>
  plugin?: string; plugins?: string[]; config?: JsonObject
  persona?: string; policy?: string; metrics?: string[]; evaluator?: {plugin: string; config?: JsonObject} | null
}
export interface HarnessEntry {
  type: ComponentType; entryId: string; source: {repository: string; revision: string}
  harness?: EntryHarness; entryDigest?: string; install?: EntryInstallRequest
}
export interface HarnessManifest {
  schemaVersion: 1; kind: 'dsh-med-metaharness'; id: string; revision: number; status: 'draft'
  compatibility: {dshRevision?: string; dshVersion?: string; inventoryRevision?: string; inventorySnapshot?: string}
  task: {query: string; instructions: string}
  environment: {entries: HarnessEntry[]}
  mechanisms: Record<MechanismName, Mechanism>
  dsh: {baseProfile: string; bundle: {name: string; version: string}; preset: string | null}
  launch: {mode: 'subprocess' | 'in-process'; profile: string; providerName: string; toolName: string; deployment: {dshHome: string; workingDirectory?: string} | null}
  outputs: {required: string[]; evidenceFields?: string[]}
  pending: string[]
  review?: HarnessReview | null
  provenance?: {createdAt: string; updatedAt: string; reason: string; selection: 'agent' | 'planner'; gaps: string[]}
}
export interface DecisionGuard {stage: string; tool: string; rejectedField: string; outputList: string; identifiers: string[]}
export interface HarnessReview {
  mechanisms: Record<MechanismName, {action: 'keep' | 'configure' | 'replace'; reason: string; check: string}>
  checks: string[]
  mcpToolScope?: 'selected'
  responseFormat?: 'json-object'
  responseKeys?: Record<string, string[]>
  decisionGuard?: DecisionGuard
  retrievalReview?: boolean
  componentUse?: ComponentUse[]
  stages?: string[]
  primaryCheck?: string
  limits: {maxReportedTokens: number | null; maxElapsedMs: number | null; maxFailedCompactions: number; maxRepeatedToolCalls: number}
  maxRevisions: number
}
export interface ComponentUse {
  entryId: string
  stage?: string
  use: 'required' | 'optional'
  purpose: string
  checkId?: string
}

export function checkName(value: unknown): string {
  const name = text(value, 'check identifier', 80)
  assert(/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(name) && !['constructor', 'prototype'].includes(name), 'invalid check identifier')
  return name
}

/** 数据：宿主的执行前评估；算法：要求四类机制、验收检查和明确效率阈值，不代替宿主判断。 */
export function parseHarnessReview(value: unknown): HarnessReview {
  assertJson(value)
  const r = object(value, ['mechanisms', 'checks', 'componentUse', 'mcpToolScope', 'responseFormat', 'responseKeys', 'decisionGuard', 'retrievalReview', 'stages', 'primaryCheck', 'limits', 'maxRevisions'])
  const mechanisms = object(r.mechanisms, mechanismNames)
  for (const name of mechanismNames) {
    const m = object(mechanisms[name], ['action', 'reason', 'check'])
    assert(m.action === 'keep' || m.action === 'configure' || m.action === 'replace', 'invalid mechanism review action')
    text(m.reason, 'mechanism reason', 1200); text(m.check, 'mechanism check', 1200)
  }
  assert(Array.isArray(r.checks) && r.checks.length > 0 && r.checks.length <= 20, 'review requires quality checks')
  r.checks.forEach(c => text(c, 'quality check', 1200))
  if (r.mcpToolScope !== undefined) assert(r.mcpToolScope === 'selected', 'unknown mcpToolScope')
  if (r.responseFormat !== undefined) assert(r.responseFormat === 'json-object', 'unknown responseFormat')
  if (r.retrievalReview !== undefined) assert(typeof r.retrievalReview === 'boolean', 'retrievalReview must be boolean')
  if (r.primaryCheck !== undefined) checkName(r.primaryCheck)
  const declaredStages = r.stages === undefined ? undefined : strings(r.stages, 'stages').map(identifier)
  if (declaredStages) assert(declaredStages.length, 'stages cannot be empty')
  if (r.decisionGuard !== undefined) {
    const guard = object(r.decisionGuard, ['stage','tool','rejectedField','outputList','identifiers'])
    assert(r.responseFormat === 'json-object' && declaredStages?.includes(identifier(guard.stage)), 'decisionGuard requires JSON and a declared stage')
    for (const field of [guard.tool, guard.rejectedField, guard.outputList]) checkName(field)
    assert(Array.isArray(guard.identifiers) && guard.identifiers.length > 0 && guard.identifiers.length <= 5 && new Set(guard.identifiers).size === guard.identifiers.length, 'invalid decisionGuard identifier fields')
    guard.identifiers.forEach(checkName)
  }
  if (r.responseKeys !== undefined) {
    assert(r.responseFormat === 'json-object' && r.responseKeys && typeof r.responseKeys === 'object' && !Array.isArray(r.responseKeys), 'responseKeys requires JSON object output')
    const fields = Object.entries(r.responseKeys)
    assert(fields.length > 0 && fields.length <= 21, 'invalid responseKeys stages')
    for (const [stage, keys] of fields) {
      assert(stage === '*' || declaredStages?.includes(stage), 'responseKeys must name a declared stage or *')
      assert(Array.isArray(keys) && keys.length > 0 && keys.length <= 40 && new Set(keys).size === keys.length, 'invalid responseKeys field list')
      for (const key of keys) checkName(key)
    }
  }
  if (r.componentUse !== undefined) {
    assert(Array.isArray(r.componentUse) && r.componentUse.length <= 100, 'invalid componentUse')
    const stages = new Map<string, Set<string>>()
    for (const item of r.componentUse) {
      const rule = object(item, ['entryId', 'stage', 'use', 'purpose', 'checkId'])
      const id = text(rule.entryId, 'component ID', 1200)
      const stage = rule.stage === undefined ? '*' : identifier(rule.stage)
      if (declaredStages && stage !== '*') assert(declaredStages.includes(stage), 'component stage is not declared')
      const seen = stages.get(id) ?? new Set<string>()
      assert(!seen.has(stage) && !seen.has('*') && !(stage === '*' && seen.size), 'overlapping component stages')
      seen.add(stage); stages.set(id, seen)
      assert(rule.use === 'required' || rule.use === 'optional', 'invalid component use')
      text(rule.purpose, 'component purpose', 600)
      if (rule.checkId !== undefined) {
        checkName(rule.checkId)
        assert(rule.checkId !== r.primaryCheck, 'component check and task primary check must be distinct')
      }
    }
  }
  const limits = object(r.limits, ['maxReportedTokens', 'maxElapsedMs', 'maxFailedCompactions', 'maxRepeatedToolCalls'])
  for (const key of ['maxReportedTokens', 'maxElapsedMs', 'maxFailedCompactions', 'maxRepeatedToolCalls']) {
    const value = limits[key]
    if (value === null && ['maxReportedTokens', 'maxElapsedMs'].includes(key)) continue
    assert(Number.isSafeInteger(value) && Number(value) >= 0, 'invalid review limit: ' + key)
  }
  assert(r.maxRevisions === 0 || r.maxRevisions === 1, 'maxRevisions must be 0 or 1')
  return structuredClone(r) as unknown as HarnessReview
}

/** 数据：外部 JSON；算法：递归拒绝原型键、非有限数、过深结构和超大声明。 */
export function assertJson(value: unknown, depth = 0): asserts value is Json {
  assert(depth <= 24, 'JSON nesting exceeds 24')
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return
  if (typeof value === 'number') {assert(Number.isFinite(value), 'JSON number must be finite'); return}
  assert(value && typeof value === 'object', 'expected JSON value')
  if (Array.isArray(value)) {assert(value.length <= 1000, 'JSON array too large'); for (const item of value) assertJson(item, depth + 1); return}
  assert(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null, 'expected plain JSON object')
  for (const [key, item] of Object.entries(value)) {
    assert(!['__proto__', 'prototype', 'constructor'].includes(key), 'unsafe JSON key')
    assertJson(item, depth + 1)
  }
}
/** Reject non-finite numbers and duplicate member names at any depth. */
export function parseUnambiguousJson(source: string): unknown {
  assert(typeof source === 'string', 'expected JSON text')
  let retained = 0
  const value: unknown = JSON.parse(source, (_key, item: unknown) => {
    assert(typeof item !== 'number' || Number.isFinite(item), 'JSON numbers must be finite')
    if (item && typeof item === 'object' && !Array.isArray(item)) retained += Object.keys(item).length
    return item
  })
  // JSON.parse has already checked the grammar. Each colon outside a string
  // introduces one member. A duplicate (even an escaped spelling) discards
  // at least one member, and parsing never creates additional members.
  let declared = 0
  let quoted = false
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch === '\\') i++ // escaped character in a valid JSON string
    else if (ch === '"') quoted = !quoted
    else if (!quoted && ch === ':') declared++
  }
  assert(declared === retained, 'invalid JSON or duplicate keys')
  return value
}
/** 数据：对象及字段约定；算法：拒绝未知字段，以免拼写错误被静默忽略。 */
export function object(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'expected object')
  if (keys) assert(Object.keys(value).every(key => keys.includes(key)), 'unknown field: ' + Object.keys(value).filter(key => !keys.includes(key)).join(', '))
  return value as Record<string, unknown>
}
/** 数据：用户文本；算法：约束大小、空值与控制字符。 */
export function text(value: unknown, label: string, max = 16000): string {
  assert(typeof value === 'string' && value.trim() && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value), 'invalid ' + label)
  return value
}
/** 数据：名称；算法：限制为可安全组成目录和 DSH 标识的单段名字。 */
export function identifier(value: unknown): string {
  const result = text(value, 'identifier', 80)
  assert(/^[a-z][a-z0-9_-]{0,79}$/.test(result), 'identifier must be lowercase letters, digits, underscore or hyphen')
  return result
}
/** 数据：字符串数组；算法：验证唯一性与数量。 */
function strings(value: unknown, label: string): string[] {
  assert(Array.isArray(value) && value.length <= 100, 'invalid ' + label)
  const result = value.map(item => text(item, label))
  assert(new Set(result).size === result.length, 'duplicate ' + label)
  return result
}
/** 数据：插件模块名；算法：接收固定 DSH 包名或带内容摘要的本地论文插件引用。 */
export function pluginName(value: unknown): string {
  const result = text(value, 'plugin', 240)
  assert(/^@deepseek-ai\/dsh-[a-z0-9-]+$/.test(result) || /^paper2plugin:[a-z][a-z0-9_-]{0,79}@[a-f0-9]{64}$/.test(result), 'plugin must be a DSH package or pinned paper2plugin reference')
  return result
}
/** 数据：机制配置；算法：保留原生参数，仅验证公共字段和固定实现引用。 */
export function parseMechanism(value: unknown): Mechanism {
  const m = object(value, ['plugin', 'plugins', 'config', 'persona', 'policy', 'metrics', 'evaluator', 'entries', 'entryConfig'])
  assert(Boolean(m.plugin) !== Boolean(m.plugins), 'mechanism requires plugin or plugins')
  if (m.plugin !== undefined) pluginName(m.plugin)
  if (m.plugins !== undefined) {const names = strings(m.plugins, 'plugins'); assert(names.length > 0, 'empty plugins'); names.forEach(pluginName)}
  if (m.entries !== undefined) assert(Array.isArray(m.entries) && m.entries.length <= MAX_HARNESS_ENTRIES, 'invalid mechanism entries')
  if (m.entryConfig !== undefined) for (const [id, config] of Object.entries(object(m.entryConfig))) {
    assert((m.entries as HarnessEntry[] | undefined)?.some(e => e.entryId === id), 'configuration requires a selected mechanism Entry'); object(config); assertJson(config)
  }
  if (m.config !== undefined) {object(m.config); assertJson(m.config)}
  if (m.persona !== undefined) text(m.persona, 'persona')
  if (m.policy !== undefined) assert(m.policy === 'inherit-child-profile', 'permissions policy must inherit-child-profile; configure actual plugins explicitly')
  if (m.metrics !== undefined) strings(m.metrics, 'metrics')
  if (m.evaluator !== undefined && m.evaluator !== null) {
    const e = object(m.evaluator, ['plugin', 'config']); pluginName(e.plugin)
    if (e.config !== undefined) {object(e.config); assertJson(e.config)}
  }
  return structuredClone(m) as unknown as Mechanism
}
/** 数据：未知 YAML 对象；算法：校验协议、来源固定引用、机制与委派边界，不将声明当作运行成功。 */
export function parseManifest(value: unknown): HarnessManifest {
  assertJson(value)
  assert(Buffer.byteLength(JSON.stringify(value)) <= 2 * 1024 * 1024, 'manifest exceeds 2 MiB')
  const h = object(value, ['schemaVersion', 'kind', 'id', 'revision', 'status', 'compatibility', 'task', 'environment', 'mechanisms', 'dsh', 'launch', 'outputs', 'pending', 'provenance', 'review'])
  assert(h.schemaVersion === 1 && h.kind === 'dsh-med-metaharness' && h.status === 'draft', 'invalid manifest header')
  identifier(h.id); assert(Number.isSafeInteger(h.revision) && Number(h.revision) >= 1, 'invalid revision')
  const compatibility = object(h.compatibility, ['dshRevision', 'dshVersion', 'inventoryRevision', 'inventorySnapshot'])
  for (const [key, item] of Object.entries(compatibility)) assert(key === 'dshVersion' ? /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(text(item, key, 80)) : typeof item === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item), 'invalid compatibility ' + key)
  const task = object(h.task, ['query', 'instructions']); text(task.query, 'task query', 1200); text(task.instructions, 'task instructions', 24000)
  const environment = object(h.environment, ['entries']); assert(Array.isArray(environment.entries) && environment.entries.length <= MAX_HARNESS_ENTRIES, 'invalid entries')
  const mechanisms = object(h.mechanisms, mechanismNames)
  mechanismNames.forEach(name => parseMechanism(mechanisms[name]))
  const selected = [{role: 'environment', entries: environment.entries}, ...mechanismNames.map(role => ({role, entries: (mechanisms[role] as Mechanism).entries ?? []}))]
  assert(selected.reduce((n, g) => n + g.entries.length, 0) <= MAX_HARNESS_ENTRIES, 'too many selected Entries')
  const ids = new Set<string>()
  for (const group of selected) for (const value of group.entries) {
    const e = object(value, ['type', 'entryId', 'source', 'entryDigest', 'install', 'harness'])
    assert(typeof e.type === 'string' && ['skill', 'mcp', 'cli', 'dsh-plugin'].includes(e.type), 'invalid Entry type')
    const harness = e.harness === undefined ? undefined : parseEntryHarness(e.harness, e.type)
    assert((harness?.role ?? 'environment') === group.role, 'Entry is selected under the wrong Harness role')
    const id = text(e.entryId, 'entryId', 1200); assert(id.startsWith(e.type + ':') && !ids.has(id), 'duplicate or mismatched Entry'); ids.add(id)
    const source = object(e.source, ['repository', 'revision']); text(source.repository, 'source repository', 2000)
    assert(typeof source.revision === 'string' && /^(?:[a-f0-9]{40}|sha256:[a-f0-9]{64})$/.test(source.revision), 'Entry source must be immutable')
    if (e.entryDigest !== undefined) assert(typeof e.entryDigest === 'string' && /^[a-f0-9]{64}$/.test(e.entryDigest), 'invalid Entry digest')
    if (e.install !== undefined) {
      const install = object(e.install, ['source', 'type', 'profile', 'serverName', 'mcpToolSelection', 'mcpExpectedTool'])
      text(install.source, 'install source', 4000); assert(install.type === e.type, 'install type mismatch')
      if (install.profile !== undefined) text(install.profile, 'install profile', 1000)
      if (install.serverName !== undefined) text(install.serverName, 'server name', 200)
      if (install.mcpToolSelection !== undefined) {const s = object(install.mcpToolSelection, ['adapter', 'name']); assert(s.adapter === 'tooluniverse-structured-config-v1', 'unknown selection adapter'); text(s.name, 'tool selection')}
      if (install.mcpExpectedTool !== undefined) {
        const tool = text(install.mcpExpectedTool, 'expected MCP Tool', 512)
        assert(e.type === 'mcp' && install.mcpToolSelection === undefined && tool === tool.trim() && !/[\x00-\x1f\x7f]/.test(tool), 'invalid expected MCP Tool')
      }
    }
  }
  const replacements = selected.flatMap(g => g.entries.flatMap(e => (e as HarnessEntry).harness?.replaces ?? []))
  assert(new Set(replacements).size === replacements.length, 'multiple Entries replace the same mechanism')
  for (const group of selected) for (const value of group.entries) {
    const e = value as HarnessEntry, binding = nativePluginBinding(e.install?.source ?? '')
    if (binding) {
      assert(e.type === 'dsh-plugin' && e.harness?.role === binding.role && e.entryId === 'dsh-plugin:deepseek-ai/deepseek-harness/' + binding.name.split('/')[1], 'native Entry identity or role mismatch')
      assert(!replacements.includes(binding.name), 'native Entry and its replacement cannot both be selected')
      if (binding.role === 'orchestration') {
        const m = mechanisms.orchestration as Mechanism, names = m.plugins ?? [m.plugin!]
        assert(names.length === 1 && names[0] === binding.name, 'native orchestration Entry conflicts with configured control plugin')
      }
    }
  }
  const dsh = object(h.dsh, ['baseProfile', 'bundle', 'preset']); identifier(dsh.baseProfile)
  const bundle = object(dsh.bundle, ['name', 'version'])
  assert(typeof bundle.name === 'string' && /^@local\/[a-z][a-z0-9-]{0,100}$/.test(bundle.name), 'bundle must use @local namespace')
  assert(typeof bundle.version === 'string' && /^\d+\.\d+\.\d+$/.test(bundle.version), 'invalid bundle version')
  if (dsh.preset !== null) identifier(dsh.preset)
  const launch = object(h.launch, ['mode', 'profile', 'providerName', 'toolName', 'deployment'])
  assert(launch.mode === 'subprocess' || launch.mode === 'in-process', 'invalid launch mode')
  for (const name of ['profile', 'providerName', 'toolName']) identifier(launch[name])
  if (launch.mode === 'subprocess') assert(dsh.preset === null, 'SDK subprocess uses Host composition; independent preset selection is not supported')
  if (launch.mode === 'in-process') assert(dsh.preset !== null, 'in-process mode requires a preset')
  if (launch.deployment !== null) {const d = object(launch.deployment, ['dshHome', 'workingDirectory']); text(d.dshHome, 'DSH home', 4000); if (d.workingDirectory !== undefined) text(d.workingDirectory, 'working directory', 4000)}
  const outputs = object(h.outputs, ['required', 'evidenceFields']); assert(strings(outputs.required, 'required outputs').length > 0, 'required outputs cannot be empty')
  if (outputs.evidenceFields !== undefined) strings(outputs.evidenceFields, 'evidence fields')
  strings(h.pending, 'pending items')
  if (h.review !== undefined && h.review !== null) {
    const review = parseHarnessReview(h.review)
    for (const rule of review.componentUse ?? []) assert(ids.has(rule.entryId), 'componentUse requires a selected Entry: ' + rule.entryId)
  }
  if (h.provenance !== undefined) {
    const p = object(h.provenance, ['createdAt', 'updatedAt', 'reason', 'selection', 'gaps'])
    for (const name of ['createdAt', 'updatedAt']) assert(typeof p[name] === 'string' && Number.isFinite(Date.parse(p[name])), 'invalid provenance date')
    text(p.reason, 'reason'); assert(p.selection === 'agent' || p.selection === 'planner', 'invalid selection source'); strings(p.gaps, 'capability gaps')
  }
  return structuredClone(h) as unknown as HarnessManifest
}
/** 数据：YAML 字节；算法：拒绝重复键、别名膨胀与自定义标签，再校验声明。 */
export function readManifestYaml(content: string): HarnessManifest {
  assert(Buffer.byteLength(content) <= 2 * 1024 * 1024, 'manifest exceeds 2 MiB')
  const doc = parseDocument(content, {uniqueKeys: true, strict: true})
  assert(!doc.errors.length && !doc.warnings.length, 'invalid YAML: ' + [...doc.errors, ...doc.warnings].map(e => e.message).join('; '))
  return parseManifest(doc.toJS({maxAliasCount: 0}))
}
/** 数据：有效声明；算法：固定 YAML 输出，保留独立的运行状态。 */
export function manifestYaml(manifest: HarnessManifest): string {
  return '# LOCKED: false\n' + stringify(parseManifest(manifest), {lineWidth: 0, aliasDuplicateObjects: false})
}
/** 数据：局部配置补丁与原对象；算法：递归合并对象，数组整体替换，拒绝原型键。 */
export function mergeJson(base: Json, patch: Json): Json {
  assertJson(patch)
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return structuredClone(patch)
  const next: JsonObject = base && typeof base === 'object' && !Array.isArray(base) ? structuredClone(base) : {}
  for (const [key, value] of Object.entries(patch)) next[key] = mergeJson(next[key] ?? null, value)
  return next
}
export const defaultRequiredOutputs = ['任务结果', '证据与未解决项'] as const

/** 数据：无额外机制要求的新任务；算法：明确沿用 ReAct、会话压缩和子 Profile 权限，评价器保持未配置。 */
export function defaultMechanisms(): HarnessManifest['mechanisms'] {
  return {
    orchestration: {plugin: '@deepseek-ai/dsh-agent-loop', config: {agents: [], maxParallelToolCalls: 1}},
    contextMemory: {plugins: ['@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-session-persistence-jsonl'], persona: '依据实际工具结果和来源完成任务，保留证据与未解决项。'},
    permissions: {plugins: ['@deepseek-ai/dsh-sandbox-policy', '@deepseek-ai/dsh-permission-presets', '@deepseek-ai/dsh-user-approval'], policy: 'inherit-child-profile'},
    evaluationFeedback: {plugins: ['@deepseek-ai/dsh-session-persistence-jsonl'], metrics: ['input_tokens', 'output_tokens'], evaluator: null},
  }
}

/** Use the same task and deliverable instructions for Host and Agent composition. */
export function harnessPersonaPrefix(harness: HarnessManifest, configuredPrefix?: string): string {
  const parts = [configuredPrefix, harness.mechanisms.contextMemory.persona, harness.task.instructions]
  const deduped: string[] = []
  for (const part of parts) if (part?.trim() && !deduped.some(previous => previous.includes(part))) deduped.push(part)
  const requiredOutputs = harness.outputs.required.join('、')
  const outputGuidance = harness.outputs.required.length === defaultRequiredOutputs.length &&
    defaultRequiredOutputs.every(output => harness.outputs.required.includes(output))
    ? '遵守当前任务明确指定的回复格式。任务限定字段或禁止附加文字时，只在允许的字段和形式内交付。任务允许说明时，默认给出' + requiredOutputs + '。'
    : '输出要求：' + requiredOutputs
  return [...deduped, outputGuidance].join('\n\n')
}

/** 数据：完整声明；算法：统一枚举能力环境和运行机制中的固定 Entry。 */
export function selectedHarnessEntries(h: HarnessManifest): HarnessEntry[] {
  return [...h.environment.entries, ...mechanismNames.flatMap(k => h.mechanisms[k].entries ?? [])]
}
