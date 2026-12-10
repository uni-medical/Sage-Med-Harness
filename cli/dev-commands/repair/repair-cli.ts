// LOCKED: false
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { loadCatalog } from '../../core/catalog/catalog.js'
import { entryInstallRequest, findEntry, isEntryId, type CatalogUnitEntry } from '../../core/catalog/entry-index.js'
import { loadOfficialCliEntryIndex } from '../../core/catalog/cli-inventory.js'
import { entryQaIdentity, loadEntryQaPolicy, parseEntryQaPolicy, type EntryQaRecord } from '../../core/catalog/entry-qa-policy.js'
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
} from '../../core/catalog/user-install-overrides.js'
import { installComponent, type RemoteMcpHeaderBinding } from '../../core/installer/engine/index.js'
import type { ComponentType } from '../../core/catalog/marketplace-types.js'
import { isOmicverseRegistryEntry } from '../../core/installer/runtime/omicverse-mcp-source.js'
import { isFhirDslEntry } from '../../core/installer/adapters/fhir-dsl-runtime.js'
import { assertIntakePath, readIntakeFile, withIntakeFileLock } from '../../core/shared/fs-lock.js'
import { PACKAGE_ROOT, REPO_PATHS } from '../../core/shared/paths.js'

const TYPES = new Set<ComponentType>(['dsh-plugin', 'skill', 'mcp', 'cli'])

export const repairHelp = `sagemed-cli-dev repair：用户侧 Formal/Candidate 生命周期与安装循环修复

两份文件分离维护：
  - 官方维护文件：domain_resources/entry-index.json + domain_resources/policies/entry-qa-policy.json
  - 用户本地文件：~/.dsh-med/user-inventory/install-overrides.json（可通过 DSH_MED_USER_INSTALL_OVERRIDES 覆盖）

子命令：
  sagemed-cli-dev repair status [ENTRY_ID] [--json]
      查看官方与用户本地的信任状态、已保存安装覆写参数和修复历史。

  sagemed-cli-dev repair demote ENTRY_ID --reason TEXT [--json]
      在用户本地文件中将 Formal 降级为 Candidate（不改动官方仓库文件）。

  sagemed-cli-dev repair promote ENTRY_ID --reason TEXT [--json]
      在已有本地真实安装/启动通过记录时，将 Candidate 晋升/恢复为 Formal。

  sagemed-cli-dev repair run ENTRY_ID [安装覆写参数] [--plan-file FILE] [--max-rounds N] [--reason TEXT] [--json]
      执行安装修复循环：
        - 失败或需要配置时自动记录失败证据并将状态置为 candidate（退出码 2），便于继续调整参数迭代；
        - 真实安装与校验通过后自动保存可用安装参数到用户文件，并恢复/晋升为 formal（退出码 0）。
      支持的安装覆写参数：
        --source LOCATOR --type TYPE --profile NAME --skill NAME --bin NAME
        --asset ID --entrypoint PATH --version VERSION --sha256 SHA --strip-components N
        --server-name NAME --header-env Header=ENV --header-prefix Header=PREFIX
        --install-only --no-user-path

  sagemed-cli-dev repair reset ENTRY_ID [--reason TEXT] [--json]
      清除用户本地覆写记录，恢复使用官方维护基线。

  sagemed-cli-dev repair sync-official ENTRY_ID [--apply] [--json]
      维护者命令：将用户本地已通过 startup 校验的记录预览或同步回官方 entry-qa-policy.json。
`

interface RepairRunOptions {
  spec: UserInstallOverrideSpec
  noUserPath: boolean
  planFile?: string
  maxRounds: number
  reason?: string
  json: boolean
}

function assignment(value: string, option: string): [string, string] {
  const equals = value.indexOf('=')
  if (equals <= 0) throw new Error(`${option} requires Header=value`)
  return [value.slice(0, equals), value.slice(equals + 1)]
}

