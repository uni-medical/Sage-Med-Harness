// LOCKED: false
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadCatalog } from '../../core/catalog/catalog.js'
import { loadOfficialCliEntryIndex } from '../../core/catalog/cli-inventory.js'
import { entryInstallRequest, findEntry, isEntryId } from '../../core/catalog/entry-index.js'
import { loadEntryQaPolicy } from '../../core/catalog/entry-qa-policy.js'
import { formalInventoryRoot } from '../../core/catalog/formal-inventory.js'
import {
  applyUserInstallOverridesToEntry,
  completedInstallOnly,
  isPassingUserInstallQa,
  loadUserInstallOverrides,
  matchingUserInstallOverride,
  resolveSystemInstallRecord,
} from '../../core/catalog/user-install-overrides.js'
import * as userInventory from '../../core/catalog/user-inventory.js'
import { defaultUserInventoryRoot } from '../../core/catalog/user-inventory.js'
import {
  buildEntryInstallOptions,
  findMissingRequiredEnvRefs,
  readEntryChecks,
  redactInstallDiagnostic,
  runStagedInstallAndVerify,
  shouldDeferCredentialGatedStartup,
  withInstallSandbox,
} from '../../core/installer/engine/install-execution.js'
import { PACKAGE_ROOT } from '../../core/shared/paths.js'
import { localCapacity, localJobs, localResourcePressure, settleLimited } from '../../core/shared/parallel.js'
import { checkUserEntryInstallations, EntryCheckInventory, verifyUserEntry } from '../create/user-entry-install-check.js'
import { runAdhocContractCheck, type AdhocContractCheckReport } from './install-contract-check.js'

const loadUserInventoryContents = userInventory.loadUserInventoryContents ?? userInventory.loadUserInventory
const USER_ADDED_ID = /^(?:skill|mcp|cli|dsh-plugin):user\/added\/[a-f0-9]{24}$/

export type LockRecoverySpec = { sha256: string; pidNamespace: string; waiter?: string }

export const installVerifyHelp = `sagemed-cli install verify（别名 install check）：统一三阶段安装与宿主契约验证

用法：
  sagemed-cli install verify <ENTRY_ID> [--id ENTRY_ID ...] [--checks FILE] [--diagnostic] [--jobs N]
              [--sandbox DIR] [--profile NAME] [--install-only] [--recover-lock SPEC] [--json]

覆盖范围（统一支持用户新增组件与官方目录组件）：
  1. 用户新增组件（<type>:user/added/<hex24>）：
     独立组件可用 --jobs 1 到 100 并发复验，默认 1。每项使用独立目录，库存依次提交，结果按输入顺序返回。
     同批大体积 Python 依赖安装一次只运行一个，其他组件可继续并行。
     执行真实隔离安装（Stage 1–2）与冻结/显式独立检查 checks.mjs（Stage 3：L2 runtimeCheck + L3 integrationCheck），
     全部通过自动晋级 Formal；加 --diagnostic 在独立诊断目录试跑而不改动准入状态或占用库存锁。
  2. 官方目录组件（mcp:... / skill:... / cli:... / dsh-plugin:...）：
     默认在零残留隔离沙箱（--sandbox DIR 或临时目录）中执行真实安装、启动握手与磁盘 schema-v2 回执核验（Stage 1–2），
     生成的 Python 函数或方法使用 --checks FILE.json 核对输入输出，后续复验沿用同版本用例。\n     其他类型传入 --checks FILE 时继续在隔离 DSH Profile 中执行 Stage 3 宿主行为与 Agent 集成回合校验，不污染当前 DSH_HOME。

退出码：全部通过 0；校验未通过 2；参数错误 1。
`

export interface OfficialEntryVerificationRow {
  entryId: string
  entryKind: 'official'
  officialTrust: 'formal' | 'candidate'
  effectiveTrust: 'formal' | 'candidate'
  passed: boolean
  sandboxCleaned: boolean
  stageSummary: {
    stage1_install: string
    stage2_probe: string
    stage3_contract: 'not-run' | 'passed' | 'failed'
  }
  qa: unknown
  missingResources?: string[]
  contractCheck?: AdhocContractCheckReport
}

/**
 * 数据：用户增量 Entry ID 列表与可选独立检查模块；
 * 算法：先校验全部输入与库存锁状态，再按并发上限隔离验收，库存写入仍由原写入器逐项提交。
 */
