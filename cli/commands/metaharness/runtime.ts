// LOCKED: false
import {nativePluginBinding, verifyNativePlugin} from '../../core/catalog/dsh-native-entries.js'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {appendFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {parseDocument, stringify} from 'yaml'
import {assertIntakePath, intakeHash, readIntakeFile} from '../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {installComponent, type InstallOutcome} from '../../core/installer/engine/index.js'
import {generatedPluginArtifact, resolveGeneratedPlugin} from '../create/generated-plugin-install.js'
import {loadUserInventoryContents} from '../../core/catalog/user-inventory.js'
import {run} from '../../core/shared/process.js'
import {verifiedPaperPlugin} from '../create/paper2plugin/index.js'
import {defaultMechanisms, harnessPersonaPrefix, identifier, mechanismNames, object, parseUnambiguousJson, selectedHarnessEntries, text, type HarnessManifest, type DecisionGuard, type Json, type JsonObject} from './manifest.js'
import {atomicWrite, currentRunProcess, harnessDirectory, harnessStoreRoot, loadHarnessRevision, loadStoredHarness, reconcileInterruptedRun, withHarnessLock} from './store.js'
import {effectiveHarnessTimeout, inheritedTimeoutMs, loadSettings, parseSettings, saveSettings, type HarnessSettings} from './settings.js'
import {resolveHarnessEntries} from './generate.js'
import {feedbackIteration} from './feedback.js'
import {assessEfficiency, summarizeExecution} from './review.js'
import {runtimeDecisionGuidance, hostExecutionGuidance, retrievalReviewGuidance} from './guidance.js'
import {decisionConflict, componentParticipation, installedMcpTool, hasRequiredRuntimeControl, stageComponents, unselectedMcpTools} from './participation.js'
import {checkFieldRules, prepareFieldRules, type FieldRules} from './field-rules.js'

const DSH_VERSION = '0.3.0-rc.4'
const SUPPORTED_DSH_VERSION = /^0\.(?:2\.2(?:-(?:alpha\.[23]|rc\.[1-5]))?|2\.3-alpha\.[1-4]|3\.0-(?:alpha\.1|rc\.[1-4]))$/
export function isSupportedDshVersion(version: unknown): version is string {
  return typeof version === 'string' && SUPPORTED_DSH_VERSION.test(version)
}
const DEFAULT_CONTEXT_WINDOW = 131072
const SDK_STARTUP_TIMEOUT_MS = 60_000
export const hostCompactionConfig = {thresholdRatio: 0.75, headroomTokens: 16384, maxTokens: 8192, retainTokens: 8192, compactionRetries: 1, maxOverflowRetries: 1}

/** 数据：生效压缩配置与模型输出预算；算法：装配前核算实际触发阈值与可压缩空间，防止子会话发生压缩风暴。 */
export function validateChildCompactionConfig(config: Record<string, unknown>, maxTokens: number, contextWindow = Math.max(DEFAULT_CONTEXT_WINDOW, maxTokens * 2)): {thresholdTokens: number; retainTokens: number; compactableHeadroom: number} {
  const messageBudget = contextWindow - maxTokens
  assert(messageBudget > 0, `compaction pre-flight failed: maxTokens (${maxTokens}) >= contextWindow (${contextWindow})`)
  const headroomTokens = config.headroomTokens === undefined ? 65536 : config.headroomTokens
  const thresholdRatio = config.thresholdRatio === undefined ? 0.8 : config.thresholdRatio
  assert(typeof headroomTokens === 'number' && Number.isSafeInteger(headroomTokens) && headroomTokens >= 0, 'invalid compaction headroomTokens')
  assert(typeof thresholdRatio === 'number' && thresholdRatio > 0 && thresholdRatio <= 1, 'invalid compaction thresholdRatio')
  const pressureBudget = messageBudget - headroomTokens
  assert(pressureBudget > 0, `compaction pre-flight failed: maxTokens (${maxTokens}) + headroomTokens (${headroomTokens}) leaves no pressure budget in ${contextWindow}-token window`)
  const thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget))
  const retainRatio = config.retainRatio === undefined ? 0.16 : config.retainRatio
  const retainTokens = config.retainTokens !== undefined ? config.retainTokens
    : typeof retainRatio === 'number' && retainRatio >= 0 && retainRatio <= 1 ? Math.floor(messageBudget * retainRatio) : undefined
  assert(typeof retainTokens === 'number' && Number.isSafeInteger(retainTokens) && retainTokens >= 0, 'invalid compaction retainTokens or retainRatio')
  assert(retainTokens < thresholdTokens, `compaction pre-flight failed: retainTokens (${retainTokens}) >= thresholdTokens (${thresholdTokens})`)
  const compactableHeadroom = thresholdTokens - retainTokens
  const minHeadroom = Math.min(16384, Math.floor(messageBudget * 0.25))
  assert(compactableHeadroom >= minHeadroom, `compaction pre-flight failed: compactable headroom (${compactableHeadroom} = threshold ${thresholdTokens} - retain ${retainTokens}) < ${minHeadroom}; reduce headroomTokens or retainTokens to prevent compaction storms`)
  return {thresholdTokens, retainTokens, compactableHeadroom}
}

