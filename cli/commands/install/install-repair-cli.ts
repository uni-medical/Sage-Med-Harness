// LOCKED: false
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { loadCatalog } from '../../core/catalog/catalog.js'
import { loadOfficialCliEntryIndex } from '../../core/catalog/cli-inventory.js'
import { entryInstallRequest, findEntry, isEntryId, type CatalogUnitEntry } from '../../core/catalog/entry-index.js'
import { entryQaIdentity, loadEntryQaPolicy } from '../../core/catalog/entry-qa-policy.js'
import type { ComponentType } from '../../core/catalog/marketplace-types.js'
import {
  applyUserInstallOverridesToEntry,
  defaultUserInstallOverridesPath,
  completedInstallOnly,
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
import * as userInventory from '../../core/catalog/user-inventory.js'
import { defaultUserInventoryRoot } from '../../core/catalog/user-inventory.js'
import {
  buildEntryInstallOptions,
  findMissingRequiredEnvRefs,
  redactInstallDiagnostic,
  runStagedInstallAndVerify,
  shouldDeferCredentialGatedStartup,
  withInstallSandbox,
} from '../../core/installer/engine/install-execution.js'
import { readIntakeFile } from '../../core/shared/fs-lock.js'
import { PACKAGE_ROOT, REPO_PATHS } from '../../core/shared/paths.js'
import { runAdhocContractCheck, type AdhocContractCheckReport } from './install-contract-check.js'
import { installVerifyCommand } from './install-verify-cli.js'

const loadUserInventoryContents = userInventory.loadUserInventoryContents ?? userInventory.loadUserInventory
const TYPES = new Set<ComponentType>(['dsh-plugin', 'skill', 'mcp', 'cli'])
const USER_ADDED_ID = /^(?:skill|mcp|cli|dsh-plugin):user\/added\/[a-f0-9]{24}$/

export const userInstallRepairHelp = `sagemed-cli install repair（别名 install receipt）：用户侧双层安装回执与循环修复

两份文件分离维护：
  - 系统层官方只读文件：domain_resources/entry-index.json + domain_resources/install/specs/ + domain_resources/policies/entry-qa-policy.json
  - 用户层本地可写文件：~/.dsh-med/user-inventory/install-overrides.json（可通过 DSH_MED_USER_INSTALL_OVERRIDES 覆盖）

子命令：
  sagemed-cli install repair status [ENTRY_ID] [--json]
      查看系统层与用户本地信任状态、已保存安装覆写参数、修复历史（同时支持官方 Entry 与 user/added/* 组件）。

  sagemed-cli install repair run ENTRY_ID [安装覆写参数] [--checks FILE] [--env-ref ENV] [--plan-file FILE] [--sandbox DIR] [--max-rounds N] [--reason TEXT] [--json]
      执行统一三阶段安装修复循环（也可简写为 sagemed-cli install ENTRY_ID --repair ...）：
        - 失败或需配置时自动记录脱敏证据并在本地置为 candidate（退出码 2）；
        - 真实安装与校验（及可选 --checks Stage 3 契约）通过后自动保存参数至用户文件，并恢复/晋升为 formal（退出码 0）。
      user/added/* 组件沿用原入口和验收条件，默认最多重验 10 次。生成的 Python CLI 缺包时，由具名 DSH Profile 从 DSH_MED_PYTHON_WHEEL_STORE 提供的已审阅锁中选取新环境。DSH 不可用时不切换。
      用户新增组件可指定 --checks、--max-rounds、--json，始终在独立目录内完整复验。
      官方目录可指定 --install-only 仅检查安装阶段，成功时保留当前资格。
      支持的安装覆写参数：
        --source LOCATOR --type TYPE --profile NAME --skill NAME --bin NAME
        --asset ID --entrypoint PATH --version VERSION --sha256 SHA --strip-components N
        --server-name NAME --header-env Header=ENV --header-prefix Header=PREFIX
        --env-ref ENV_NAME --checks FILE --sandbox DIR --install-only --no-user-path

  sagemed-cli install repair demote ENTRY_ID --reason TEXT [--json]
      在用户本地文件中将 Formal 降级为 Candidate（不改动官方仓库文件）。

  sagemed-cli install repair promote ENTRY_ID --reason TEXT [--json]
      在已有本地真实安装/启动通过记录时，将 Candidate 晋升/恢复为 Formal。

  sagemed-cli install repair reset ENTRY_ID [--reason TEXT] [--json]
      清除用户本地覆写记录，恢复使用系统层官方基线。

注：维护者将已验证用户记录回写官方 QA 策略文件请使用 'sagemed-cli-dev repair sync-official ENTRY_ID [--apply]'。
`

interface RepairRunOptions {
  spec: UserInstallOverrideSpec
  noUserPath: boolean
  checksPath?: string
  planFile?: string
  sandbox?: string
  maxRounds: number
  reason?: string
  json: boolean
}

function parseRunOptions(args: string[]): RepairRunOptions {
  const spec: UserInstallOverrideSpec = {}
  const headerEnvs: string[] = []
  const headerPrefixes: string[] = []
  const requiredEnvRefs: string[] = []
  let noUserPath = false
  let checksPath: string | undefined
  let planFile: string | undefined
  let sandbox: string | undefined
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
        '--header-prefix', '--env-ref', '--notes', '--checks', '--plan-file', '--sandbox', '--max-rounds', '--reason',
      ].includes(option)
    ) {
      const value = args[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${option} requires a value`)
      i += 1
      if (option === '--source') spec.source = value
      else if (option === '--type') {
        if (!TYPES.has(value as ComponentType)) throw new Error(`unsupported component type: ${value}`)
        spec.type = value as ComponentType
      } else if (option === '--profile') spec.profile = value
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
      } else if (option === '--server-name') spec.serverName = value
      else if (option === '--header-env') headerEnvs.push(value)
      else if (option === '--header-prefix') headerPrefixes.push(value)
      else if (option === '--env-ref') requiredEnvRefs.push(value)
      else if (option === '--notes') spec.notes = value
      else if (option === '--checks') checksPath = resolve(value)
      else if (option === '--plan-file') planFile = value
      else if (option === '--sandbox') sandbox = value
      else if (option === '--max-rounds') {
        const parsed = Number(value)
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) throw new Error('--max-rounds must be an integer between 1 and 20')
        maxRounds = parsed
      } else if (option === '--reason') reason = value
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
    ...(checksPath === undefined ? {} : { checksPath }),
    ...(planFile === undefined ? {} : { planFile }),
    ...(sandbox === undefined ? {} : { sandbox }),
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
    : raw !== null && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).attempts)
      ? ((raw as Record<string, unknown>).attempts as unknown[])
      : null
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

export async function resolveOfficialCatalogEntry(entryId: string): Promise<CatalogUnitEntry> {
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

  const targetId = positional[0]!
  if (USER_ADDED_ID.test(targetId)) {
    const invRoot = defaultUserInventoryRoot()
    const inv = await loadUserInventoryContents(invRoot)
    const row = inv.entries.find(item => item.id === targetId)
    assert(row, `User Entry not found in ${invRoot}: ${targetId}`)
    const payload = {
      entryId: row.id,
      entryKind: 'user-added' as const,
      userInventoryRoot: invRoot,
      officialTrust: null,
      effectiveTrust: row.entry.trust,
      entryVersion: row.version,
      installationCheck: row.installationCheck ?? null,
      aiRepairContext: {
        needsRepair: row.entry.trust !== 'formal' || row.installationCheck?.status !== 'passed',
        lastError: row.installationCheck?.status === 'passed' ? null : (row.installationCheck?.reason ?? null),
        suggestedCommands: {
          verify: `sagemed-cli install verify ${row.id} [--checks <FILE>]`,
          install: `sagemed-cli install ${row.id}${row.entry.type === 'dsh-plugin' ? ' --profile default' : ''}`,
        },
      },
    }
    if (json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      return
    }
    process.stdout.write(`entry:           ${row.id} (user-added)\n`)
    process.stdout.write(`effective-trust: ${row.entry.trust}\n`)
    process.stdout.write(`check-status:    ${row.installationCheck?.status ?? 'unverified'}\n`)
    if (row.installationCheck?.reason) process.stdout.write(`check-reason:    ${row.installationCheck.reason}\n`)
    return
  }

  const officialEntry = await resolveOfficialCatalogEntry(targetId)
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
        verify: `sagemed-cli install verify ${officialEntry.id}`,
        demote: `sagemed-cli install repair demote ${officialEntry.id} --reason "<local failure reason>"`,
        repairRun: `sagemed-cli install repair run ${officialEntry.id} --profile default`,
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
  if (USER_ADDED_ID.test(entryId)) {
    throw new Error(`user/added/* Entries manage trust via 3-stage verification; run 'sagemed-cli install verify ${entryId} [--checks FILE]'`)
  }
  const officialEntry = await resolveOfficialCatalogEntry(entryId)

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
  const officialEntry = await resolveOfficialCatalogEntry(entryId)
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
  if (USER_ADDED_ID.test(entryId)) {
    const options = parseRunOptions(rest)
    // Never discard an installation-only request and execute an unrequested
    // startup probe. User Entries must preserve the reviewed source and scope.
    assert(!options.spec.installOnly,'--install-only 仅适用于官方目录。用户新增组件需要完整复验，本次未执行。')
    assert(!Object.keys(options.spec).length && options.planFile===undefined && options.sandbox===undefined &&
      options.reason===undefined && !options.noUserPath,
      'user/added/* 复验使用原审阅入口与独立目录，仅支持 --checks、--max-rounds 和 --json。')
    const verifyArgs = [
      entryId,
      ...(options.checksPath ? ['--checks', options.checksPath] : []),
      ...(options.json ? ['--json'] : []),
    ]
    const repairRounds=rest.includes('--max-rounds') ? options.maxRounds : 10
    assert(repairRounds<=10,'generated component repair supports at most 10 rechecks')
    return installVerifyCommand(verifyArgs,{repairRounds})
  }

  const options = parseRunOptions(rest)
  const [officialEntry, catalog, qaPolicy] = await Promise.all([
    resolveOfficialCatalogEntry(entryId),
    loadCatalog(),
    loadEntryQaPolicy(PACKAGE_ROOT).catch(() => undefined),
  ])
  const systemLayer = resolveSystemInstallRecord(officialEntry, catalog, qaPolicy)
  const overridesPath = defaultUserInstallOverridesPath()
  const initialOverrides = await loadUserInstallOverrides(overridesPath)
  const existing = matchingUserInstallOverride(initialOverrides, officialEntry)

  const planAttempts: RepairPlanAttempt[] = options.planFile !== undefined
    ? await loadRepairPlan(options.planFile)
    : [{ spec: options.spec, ...(options.reason === undefined ? {} : { reason: options.reason }) }]

  const allowedRounds = Math.min(planAttempts.length, options.maxRounds)

  const roundResults: Array<{
    round: number
    source: string
    resolvedSource: string
    status: 'installed' | 'configure' | 'failed'
    qa: UserInstallQaObservation
    spec: UserInstallOverrideSpec
    installSpec: UserInstallOverrideSpec
    promoted: boolean
    sandboxCleaned?: boolean
    contractCheck?: AdhocContractCheckReport
  }> = []

  const baseSavedSpec: UserInstallOverrideSpec = existing?.install ? { ...existing.install } : {}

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

    const effectiveEnvRefs = [...new Set([...(officialEntry.install?.requiredEnvRefs ?? []), ...(candidateSpec.requiredEnvRefs ?? [])])]
    const missingEnvRefs = findMissingRequiredEnvRefs({
      ...officialEntry,
      ...(officialEntry.install ? { install: { ...officialEntry.install, requiredEnvRefs: effectiveEnvRefs } } : {}),
    })
    const deferCredentialGatedStartup = shouldDeferCredentialGatedStartup({
      dryRun: false,
      installOnly: candidateSpec.installOnly === true,
      entry: officialEntry,
      pluginSpecSpecifier: candidateSpec.source ? undefined : (systemLayer.pluginSpecSpecifier ?? undefined),
      resolvedSource,
      missingEnvRefs,
    })
    const effectiveType = candidateSpec.type ?? officialRequest?.type ?? officialEntry.type
    let verificationMode: 'installation' | 'startup' = (candidateSpec.installOnly || deferCredentialGatedStartup) ? 'installation' : 'startup'

    let qa: UserInstallQaObservation
    let status: 'installed' | 'configure' | 'failed'
    let sandboxCleaned = false
    let contractReport: AdhocContractCheckReport | undefined

    try {
      const roundSandbox = options.sandbox === undefined ? undefined : join(resolve(options.sandbox), `round-${idx + 1}`)
      const sandboxed = await withInstallSandbox(roundSandbox, false, async sandboxDshHome => {
        const call = buildEntryInstallOptions({
          resolvedSource,
          layer: 'user',
          entry: officialEntry,
          officialEntry,
          entryRequest: officialRequest,
          savedSpec: { ...candidateSpec, source: resolvedSource, type: effectiveType },
          cliFlags: {
            noUserPath: options.noUserPath,
            allowUnreviewed: true,
          },
          entryTrustOverride: existing?.trust ?? officialEntry.trust,
          allowCatalogOverride: true,
          deferCredentialGatedStartup,
          sandboxDshHome,
        })
        verificationMode = call.verificationMode
        return runStagedInstallAndVerify({
          entryId: officialEntry.id,
          targetSource: call.targetSource,
          installOptions: call.installOptions,
          layer: 'user',
          verificationMode: call.verificationMode,
          credentialGatedStartupDeferred: deferCredentialGatedStartup,
          missingEnvRefs,
          round: idx + 1,
          contractCheck: options.checksPath
            ? async ({ installedPath }) => {
                contractReport = await runAdhocContractCheck({
                  checksPath: options.checksPath!,
                  entryId: officialEntry.id,
                  type: effectiveType,
                  installedPath,
                  role: officialEntry.harness?.role,
                  harness: officialEntry.harness,
                })
                return {
                  passed: contractReport.passed,
                  value: contractReport,
                  ...(contractReport.passed
                    ? {}
                    : {
                        detail:
                          contractReport.runtime.diagnostic
                          ?? contractReport.integration?.diagnostic
                          ?? 'independent contract check failed',
                      }),
                }
              }
            : undefined,
        })
      })
      sandboxCleaned = sandboxed.sandboxCleaned
      const { outcome, qa: stagedQa } = sandboxed.value
      status = stagedQa.status === 'failed'
        ? 'failed'
        : outcome.status === 'installed'
          ? 'installed'
          : outcome.status === 'configure'
            ? 'configure'
            : 'failed'
      qa = stagedQa
    } catch (error) {
      status = 'failed'
      qa = {
        layer: 'user',
        status: 'failed',
        observedAt: new Date().toISOString(),
        verificationMode,
        installation: 'failed',
        activation: 'not-run',
        startup: 'not-run',
        error: redactInstallDiagnostic(error),
      }
    }

    const persistedSpec: UserInstallOverrideSpec = parseUserInstallOverrideSpec({
      ...candidateSpec,
      source: resolvedSource,
      type: effectiveType,
    })
    const passed = isPassingUserInstallQa(qa)
    roundResults.push({
      round: idx + 1,
      source: resolvedSource,
      resolvedSource,
      status,
      qa,
      spec: persistedSpec,
      installSpec: persistedSpec,
      promoted: passed,
      ...(sandboxCleaned ? { sandboxCleaned: true } : {}),
      ...(contractReport === undefined ? {} : { contractCheck: contractReport }),
    })

    if (passed) {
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
        savedInstall: saved.row.install ?? null,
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

    if (candidateSpec.installOnly && completedInstallOnly(qa)) {
      // A plan may include a full check after this probe. A partial success
      // must neither overwrite a prior Formal record nor promote a candidate.
      if (idx + 1 < allowedRounds) continue
      const payload = {status, entryId, officialTrust: officialEntry.trust,
        effectiveTrust: matchingUserInstallOverride(await loadUserInstallOverrides(overridesPath), officialEntry)?.trust ?? officialEntry.trust,
        promoted: false, roundsExecuted: roundResults.length, roundResults, qa, officialCatalogUnchanged: true}
      if (options.json) process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
      else process.stdout.write(entryId + ' 安装检查通过。未完成启动验收，组件资格保持不变。\n')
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
    nextCommand: `sagemed-cli install repair run ${officialEntry.id} --source <WORKING_SOURCE>`,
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

/**
 * 数据：用户侧 repair / receipt 子命令参数；
 * 算法：统一分发 status / demote / promote / run / reset，将回写官方仓库的 sync-official 严格隔离在维护者入口。
 */
export async function userInstallRepairCommand(
  args: string[],
  options: { helpText?: string; syncOfficialHandler?: (rest: string[]) => Promise<void> } = {},
): Promise<void> {
  const [sub, ...rest] = args
  if (!sub || ['--help', '-h', '--help-all'].includes(sub)) {
    process.stdout.write(options.helpText ?? userInstallRepairHelp)
    return
  }
  if (sub === 'status') return statusSubcommand(rest)
  if (sub === 'demote') return demoteOrPromoteSubcommand('demote', rest)
  if (sub === 'promote') return demoteOrPromoteSubcommand('promote', rest)
  if (sub === 'run') return runSubcommand(rest)
  if (sub === 'reset') return resetSubcommand(rest)
  if (sub === 'sync-official') {
    if (options.syncOfficialHandler) return options.syncOfficialHandler(rest)
    throw new Error("'sync-official' modifies official repository QA policy and is maintainer-only; run 'sagemed-cli-dev repair sync-official ...'")
  }
  // Ergonomic shorthand: `sagemed-cli install receipt <ENTRY_ID> [--json]` defaults to `status <ENTRY_ID>`
  if (isEntryId(sub)) {
    return statusSubcommand(args)
  }
  throw new Error(`unknown repair subcommand '${sub}'. Run 'sagemed-cli install repair --help'.`)
}
