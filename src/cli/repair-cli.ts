// LOCKED: false
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { loadCatalog } from '../catalog/catalog.js'
import { entryInstallRequest, findEntry, isEntryId, type CatalogUnitEntry } from '../entry/entry-index.js'
import { loadOfficialCliEntryIndex } from '../catalog/cli-inventory.js'
import { entryQaIdentity, loadEntryQaPolicy, parseEntryQaPolicy, type EntryQaRecord } from '../entry/entry-qa-policy.js'
import {
  applyUserInstallOverridesToEntry,
  defaultUserInstallOverridesPath,
  isPassingUserInstallQa,
  loadUserInstallOverrides,
  matchingUserInstallOverride,
  parseUserInstallOverrideSpec,
  recordUserInstallDemotion,
  recordUserInstallPromotion,
  resetUserInstallOverride,
  resolveSystemInstallRecord,
  type UserInstallOverrideSpec,
  type UserInstallQaObservation,
} from '../entry/user-install-overrides.js'
import {
  buildInstallQaObservation,
  findMissingRequiredEnvRefs,
  parseRemoteHeaderBindings,
  shouldDeferCredentialGatedStartup,
  withInstallSandbox,
} from './install-execution.js'
import { installComponent } from '../install/index.js'
import type { ComponentType } from '../catalog/marketplace-types.js'
import { isOmicverseRegistryEntry } from '../runtime/omicverse-mcp-source.js'
import { isFhirDslEntry } from '../adapters/fhir-dsl-runtime.js'
import { assertIntakePath, readIntakeFile, withIntakeFileLock } from '../entry/entry-intake-state.js'

const TYPES = new Set<ComponentType>(['dsh-plugin', 'skill', 'mcp', 'cli'])
const PACKAGE_ROOT = resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..')

export const repairHelp = `sagemed-cli repair（别名 receipt）：系统层与用户层安装回执、Formal/Candidate 升降级与 AI 循环修复

双层分离维护：
  - 系统层（官方只读基线，install 默认优先读取）：
      1. data/entry-index.json
      2. data/plugins/*.yml（构建后为 data/catalog-index.json）
      3. data/entry-qa-policy.json
  - 用户层（本地回执与覆写，系统层不可行时自动回退读取）：
      ~/.dsh-med/user-inventory/install-overrides.json（可通过 DSH_MED_USER_INSTALL_OVERRIDES 覆盖）

子命令：
  sagemed-cli repair status [ENTRY_ID] [--json]
      查看系统层三份文件状态、用户层回执/覆写参数、缺失环境变量与 AI 修复上下文。

  sagemed-cli repair demote ENTRY_ID --reason TEXT [--json]
      在用户层将 Formal 降级为 Candidate 并写入回执（不改动系统层官方文件），供 AI/用户本地修复。

  sagemed-cli repair run ENTRY_ID [安装参数] [--env-ref ENV] [--plan-file FILE] [--sandbox DIR] [--max-rounds N] [--reason TEXT] [--json]
      执行本地修复循环（用户或 AI 填入本地可用参数并实测）：
        - 失败或需要配置时写入失败回执并保持 candidate（退出码 2），便于 AI 下一轮调整参数；
        - 实测安装与启动校验通过（或本地缺 Key 安装激活通过）后自动保存可用参数与回执至用户层，并恢复/晋升为 formal（退出码 0）。
      支持的本地覆写参数：
        --source LOCATOR --type TYPE --profile NAME --skill NAME --bin NAME
        --asset ID --entrypoint PATH --version VERSION --sha256 SHA --strip-components N
        --server-name NAME --header-env Header=ENV --header-prefix Header=PREFIX
        --env-ref ENV_NAME（可重复，只存变量名不存密钥值） --sandbox DIR --install-only --no-user-path

  sagemed-cli repair promote ENTRY_ID --reason TEXT [--json]
      在已有用户层通过实测的安装/启动回执时，将 Candidate 晋升/恢复为 Formal。

  sagemed-cli repair reset ENTRY_ID [--json]
      清除该条目在用户层的覆写与回执，回退到纯系统层官方基线。

  sagemed-cli repair sync-official ENTRY_ID [--apply] [--json]
      维护者专用：将用户层已实测通过的 formal 回执同步回填到系统层官方 data/entry-qa-policy.json
      （默认只预览；加 --apply 才真正写入，写入后请运行 catalog validate）。
`