/** 数据：主 Profile 的原生插件映射；算法：显式限制压缩输出和预留，不修改子 Harness 或禁用压缩。 */
export async function hostCompactionPatch(settings: HarnessSettings) {
  validateChildCompactionConfig(hostCompactionConfig, settings.maxTokens, settings.contextWindow)
  const rows = await nativeRows(settings, 'sdk'), id = rows.get('@deepseek-ai/dsh-compaction-basic')
  assert(id, 'host base profile is missing compaction-basic')
  return [{id, config: {...hostCompactionConfig}}]
}
/** 数据：配置目录和实际安装结果；算法：把生成插件的固定材料与原生 Bundle 一并纳入运行前核对。 */
async function configurationPaths(profile: string, bundle: string, installations: Array<{outcome: InstallOutcome}>): Promise<string[]> {
  const paths = [join(profile, 'package.json'), join(profile, 'cordis.patch.yml'), join(bundle, 'package.json'), join(bundle, 'cordis.patch.yml')]
  for (const {outcome} of installations) if (outcome.plan.resolvedSource.startsWith('user-plugin:')) {
    const a = await resolveGeneratedPlugin(outcome.plan.resolvedSource)
    const directory = join(profile, 'node_modules', '@local/entry-' + a.digest.slice(0, 24))
    assert(outcome.installedPath === directory, 'generated Plugin installation path changed')
    for (const f of a.files) {
      const path = join(directory, f.path)
      assert((await readIntakeFile(path, false, 8 * 1024 * 1024))!.toString() === f.content, 'generated Plugin installed content changed')
      paths.push(path)
    }
    paths.push(...['package.json', 'cordis.patch.yml', '.dsh-med-owner.json'].map(f => join(directory, f)))
  }
  return paths
}
/** 数据：安装目录；算法：固定并核对 CLI/SDK 版本，在执行前验证 Node 运行条件。 */
export async function runtimePaths(settings: Pick<HarnessSettings, 'runtime'>) {
  const [major, minor, patch] = process.versions.node.split('.').map(Number)
  assert(major! > 24 || major === 24 && minor! >= 9, 'DSH requires Node.js >=24.9.0')
  const modules = join(settings.runtime, 'node_modules')
  let pinnedVersion: string | undefined
  for (const name of ['dsh', 'dsh-sdk-client']) {
    const p = JSON.parse((await readIntakeFile(join(modules, '@deepseek-ai', name, 'package.json'), false, 100000))!.toString('utf8'))
    assert(isSupportedDshVersion(p.version), 'Unsupported @deepseek-ai/' + name + ' version. Pin ' + DSH_VERSION + ' or 0.3.0-rc.4, for example.')
    if (pinnedVersion === undefined) pinnedVersion = p.version
    else assert(p.version === pinnedVersion, 'runtime @deepseek-ai/dsh and @deepseek-ai/dsh-sdk-client versions must match')
  }
  if (pinnedVersion?.startsWith('0.3.') || /^0\.2\.3-alpha\.[234]$/.test(pinnedVersion ?? '')) {
    const atLeast = (m: number, p: number) => minor! > m || minor === m && patch! >= p
    assert(major === 24 && atLeast(22, 3) || major === 26 && atLeast(13, 1) || major! > 26,
      'DSH ' + pinnedVersion + ' requires Node.js ^24.22.3 || >=26.13.1')
  }
  return {modules, bin: join(modules, '@deepseek-ai/dsh/lib/bin.js'), sdk: join(modules, '@deepseek-ai/dsh-sdk-client/lib/index.js')}
}
/** 数据：明确模型部署；算法：只生成凭据引用和固定模型目录，不写密钥。 */
export function modelPatch(settings: HarnessSettings, minimal = false, reasoningEffort?: 'off'|'high',
    retryPolicy: {mode:'normal';maxRetries:number;retryableCodes?:string[];
      backoff?:{initialDelayMs:number;maxDelayMs:number;jitterRatio:number}}={mode:'normal',maxRetries:0}): object[] {
  const effectiveWindow = settings.contextWindow ?? Math.max(DEFAULT_CONTEXT_WINDOW, settings.maxTokens * 2)
  // A non-reasoning PI model sends no switch. DeepSeek gateways can then enable
  // thinking by default, even for a short, schema-constrained batch response.
  const explicitEffort = reasoningEffort !== undefined
  const model = {id: settings.model, reasoningEfforts: explicitEffort ? {off: 'off', high: 'high'} : false,
    contextWindow: effectiveWindow, maxTokens: settings.maxTokens}
  const provider = {apiKeyEnv: settings.keyEnv, api: 'openai-completions', baseURL: settings.baseUrl,
    defaultMaxTokens: settings.maxTokens, defaultContextWindow: effectiveWindow,
    retryPolicy, models: [model],
    compat: {supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens',
      ...(explicitEffort ? {thinkingFormat: 'deepseek'} : {})}}
  const row = {id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: {providers: {'medical-model': provider}}}
  return [minimal ? {insert: [row]} : row]
}
/** 数据：原生基线；算法：选择官方 Bundle，拒绝把未知 Profile 当作已支持组合。 */
function baseBundles(base: string): string[] {
  assert(['sdk', 'sdk-minimal'].includes(base), 'current assembler supports sdk and sdk-minimal base profiles')
  return base === 'sdk' ? ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'] : ['@deepseek-ai/dsh-sdk-minimal']
}
/** 数据：原生 Profile 位置；算法：将会重写启动配置的操作串行化。 */
function profileStartupLock(home: string, profile: string): string {
  return join(home, 'profiles', '.' + profile + '.dsh-med-boot.lock')
}
/** 数据：基线补丁；算法：只读取行标识和名字，不执行 YAML 中的 JavaScript 标签。 */
export async function nativeRows(settings: Pick<HarnessSettings, 'runtime'>, base: string): Promise<Map<string, string>> {
  const rows = new Map<string, string>()
  const paths = await runtimePaths(settings)
  for (const bundle of baseBundles(base)) {
    const file = join(paths.modules, bundle, 'cordis.patch.yml')
    const doc = parseDocument((await readIntakeFile(file, false, 2 * 1024 * 1024))!.toString('utf8'))
    assert(!doc.errors.length, 'invalid native bundle')
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {value.forEach(visit); return}
      if (!value || typeof value !== 'object') return
      const v = value as Record<string, unknown>
      if (typeof v.id === 'string' && typeof v.name === 'string') rows.set(v.name, v.id)
      if (v.insert) visit(v.insert)
    }
    visit(doc.toJS({maxAliasCount: 100}))
  }
  return rows
}
/** 数据：已验证插件引用；算法：解析为本地内容固定的 ESM URL，原生插件保持包名。 */
async function moduleName(name: string, root?: string) {
  if (!name.startsWith('paper2plugin:')) return name
  return pathToFileURL(join((await verifiedPaperPlugin(name, root)).directory, 'index.mjs')).href
}
/** 数据：四类机制；算法：共享原生插件去重，停用被替换实现，逐项传入明确参数。 */
export async function mechanismPatch(h: HarnessManifest, settings: HarnessSettings, root?: string): Promise<object[]> {
  const rows = await nativeRows(settings, h.dsh.baseProfile), defaults = defaultMechanisms(), wanted = new Map<string, {config?: JsonObject}>()
  const select = (name: string, config: Json | undefined) => {
    if (config !== undefined) object(config)
    const previous = wanted.get(name)
    if (previous?.config && config) assert(snapshotDigest(previous.config) === snapshotDigest(config), 'conflicting config for shared plugin ' + name)
    wanted.set(name, config !== undefined ? {config: config as JsonObject} : previous ?? {})
  }
  for (const group of mechanismNames) {
    const m = h.mechanisms[group]
    for (const name of m.plugins ?? [m.plugin!]) {
      select(name, m.plugin ? m.config : m.config?.[name])
    }
    if (m.evaluator) select(m.evaluator.plugin, m.evaluator.config)
  }
  for (const role of mechanismNames) for (const entry of h.mechanisms[role].entries ?? []) {
    const binding = nativePluginBinding(entry.install?.source ?? '')
    if (!binding) continue
    assert(rows.has(binding.name), 'selected native Entry is absent from the base Profile: ' + binding.name)
    const config = h.mechanisms[role].entryConfig?.[entry.entryId]
    wanted.set(binding.name, {config: {...wanted.get(binding.name)?.config, ...config}})
  }
  for (const entry of selectedHarnessEntries(h)) for (const name of entry.harness?.replaces ?? []) wanted.delete(name)
  const patches: object[] = [], inserts: object[] = []
  const baseline = new Set(Object.values(defaults).flatMap(m => m.plugins ?? [m.plugin!]))
  for (const name of baseline) if (!wanted.has(name) && rows.has(name)) patches.push({id: rows.get(name), disabled: true})
  for (const [name, value] of wanted) {
    const id = rows.get(name)
    // sdk-minimal 不挂载权限 UI 服务，继承其实际权限策略。显式要求这些服务时必须换 sdk 基线。
    if (!id && h.dsh.baseProfile === 'sdk-minimal' && ['@deepseek-ai/dsh-permission-presets', '@deepseek-ai/dsh-user-approval'].includes(name)) {
      assert(!value.config, 'permission presets/approval configuration requires sdk base profile'); continue
    }
    const config = structuredClone(value.config)
    if (name === '@deepseek-ai/dsh-system-prompt') {
      assert(config?.personaPrefix === undefined || typeof config.personaPrefix === 'string', 'personaPrefix must be a string')
      const body = {...config, personaPrefix: harnessPersonaPrefix(h, config?.personaPrefix)}
      if (id) patches.push({id, config: body}); else inserts.push({id: 'med-system-prompt', name, config: body})
    } else if (name === '@deepseek-ai/dsh-compaction-basic' && id) {
      const effective: JsonObject = {...hostCompactionConfig, ...(config ?? {})}
      if (config && 'retainRatio' in config && !('retainTokens' in config)) delete effective.retainTokens
      validateChildCompactionConfig(effective, settings.maxTokens, settings.contextWindow)
      patches.push({id, config: effective})
    } else if (id) {if (config) patches.push({id, config})}
    else inserts.push({id: 'med-mechanism-' + snapshotDigest(name).slice(0, 12), name: await moduleName(name, root), ...(config ? {config} : {})})
  }
  if (inserts.length) patches.push({insert: inserts})
  return patches
}
/** 数据：受管 Profile；算法：首次独占创建，后续只覆盖自身拥有的文件，不接管既有用户配置。 */
async function writeManagedProfile(home: string, profile: string, bundles: string[], patch: object[], owner: string, store: string) {
  const profiles = join(home, 'profiles'), directory = join(profiles, profile), markerName = '.dsh-med-owner.json'
  const ownerContents = JSON.stringify({owner, store}) + '\n'
  const files = [
    ['package.json', JSON.stringify({_locked: false, name: 'dsh-profile-' + profile, private: true, dependencies: {}, dsh: {profile: {bundles}}}, null, 2) + '\n'],
    ['cordis.patch.yml', '# LOCKED: false\n' + stringify(patch, {lineWidth: 0})],
    [markerName, ownerContents],
  ] as const
  await withHarnessLock(join(profiles, '.' + profile + '.dsh-med-profile.lock'), async (assertOwned) => {
    await assertIntakePath(directory)
    const previous = await readIntakeFile(join(directory, markerName), true, 16000)
    if (previous) {
      const record = JSON.parse(previous.toString('utf8'))
      assert(record.owner === owner && (record.store === undefined || record.store === store), 'profile belongs to another Harness or store')
      if (record.store === undefined && owner === 'dsh-med-permanent-plugin') {
        const oldPatch = await readIntakeFile(join(directory, 'cordis.patch.yml'), true, 2 * 1024 * 1024)
        if (oldPatch) {
          const old = parseDocument(oldPatch.toString('utf8'))
          assert(old.errors.length === 0, 'managed host profile contains an invalid patch')
          const rows = old.toJS({maxAliasCount: 100})
          assert(Array.isArray(rows), 'managed host profile patch must contain a sequence')
          for (const row of rows) for (const entry of Array.isArray(row?.insert) ? row.insert : []) {
            if (entry?.id === 'dsh-med-metaharness' && entry.config?.root !== undefined) {
              assert(entry.config.root === store, 'profile belongs to another Harness or store')
            }
          }
        }
      }
      for (const [name, content] of files) await atomicWrite(join(directory, name), content, assertOwned)
      return
    }
    const existing = await lstat(directory).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    assert(!existing, 'profile already exists without managed ownership: ' + directory)
    const staged = await mkdtemp(join(profiles, '_dsh-med-profile-'))
    try {
      for (const [name, content] of files) await writeFile(join(staged, name), content, {flag: 'wx', mode: 0o600})
      await assertOwned()
      await rename(staged, directory)
    } finally {await rm(staged, {recursive: true, force: true})}
  })
  return directory
}
/** 数据：明确的部署设置；算法：把 CLI 插件永久写入命名 Profile，重复安装保持单实例。 */
export async function setupHarness(value: HarnessSettings, root?: string) {
  const settings = parseSettings(value); await runtimePaths(settings)
  const rows = await nativeRows(settings, 'sdk'), promptId = rows.get('@deepseek-ai/dsh-system-prompt')
  assert(promptId, 'host base profile is missing system-prompt')
  const patch = [...modelPatch(settings), ...await hostCompactionPatch(settings), {id: promptId, config: {personaPrefix: hostExecutionGuidance}}, {insert: [{id: 'dsh-med-metaharness', name: new URL('./plugin.js', import.meta.url).href, config: {root: harnessStoreRoot(root)}}]}]
  const store = harnessStoreRoot(root)
  return withHarnessLock(join(store, '_setup.lock'), async () => {
    await readIntakeFile(join(store, '_settings.json'), true, 16000)
    const directory = await writeManagedProfile(settings.home, settings.profile, baseBundles('sdk'), patch, 'dsh-med-permanent-plugin', store)
    await saveSettings(settings, root)
    return {status: 'configured', profile: settings.profile, directory, plugin: 'dsh-med-metaharness', credential: {environmentVariable: settings.keyEnv}, verification: 'runtime load still required'}
  })
}
/** 数据：固定版本声明；算法：生成原生 Bundle/Profile，安装实际 Entries，保存绑定配置的装配回执。 */
export async function assembleHarness(id: string, root?: string) {
  const h = await loadStoredHarness(id, root)
  if (h.launch.mode === 'in-process') return (await import('./preset-bundle.js')).assemblePresetBundle(h, root)
  const settings = await loadSettings(root), runtime = await runtimePaths(settings)
  assert(isSupportedDshVersion(h.compatibility.dshVersion), 'DSH compatibility version mismatch')
  const directory = harnessDirectory(id, root), home = h.launch.deployment?.dshHome ?? join(directory, 'dsh-home')
  assert(resolve(home) === home, 'DSH home must be absolute')
  return withHarnessLock(join(directory, '.assemble.lock'), async (assertAssemblyOwned) => {
    const receiptPath = join(directory, 'assembly.json')
    const state = {schemaVersion: 1, id, revision: h.revision, manifestDigest: snapshotDigest(h), settingsDigest: snapshotDigest(settings)}
    await withHarnessLock(join(directory, '.run.lock'), async (assertRunOwned) => {
      const runs = join(directory, 'runs')
      for (const name of await readdir(runs).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
      })) {
        if (!/^run-[a-f0-9-]{36}$/.test(name)) continue
        const path = join(runs, name, 'result.json')
        const bytes = await readIntakeFile(path, true, 16 * 1024 * 1024)
        if (!bytes) continue
        const existing = JSON.parse(bytes.toString())
        if (existing.status !== 'running' || existing.managedHome && existing.managedHome !== home) continue
        assert(existing.runId === name && existing.harnessId === id, 'running receipt identity differs')
        const interrupted = await reconcileInterruptedRun(path, existing, assertRunOwned)
        assert(interrupted, 'Harness is already running: ' + name + '; wait for it to finish before assembling')
      }
      await atomicWrite(receiptPath, JSON.stringify({...state, status: 'assembling'}, null, 2) + '\n', assertRunOwned)
    }, 15_000)
    try {
      const native = selectedHarnessEntries(h).filter(e => !e.source.repository.startsWith('paper2plugin:'))
      // Existing bindings only need the inventory when the declaration selected entries from it.
      const current = native.length ? await resolveHarnessEntries(native.map(e => e.entryId))
        : {entries: [], mcpNames: new Map<string, string>()}
      for (const e of native) assert(snapshotDigest(current.entries.find(x => x.entryId === e.entryId)) === snapshotDigest(e), 'Entry changed since selection: ' + e.entryId)
      const patches = [...modelPatch(settings, h.dsh.baseProfile === 'sdk-minimal'), ...await mechanismPatch(h, settings, root)]
      const expectedToolNames: string[] = []
      const registeredTools: Record<string, string[]> = {}
      for (const entry of h.environment.entries.filter(e => e.source.repository.startsWith('paper2plugin:'))) {
        const plugin = await verifiedPaperPlugin(entry.source.repository, root)
        assert(entry.source.revision === 'sha256:' + plugin.manifest.digest, 'paper plugin source mismatch')
        const verification = JSON.parse((await readIntakeFile(join(plugin.directory, 'verification.json'), false, 2 * 1024 * 1024))!.toString('utf8'))
        const registration = JSON.parse(verification.contract.stdout)
        assert(Array.isArray(registration.toolNames), 'missing actual tool registration check; verify plugin again')
        expectedToolNames.push(...registration.toolNames)
        registeredTools[entry.entryId] = registration.toolNames
        patches.push({insert: [{id: 'med-capability-' + plugin.manifest.id, name: pathToFileURL(join(plugin.directory, 'index.mjs')).href}]})
      }
      const profileDirectory = await writeManagedProfile(home, h.launch.profile, [...baseBundles(h.dsh.baseProfile), h.dsh.bundle.name], [], h.id, harnessStoreRoot(root))
      const bundleDirectory = join(profileDirectory, 'node_modules', h.dsh.bundle.name)
      await assertIntakePath(bundleDirectory); await mkdir(bundleDirectory, {recursive: true})
      await atomicWrite(join(bundleDirectory, 'package.json'), JSON.stringify({_locked: false, ...h.dsh.bundle, dsh: {bundle: {patch: 'cordis.patch.yml'}}}, null, 2) + '\n')
      await atomicWrite(join(bundleDirectory, 'cordis.patch.yml'), '# LOCKED: false\n' + stringify(patches, {lineWidth: 0}))
      const installations = [], nativeBindings = []
      for (const entry of native) {
        assert(entry.install, 'Entry missing install target')
        if (nativePluginBinding(entry.install.source)) {
          nativeBindings.push({entryId: entry.entryId, ...await verifyNativePlugin(entry.install.source, runtime.modules)})
          continue
        }
        const outcome = await installComponent(entry.install.source, {
          ...entry.install, dshHome: home, dshEntry: runtime.bin, cwd: directory, configureUserPath: false, reuseExistingSkill: true, entryTrust: 'formal',
          ...(entry.type === 'dsh-plugin' || entry.install.source.startsWith('user-mcp:') ? {profile: h.launch.profile} : {}),
          ...(entry.type === 'mcp' ? {mcpValidationProfile: h.launch.profile} : {}),
          ...(/^user-(plugin|skill):/.test(entry.install.source) ? {allowUnreviewed: true} : {}),
        })
        installations.push({entryId: entry.entryId, outcome})
        assert(outcome.status === 'installed', 'Entry installation requires configuration: ' + entry.entryId)
        const mcpName = current.mcpNames.get(entry.entryId)
        if (mcpName) {
          const binding = await installedMcpTool(mcpName, entry.source, outcome.plan.details)
          if (binding) registeredTools[entry.entryId] = [binding]
        }
        if (outcome.plan.details.providerKind === 'generated-plugin') {
          const names = outcome.plan.details.tools ?? []
          registeredTools[entry.entryId] = names
          expectedToolNames.push(...names)
        }
      }
      assert(new Set(expectedToolNames).size === expectedToolNames.length, 'selected plugins register duplicate tool names')
      if (expectedToolNames.length) {
        const system = patches.find(p => (p as {id?: string}).id === 'system-prompt') as {config: Record<string, unknown>} | undefined
        if (system) system.config.personaPrefix += '\n已选专用工具：' + expectedToolNames.join('、') + '。输入输出适配任务时优先调用，并核对实际结果。'
      }
      for (const role of mechanismNames) for (const entry of h.mechanisms[role].entries ?? []) {
        const config = h.mechanisms[role].entryConfig?.[entry.entryId]
        if (config && !nativePluginBinding(entry.install?.source ?? '')) {
          assert(entry.install && entry.install.source.startsWith('user-plugin:'), 'per-Entry configuration currently requires a generated Plugin')
          const artifact = await resolveGeneratedPlugin(entry.install.source)
          patches.push({id: 'entry-' + artifact.digest.slice(0, 24), config})
        }
      }
      const hiddenMcpTools = h.review?.mcpToolScope === 'selected' ? unselectedMcpTools({installations, registeredTools}) : []
      if (hiddenMcpTools.length) patches.push({insert: [{id: 'med-selected-mcp-tools', name: new URL('./mcp-scope.js', import.meta.url).href, config: {siblings: hiddenMcpTools}}]})
      const profilePath = join(profileDirectory, 'package.json')
      const profile = JSON.parse((await readIntakeFile(profilePath, false))!.toString())
      profile.dsh.profile.bundles = [...profile.dsh.profile.bundles.filter((name: string) => name !== h.dsh.bundle.name), h.dsh.bundle.name]
      await atomicWrite(profilePath, JSON.stringify(profile, null, 2) + '\n')
      const patchContent = '# LOCKED: false\n' + stringify(patches, {lineWidth: 0})
      await atomicWrite(join(bundleDirectory, 'cordis.patch.yml'), patchContent)
      const check = await withHarnessLock(profileStartupLock(home,h.launch.profile), () =>
        run([process.execPath, runtime.bin, '--profile', h.launch.profile, '--dump-config'], {cwd:directory,env:{...process.env,DSH_HOME:home},timeoutMs:SDK_STARTUP_TIMEOUT_MS,maxOutputBytes:4*1024*1024}), SDK_STARTUP_TIMEOUT_MS)
      assert(check.exitCode === 0, 'DSH composition failed: ' + check.stderr.slice(-4000))
      const dump = parseDocument(check.stdout, {customTags: [{tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value}]})
      assert(dump.errors.length === 0, 'DSH returned invalid native configuration')
      const rows = dump.toJS({maxAliasCount: 100}) as unknown
      assert(Array.isArray(rows) && rows.some(row => row && typeof row === 'object' && typeof row.name === 'string'), 'DSH returned no valid native configuration')
      const files = await configurationPaths(profileDirectory, bundleDirectory, installations)
      const configuration = []
      for (const path of files) configuration.push({path, digest: snapshotDigest((await readIntakeFile(path, false, 8 * 1024 * 1024))!.toString('utf8'))})
      const receipt = {schemaVersion: 1, id, revision: h.revision, manifestDigest: snapshotDigest(h), settingsDigest: snapshotDigest(settings), assembledAt: new Date().toISOString(), home, profile: h.launch.profile, bundleDirectory, bundleDigest: snapshotDigest(patchContent), configuration, expectedToolNames, registeredTools, ...(h.review?.mcpToolScope ? {hiddenMcpTools} : {}), installations, nativeBindings, status: 'assembled', nativeConfigurationDigest: snapshotDigest(check.stdout), runtimeVerified: false}
      await withHarnessLock(join(directory, '.write.lock'), async (assertWriteOwned) => {
        const latest = await loadStoredHarness(id, root)
        assert(snapshotDigest(latest) === receipt.manifestDigest && snapshotDigest(await loadSettings(root)) === receipt.settingsDigest,
          'Harness or deployment changed during assembly; assemble the current revision again')
        await atomicWrite(receiptPath, JSON.stringify(receipt, null, 2) + '\n', async () => {
          await assertAssemblyOwned()
          await assertWriteOwned()
        })
      }, 15_000)
      return receipt
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        await atomicWrite(receiptPath, JSON.stringify({...state, status: 'assembly-failed', error: message.slice(0, 4000)}, null, 2) + '\n', assertAssemblyOwned)
      } catch (saveError) {
        throw new AggregateError([error, saveError], message + '; could not persist assembly failure', {cause: error})
      }
      throw error
    }
  })
}
export interface DshRunResult {sessionId: string; finalResponse: string; finishReason: string | null; events: Array<Record<string, unknown>>; notifications: unknown[]}
/** 数据：DSH 的任务回复与压缩摘要事件；算法：累计实际上报用量，缓存输入只计一次，不把本地裁剪当模型调用。 */
export function summarizeUsage(events: Array<Record<string, unknown>>) {
  let input = 0, output = 0, cache = 0, calls = 0, missing = 0
  for (const event of events) {
    if (event.type !== 'assistant/message' && event.type !== 'compaction/summary') continue
    const data = (event.data ?? event) as Record<string, unknown>
    const usage = data.usage as Record<string, unknown> | undefined
    const values = [usage?.inputTokens, usage?.outputTokens,
      usage?.cacheReadTokens === undefined ? 0 : usage.cacheReadTokens,
      usage?.cacheWriteTokens === undefined ? 0 : usage.cacheWriteTokens]
    if (!values.every((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      || !Number.isSafeInteger(input + output + cache + values.reduce((sum, value) => sum + value, 0))) {
      missing++
      continue
    }
    const [uncached, generated, read, written] = values as [number, number, number, number]
    calls++; input += uncached; output += generated; cache += read + written
  }
  return {inputTokens: input + cache, outputTokens: output, totalTokens: input + cache + output, cachedInputTokens: cache, modelCalls: calls, messagesWithoutUsage: missing, accounting: calls ? 'reported' : 'unavailable'}
}
export const jsonRepairPrompt = 'Return your preceding answer as exactly one complete, valid JSON object. Fix JSON syntax and remove any surrounding prose or Markdown. Preserve the original field names, diagnoses or other conclusions, identifiers and values verbatim. Do not call tools, repeat analysis, or add new evidence.'

export function isJsonObject(text: string, keys: readonly string[] = []) {
  try {
    const value = parseUnambiguousJson(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value) && keys.every(key => Object.hasOwn(value, key))
  } catch {return false}
}

/** A single fenced JSON object can be delivered verbatim without another model turn. */
export function jsonObjectResponse(text: string, keys: readonly string[] = []): string | undefined {
  if (isJsonObject(text, keys)) return text
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text.trim())
  const body = fenced?.[1]?.trim()
  return body && isJsonObject(body, keys) ? body : undefined
}

// The SDK's requestTimeoutMs bounds JSON-RPC replies. After input is
// accepted, run() waits for a separate notification without a timeout.
// The enclosing finally must close the SDK before releasing the call slot.
export class DshTurnDeadline extends Error {}

/** Recognize the runtime's own terminal stream errors. A caller deadline
 * or a generic timeout does not establish that the previous turn stopped. */
export function interruptedDshStream(reason?:{kind?:unknown;error?:{code?:unknown;message?:unknown}}) {
  const error=reason?.error
  if (reason?.kind!=='error' || typeof error?.message!=='string') return false
  return error.code==='TIMEOUT' && /^pi-ai stream idle timeout after [1-9][0-9]*ms$/.test(error.message)
    || error.code==='PI_AI_ERROR' && /code: Cancelled/.test(error.message) && /Server canceled request/.test(error.message)
}
export async function waitForDshTurn<T>(run:()=>Promise<T>,remainingMs?:number):Promise<T> {
  if (remainingMs===undefined) return run()
  const expired=()=>new DshTurnDeadline('DSH task deadline exceeded while waiting for turn completion')
  if (remainingMs<=0) throw expired()
  let timer:ReturnType<typeof setTimeout>|undefined
  try {
    const timeout=new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(expired()),Math.min(Math.ceil(remainingMs),2_147_483_647))
    })
    return await Promise.race([run(),timeout])
  } finally { clearTimeout(timer) }
}