export async function runEntryChecks(
  ids: string[],
  checks?: Buffer,
  { diagnostic = false, recoverLock, repairRounds=0, jobs=1 }: { diagnostic?: boolean; recoverLock?: LockRecoverySpec; repairRounds?:number; jobs?:number } = {},
) {
  assert(ids.length > 0 && ids.length <= 1000 && new Set(ids).size === ids.length, 'provide 1 to 1000 distinct Entry IDs')
  localJobs(jobs)
  assert(jobs===1 || (!recoverLock && !repairRounds),'--jobs applies only to independent installation checks')
  assert(!recoverLock || ids.length === 1, '--recover-lock requires exactly one Entry')
  assert(!diagnostic || (checks && !recoverLock), '--diagnostic requires --checks and cannot use --recover-lock')
  const inventoryRoot = defaultUserInventoryRoot()
  const inventory = await loadUserInventoryContents(inventoryRoot)
  assert(!inventory._locked, 'user inventory is LOCKED')
  const versions=new Map<string,string>()
  const adapters:userInventory.UserEntry[]=[]
  for (const id of ids) {
    const row = inventory.entries.find(item => item.id === id)
    assert(row, 'unknown user Entry ID: ' + id)
    versions.set(id,row.version)
    if(jobs>1 && row.entry.type==='cli' && row.stableId.startsWith('paper-python:'))adapters.push(row)
    if (checks) {
      assert(
        row.entry.type === 'skill'
          || (row.entry.type==='cli' && row.stableId.startsWith('paper-python:'))
          || (row.entry.type === 'mcp' && row.materials.some(m => m.source === 'mcp.json'))
          || (row.entry.type === 'dsh-plugin' && row.materials.some(m => m.source === 'index.mjs')),
        '--checks requires a Skill or generated Plugin/MCP/Python Entry',
      )
    }
  }
  const results: Array<Awaited<ReturnType<typeof checkUserEntryInstallations>>[number] |
    Awaited<ReturnType<typeof verifyUserEntry>>> = []
  const verifiedLocks:import('../create/python-install-feedback.js').VerifiedPythonLocks=new Map()
  const interrupted: Array<{ entryId: string; reason: string }> = []
  // Each sandbox owns a different home and check directory. Never retry an
  // installation on pressure, or count an interrupted item as a passing one.
  const {capacity,backoff}=localCapacity(jobs,512*1024**2)
  const onError=(error:unknown)=>{if(localResourcePressure(error))backoff()}
  const large=new Set<string>()
  if(adapters.length){
    const {pythonArtifact,pythonArtifactLock}=await import('../create/generated-python-install.js')
    const {storageIntensiveWheels}=await import('../create/python-wheels.js')
    const sizes=new Map<string,boolean>()
    for(const row of adapters){
      try{
        const lock=await pythonArtifactLock(pythonArtifact(row),{row,root:inventoryRoot})
        if(!lock)continue
        const key=JSON.stringify([lock.path,lock.digest])
        const heavy=sizes.get(key)??await storageIntensiveWheels(lock)
        sizes.set(key,heavy)
        if(heavy)large.add(row.id)
      }catch(error){
        // Preserve the per-entry verification result even for a broken lock.
        onError(error)
        large.add(row.id)
      }
    }
  }
  const batch=jobs>1 ? new EntryCheckInventory(resolve(inventoryRoot),onError) : undefined
  let active=0,peak=0
  const answers=await settleLimited(ids,async id=>{
    peak=Math.max(peak,++active)
    try {
      if(repairRounds){
        assert(!diagnostic && !recoverLock, 'repair cannot change diagnostic or lock recovery checks')
        return await verifyUserEntry(id,repairRounds,{force:true,verifiedLocks,...(checks?{checks}:{})})
      }
      const [row]=await checkUserEntryInstallations([id],inventoryRoot,undefined,{
        force:true,
        ...(batch?{batch,expectedVersion:versions.get(id)!}:{}),
        ...(diagnostic ? { diagnostic: true } : {}),
        ...(checks ? { checks } : {}),
        ...(recoverLock ? { recoverLock } : {}),
      })
      assert(row?.entryId===id,'missing installation result')
      return row
    } catch (error) {
      onError(error)
      throw error
    } finally {
      active--
    }
  },jobs,capacity,large.size?id=>large.has(id):undefined)
  for(const [index,answer] of answers.entries()){
    if(answer.status==='fulfilled')results.push(answer.value)
    else interrupted.push({entryId:ids[index]!,reason:redactInstallDiagnostic(answer.reason)})
  }
  const passed = results.length === ids.length && !interrupted.length && results.every(r => r.check.status === 'passed')
  const formalRoot = formalInventoryRoot(inventoryRoot)
  return {
    scope: 'entry' as const,
    ...(batch?{concurrency:{requested:jobs,peak,...(large.size?{serializedPython:large.size}:{})}}:{}),
    ready: !diagnostic && passed,
    ...(diagnostic ? { diagnostic: true as const, passed, inventoryUpdated: false as const } : {}),
    inventoryRoot,
    formalInventoryRoot: formalRoot,
    interrupted,
    retryEntryIds: interrupted.map(row => row.entryId),
    checks: results.map(row => ({
      ...row,
      evidenceRoot: !row.diagnostic && row.check.admissionVersion === 2 && row.check.status === 'passed' ? formalRoot : inventoryRoot,
    })),
  }
}