function remoteHeaderBindings(headerEnvs: string[] | undefined, headerPrefixes: string[] | undefined): RemoteMcpHeaderBinding[] | undefined {
  const envs = headerEnvs ?? []
  const prefixesList = headerPrefixes ?? []
  if (envs.length === 0 && prefixesList.length === 0) return undefined
  const prefixes = new Map<string, string>()
  for (const value of prefixesList) {
    const [name, prefix] = assignment(value, '--header-prefix')
    const key = name.toLowerCase()
    if (prefixes.has(key)) throw new Error(`duplicate --header-prefix for ${name}`)
    prefixes.set(key, prefix)
  }
  const seen = new Set<string>()
  const bindings = envs.map(value => {
    const [name, valueFromEnv] = assignment(value, '--header-env')
    const key = name.toLowerCase()
    if (seen.has(key)) throw new Error(`duplicate --header-env for ${name}`)
    seen.add(key)
    const prefix = prefixes.get(key)
    prefixes.delete(key)
    return { name, valueFromEnv, ...(prefix === undefined ? {} : { prefix }) }
  })
  if (prefixes.size > 0) throw new Error(`--header-prefix has no matching --header-env: ${[...prefixes.keys()].join(', ')}`)
  return bindings
}

function parseRunOptions(args: string[]): RepairRunOptions {
  const spec: UserInstallOverrideSpec = {}
  const headerEnvs: string[] = []
  const headerPrefixes: string[] = []
  const requiredEnvRefs: string[] = []
  let noUserPath = false
  let planFile: string | undefined
  let maxRounds = 5
  let reason: string | undefined
  let json = false

  for (let i = 0; i < args.length; i += 1) {
    const option = args[i]!
    if (option === '--json') json = true
    else if (option === '--install-only') spec.installOnly = true
    else if (option === '--no-user-path') noUserPath = true
    else if (
      [
        '--source', '--type', '--profile', '--skill', '--bin', '--asset', '--entrypoint',
        '--version', '--sha256', '--strip-components', '--server-name', '--header-env',
        '--header-prefix', '--env-ref', '--notes', '--plan-file', '--max-rounds', '--reason',
      ].includes(option)
    ) {
      const value = args[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${option} requires a value`)
      i += 1
      if (option === '--source') spec.source = value
      else if (option === '--type') {
        if (!TYPES.has(value as ComponentType)) throw new Error(`unsupported component type: ${value}`)
        spec.type = value as ComponentType
      }
      else if (option === '--profile') spec.profile = value
      else if (option === '--skill') spec.skill = value
      else if (option === '--bin') spec.bin = value
      else if (option === '--asset') spec.asset = value
      else if (option === '--entrypoint') spec.entrypoint = value
      else if (option === '--version') spec.version = value
      else if (option === '--sha256') spec.sha256 = value
      else if (option === '--strip-components') {
        const parsed = Number(value)
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 16) throw new Error('--strip-components must be an integer between 0 and 16')
        spec.stripComponents = parsed
      }
      else if (option === '--server-name') spec.serverName = value
      else if (option === '--header-env') headerEnvs.push(value)
      else if (option === '--header-prefix') headerPrefixes.push(value)
      else if (option === '--env-ref') requiredEnvRefs.push(value)
      else if (option === '--notes') spec.notes = value
      else if (option === '--plan-file') planFile = value
      else if (option === '--max-rounds') {
        const parsed = Number(value)
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) throw new Error('--max-rounds must be an integer between 1 and 20')
        maxRounds = parsed
      }
      else if (option === '--reason') reason = value
    } else {
      throw new Error(`unknown option: ${option}`)
    }
  }
  if (headerEnvs.length > 0) spec.headerEnvs = headerEnvs
  if (headerPrefixes.length > 0) spec.headerPrefixes = headerPrefixes
  if (requiredEnvRefs.length > 0) spec.requiredEnvRefs = [...new Set(requiredEnvRefs)].sort()
  const validatedSpec = Object.keys(spec).length > 0 ? parseUserInstallOverrideSpec(spec) : {}
  return {
    spec: validatedSpec,
    noUserPath,
    ...(planFile === undefined ? {} : { planFile }),
    maxRounds,
    ...(reason === undefined ? {} : { reason }),
    json,
  }
}

interface RepairPlanAttempt {
  spec: UserInstallOverrideSpec
  reason?: string
}

async function loadRepairPlan(planFile: string): Promise<RepairPlanAttempt[]> {
  const path = resolve(planFile)
  const bytes = await readIntakeFile(path, false, 4 * 1024 * 1024)
  assert(bytes, `repair plan file not found: ${path}`)
  const raw = JSON.parse(bytes.toString('utf8')) as unknown
  const list = Array.isArray(raw)
    ? raw
    : (raw !== null && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).attempts)
      ? (raw as Record<string, unknown>).attempts as unknown[]
      : null)
  assert(list && list.length > 0 && list.length <= 20, 'repair plan must be a non-empty JSON array (or { attempts: [...] }) of 1..20 items')
  return list.map(item => {
    assert(item !== null && typeof item === 'object' && !Array.isArray(item), 'repair plan item must be an object')
    const obj = { ...(item as Record<string, unknown>) }
    const itemReason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason : undefined
    delete obj.reason
    return {
      spec: parseUserInstallOverrideSpec(obj),
      ...(itemReason === undefined ? {} : { reason: itemReason }),
    }
  })
}

async function computeReceiptSha256(installationId: string | undefined, dshHomePath: string): Promise<string | undefined> {
  if (!installationId) return undefined
  const receiptPath = join(dshHomePath, 'dsh-med', 'receipts', `${installationId}.json`)
  const bytes = await readIntakeFile(receiptPath, true, 4 * 1024 * 1024).catch(() => null)
  if (!bytes) return undefined
  return createHash('sha256').update(bytes).digest('hex')
}

async function resolveOfficialEntry(entryId: string): Promise<CatalogUnitEntry> {
  assert(isEntryId(entryId), `repair requires a valid Entry ID (e.g. mcp:owner/repo/tool), got: ${entryId}`)
  const officialIndex = await loadOfficialCliEntryIndex()
  const entry = findEntry(officialIndex, entryId)
  assert(entry, `Entry not found in catalog: ${entryId}`)
  return entry
}

async function statusSubcommand(args: string[]): Promise<void> {
  const json = args.includes('--json')
  const positional = args.filter(item => item !== '--json')
  if (positional.some(item => item.startsWith('--')) || positional.length > 1) {
    throw new Error('repair status accepts at most one ENTRY_ID and optional --json')
  }
  const overridesPath = defaultUserInstallOverridesPath()
  const overrides = await loadUserInstallOverrides(overridesPath)

  if (positional.length === 0) {
    const payload = {
      officialFiles: {
        entryIndex: resolve(PACKAGE_ROOT, REPO_PATHS.entryIndex),
        qaPolicy: resolve(PACKAGE_ROOT, REPO_PATHS.qaPolicy),
      },
      userOverridesPath: overridesPath,
      totalOverrides: overrides.entries.length,
      demotedToCandidate: overrides.entries.filter(row => row.officialTrust === 'formal' && row.trust === 'candidate').length,
      promotedToFormal: overrides.entries.filter(row => row.officialTrust === 'candidate' && row.trust === 'formal').length,
      entries: overrides.entries,
    }
    if (json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      return
    }
    process.stdout.write(`official-index: ${payload.officialFiles.entryIndex}\n`)
    process.stdout.write(`official-qa:    ${payload.officialFiles.qaPolicy}\n`)
    process.stdout.write(`user-overrides: ${payload.userOverridesPath}\n`)
    process.stdout.write(`overrides: ${payload.totalOverrides} (demoted=${payload.demotedToCandidate}, promoted=${payload.promotedToFormal})\n`)
    for (const row of overrides.entries) {
      process.stdout.write(`  ${row.id}\tofficial=${row.officialTrust}\teffective=${row.trust}\tattempts=${row.attempts}\tqa=${row.qa?.status ?? 'none'}\t${row.reason}\n`)
    }
    return
  }

  const officialEntry = await resolveOfficialEntry(positional[0]!)
  const [catalog, qaPolicy] = await Promise.all([loadCatalog(), loadEntryQaPolicy(PACKAGE_ROOT).catch(() => undefined)])
  const systemLayer = resolveSystemInstallRecord(officialEntry, catalog, qaPolicy)
  const officialQa = qaPolicy?.records[entryQaIdentity(officialEntry)] ?? null
  const userOverride = matchingUserInstallOverride(overrides, officialEntry) ?? null
  const effectiveEntry = applyUserInstallOverridesToEntry(officialEntry, overrides)
  const requiredEnvRefs = effectiveEntry.install?.requiredEnvRefs ?? []
  const missingEnvRefs = requiredEnvRefs.filter(name => !process.env[name]?.trim())
  const history = overrides.history.filter(row => row.id === officialEntry.id)
  const payload = {
    entryId: officialEntry.id,
    officialFiles: {
      entryIndex: resolve(PACKAGE_ROOT, REPO_PATHS.entryIndex),
      installSpecsDir: resolve(PACKAGE_ROOT, REPO_PATHS.installSpecsDir),
      qaPolicy: resolve(PACKAGE_ROOT, REPO_PATHS.qaPolicy),
    },
    userOverridesPath: overridesPath,
    officialTrust: officialEntry.trust,
    effectiveTrust: effectiveEntry.trust,
    systemLayer,
    officialInstall: officialEntry.install ?? null,
    effectiveInstall: effectiveEntry.install ?? null,
    officialQa,
    userOverride,
    aiRepairContext: {
      needsRepair: effectiveEntry.trust === 'candidate' || !systemLayer.systemReady,
      requiredEnvRefs,
      missingEnvRefs,
      lastError: userOverride?.qa?.error ?? null,
      suggestedCommands: {
        demote: `sagemed-cli-dev repair demote ${officialEntry.id} --reason "<local failure reason>"`,
        repairRun: `sagemed-cli-dev repair run ${officialEntry.id} --profile default`,
        syncOfficial: `sagemed-cli-dev repair sync-official ${officialEntry.id} --apply`,
      },
    },
    history,
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    return
  }
  process.stdout.write(`entry:           ${officialEntry.id}\n`)
  process.stdout.write(`official-trust:  ${officialEntry.trust}\n`)
  process.stdout.write(`effective-trust: ${effectiveEntry.trust}\n`)
  process.stdout.write(`official-source: ${officialEntry.install?.source ?? 'none'}\n`)
  process.stdout.write(`effective-source:${effectiveEntry.install?.source ?? 'none'}\n`)
  process.stdout.write(`user-overrides:  ${overridesPath}\n`)
  if (userOverride) {
    process.stdout.write(`user-attempts:   ${userOverride.attempts}\n`)
    process.stdout.write(`user-qa:         ${userOverride.qa ? `${userOverride.qa.status} (installation=${userOverride.qa.installation}, startup=${userOverride.qa.startup})` : 'none'}\n`)
    process.stdout.write(`user-reason:     ${userOverride.reason}\n`)
  } else {
    process.stdout.write('user-override:   none (using official baseline)\n')
  }
}

async function demoteOrPromoteSubcommand(mode: 'demote' | 'promote', args: string[]): Promise<void> {
  let entryId: string | undefined
  let reason: string | undefined
  let json = false
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (token === '--json') json = true
    else if (token === '--reason') {
      const next = args[i + 1]
      if (!next || next.startsWith('--')) throw new Error('--reason requires a value')
      reason = next
      i += 1
    } else if (!token.startsWith('--') && entryId === undefined) {
      entryId = token
    } else {
      throw new Error(`unexpected argument: ${token}`)
    }
  }
  assert(entryId, `repair ${mode} requires an ENTRY_ID`)
  assert(reason && reason.trim().length > 0, `repair ${mode} requires --reason TEXT`)
  const officialEntry = await resolveOfficialEntry(entryId)

  const outcome = mode === 'demote'
    ? await recordUserInstallDemotion({
      entry: officialEntry,
      officialTrust: officialEntry.trust,
      reason,
      action: 'demote',
    })
    : await recordUserInstallPromotion({
      entry: officialEntry,
      officialTrust: officialEntry.trust,
      reason,
      action: 'promote',
    })

  const payload = {
    status: mode === 'demote' ? 'demoted' : 'promoted',
    entryId: officialEntry.id,
    officialTrust: officialEntry.trust,
    effectiveTrust: outcome.row.trust,
    officialCatalogUnchanged: true,
    userOverridesPath: outcome.path,
    override: outcome.row,
  }
  if (json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else {
    process.stdout.write(`${payload.status}: ${payload.entryId} (official=${payload.officialTrust} -> effective=${payload.effectiveTrust})\n`)
    process.stdout.write(`user-overrides: ${payload.userOverridesPath}\n`)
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
      const next = args[i + 1]
      if (!next || next.startsWith('--')) throw new Error('--reason requires a value')
      reason = next
      i += 1
    } else if (!token.startsWith('--') && entryId === undefined) {
      entryId = token
    } else {
      throw new Error(`unexpected argument: ${token}`)
    }
  }
  assert(entryId, 'repair reset requires an ENTRY_ID')
  const officialEntry = await resolveOfficialEntry(entryId)
  const outcome = await resetUserInstallOverride({
    id: officialEntry.id,
    officialTrust: officialEntry.trust,
    ...(reason === undefined ? {} : { reason }),
  })
  const payload = {
    status: outcome.removed ? 'reset' : 'unchanged',
    entryId: officialEntry.id,
    effectiveTrust: officialEntry.trust,
    removed: outcome.removed,
    previous: outcome.previous,
    userOverridesPath: outcome.path,
  }
  if (json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else {
    process.stdout.write(`${payload.status}: ${payload.entryId} (restored official trust=${payload.effectiveTrust})\n`)
    process.stdout.write(`user-overrides: ${payload.userOverridesPath}\n`)
  }
}

async function runSubcommand(args: string[]): Promise<void> {
  const [entryId, ...rest] = args
  if (!entryId || entryId.startsWith('--')) throw new Error('repair run requires an ENTRY_ID')
  const options = parseRunOptions(rest)
  const officialEntry = await resolveOfficialEntry(entryId)
  const overridesPath = defaultUserInstallOverridesPath()
  const initialOverrides = await loadUserInstallOverrides(overridesPath)
  const existing = matchingUserInstallOverride(initialOverrides, officialEntry)

  const planAttempts: RepairPlanAttempt[] = options.planFile !== undefined
    ? await loadRepairPlan(options.planFile)
    : [{ spec: options.spec, ...(options.reason === undefined ? {} : { reason: options.reason }) }]

  const allowedRounds = Math.min(planAttempts.length, options.maxRounds)
  const dshHomePath = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  const catalogMcpTool = officialEntry.type === 'mcp' && officialEntry.sourceName !== undefined
    && (/^[A-Za-z0-9_-]{1,80}$/.test(officialEntry.sourceName) || isOmicverseRegistryEntry(officialEntry) || isFhirDslEntry(officialEntry))
    ? officialEntry.sourceName
    : undefined

  const roundResults: Array<{
    round: number
    resolvedSource: string
    status: 'installed' | 'configure' | 'failed'
    qa: UserInstallQaObservation
    installSpec: UserInstallOverrideSpec
  }> = []

  let baseSavedSpec: UserInstallOverrideSpec = existing?.install ? { ...existing.install } : {}

  for (let idx = 0; idx < allowedRounds; idx += 1) {
    const attempt = planAttempts[idx]!
    const candidateSpec: UserInstallOverrideSpec = parseUserInstallOverrideSpec({
      ...baseSavedSpec,
      ...options.spec,
      ...attempt.spec,
    })
    const officialRequest = officialEntry.install !== undefined ? entryInstallRequest(officialEntry) : undefined
    const resolvedSource = candidateSpec.source ?? officialRequest?.source
    assert(resolvedSource, `Entry ${officialEntry.id} has no official install source; pass --source LOCATOR`)

    const verificationMode: 'installation' | 'startup' = candidateSpec.installOnly ? 'installation' : 'startup'
    const headerBindings = remoteHeaderBindings(candidateSpec.headerEnvs, candidateSpec.headerPrefixes)
    const serverName = candidateSpec.serverName ?? officialRequest?.serverName
    const effectiveType = candidateSpec.type ?? officialRequest?.type ?? officialEntry.type
    const effectiveProfile = candidateSpec.profile ?? officialRequest?.profile

    let qa: UserInstallQaObservation
    let status: 'installed' | 'configure' | 'failed'

    try {
      const outcome = await installComponent(resolvedSource, {
        type: effectiveType,
        ...(effectiveProfile === undefined ? {} : { profile: effectiveProfile }),
        ...(candidateSpec.skill === undefined ? {} : { skill: candidateSpec.skill }),
        ...(candidateSpec.bin === undefined ? {} : { bin: candidateSpec.bin }),
        ...(candidateSpec.asset === undefined ? {} : { asset: candidateSpec.asset }),
        ...(candidateSpec.entrypoint === undefined ? {} : { entrypoint: candidateSpec.entrypoint }),
        ...(candidateSpec.version === undefined ? {} : { version: candidateSpec.version }),
        ...(candidateSpec.sha256 === undefined ? {} : { sha256: candidateSpec.sha256 }),
        ...(candidateSpec.stripComponents === undefined ? {} : { stripComponents: candidateSpec.stripComponents }),
        ...(serverName === undefined ? {} : { serverName }),
        ...(officialRequest?.mcpToolSelection === undefined ? {} : { mcpToolSelection: officialRequest.mcpToolSelection }),
        ...(officialRequest?.mcpExpectedTool === undefined ? {} : { mcpExpectedTool: officialRequest.mcpExpectedTool }),
        ...(catalogMcpTool === undefined ? {} : { catalogMcpTool }),
        ...(headerBindings === undefined ? {} : { headerBindings }),
        dryRun: false,
        allowUnreviewed: true,
        entryTrust: 'candidate',
        verificationMode,
        configureUserPath: !options.noUserPath,
        ...(options.noUserPath ? { dshHome: dshHomePath } : {}),
        ...(process.env.SAGEMED_INSTALL_BUDGET_MS === undefined ? {} : { budgetMs: Number(process.env.SAGEMED_INSTALL_BUDGET_MS) }),
      })

      const receiptSha256 = await computeReceiptSha256(outcome.installationId, dshHomePath)
      status = outcome.status === 'installed' ? 'installed' : 'configure'
      qa = {
        status,
        observedAt: new Date().toISOString(),
        verificationMode,
        installation: outcome.stages?.installation.status ?? (status === 'installed' ? 'passed' : 'not-run'),
        activation: outcome.stages?.activation.status ?? 'not-run',
        startup: outcome.stages?.startup.status ?? (verificationMode === 'installation' ? 'not-applicable' : 'not-run'),
        ...(outcome.installationId === undefined ? {} : { installationId: outcome.installationId }),
        ...(outcome.installedPath === undefined ? {} : { installedPath: outcome.installedPath }),
        ...(receiptSha256 === undefined ? {} : { receiptSha256 }),
        ...(outcome.tools === undefined || outcome.tools.length === 0 ? {} : { tools: outcome.tools }),
        ...(outcome.error === undefined ? {} : { error: outcome.error.slice(0, 4000) }),
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      status = 'failed'
      qa = {
        status: 'failed',
        observedAt: new Date().toISOString(),
        verificationMode,
        installation: 'failed',
        activation: 'not-run',
        startup: 'not-run',
        error: message.slice(0, 4000),
      }
    }

    const persistedSpec: UserInstallOverrideSpec = parseUserInstallOverrideSpec({
      ...candidateSpec,
      source: resolvedSource,
      type: effectiveType,
    })
    roundResults.push({
      round: idx + 1,
      resolvedSource,
      status,
      qa,
      installSpec: persistedSpec,
    })

    if (isPassingUserInstallQa(qa)) {
      const reason = attempt.reason ?? options.reason ?? `repaired and verified in round ${idx + 1}`
      const saved = await recordUserInstallPromotion({
        entry: officialEntry,
        officialTrust: officialEntry.trust,
        reason,
        qa,
        install: persistedSpec,
        incrementAttempt: true,
        action: 'repair-succeeded',
        overridesPath,
      })
      const payload = {
        status: 'repaired-and-promoted' as const,
        entryId: officialEntry.id,
        officialTrust: officialEntry.trust,
        effectiveTrust: saved.row.trust,
        officialCatalogUnchanged: true,
        roundsExecuted: roundResults.length,
        totalAttempts: saved.row.attempts,
        savedInstallOverride: saved.row.install ?? null,
        qa: saved.row.qa ?? null,
        roundResults,
        userOverridesPath: saved.path,
      }
      if (options.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      else {
        process.stdout.write(`repaired-and-promoted: ${payload.entryId} (official=${payload.officialTrust} -> effective=formal, round=${payload.roundsExecuted})\n`)
        process.stdout.write(`saved-source:   ${resolvedSource}\n`)
        process.stdout.write(`verification:   installation=${qa.installation}; activation=${qa.activation}; startup=${qa.startup}\n`)
        if (qa.installedPath) process.stdout.write(`installed:      ${qa.installedPath}\n`)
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
    nextCommand: `sagemed-cli-dev repair run ${officialEntry.id} --source <WORKING_SOURCE> [--install-only]`,
    userOverridesPath: overridesPath,
  }
  if (options.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else {
    process.stdout.write(`repair-failed: ${payload.entryId} (effective=${payload.effectiveTrust}, rounds=${payload.roundsExecuted}/${payload.maxRounds})\n`)
    process.stdout.write(`error:         ${payload.lastError}\n`)
    process.stdout.write(`next:          ${payload.nextCommand}\n`)
    process.stdout.write(`user-overrides:${payload.userOverridesPath}\n`)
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
  assert(
    row.qa.status === 'installed' &&
    row.qa.verificationMode === 'startup' &&
    ['passed', 'not-applicable'].includes(row.qa.installation) &&
    ['passed', 'not-applicable'].includes(row.qa.startup) &&
    row.qa.receiptSha256 !== undefined,
    'sync-official requires passing startup verification with a real receiptSha256 (run repair run without --install-only)',
  )

  const identity = entryQaIdentity(officialEntry)
  const qaPolicyPath = resolve(PACKAGE_ROOT, REPO_PATHS.qaPolicy)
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
    nextCommand: 'sagemed-cli-dev catalog validate',
  }
  if (json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else {
    process.stdout.write(`${payload.status}: ${payload.entryId} -> ${payload.officialQaPolicyPath}\n`)
    process.stdout.write(`identity: ${payload.qaIdentity}\n`)
    if (!apply) process.stdout.write('preview only; pass --apply to write the official QA policy file\n')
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
  throw new Error(`unknown repair subcommand '${sub}'. Run 'sagemed-cli-dev repair --help'.`)
}