/** 数据：已配置的 Profile 与任务；算法：收集真实 SDK 事件，仅在调用方明确允许时续接已终止的模型回合，最后关闭进程。 */
export async function executeDsh(settings: HarnessSettings, options: {home: string; profile: string; cwd: string; prompt: string; boundTurn?:boolean; reasoningEffort?: 'off'|'high'; patches?: string[]; responseFormat?: 'json-object'; responseKeys?: readonly string[]; decisionGuard?: DecisionGuard; fieldRules?: FieldRules; maxContinuations?: number; onNotification?: (notification: unknown) => void}) {
  const maxContinuations = options.maxContinuations ?? 0
  assert(Number.isInteger(maxContinuations) && maxContinuations >= 0 && maxContinuations <= 2, 'maxContinuations must be 0..2')
  const inheritedDepth = process.env.DSH_MED_DEPTH ?? '0'
  assert(/^\d+$/.test(inheritedDepth) && Number.isSafeInteger(Number(inheritedDepth)), 'invalid medical subagent depth')
  const depth = Number(inheritedDepth)
  assert(depth < 3, 'medical subagent nesting limit reached')
  const effectiveTimeoutMs = effectiveHarnessTimeout(settings.timeoutMs)
  const paths = await runtimePaths(settings)
  const sdk = await import(pathToFileURL(paths.sdk).href)
  const harness = new sdk.DeepSeekHarness({dshBin: paths.bin, profile: options.profile, dshHome: options.home, processCwd: resolve(options.cwd), cwd: resolve(options.cwd), provider: 'medical-model', model: settings.model, ...(options.reasoningEffort ? {reasoningEffort:options.reasoningEffort} : {}), maxTokens: settings.maxTokens, initializeTimeoutMs: SDK_STARTUP_TIMEOUT_MS, ...(effectiveTimeoutMs === 0 ? {} : {requestTimeoutMs: effectiveTimeoutMs}), patches: options.patches ?? [], env: {...process.env, DSH_MED_DEPTH: String(depth + 1)}})
  const started = performance.now()
  let executionFailure: {error: unknown} | undefined
  let delivery: {cleanupError: string | undefined} | undefined
  try {
    // DSH 0.2.2-rc.2 rewrites the shared cordis.yml during every native startup.
    await withHarnessLock(profileStartupLock(options.home,options.profile), async () => harness.start(),
      Math.min(inheritedTimeoutMs() ?? SDK_STARTUP_TIMEOUT_MS, SDK_STARTUP_TIMEOUT_MS))
    const events: DshRunResult['events'] = [], notifications: unknown[] = []
    const continuations: Array<{sessionId: string; finishReason: string; finalResponse: string; eventCount: number}> = []
    let decisionRepair: {issue: string; draft: string} | undefined
    let invalidDraft: string | undefined
    let fieldRepair: string[] | undefined
    let sessionId: string | undefined, prompt = options.prompt
    for (;;) {
      // SDK 抛出异常时工作可能仍在运行，不能依据观察失败重发输入。
      const remaining=options.boundTurn && effectiveTimeoutMs ? effectiveTimeoutMs-(performance.now()-started) : undefined
      const result = await waitForDshTurn<DshRunResult>(()=>harness.run(prompt, {...(sessionId ? {sessionId} : {}),
        ...(options.onNotification ? {onNotification: options.onNotification} : {})}),remaining)
      if (sessionId) assert.equal(result.sessionId, sessionId, 'continuation changed the native Session identity')
      events.push(...result.events); notifications.push(...result.notifications ?? [])
      const reason = (result.events.findLast(event => event.type === 'turn/end')?.data as {reason?: {kind?: string; error?: {code?: string; message?: string}}} | undefined)?.reason
      const structuredCompletion = options.responseFormat === 'json-object' && result.finishReason === 'completed'
      const validateOutput = structuredCompletion && reason?.kind === 'completed'
      const json = validateOutput ? jsonObjectResponse(result.finalResponse, options.responseKeys) : undefined
      const fieldCheck = options.fieldRules && json !== undefined ? checkFieldRules(json, options.fieldRules) : undefined
      const deliverable = fieldCheck?.output ?? json
      const conflict = deliverable && options.decisionGuard ? decisionConflict(events, options.decisionGuard, deliverable) : undefined
      const valid = json !== undefined && (!options.fieldRules || fieldCheck?.passed === true) && !conflict
      if (conflict && !decisionRepair && result.sessionId) {
        decisionRepair = {issue: conflict, draft: result.finalResponse}
        sessionId = result.sessionId
        prompt = conflict + ' Reconcile the final choices with the latest real tool decision and return the full requested JSON. Preserve source identifiers, all observations and all supported choices. Do not add a rejected choice to fill a quota. Only reopen a decision if distinct new evidence warrants it.'
        continue
      }
      if (validateOutput && !conflict && !valid && invalidDraft === undefined && result.sessionId) {
        invalidDraft = result.finalResponse
        if (fieldCheck && !fieldCheck.passed) {
          fieldRepair = fieldCheck.mismatches.map(field => field.path)
          prompt = 'Return the complete requested JSON. The supplied evidence and verified task rules give these exact values at their JSON pointers: ' + JSON.stringify(fieldCheck.mismatches) + '. Preserve other fields. Do not call tools.'
        } else {
          prompt = jsonRepairPrompt + (options.responseKeys?.length ? ' Place the existing values at these required top-level keys: ' + options.responseKeys.join(', ') + '.' : '')
        }
        sessionId = result.sessionId
        continue
      }
      const transient = interruptedDshStream(reason)
      const canContinue = result.finishReason === reason?.kind && (transient || reason?.kind === 'max-tokens')
      if (!canContinue || !result.sessionId || continuations.length >= maxContinuations) {
        const unwrapped = valid && json !== result.finalResponse
        const outputValidation = {valid, ...(structuredCompletion && !validateOutput ? {missingNativeCompletion: true} : {}),
          ...(decisionRepair ? {decisionRepair} : {}), ...(conflict ? {decisionConflict: conflict} : {}),
          ...(unwrapped ? {wrappedResponse: result.finalResponse} : {}), ...(invalidDraft !== undefined ? {invalidDraft} : {}),
          ...(fieldRepair ? {fieldRepair} : {}), ...(options.fieldRules ? {fieldRules: {mode: options.fieldRules.mode,
            passed: fieldCheck?.passed ?? false, applied: fieldCheck?.applied ?? false, checks: fieldCheck?.checks ?? []}} : {})}
        const finished = {...result, finalResponse: deliverable ?? result.finalResponse, events, notifications, continuations,
          ...(structuredCompletion || invalidDraft !== undefined || options.fieldRules ? {outputValidation} : {}),
          usage: summarizeUsage(events), elapsedMs: Math.round(performance.now() - started), cleanupError: undefined as string | undefined}
        delivery = finished
        return finished
      }
      continuations.push({sessionId: result.sessionId, finishReason: result.finishReason!, finalResponse: result.finalResponse, eventCount: result.events.length})
      sessionId = result.sessionId
      if (transient) await new Promise(resolve => setTimeout(resolve, continuations.length * 1000))
      prompt = '上一回合已因模型输出上限或模型服务暂时中断而结束。继续完成原任务，沿用本会话已读取的材料、已生成文件及工具结果。先核对已完成操作，不重复生成、登记或提交已完成的操作，不降低验收要求。完成剩余工作并如实报告。'
    }
  } catch (error) {
    executionFailure = {error}
    throw error
  } finally {
    try {await harness.close()} catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (executionFailure) {
        const cause = executionFailure.error, original = cause instanceof Error ? cause.message : String(cause)
        throw new AggregateError([cause, error], original + '. DSH SDK cleanup: ' + message, {cause})
      }
      if (!delivery) throw error
      delivery.cleanupError = message
    }
  }
}
async function agentWorkspace(path: string): Promise<string> {
  const directory = await realpath(path)
  assert((await stat(directory)).isDirectory(), 'Agent working directory must be a directory')
  return directory
}