async function resolveOfficialEntry(entryId: string): Promise<CatalogUnitEntry> {
  assert(isEntryId(entryId), `invalid Entry ID: ${entryId}`)
  const officialIndex = await loadOfficialCliEntryIndex()
  const entry = findEntry(officialIndex, entryId)
  assert(entry, `unknown Entry ID: ${entryId}`)
  return entry
}

function missingEnvNames(refs: readonly string[]): string[] {
  return refs.filter(name => !process.env[name]?.trim())
}

async function statusSubcommand(args: string[]): Promise<void> {
  let entryId: string | undefined
  let json = false
  for (const token of args) {
    if (token === '--json') json = true
    else if (!token.startsWith('--') && entryId === undefined) entryId = token
    else throw new Error(`unexpected argument: ${token}`)
  }

  const overridesPath = defaultUserInstallOverridesPath()
  const overrides = await loadUserInstallOverrides(overridesPath)

  if (entryId !== undefined) {
    const officialEntry = await resolveOfficialEntry(entryId)
    const [catalog, qaPolicy] = await Promise.all([
      loadCatalog(),
      loadEntryQaPolicy(PACKAGE_ROOT).catch(() => undefined),
    ])
    const systemLayer = resolveSystemInstallRecord(officialEntry, catalog, qaPolicy)
    const userOverride = matchingUserInstallOverride(overrides, officialEntry) ?? null
    const effective = applyUserInstallOverridesToEntry(officialEntry, overrides)
    const requiredEnvRefs = effective.install?.requiredEnvRefs ?? []
    const missingEnvs = missingEnvNames(requiredEnvRefs)
    const recentHistory = overrides.history.filter(item => item.id === officialEntry.id).slice(-20)
    const payload = {
      entryId: officialEntry.id,
      type: officialEntry.type,
      source: officialEntry.source,
      officialTrust: officialEntry.trust,
      effectiveTrust: effective.trust,
      systemLayer,
      officialInstall: officialEntry.install ?? null,
      effectiveInstall: effective.install ?? null,
      userOverride,
      history: recentHistory,
      aiRepairContext: {
        needsRepair: effective.trust === 'candidate' || !systemLayer.systemReady,
        requiredEnvRefs,
        missingEnvRefs: missingEnvs,
        lastError: userOverride?.qa?.error ?? null,
        suggestedCommands: {
          demote: `sagemed-cli repair demote ${officialEntry.id} --reason "<local failure reason>"`,
          repairRun: `sagemed-cli repair run ${officialEntry.id} --profile default`,
          syncOfficial: `sagemed-cli repair sync-official ${officialEntry.id} --apply`,
        },
      },
      officialFiles: {
        entryIndex: resolve(PACKAGE_ROOT, 'data/entry-index.json'),
        pluginsDir: resolve(PACKAGE_ROOT, 'data/plugins'),
        qaPolicy: resolve(PACKAGE_ROOT, 'data/entry-qa-policy.json'),
      },
      userOverridesPath: overridesPath,
    }
    if (json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    else {
      process.stdout.write(`entry:           ${payload.entryId}\n`)
      process.stdout.write(`system-layer:    trust=${payload.officialTrust} ready=${systemLayer.systemReady} pluginSpec=${systemLayer.pluginSpecPresent} qaEligible=${systemLayer.qaPolicyEligible}\n`)
      process.stdout.write(`effective-trust: ${payload.effectiveTrust}\n`)
      if (requiredEnvRefs.length) process.stdout.write(`required-env:    ${requiredEnvRefs.join(', ')}${missingEnvs.length ? ` (missing: ${missingEnvs.join(', ')})` : ' (all set)'}\n`)
      process.stdout.write(`user-file:       ${payload.userOverridesPath}\n`)
      if (userOverride) {
        process.stdout.write(`user-override:   trust=${userOverride.trust} attempts=${userOverride.attempts} updatedAt=${userOverride.updatedAt}\n`)
        process.stdout.write(`reason:          ${userOverride.reason}\n`)
        if (userOverride.install) process.stdout.write(`saved-install:   ${JSON.stringify(userOverride.install)}\n`)
        if (userOverride.qa) process.stdout.write(`last-receipt:    layer=${userOverride.qa.layer ?? 'user'} status=${userOverride.qa.status} installation=${userOverride.qa.installation} startup=${userOverride.qa.startup}${userOverride.qa.error ? ` error=${userOverride.qa.error}` : ''}\n`)
      } else {
        process.stdout.write('user-override:   none (using system-layer baseline)\n')
      }
    }
    return
  }

  const demoted = overrides.entries.filter(row => row.officialTrust === 'formal' && row.trust === 'candidate')
  const promoted = overrides.entries.filter(row => row.officialTrust === 'candidate' && row.trust === 'formal')
  const repaired = overrides.entries.filter(row => row.officialTrust === 'formal' && row.trust === 'formal')
  const candidateInProgress = overrides.entries.filter(row => row.officialTrust === 'candidate' && row.trust === 'candidate')
  const payload = {
    officialFiles: {
      entryIndex: resolve(PACKAGE_ROOT, 'data/entry-index.json'),
      pluginsDir: resolve(PACKAGE_ROOT, 'data/plugins'),
      qaPolicy: resolve(PACKAGE_ROOT, 'data/entry-qa-policy.json'),
    },
    userOverridesPath: overridesPath,
    counts: {
      totalOverrides: overrides.entries.length,
      demotedFromFormal: demoted.length,
      promotedFromCandidate: promoted.length,
      repairedFormal: repaired.length,
      candidateInProgress: candidateInProgress.length,
      historyEvents: overrides.history.length,
    },
    entries: overrides.entries,
  }
  if (json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else {
    process.stdout.write(`user-overrides: ${payload.userOverridesPath}\n`)
    process.stdout.write(`overrides: ${payload.counts.totalOverrides} (demoted=${payload.counts.demotedFromFormal}, promoted=${payload.counts.promotedFromCandidate}, repaired=${payload.counts.repairedFormal}, candidate-in-progress=${payload.counts.candidateInProgress})\n`)
    for (const row of overrides.entries) {
      process.stdout.write(`  - ${row.id}  official=${row.officialTrust} -> user=${row.trust}  attempts=${row.attempts}  reason=${row.reason}\n`)
    }
  }
}

async function demoteOrPromoteSubcommand(action: 'demote' | 'promote', args: string[]): Promise<void> {
  let entryId: string | undefined
  let reason: string | undefined
  let json = false
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (token === '--json') json = true
    else if (token === '--reason') {
      const value = args[i + 1]
      if (!value || value.startsWith('--')) throw new Error('--reason requires text')
      reason = value
      i += 1
    } else if (!token.startsWith('--') && entryId === undefined) entryId = token
    else throw new Error(`unexpected argument: ${token}`)
  }
  assert(entryId, `repair ${action} requires an ENTRY_ID`)
  assert(reason, `repair ${action} requires --reason TEXT`)

  const officialEntry = await resolveOfficialEntry(entryId)
  const overridesPath = defaultUserInstallOverridesPath()
  const outcome = action === 'demote'
    ? await recordUserInstallDemotion({
        entry: officialEntry,
        officialTrust: officialEntry.trust,
        reason,
        action: 'demote',
        overridesPath,
      })
    : await recordUserInstallPromotion({
        entry: officialEntry,
        officialTrust: officialEntry.trust,
        reason,
        action: 'promote',
        overridesPath,
      })

  const payload = {
    action,
    entryId: officialEntry.id,
    officialTrust: officialEntry.trust,
    effectiveTrust: outcome.row.trust,
    officialCatalogUnchanged: true,
    userOverridesPath: outcome.path,
    override: outcome.row,
    ...(action === 'demote' ? {
      nextCommands: {
        inspect: `sagemed-cli repair status ${officialEntry.id} --json`,
        repair: `sagemed-cli repair run ${officialEntry.id} --profile default`,
      },
    } : {}),
  }
  if (json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else {
    process.stdout.write(`${action}: ${payload.entryId} (official=${payload.officialTrust}, effective=${payload.effectiveTrust})\n`)
    process.stdout.write(`user-overrides: ${payload.userOverridesPath}\n`)
    if (action === 'demote') process.stdout.write(`next: sagemed-cli repair run ${officialEntry.id} --profile default\n`)
  }
}

async function resetSubcommand(args: string[]): Promise<void> {
  let entryId: string | undefined
  let reason: string | undefined
  let json = false
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (token === '--json') json = true
    else if (token === '--reason') {
      const value = args[i + 1]
      if (!value || value.startsWith('--')) throw new Error('--reason requires text')
      reason = value
      i += 1
    } else if (!token.startsWith('--') && entryId === undefined) entryId = token
    else throw new Error(`unexpected argument: ${token}`)
  }
  assert(entryId, 'repair reset requires an ENTRY_ID')
  const officialEntry = await resolveOfficialEntry(entryId)
  const result = await resetUserInstallOverride({
    id: officialEntry.id,
    officialTrust: officialEntry.trust,
    ...(reason === undefined ? {} : { reason }),
  })
  const payload = {
    action: 'reset',
    entryId: officialEntry.id,
    officialTrust: officialEntry.trust,
    effectiveTrust: officialEntry.trust,
    removed: result.removed,
    userOverridesPath: result.path,
  }
  if (json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else process.stdout.write(`reset: ${payload.entryId} (removed=${payload.removed}, effective=${payload.effectiveTrust})\n`)
}

interface RepairRunOptions {
  entryId: string
  spec: UserInstallOverrideSpec
  planFile?: string
  sandbox?: string
  maxRounds: number
  reason?: string
  noUserPath: boolean
  json: boolean
}

function parseRepairRunArgs(args: string[]): RepairRunOptions {
  let entryId: string | undefined
  let planFile: string | undefined
  let sandbox: string | undefined
  let maxRounds = 5
  let reason: string | undefined
  let noUserPath = false
  let json = false
  const spec: UserInstallOverrideSpec = {}
  const headerEnvs: string[] = []
  const headerPrefixes: string[] = []
  const requiredEnvRefs: string[] = []

  const takeValue = (index: number, flag: string): string => {
    const value = args[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`)
    return value
  }

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (token === '--json') json = true
    else if (token === '--install-only') spec.installOnly = true
    else if (token === '--no-user-path') noUserPath = true
    else if (token === '--source') { spec.source = takeValue(i, token); i += 1 }
    else if (token === '--type') {
      const value = takeValue(i, token) as ComponentType
      if (!TYPES.has(value)) throw new Error(`unsupported type: ${value}`)
      spec.type = value
      i += 1
    } else if (token === '--profile') { spec.profile = takeValue(i, token); i += 1 }
    else if (token === '--skill') { spec.skill = takeValue(i, token); i += 1 }
    else if (token === '--bin') { spec.bin = takeValue(i, token); i += 1 }
    else if (token === '--asset') { spec.asset = takeValue(i, token); i += 1 }
    else if (token === '--entrypoint') { spec.entrypoint = takeValue(i, token); i += 1 }
    else if (token === '--version') { spec.version = takeValue(i, token); i += 1 }
    else if (token === '--sha256') { spec.sha256 = takeValue(i, token); i += 1 }
    else if (token === '--strip-components') {
      const raw = takeValue(i, token)
      if (!/^\d+$/.test(raw)) throw new Error('--strip-components must be a non-negative integer')
      spec.stripComponents = Number(raw)
      i += 1
    } else if (token === '--server-name') { spec.serverName = takeValue(i, token); i += 1 }
    else if (token === '--header-env') { headerEnvs.push(takeValue(i, token)); i += 1 }
    else if (token === '--header-prefix') { headerPrefixes.push(takeValue(i, token)); i += 1 }
    else if (token === '--env-ref') { requiredEnvRefs.push(takeValue(i, token)); i += 1 }
    else if (token === '--notes') { spec.notes = takeValue(i, token); i += 1 }
    else if (token === '--plan-file') { planFile = takeValue(i, token); i += 1 }
    else if (token === '--sandbox') { sandbox = takeValue(i, token); i += 1 }
    else if (token === '--max-rounds') {
      const raw = takeValue(i, token)
      if (!/^[1-9]\d?$/.test(raw) || Number(raw) > 20) throw new Error('--max-rounds must be an integer between 1 and 20')
      maxRounds = Number(raw)
      i += 1
    } else if (token === '--reason') { reason = takeValue(i, token); i += 1 }
    else if (!token.startsWith('--') && entryId === undefined) entryId = token
    else throw new Error(`unexpected argument: ${token}`)
  }

  assert(entryId, 'repair run requires an ENTRY_ID')
  if (headerEnvs.length) spec.headerEnvs = headerEnvs
  if (headerPrefixes.length) spec.headerPrefixes = headerPrefixes
  if (requiredEnvRefs.length) spec.requiredEnvRefs = [...new Set(requiredEnvRefs)].sort()
  const validatedSpec = parseUserInstallOverrideSpec(spec)
  return {
    entryId,
    spec: validatedSpec,
    ...(planFile === undefined ? {} : { planFile }),
    ...(sandbox === undefined ? {} : { sandbox }),
    maxRounds,
    ...(reason === undefined ? {} : { reason }),
    noUserPath,
    json,
  }
}

interface RepairAttemptPlan {
  spec: UserInstallOverrideSpec
  reason?: string
}

async function loadRepairPlanAttempts(planFile: string): Promise<RepairAttemptPlan[]> {
  const resolved = resolve(planFile)
  await assertIntakePath(resolved)
  const bytes = await readIntakeFile(resolved, false, 4 * 1024 * 1024)
  assert(bytes, `repair plan file not found: ${resolved}`)
  const raw = JSON.parse(bytes.toString('utf8')) as unknown
  const list = Array.isArray(raw)
    ? raw
    : (raw !== null && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).attempts)
      ? (raw as { attempts: unknown[] }).attempts
      : null)
  assert(list && list.length > 0 && list.length <= 20, 'repair plan file must contain a non-empty attempts array (1..20)')
  return list.map((item, idx) => {
    assert(item !== null && typeof item === 'object' && !Array.isArray(item), `invalid repair attempt at index ${idx}`)
    const row = item as Record<string, unknown>
    const { reason: attemptReason, ...rest } = row
    const spec = parseUserInstallOverrideSpec(rest)
    if (attemptReason !== undefined) {
      assert(typeof attemptReason === 'string' && attemptReason.trim().length > 0 && attemptReason.length <= 2000, `invalid attempt[${idx}].reason`)
      return { spec, reason: attemptReason }
    }
    return { spec }
  })
}

async function runSubcommand(args: string[]): Promise<void> {
  const options = parseRepairRunArgs(args)
  const [officialEntry, catalog, qaPolicy] = await Promise.all([
    resolveOfficialEntry(options.entryId),
    loadCatalog(),
    loadEntryQaPolicy(PACKAGE_ROOT).catch(() => undefined),
  ])
  const systemLayer = resolveSystemInstallRecord(officialEntry, catalog, qaPolicy)
  const overridesPath = defaultUserInstallOverridesPath()
  const initialOverrides = await loadUserInstallOverrides(overridesPath)
  const existingOverride = matchingUserInstallOverride(initialOverrides, officialEntry)

  const attempts: RepairAttemptPlan[] = options.planFile !== undefined
    ? await loadRepairPlanAttempts(options.planFile)
    : [{ spec: options.spec, ...(options.reason === undefined ? {} : { reason: options.reason }) }]
  const plannedAttempts = attempts.slice(0, options.maxRounds)

  const officialRequest = officialEntry.install ? entryInstallRequest(officialEntry) : undefined
  const catalogMcpTool = officialEntry.type === 'mcp' && officialEntry.sourceName !== undefined
    && (/^[A-Za-z0-9_-]{1,80}$/.test(officialEntry.sourceName) || isOmicverseRegistryEntry(officialEntry) || isFhirDslEntry(officialEntry))
    ? officialEntry.sourceName
    : undefined

  const roundResults: Array<{
    round: number
    source: string
    spec: UserInstallOverrideSpec
    qa: UserInstallQaObservation
    promoted: boolean
    sandboxCleaned?: boolean
  }> = []

  let baseSavedSpec: UserInstallOverrideSpec = { ...(existingOverride?.install ?? {}) }

  for (let idx = 0; idx < plannedAttempts.length; idx += 1) {
    const attempt = plannedAttempts[idx]!
    const mergedSpec = parseUserInstallOverrideSpec({
      ...baseSavedSpec,
      ...options.spec,
      ...attempt.spec,
    })
    const targetSource = mergedSpec.source ?? officialRequest?.source
    assert(targetSource, `Entry ${officialEntry.id} has no saved install source; supply --source LOCATOR`)
    const headerBindings = parseRemoteHeaderBindings(mergedSpec.headerEnvs ?? [], mergedSpec.headerPrefixes ?? [])
    const effectiveEnvRefs = [...new Set([...(officialEntry.install?.requiredEnvRefs ?? []), ...(mergedSpec.requiredEnvRefs ?? [])])]
    const missingEnvRefs = findMissingRequiredEnvRefs({
      ...officialEntry,
      ...(officialEntry.install ? { install: { ...officialEntry.install, requiredEnvRefs: effectiveEnvRefs } } : {}),
    })
    const deferCredentialGatedStartup = shouldDeferCredentialGatedStartup({
      dryRun: false,
      installOnly: mergedSpec.installOnly === true,
      entry: officialEntry,
      pluginSpecSpecifier: mergedSpec.source ? undefined : (systemLayer.pluginSpecSpecifier ?? undefined),
      resolvedSource: targetSource,
      missingEnvRefs,
    })
    const verificationMode: 'installation' | 'startup' = (mergedSpec.installOnly || deferCredentialGatedStartup) ? 'installation' : 'startup'
    const serverName = mergedSpec.serverName ?? officialRequest?.serverName
    const profile = mergedSpec.profile ?? officialRequest?.profile
    const targetType = mergedSpec.type ?? officialRequest?.type ?? officialEntry.type

    let qa: UserInstallQaObservation
    let status: 'installed' | 'configure' | 'failed' = 'failed'
    let sandboxCleaned = false

    try {
      const roundSandbox = options.sandbox === undefined ? undefined : join(resolve(options.sandbox), `round-${idx + 1}`)
      const sandboxed = await withInstallSandbox(roundSandbox, false, async sandboxDshHome =>
        installComponent(targetSource, {
          type: targetType,
          ...(profile === undefined ? {} : { profile }),
          ...(mergedSpec.skill === undefined ? {} : { skill: mergedSpec.skill }),
          ...(mergedSpec.bin === undefined ? {} : { bin: mergedSpec.bin }),
          ...(mergedSpec.asset === undefined ? {} : { asset: mergedSpec.asset }),
          ...(mergedSpec.entrypoint === undefined ? {} : { entrypoint: mergedSpec.entrypoint }),
          ...(mergedSpec.version === undefined ? {} : { version: mergedSpec.version }),
          ...(mergedSpec.sha256 === undefined ? {} : { sha256: mergedSpec.sha256 }),
          ...(mergedSpec.stripComponents === undefined ? {} : { stripComponents: mergedSpec.stripComponents }),
          ...(serverName === undefined ? {} : { serverName }),
          ...(officialRequest?.mcpToolSelection === undefined ? {} : { mcpToolSelection: officialRequest.mcpToolSelection }),
          ...(officialRequest?.mcpExpectedTool === undefined ? {} : { mcpExpectedTool: officialRequest.mcpExpectedTool }),
          ...(catalogMcpTool === undefined ? {} : { catalogMcpTool }),
          ...(headerBindings === undefined ? {} : { headerBindings }),
          dryRun: false,
          ...(process.env.SAGEMED_INSTALL_BUDGET_MS === undefined ? {} : { budgetMs: Number(process.env.SAGEMED_INSTALL_BUDGET_MS) }),
          verificationMode,
          allowUnreviewed: true,
          allowCatalogOverride: true,
          entryTrust: existingOverride?.trust ?? officialEntry.trust,
          configureUserPath: !options.noUserPath && sandboxDshHome === undefined,
          ...(sandboxDshHome !== undefined ? { dshHome: sandboxDshHome } : options.noUserPath ? { dshHome: resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh')) } : {}),
        }),
      )
      sandboxCleaned = sandboxed.sandboxCleaned
      const outcome = sandboxed.value
      status = outcome.status === 'installed' ? 'installed' : outcome.status === 'configure' ? 'configure' : 'failed'
      qa = buildInstallQaObservation({
        entryId: officialEntry.id,
        outcome,
        layer: 'user',
        verificationMode,
        credentialGatedStartupDeferred: deferCredentialGatedStartup,
        missingEnvRefs,
        round: idx + 1,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      qa = {
        layer: 'user',
        status: 'failed',
        observedAt: new Date().toISOString(),
        verificationMode,
        installation: 'failed',
        activation: 'not-run',
        startup: 'not-run',
        error: message.slice(0, 4000),
      }
    }

    const passed = isPassingUserInstallQa(qa)
    const persistedSpec: UserInstallOverrideSpec = parseUserInstallOverrideSpec({
      ...mergedSpec,
      source: targetSource,
      type: targetType,
    })
    roundResults.push({
      round: idx + 1,
      source: targetSource,
      spec: persistedSpec,
      qa,
      promoted: passed,
      ...(sandboxCleaned ? { sandboxCleaned: true } : {}),
    })

    if (passed) {
      const successReason = attempt.reason ?? options.reason ?? `verified in local repair round ${idx + 1} (${verificationMode})`
      const saved = await recordUserInstallPromotion({
        entry: officialEntry,
        officialTrust: officialEntry.trust,
        reason: successReason,
        qa,
        install: persistedSpec,
        incrementAttempt: true,
        action: 'repair-succeeded',
        overridesPath,
      })
      const payload = {
        status: 'repaired' as const,
        entryId: officialEntry.id,
        officialTrust: officialEntry.trust,
        effectiveTrust: saved.row.trust,
        officialCatalogUnchanged: true,
        roundsExecuted: roundResults.length,
        totalAttempts: saved.row.attempts,
        maxRounds: options.maxRounds,
        savedInstall: saved.row.install ?? null,
        qa: saved.row.qa,
        roundResults,
        userOverridesPath: saved.path,
        syncOfficialCommand: `sagemed-cli repair sync-official ${officialEntry.id} --apply`,
      }
      if (options.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      else {
        process.stdout.write(`repaired: ${payload.entryId} (official=${payload.officialTrust} -> effective=${payload.effectiveTrust}, rounds=${payload.roundsExecuted})\n`)
        process.stdout.write(`saved-install: ${JSON.stringify(payload.savedInstall)}\n`)
        process.stdout.write(`user-overrides: ${payload.userOverridesPath}\n`)
      }
      return
    }

    const failReason = attempt.reason ?? options.reason ?? `repair round ${idx + 1} ${status}: ${(qa.error ?? 'verification did not pass').slice(0, 400)}`
    await recordUserInstallDemotion({
      entry: officialEntry,
      officialTrust: officialEntry.trust,
      reason: failReason,
      qa,
      install: persistedSpec,
      incrementAttempt: true,
      action: 'repair-failed',
      overridesPath,
    })
    baseSavedSpec = persistedSpec
  }

  const latestOverrides = await loadUserInstallOverrides(overridesPath)
  const latestRow = matchingUserInstallOverride(latestOverrides, officialEntry)
  const remainingRounds = Math.max(0, options.maxRounds - roundResults.length)
  const lastRound = roundResults[roundResults.length - 1]
  const payload = {
    status: 'repair-failed' as const,
    entryId: officialEntry.id,
    officialTrust: officialEntry.trust,
    effectiveTrust: latestRow?.trust ?? 'candidate',
    officialCatalogUnchanged: true,
    roundsExecuted: roundResults.length,
    totalAttempts: latestRow?.attempts ?? roundResults.length,
    maxRounds: options.maxRounds,
    remainingRounds,
    lastError: lastRound?.qa.error ?? 'installation or startup verification did not pass',
    roundResults,
    nextCommand: `sagemed-cli repair run ${officialEntry.id} --source <WORKING_SOURCE> [--install-only]`,
    userOverridesPath: overridesPath,
  }
  if (options.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else {
    process.stdout.write(`repair-failed: ${payload.entryId} (effective=${payload.effectiveTrust}, rounds=${payload.roundsExecuted}/${payload.maxRounds})\n`)
    process.stdout.write(`error:          ${payload.lastError}\n`)
    process.stdout.write(`next:           ${payload.nextCommand}\n`)
    process.stdout.write(`user-overrides: ${payload.userOverridesPath}\n`)
  }
  process.exitCode = 2
}

async function syncOfficialSubcommand(args: string[]): Promise<void> {
  let entryId: string | undefined
  let apply = false
  let json = false
  for (const token of args) {
    if (token === '--apply') apply = true
    else if (token === '--json') json = true
    else if (!token.startsWith('--') && entryId === undefined) entryId = token
    else throw new Error(`unexpected argument: ${token}`)
  }
  assert(entryId, 'repair sync-official requires an ENTRY_ID')
  const officialEntry = await resolveOfficialEntry(entryId)
  const overridesPath = defaultUserInstallOverridesPath()
  const overrides = await loadUserInstallOverrides(overridesPath)
  const row = matchingUserInstallOverride(overrides, officialEntry)
  assert(row && row.trust === 'formal' && row.qa, `no verified formal user override found for ${entryId}`)
  const fullStartupOk = row.qa.status === 'installed'
    && row.qa.verificationMode === 'startup'
    && ['passed', 'not-applicable'].includes(row.qa.installation)
    && ['passed', 'not-applicable'].includes(row.qa.startup)
  const credentialGatedOk = row.qa.status === 'installed'
    && ['installation', 'startup'].includes(row.qa.verificationMode)
    && row.qa.installation === 'passed'
    && row.qa.startup === 'requires-credentials'
    && (officialEntry.install?.requiredEnvRefs?.length ?? 0) > 0
  assert(
    (fullStartupOk || credentialGatedOk) && row.qa.receiptSha256 !== undefined,
    'sync-official requires passing startup verification (or verified installation with requires-credentials and required_env_refs) plus a real receiptSha256',
  )

  const identity = entryQaIdentity(officialEntry)
  const qaPolicyPath = resolve(PACKAGE_ROOT, 'data/entry-qa-policy.json')
  const currentPolicy = await loadEntryQaPolicy(PACKAGE_ROOT)
  const previous = currentPolicy.records[identity] ?? null
  const nextRecord: EntryQaRecord = {
    stableId: previous?.stableId ?? `entry:${identity.slice(0, 24)}`,
    status: row.qa.status,
    observedAt: row.qa.observedAt,
    verificationMode: row.qa.verificationMode,
    installation: row.qa.installation,
    startup: row.qa.startup,
    evidenceSha256: row.qa.receiptSha256,
    eligible: true,
  }

  if (apply) {
    await assertIntakePath(qaPolicyPath)
    await withIntakeFileLock(qaPolicyPath + '.lock', async () => {
      const latest = await loadEntryQaPolicy(PACKAGE_ROOT)
      const updated = parseEntryQaPolicy({
        _locked: false,
        schemaVersion: 1,
        records: {
          ...latest.records,
          [identity]: nextRecord,
        },
      })
      const content = JSON.stringify(updated, null, 2) + '\n'
      const temporary = `${qaPolicyPath}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, content, { flag: 'wx' })
        for (let attempt = 0; attempt < 8; attempt += 1) {
          try {
            await rename(temporary, qaPolicyPath)
            break
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt === 7) throw error
            await delay(50 * (attempt + 1))
          }
        }
      } finally {
        await unlink(temporary).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        })
      }
    })
  }

  const payload = {
    status: apply ? 'applied' : 'preview',
    entryId: officialEntry.id,
    qaIdentity: identity,
    officialQaPolicyPath: qaPolicyPath,
    previous,
    next: nextRecord,
    followUpNote: officialEntry.trust === 'candidate'
      ? 'entry-qa-policy.json updated; also promote trust in data/entry-index.json + data/plugins/ and run pnpm run build && sagemed-cli catalog validate'
      : 'run sagemed-cli catalog validate to confirm consistency',
    nextCommand: 'sagemed-cli catalog validate',
  }
  if (json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else {
    process.stdout.write(`${payload.status}: ${payload.entryId} -> ${payload.officialQaPolicyPath}\n`)
    process.stdout.write(`identity: ${payload.qaIdentity}\n`)
    if (!apply) process.stdout.write('preview only; pass --apply to write the official QA policy file\n')
    process.stdout.write(`note: ${payload.followUpNote}\n`)
  }
}

export async function repairCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args
  if (!sub || ['--help', '-h', '--help-all'].includes(sub)) {
    process.stdout.write(repairHelp)
    return
  }
  if (sub === 'status') return statusSubcommand(rest)
  if (sub === 'demote') return demoteOrPromoteSubcommand('demote', rest)
  if (sub === 'promote') return demoteOrPromoteSubcommand('promote', rest)
  if (sub === 'run') return runSubcommand(rest)
  if (sub === 'reset') return resetSubcommand(rest)
  if (sub === 'sync-official') return syncOfficialSubcommand(rest)
  throw new Error(`unknown repair subcommand '${sub}'. Run 'sagemed-cli repair --help'.`)
}
