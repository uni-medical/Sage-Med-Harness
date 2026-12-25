// LOCKED: false
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync, lstatSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import type {CatalogUnitEntry} from '../entry/entry-index.js'
import type {CapabilityRegistry} from '../relations/capability-registry.js'
import {mechanismPlugins, type MechanismName} from '../authoring/entry-harness.js'
import {readIntakeFile} from '../entry/entry-intake-state.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'

interface NativeSourcePackage {
  name: string; version: string; configurationKeys: string[]
  sourcePath: string; tarball: string; integrity: string; sha256: string; files: Record<string, string>
}
interface NativeFacts {schemaVersion: 1; kind: string; source: {repository: string; revision: string}; packages: NativeSourcePackage[]}
// 数据：维护者审核的用途映射；算法：与上游发布事实分开，固定每个原生插件的角色和中文说明。
const nativePolicy: Record<string, {role: MechanismName; description: string}> = {
  "@deepseek-ai/dsh-agent-loop": {
    "role": "orchestration",
    "description": "执行编排：默认 Agent 循环，管理工具调用与子 Agent。"
  },
  "@deepseek-ai/dsh-system-prompt": {
    "role": "contextMemory",
    "description": "上下文：组装系统提示和任务角色说明。"
  },
  "@deepseek-ai/dsh-compaction-basic": {
    "role": "contextMemory",
    "description": "上下文压缩：调整触发阈值、预留 token、摘要长度与失败重试。"
  },
  "@deepseek-ai/dsh-session-persistence-jsonl": {
    "role": "contextMemory",
    "description": "会话记忆：持久化会话事件，供恢复和评价反馈审计。"
  },
  "@deepseek-ai/dsh-sandbox-policy": {
    "role": "permissions",
    "description": "权限治理：决定工具调用的沙箱执行策略。"
  },
  "@deepseek-ai/dsh-permission-presets": {
    "role": "permissions",
    "description": "权限治理：选择 DSH 权限预设。"
  },
  "@deepseek-ai/dsh-user-approval": {
    "role": "permissions",
    "description": "权限治理：处理需要用户确认的操作。"
  }
}
type NativePackage = NativeSourcePackage & {role: MechanismName; description: string}
const packageRoot = resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..')
/** 数据：包根目录；算法：返回固定的原生源事实入口。 */
export const nativeSourcePath = (root = packageRoot): string => join(root, 'data/sources/dsh-native-runtime.json')