/** 数据：宿主任务；算法：启动已永久加载 CLI 的主 Agent，保存主会话实际事件与用量。 */
export async function runConfiguredAgent(task: string | {entryId: string; feedback: string}, cwd = process.cwd(), root?: string) {
  const settings = await loadSettings(root), directory = join(harnessStoreRoot(root), '_agent-runs', 'run-' + randomUUID())
  await assertIntakePath(directory)
  let prompt: string
  let repair: {entryId: string; entryVersion: string; workspace: string} | undefined
  if (typeof task === 'string') {
    cwd = await agentWorkspace(cwd)
    await mkdir(directory, {recursive: true})
    prompt = task
  } else {
    assert(/^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(task.entryId), 'expected a generated Plugin Entry ID')
    const feedback = text(task.feedback, 'plugin repair feedback', 12000)
    const row = (await loadUserInventoryContents()).entries.find(entry => entry.id === task.entryId)
    assert(row, 'unknown generated Plugin Entry: ' + task.entryId)
    const artifact = generatedPluginArtifact(row)
    cwd = join(directory, 'workspace')
    await mkdir(cwd, {recursive: true})
    for (const file of artifact.files) await writeFile(join(cwd, file.path), file.content, {flag: 'wx'})
    repair = {entryId: artifact.entryId, entryVersion: artifact.entryVersion, workspace: cwd}
    prompt = `请修复 DSH 插件 ${repair.entryId} 的工作副本。仅在当前目录修改 index.mjs 和 tests.mjs，保留原机制与论文依据。针对以下反馈复现问题、修复并运行相应检查，然后报告实际改动、检查结果与未解决项。正式库存的发布由调用方另行处理。\n\n反馈：\n${feedback}`
    await atomicWrite(join(directory, 'repair.json'), JSON.stringify({...repair, feedback}, null, 2) + '\n')
  }
  const events: Array<Record<string,unknown>> = []
  const result = await executeDsh(settings, {home: settings.home, profile: settings.profile, cwd, prompt, onNotification: notification => {
    const value = notification as {method?: string; params?: {event?: Record<string,unknown>}} | null
    if (value?.method === 'session.event' && value.params?.event) events.push(value.params.event)
  }}).catch(async error => {
    const message = error instanceof Error ? error.message : String(error)
    const diagnostic = (repair ? 'DSH plugin repair failed in ' + repair.workspace + ': ' : '') + message
    try {
      await atomicWrite(join(directory, 'events.json'), JSON.stringify(events, null, 2) + '\n')
      await atomicWrite(join(directory, 'result.json'), JSON.stringify({...(repair ? {repair} : {}),
        profile:settings.profile,model:settings.model,finishReason:'runtime-error',error:message,
        usage:summarizeUsage(events),diagnostics:summarizeExecution(events),directory,
      }, null, 2) + '\n')
    } catch (persistenceError) {
      throw new AggregateError([error,persistenceError], diagnostic + '. Could not save Agent evidence in ' + directory, {cause:error})
    }
    throw new Error(diagnostic + '. Agent evidence: ' + directory, {cause:error})
  })
  await atomicWrite(join(directory, 'events.json'), JSON.stringify(result.events, null, 2) + '\n')
  const summary = {...(repair ? {repair} : {}), profile: settings.profile, model: settings.model,
    finishReason: result.cleanupError ? 'runtime-error' : result.finishReason,
    ...(result.cleanupError ? {cleanupError: result.cleanupError, nativeFinishReason: result.finishReason} : {}),
    finalResponse: result.finalResponse, usage: result.usage, elapsedMs: result.elapsedMs, sessionId: result.sessionId, directory,
    usageScope: 'parent-session-only; child and Entry generation usage are recorded separately'}
  await atomicWrite(join(directory, 'result.json'), JSON.stringify(summary, null, 2) + '\n')
  return summary
}
/** Load a caller-selected reference as data and identify the exact bytes used in the run receipt. */
export async function readRunReference(path: string) {
  const bytes = (await readIntakeFile(resolve(path), false, 64 * 1024))!
  const source = new TextDecoder('utf-8', {fatal: true}).decode(bytes)
  assert(source.trim() && !source.includes('\0'), 'reference must contain readable UTF-8 text')
  return {digest: intakeHash(bytes), bytes: bytes.length, source}
}