/** 数据：官方目录 Entry ID 与可选独立检查路径；算法：在零残留隔离沙箱内执行 Stage 1–3 验证，不改动当前用户环境。 */
export async function verifyOfficialCatalogEntries(
  ids: string[],
  options: {
    checksPath?: string | undefined
    sandbox?: string | undefined
    // Internal only. The joint verifier owns this temporary DSH home.
    jointHome?: string
    profile?: string | undefined
    installOnly: boolean
    diagnostic: boolean
  },
): Promise<{
  scope: 'entry'
  ready: boolean
  passed: boolean
  diagnostic?: true
  interrupted: Array<{ entryId: string; reason: string }>
  retryEntryIds: string[]
  checks: OfficialEntryVerificationRow[]
}> {
  const [officialIndex, catalog, qaPolicy, overrides] = await Promise.all([
    loadOfficialCliEntryIndex(),
    loadCatalog(),
    loadEntryQaPolicy(PACKAGE_ROOT).catch(() => undefined),
    loadUserInstallOverrides(),
  ])

  const checks: OfficialEntryVerificationRow[] = []
  const interrupted: Array<{ entryId: string; reason: string }> = []
  const autoSandboxBase = options.sandbox === undefined && !options.jointHome
    ? await mkdtemp(join(tmpdir(), 'sagemed-install-verify-'))
    : undefined

  try {
    for (let idx = 0; idx < ids.length; idx += 1) {
      const id = ids[idx]!
      const officialEntry = findEntry(officialIndex, id)
      assert(officialEntry, `Entry not found in catalog: ${id}`)
      if (options.checksPath) {
        assert(
          officialEntry.type === 'skill' || officialEntry.type === 'mcp' || officialEntry.type === 'dsh-plugin',
          `--checks requires a skill, mcp, or dsh-plugin Entry (got ${officialEntry.type}: ${id})`,
        )
      }
      const effectiveEntry = applyUserInstallOverridesToEntry(officialEntry, overrides)
      const userOverride = matchingUserInstallOverride(overrides, officialEntry)
      const systemLayer = resolveSystemInstallRecord(officialEntry, catalog, qaPolicy)
      const request = entryInstallRequest(officialEntry.install !== undefined ? officialEntry : effectiveEntry)
      const missingEnvRefs = findMissingRequiredEnvRefs(effectiveEntry)
      const deferCredentialGatedStartup = shouldDeferCredentialGatedStartup({
        dryRun: false,
        installOnly: options.installOnly,
        entry: effectiveEntry,
        pluginSpecSpecifier: userOverride?.install?.source ? undefined : (systemLayer.pluginSpecSpecifier ?? undefined),
        resolvedSource: userOverride?.install?.source ?? request.source,
        missingEnvRefs,
      })

      if (options.jointHome) assert(officialEntry.type==='mcp' && effectiveEntry.trust==='formal' && options.profile==='joint' &&
        !options.sandbox && !options.installOnly && !options.diagnostic && !options.checksPath,'invalid joint verification')
      const targetSandbox = options.jointHome ? undefined : join(resolve(options.sandbox ?? autoSandboxBase!), `verify-${idx + 1}`)
      try {
        const sandboxed = await withInstallSandbox(targetSandbox, false, async isolatedHome => {
          const sandboxDshHome = options.jointHome ?? isolatedHome
          const call = buildEntryInstallOptions({
            resolvedSource: request.source,
            layer: userOverride?.install ? 'user' : 'system',
            entry: effectiveEntry,
            officialEntry,
            entryRequest: request,
            savedSpec: userOverride?.install,
            mcpValidationProfile: options.jointHome ? options.profile : undefined,
            cliFlags: {
              profile: options.jointHome ? undefined : options.profile ?? (officialEntry.type === 'dsh-plugin' ? (request.profile ?? 'install-verify') : undefined),
              installOnly: options.installOnly,
              noUserPath: true,
              allowUnreviewed: true,
            },
            userOverrideTrust: userOverride?.trust,
            allowCatalogOverride: Boolean(userOverride?.install),
            deferCredentialGatedStartup,
            sandboxDshHome,
          })

          let contractReport: AdhocContractCheckReport | undefined
          const staged = await runStagedInstallAndVerify({
            entryId: id,
            targetSource: call.targetSource,
            installOptions: call.installOptions,
            layer: userOverride?.install ? 'user' : 'system',
            verificationMode: call.verificationMode,
            credentialGatedStartupDeferred: deferCredentialGatedStartup,
            missingEnvRefs,
            contractCheck: options.checksPath
              ? async ({ installedPath }) => {
                  contractReport = await runAdhocContractCheck({
                    checksPath: options.checksPath!,
                    entryId: id,
                    type: effectiveEntry.type,
                    installedPath,
                    role: effectiveEntry.harness?.role,
                    harness: effectiveEntry.harness,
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
          return { staged, contractReport }
        })

        const { staged, contractReport } = sandboxed.value
        const passed = (options.installOnly ? completedInstallOnly(staged.qa) : isPassingUserInstallQa(staged.qa))
          && (options.checksPath === undefined || staged.stageSummary.stage3_contract === 'passed')
        checks.push({
          entryId: id,
          entryKind: 'official',
          officialTrust: officialEntry.trust,
          effectiveTrust: effectiveEntry.trust,
          passed,
          sandboxCleaned: sandboxed.sandboxCleaned,
          stageSummary: staged.stageSummary,
          qa: staged.qa,
          ...(staged.outcome.status === 'configure' && staged.outcome.missingRequiredEnvRefs?.length
            ? { missingResources: staged.outcome.missingRequiredEnvRefs } : {}),
          ...(contractReport === undefined ? {} : { contractCheck: contractReport }),
        })
      } catch (error) {
        interrupted.push({ entryId: id, reason: redactInstallDiagnostic(error) })
      }
    }
  } finally {
    if (autoSandboxBase !== undefined) {
      await rm(autoSandboxBase, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  const allPassed = checks.length === ids.length && interrupted.length === 0 && checks.every(row => row.passed)
  return {
    scope: 'entry',
    ready: !options.diagnostic && !options.installOnly && allPassed,
    passed: allPassed,
    ...(options.diagnostic ? { diagnostic: true } : {}),
    interrupted,
    retryEntryIds: interrupted.map(row => row.entryId),
    checks,
  }
}

/**
 * 数据：命令行参数；
 * 算法：统一路由用户新增 Entry（三层准入与锁恢复）与官方目录 Entry（零残留沙箱三阶段验证）。
 */
export async function installVerifyCommand(
  args: string[],
  { defaultJson = false, repairRounds=0 }: { defaultJson?: boolean; repairRounds?:number } = {},
): Promise<void> {
  if (args.length === 0 || (args.length === 1 && ['--help', '-h', '--help-all'].includes(args[0]!))) {
    process.stdout.write(installVerifyHelp)
    return
  }

  const ids: string[] = []
  let checksPath: string | undefined
  let diagnostic = false
  let installOnly = false
  let jobs:number|undefined
  let json = defaultJson
  let sandbox: string | undefined
  let profile: string | undefined
  let recoverLock: LockRecoverySpec | undefined

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (token === '--json') {
      json = true
    } else if (token === '--diagnostic') {
      assert(!diagnostic, 'duplicate --diagnostic')
      diagnostic = true
    } else if (token === '--install-only') {
      installOnly = true
    } else if (!token.startsWith('--')) {
      assert(!ids.includes(token), `duplicate Entry ID: ${token}`)
      ids.push(token)
    } else if (['--id', '--jobs', '--checks', '--recover-lock', '--sandbox', '--profile'].includes(token)) {
      const value = args[++i]
      assert(value && !value.startsWith('--'), `missing ${token} value`)
      if (token === '--id') {
        assert(!ids.includes(value), `duplicate Entry ID: ${value}`)
        ids.push(value)
      } else if (token === '--jobs') {
        assert(jobs===undefined,'duplicate --jobs')
        jobs=localJobs(value)
      } else if (token === '--checks') {
        assert(!checksPath, 'duplicate --checks')
        checksPath = resolve(value)
      } else if (token === '--sandbox') {
        sandbox = resolve(value)
      } else if (token === '--profile') {
        profile = value
      } else if (token === '--recover-lock') {
        const match = /^(?:(\d{16}-\d{16}-[a-f0-9-]{36}\.json):)?([a-f0-9]{64})@(pid:\[\d+\])$/.exec(value)
        assert(!recoverLock && match, 'provide one exact [WAITER_FILENAME:]lock SHA-256@PID_NAMESPACE')
        recoverLock = {
          sha256: match[2]!,
          pidNamespace: match[3]!,
          ...(match[1] ? { waiter: match[1] } : {}),
        }
      }
    } else {
      throw new Error(`unknown verify option: ${token}`)
    }
  }

  assert(ids.length > 0 && ids.length <= 1000, 'provide 1 to 1000 distinct Entry IDs')
  for (const id of ids) assert(isEntryId(id), `invalid Entry ID: ${id}`)

  const allUserAdded = ids.every(id => USER_ADDED_ID.test(id))
  const noneUserAdded = ids.every(id => !USER_ADDED_ID.test(id))
  assert(jobs===undefined || allUserAdded,'--jobs requires independent user/added/* Entries')
  assert(
    allUserAdded || noneUserAdded,
    'verify user/added/* Entries and official catalog Entries in separate invocations so admission locking stays isolated',
  )

  if (allUserAdded) {
    assert(!sandbox && !installOnly && !profile, '--sandbox/--install-only/--profile apply only to official catalog Entry verification; user/added/* Entries always run in isolated admission homes')
    const result = await runEntryChecks(
      ids,
      checksPath ? await readEntryChecks(checksPath) : undefined,
      { diagnostic, repairRounds, jobs:jobs??1, ...(recoverLock ? { recoverLock } : {}) },
    )
    const ok = result.diagnostic ? result.passed : result.ready
    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      process.stdout.write(`${ok ? 'verified' : 'verification-failed'}: ${ids.length} user Entry check(s) (ready=${result.ready})\n`)
      for (const row of result.checks) {
        const retries='actualRechecks' in row ? `\trechecks=${row.actualRechecks}/${repairRounds}` : ''
        process.stdout.write(`  ${row.entryId}\tstatus=${row.check.status}\ttrust=${row.trust}${retries}\t${row.check.reason}\n`)
        if ('guidance' in row && row.guidance) process.stdout.write(`    ${row.guidance}\n`)
      }
      for (const item of result.interrupted) {
        process.stderr.write(`  interrupted: ${item.entryId}: ${item.reason}\n`)
      }
    }
    process.exitCode = ok ? 0 : 2
    return
  }

  assert(!recoverLock, '--recover-lock applies only to user/added/* Entry check locks')
  if (diagnostic) assert(checksPath, '--diagnostic requires --checks FILE')
  const result = await verifyOfficialCatalogEntries(ids, {
    checksPath,
    sandbox,
    profile,
    installOnly,
    diagnostic,
  })
  const ok = result.diagnostic || installOnly ? result.passed : result.ready
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    process.stdout.write(`${ok ? 'verified' : 'verification-failed'}: ${ids.length} catalog Entry check(s) (passed=${result.passed})\n`)
    for (const row of result.checks) {
      process.stdout.write(
        `  ${row.entryId}\tpassed=${row.passed}\tstage1=${row.stageSummary.stage1_install}\tstage2=${row.stageSummary.stage2_probe}\tstage3=${row.stageSummary.stage3_contract}\tsandboxCleaned=${row.sandboxCleaned}\n`,
      )
    }
    for (const item of result.interrupted) {
      process.stderr.write(`  interrupted: ${item.entryId}: ${item.reason}\n`)
    }
  }
  process.exitCode = ok ? 0 : 2
}