/** 数据：固定原生发布来源；算法：读取有限的普通文件，拒绝未知插件、重复身份、浮动版本和危险路径。 */
export function nativeSourceFacts(root = packageRoot): NativeFacts | undefined {
  const path = nativeSourcePath(root)
  let bytes: Buffer
  try {
    const stat = lstatSync(path); assert(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 1024 * 1024, 'invalid native source facts file')
    bytes = readFileSync(path)
  } catch (error) {if (root !== packageRoot && (error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error}
  const f = JSON.parse(bytes.toString('utf8')) as NativeFacts
  assert(f.schemaVersion === 1 && f.kind === 'dsh-native-source-facts' && f.source.repository === 'https://github.com/deepseek-ai/deepseek-harness' && /^[a-f0-9]{40}$/.test(f.source.revision), 'invalid native source revision')
  assert(Array.isArray(f.packages) && f.packages.length === 7 && new Set(f.packages.map(p => p.name)).size === 7, 'invalid native package scope')
  for (const p of f.packages) {
    const policy = nativePolicy[p.name]
    assert(policy && mechanismPlugins[policy.role].includes(p.name) && (p.version === '0.2.2-rc.2' || p.version === '0.3.0-rc.4'), 'unsupported native package')
    assert(/^packages\/(?:[a-z0-9-]+\/)*[a-z0-9-]+$/.test(p.sourcePath), 'invalid native source path')
    assert(Array.isArray(p.configurationKeys) && p.configurationKeys.every(k => /^[A-Za-z][A-Za-z0-9]*$/.test(k)), 'invalid native configuration description')
    assert(/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(p.integrity) && /^[a-f0-9]{64}$/.test(p.sha256), 'invalid native artifact digest')
    assert(p.tarball === `https://registry.npmjs.org/${p.name}/-/${p.name.split('/')[1]}-${p.version}.tgz`, 'invalid native artifact URL')
    assert(p.files && p.files['package.json'] && p.files['lib/index.js'] && Object.entries(p.files).every(([path, hash]) => path.split('/').every(part => /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..') && /^[a-f0-9]{64}$/.test(hash)), 'invalid native file manifest')
  }
  return f
}

/** 数据：可能为包名或目录 ID 的引用；算法：把七个受管原生插件的 npm 包名映射为统一目录 Entry ID。 */
export function resolveNativeEntryId(id: string): string {
  if (Object.hasOwn(nativePolicy, id)) return 'dsh-plugin:deepseek-ai/deepseek-harness/' + id.split('/')[1]
  return id
}

/** 数据：已审源事实；算法：每个原生插件生成一个普通 Plugin Entry，基础与新增共用检索和选择协议。 */
export function nativePluginEntries(root = packageRoot): CatalogUnitEntry[] {
  const facts = nativeSourceFacts(root)
  return (facts?.packages ?? []).map(source => ({...source, ...nativePolicy[source.name]!})).map(p => ({schemaVersion: 1, id: 'dsh-plugin:deepseek-ai/deepseek-harness/' + p.name.split('/')[1],
    type: 'dsh-plugin', provider: 'dsh-plugin:deepseek-ai/deepseek-harness', name: p.name,
    description: p.description + (p.configurationKeys.length ? ' 可配置项：' + p.configurationKeys.join('、') + '。' : '配置须遵循固定版本的原生接口。') + ' 复用 DSH ' + p.version + ' 基线实例，原生配置检查不代表任务效果。',
    source: {...facts!.source}, evidence: [p.sourcePath + '/package.json', p.sourcePath + '/src/index.ts', 'sha256:' + p.sha256],
    categories: ['dsh-native', p.role, ...(p.name.endsWith('session-persistence-jsonl') ? ['evaluationFeedback'] : [])],
    trust: 'formal', componentId: p.name, sourceName: p.name, harness: {role: p.role},
    install: {source: `dsh-native:${p.name}@${p.version}`, installability: 'ready', verification: 'source-reviewed', requiresAllowUnreviewed: false}}))
}

/** Select only published intake Entries absent from the archived capability graph. */
export function missingPublishedImplementations(registry: CapabilityRegistry, products: CatalogUnitEntry[], intakeIds: ReadonlySet<string>): CatalogUnitEntry[] {
  const present = new Set(registry.implementations.map(entry => entry.id))
  return products.filter(entry => intakeIds.has(entry.id) && !present.has(entry.id))
}

/** Project local runtime plugins and reviewed intake metadata while retaining the archived graph for evidence checks. */
export function withNativePluginRegistry(registry: CapabilityRegistry, entries = nativePluginEntries(), intake: CatalogUnitEntry[] = []): CapabilityRegistry {
  if (!entries.length && !intake.length) return registry
  assert(!registry.runtimeEntries, 'native plugin projection already applied')
  const next = structuredClone(registry), existing = new Set(next.implementations.map(e => e.id))
  for (const e of entries) {
    assert(!existing.has(e.id), 'native plugin Entry collision'); existing.add(e.id)
    const claim = {domain: 'agent-harness', subdomain: e.harness!.role, task: e.description, inputs: [], outputs: [], database: []}
    const id = 'cap:' + snapshotDigest([e.id, e.type, e.source.repository.toLowerCase(), e.source.revision, e.componentId, null, e.sourceName, claim.task]).slice(0, 40)
    next.capabilities.push({id, implementationId: e.id, ...claim, contractDigest: snapshotDigest(claim)})
    next.implementations.push({id: e.id, semanticId: e.id, type: e.type, name: e.name, description: e.description, tags: e.categories, source: e.source,
      componentId: e.componentId, selection: null, callable: true, planned: false, capabilities: [id], harness: e.harness!})
  }
  for (const e of intake) {
    assert(!existing.has(e.id), 'published intake Entry collision'); existing.add(e.id)
    next.implementations.push({id: e.id, semanticId: e.id, type: e.type, name: e.name, description: e.description,
      tags: e.categories, source: e.source, componentId: e.componentId, selection: e.selection ?? null,
      callable: e.trust === 'formal' && e.install !== undefined, planned: false, capabilities: [], ...(e.harness ? {harness: e.harness} : {})})
  }
  const added = [...entries, ...intake]
  next.runtimeEntries = {entryIds: added.map(e => e.id), digest: snapshotDigest(entries), baseDigest: snapshotDigest(registry),
    ...(intake.length ? {intakeIds: intake.map(e => e.id)} : {})}
  return next
}

/** 数据：运行时原生投影；算法：移除派生节点并核对原图摘要，避免把新节点伪装成历史关系证据。 */
export function withoutNativePluginRegistry(registry: CapabilityRegistry): CapabilityRegistry {
  if (!registry.runtimeEntries) return registry
  const {runtimeEntries, ...body} = registry, ids = new Set(runtimeEntries.entryIds)
  const original = {...body, implementations: body.implementations.filter(e => !ids.has(e.id)), capabilities: body.capabilities.filter(c => !ids.has(c.implementationId))}
  assert(snapshotDigest(original) === runtimeEntries.baseDigest, 'native plugin base registry changed')
  return original
}

/** 数据：安装引用；算法：仅解析固定清单中的确切发布版本，未知原生来源立即失败。 */
export function nativePluginBinding(source: string): NativePackage | undefined {
  if (!source.startsWith('dsh-native:')) return
  const found = nativeSourceFacts()!.packages.find(p => source === `dsh-native:${p.name}@${p.version}`)
  assert(found, 'unknown or unpinned native plugin source')
  return {...found, ...nativePolicy[found.name]!}
}

/** 数据：实际运行目录与固定发布物；算法：逐文件核验原生插件，返回可绑定到装配回执的证据。 */
export async function verifyNativePlugin(source: string, modules: string) {
  const p = nativePluginBinding(source); assert(p, 'not a native plugin')
  const directory = join(modules, p.name), files = []
  for (const [relative, expected] of Object.entries(p.files)) {
    const path = join(directory, relative), bytes = await readIntakeFile(path, false, 8 * 1024 * 1024)
    assert(bytes && createHash('sha256').update(bytes).digest('hex') === expected, 'native plugin content changed: ' + p.name + '/' + relative)
    files.push({path, sha256: expected})
  }
  return {source, packageName: p.name, version: p.version, artifactSha256: p.sha256, files}
}