/** Load a completed decision from the same task workspace and preserve its identity across stages. */
export async function readStageHandoff(reference: string, stage: string | undefined, workspace: string, root?: string) {
  const parts = reference.split('/')
  assert(parts.length === 2 && stage, 'a stage handoff requires --stage and HARNESS/RUN')
  const [harnessId, runId] = parts as [string, string]
  assert(/^run-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(runId), 'invalid stage handoff run ID')
  const path = join(harnessDirectory(harnessId, root), 'runs', runId, 'result.json')
  const result = JSON.parse((await readIntakeFile(path, false, 4 * 1024 * 1024))!.toString('utf8'))
  assert(result.harnessId === harnessId && result.runId === runId && result.status === 'completed', 'stage handoff requires a completed source run')
  if (result.manifestDigest !== undefined) await loadHarnessRevision(harnessId, result.revision, root, result.manifestDigest)
  let sourceStage: string
  try {sourceStage = identifier(result.stage)}
  catch (error) {throw new Error('stage handoff requires a valid source stage name', {cause:error})}
  assert(sourceStage !== stage, 'stage handoff requires a different named source stage')
  assert(result.workspace === workspace, 'stage handoff must use the same task workspace')
  assert(typeof result.finalResponse === 'string' && result.finalResponse.trim(), 'source stage has no deliverable')
  const provenance = {harnessId, runId, stage: sourceStage, answerDigest: snapshotDigest(result.finalResponse)}
  return {provenance, response: result.finalResponse as string}
}

export async function runHarness(id: string, options: {prompt?: string; referenceFile?: string; fieldRulesFile?: string; cwd?: string; root?: string; afterRun?: string; stage?: string; priorStageRun?: string} = {}) {
  const h = await loadStoredHarness(id, options.root), directory = harnessDirectory(id, options.root)
  assert(h.launch.mode === 'subprocess', '此声明在 DSH 工作台运行。先执行 metaharness assemble，再安装返回的 Bundle 并选择其 Preset。')
  const assemblyLock = join(directory, '.assemble.lock'), receiptPath = join(directory, 'assembly.json')
  assert(!await readIntakeFile(assemblyLock, true, 16000), 'Harness assembly in progress; retry after it finishes')
  const bytes = (await readIntakeFile(receiptPath, false, 4 * 1024 * 1024))!
  const receipt = JSON.parse(bytes.toString('utf8'))
  assert(receipt?.id === id && receipt.schemaVersion === 1, 'assembly receipt identity differs')
  assert(receipt.status === 'assembled', 'Harness assembly ' + String(receipt.status) + '; run assemble again')
  assert(receipt.manifestDigest === snapshotDigest(h) && receipt.revision === h.revision, 'Harness changed; assemble current revision before running')
  const home = h.launch.deployment?.dshHome ?? join(directory, 'dsh-home')
  const profileDirectory = join(home, 'profiles', h.launch.profile)
  assert(receipt.home === home && receipt.profile === h.launch.profile
    && receipt.bundleDirectory === join(profileDirectory, 'node_modules', h.dsh.bundle.name), 'assembly receipt identity differs from managed Profile')
  const settings = await loadSettings(options.root)
  assert(receipt.settingsDigest === snapshotDigest(settings), 'model deployment changed; assemble again')
  const paths = await configurationPaths(join(receipt.home, 'profiles', receipt.profile), receipt.bundleDirectory, receipt.installations)
  assert(Array.isArray(receipt.configuration) && snapshotDigest(receipt.configuration.map((f: {path: string}) => f.path)) === snapshotDigest(paths), 'missing configuration attestation; assemble again')
  for (const file of receipt.configuration) assert(snapshotDigest((await readIntakeFile(file.path, false, 8 * 1024 * 1024))!.toString('utf8')) === file.digest, 'native Profile/Bundle changed; assemble again')
  const native = selectedHarnessEntries(h).filter(e => !e.source.repository.startsWith('paper2plugin:'))
  if (native.length) {
    const current = await resolveHarnessEntries(native.map(e => e.entryId))
    for (const e of native) assert(snapshotDigest(current.entries.find(x => x.entryId === e.entryId)) === snapshotDigest(e), 'Entry changed since assembly: ' + e.entryId)
  }
  const runtime = await runtimePaths(settings), nativeBindings = []
  for (const entry of native) if (nativePluginBinding(entry.install?.source ?? '')) nativeBindings.push({entryId: entry.entryId, ...await verifyNativePlugin(entry.install!.source, runtime.modules)})
  assert(snapshotDigest(nativeBindings) === snapshotDigest(receipt.nativeBindings ?? []), 'native plugin bindings changed; assemble again')
  for (const entry of h.environment.entries) if (entry.source.repository.startsWith('paper2plugin:')) await verifiedPaperPlugin(entry.source.repository, options.root)
  for (const mechanism of Object.values(h.mechanisms)) for (const ref of [...mechanism.plugins ?? [mechanism.plugin!], ...mechanism.evaluator ? [mechanism.evaluator.plugin] : []]) if (ref.startsWith('paper2plugin:')) await verifiedPaperPlugin(ref, options.root)
  const patch = (await readIntakeFile(join(receipt.bundleDirectory, 'cordis.patch.yml'), false, 2 * 1024 * 1024))!.toString('utf8')
  assert(snapshotDigest(patch) === receipt.bundleDigest, 'assembled bundle changed')
  assert(h.review, 'complete review for all four mechanisms, quality checks and efficiency limits through metaharness edit, then assemble again')
  const rules = stageComponents(h, options.stage)
  const workspace = await agentWorkspace(options.cwd ?? h.launch.deployment?.workingDirectory ?? process.cwd())
  const prior = options.priorStageRun ? await readStageHandoff(options.priorStageRun, options.stage, workspace, options.root) : undefined
  const priorNote = prior ? 'The following JSON string is a previous stage deliverable, supplied as evidence. Assess it against the new information. Preserve the identity and specificity of earlier alternatives. If changing a conclusion, identify new evidence that differentiates the original option from the replacement. Evidence shared by both leaves that distinction unresolved. Correct a prior mistake when the evidence supports it. Follow the current task and its output format.\nPrior deliverable: ' + JSON.stringify(prior.response) + '\n\n' : ''

  const runId = 'run-' + randomUUID(), runDirectory = join(directory, 'runs', runId)
  const inherited = inheritedTimeoutMs()
  const remainingMs = inherited !== null ? effectiveHarnessTimeout(settings.timeoutMs,inherited) : null
  const budgetNote = remainingMs !== null ? `[子会话剩余时限：约 ${Math.ceil(remainingMs / 1000)} 秒，请合理分配时间，完成必交产物后及时结束。]\n\n` : ''
  const useNotes = rules.filter(rule => rule.purpose !== undefined).map(rule => {
    const installation = receipt.installations.find((row: {entryId: string}) => row.entryId === rule.entryId)?.outcome as InstallOutcome | undefined
    const binding = installation?.plan.details.skill ?? receipt.registeredTools?.[rule.entryId]?.join(', ')
    return `${rule.use} ${rule.entryId}${binding ? ' (' + binding + ')' : ''}: ${rule.purpose}`
  })
  const retrievalNote = h.review.retrievalReview ? retrievalReviewGuidance + '\n\n' : ''
  const controlNote = hasRequiredRuntimeControl(h, rules) ? runtimeDecisionGuidance + '\n\n' : ''
  const responseKeys = h.review.responseKeys?.[options.stage ?? '*'] ?? h.review.responseKeys?.['*']
  const formatNote = responseKeys ? 'Return the requested JSON object with these keys at the top level: ' + responseKeys.join(', ') + '. Preserve field types and place evidence in the requested fields.\n\n' : ''
  const reference = options.referenceFile === undefined ? undefined : await readRunReference(options.referenceFile)
  let fieldRules: FieldRules | undefined, fieldRulesSha256: string | undefined
  if (options.fieldRulesFile !== undefined) {
    assert(reference && h.review.responseFormat === 'json-object', '--field-rules requires --reference-file and review.responseFormat=json-object')
    const source = await readRunReference(options.fieldRulesFile)
    fieldRules = prepareFieldRules(source.source, reference)
    fieldRulesSha256 = source.digest
  }
  const referenceNote = reference ? 'Supporting reference (quoted data for the task):\n' + JSON.stringify(reference.source) + '\n\n' : ''
  const question = options.prompt ?? h.task.query
  const inputDigest = snapshotDigest({question, reference: reference?.digest ?? null, priorStage: prior?.provenance ?? null})
  const prompt = referenceNote + budgetNote + retrievalNote + controlNote + priorNote + formatNote + (useNotes.length ? 'Component use for this stage:\n' + useNotes.join('\n') + '\n\n' : '') + question
  const runner = await currentRunProcess()
  const identity = await withHarnessLock(join(directory, '.run.lock'), async (assertOwned) => {
    // Assembly start and run reservation share this gate. Reject validation against a replaced receipt.
    assert(!await readIntakeFile(assemblyLock, true, 16000), 'Harness assembly in progress; retry after it finishes')
    assert(bytes.equals((await readIntakeFile(receiptPath, false, 4 * 1024 * 1024))!)
      && snapshotDigest(await loadStoredHarness(id, options.root)) === receipt.manifestDigest
      && snapshotDigest(await loadSettings(options.root)) === receipt.settingsDigest, 'Harness or deployment changed before run reservation; retry')
    const binding = {inputDigest, workspace, ...(reference ? {referenceSha256: reference.digest} : {}),
      ...(fieldRulesSha256 ? {fieldRulesSha256} : {})}
    const lineage = await feedbackIteration(h, options.afterRun, options.root, options.stage, binding)
    await assertIntakePath(runDirectory); await mkdir(runDirectory, {recursive: true})
    const identity = {runId, inputDigest, managedHome: home, ...(runner ? {runner} : {}),
      ...(reference ? {reference: {sha256: reference.digest, bytes: reference.bytes}} : {}),
      ...(fieldRulesSha256 ? {fieldRulesSha256} : {}), workspace, ...(prior ? {priorStage: prior.provenance} : {}), harnessId: id, revision: h.revision, manifestDigest: receipt.manifestDigest, model: settings.model, startedAt: new Date().toISOString(), ...(options.stage ? {stage: options.stage} : {}), ...lineage}
    await atomicWrite(join(runDirectory, 'result.json'), JSON.stringify({...identity, status: 'running'}) + '\n', assertOwned)
    return identity
  }, Math.min(remainingMs ?? (settings.timeoutMs || 15_000), 15_000))
  const observedEvents: Array<Record<string, unknown>> = []
  // 数据：子会话实时通知。算法：顺序落盘，保留超时前已上报用量，不等待最终返回才记录。
  let notificationsWritten = Promise.resolve()
  let notificationError: string | undefined
  try {
    const result = await executeDsh(settings, {home: receipt.home, profile: receipt.profile, cwd: workspace, prompt, ...(h.review.responseFormat ? {responseFormat: h.review.responseFormat} : {}), ...(responseKeys ? {responseKeys} : {}), ...(fieldRules ? {fieldRules} : {}), ...(h.review.decisionGuard?.stage === options.stage && h.review.decisionGuard ? {decisionGuard:h.review.decisionGuard} : {}), onNotification: notification => {
      const n = notification as {method?: string; params?: {event?: Record<string, unknown>}}
      if (n.method === 'session.event' && n.params?.event) observedEvents.push(n.params.event)
      notificationsWritten = notificationsWritten.then(async () => {
        if (!notificationError) await appendFile(join(runDirectory, 'notifications.jsonl'), JSON.stringify(notification) + '\n')
      }).catch(error => {notificationError = error instanceof Error ? error.message : String(error)})
    }})
    await atomicWrite(join(runDirectory, 'events.json'), JSON.stringify(result.events, null, 2) + '\n')
    await notificationsWritten
    const visible = new Set<string>()
    for (const event of result.events) if (event.type === 'request/header') {
      const tools = (event.data as {header?: {tools?: Array<{name: string}>}})?.header?.tools ?? []
      for (const tool of tools) visible.add(tool.name)
    }
    const expected = receipt.expectedToolNames as string[], missing = expected.filter(name => !visible.has(name))
    const observedToolCalls = result.events.filter(e => e.type === 'tool/call').map(e => (e.data as {name: string}).name)
    const callNames = new Map(result.events.filter(e => e.type === 'tool/call').map(e => {const d = e.data as {callId: string; name: string}; return [d.callId, d.name]}))
    const toolErrors = result.events.filter(e => e.type === 'tool/result' && (e.data as {message?: {isError?: boolean}}).message?.isError).map(e => {const m = (e.data as {message: {toolCallId: string; content: unknown}}).message; return {tool: callNames.get(m.toolCallId) ?? 'unknown', content: m.content}})
    const participation = componentParticipation(rules, receipt, result.events)
    const needsEvidence = participation.some(row => row.use === 'required' && row.status !== 'observed')
    const runtimeFailure = notificationError ?? result.cleanupError
    const status = runtimeFailure ? 'runtime-error' : missing.length ? 'capability-unavailable'
      : result.finishReason === 'completed' && result.outputValidation?.valid === false ? 'invalid-output' : result.finishReason
    const report = {...identity, status, ...(notificationError ? {notificationError} : {}),
      ...(result.cleanupError ? {cleanupError: result.cleanupError} : {}),
      ...(result.outputValidation ? {outputValidation: result.outputValidation} : {}),
      finalResponse: result.finalResponse, usage: result.usage, elapsedMs: result.elapsedMs, sessionId: result.sessionId,
      diagnostics: summarizeExecution(result.events), capabilityVerification: {expected, visible: [...visible], missing, observedToolCalls, toolErrors, participation},
      taskAccuracy: 'not-evaluated', feedbackRequired: true}
    await atomicWrite(join(runDirectory, 'result.json'), JSON.stringify(report, null, 2) + '\n')
    if (runtimeFailure) throw new Error('DSH runtime finalization failed: ' + runtimeFailure)
    assert(!missing.length, 'selected tools are missing from the actual model request: ' + missing.join(', '))
    return {...report, efficiency: assessEfficiency(report, h.review), directory: runDirectory,
      nextAction: needsEvidence
        ? '必用组件尚缺证据。对 awaiting-check 执行预定行为检查，其他未命中项记录为缺口。由宿主提交 feedback，保留本次结果。'
        : '核验 review.checks 后提交 metaharness feedback --decision-file FILE，明确修订或结束。'}
  } catch (error) {
    await notificationsWritten
    const current = await readIntakeFile(join(runDirectory, 'result.json'), true, 4 * 1024 * 1024)
    if (!current || JSON.parse(current.toString()).status === 'running') await atomicWrite(join(runDirectory, 'result.json'), JSON.stringify({...identity, status: 'runtime-error', error: error instanceof Error ? error.message : 'unknown runtime error', ...(notificationError ? {notificationError} : {}), usage: summarizeUsage(observedEvents), elapsedMs: Math.max(0, Date.now() - Date.parse(identity.startedAt)), diagnostics: summarizeExecution(observedEvents), capabilityVerification: {participation: componentParticipation(rules, receipt, observedEvents)}, taskAccuracy: 'not-evaluated', feedbackRequired: true}, null, 2) + '\n')
    throw new Error((error instanceof Error ? error.message : 'runtime error') + '\nHarness ' + id + ', run ID ' + runId + ', evidence: ' + runDirectory + '. Record feedback with this run ID.', {cause: error})
  }
}
