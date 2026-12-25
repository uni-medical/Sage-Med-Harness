// LOCKED: false
import assert from 'node:assert/strict'
import {randomUUID, createHash} from 'node:crypto'
import {mkdir, writeFile, lstat, stat, readFile, readdir, unlink, readlink} from 'node:fs/promises'
import type {Stats} from 'node:fs'
import {join, resolve, basename} from 'node:path'
import {installComponent, planInstall, type InstallOutcome} from '../../core/installer/engine/index.js'
import {
  assertSecretFreeInstallSource,
  buildEntryInstallOptions,
  redactInstallDiagnostic,
  runStagedInstallAndVerify,
} from '../../core/installer/engine/install-execution.js'
import {entryQaOutcome} from '../../core/catalog/entry-qa-policy.js'
import {entryInstallRequest, type EntryInstallRequest} from '../../core/catalog/entry-index.js'
import {generatedSkillArtifact, generatedSkillSource} from './generated-skill-install.js'
import {GeneratedPluginVerificationError, generatedPluginArtifact, generatedPluginSource} from './generated-plugin-install.js'
import {generatedMcpArtifact, generatedMcpSource} from './generated-mcp-install.js'
import {assertIntakePath, readIntakeFile, withIntakeFileLock, maximumLockWaitMs, entryWriterWaitMs} from '../../core/shared/fs-lock.js'
import {defaultUserInventoryRoot, saveUserInstallationCheck, type UserInstallationCheck} from '../../core/catalog/user-inventory.js'
import * as userInventory from '../../core/catalog/user-inventory.js'
import {my_logger} from '../../core/shared/my-logger.js'
import {pythonGrant} from './python-grants.js'
import {missingResources, readRequiredResources, resourceHint, withServiceRefs} from '../../core/catalog/required-resources.js'
import {ConfigureRequiredError} from '../../core/installer/engine/source-fallback.js'
import {checkPythonCases,pythonCases,type PythonCheck} from './python-checks.js'
import {failedSourcePin, wheelRelease, restoreRecordedWheels, WheelBootstrapFailure, WheelDependencyConflict, type WheelConflict, type WheelLock} from './python-wheels.js'
import {chooseEnvironment,environmentUnavailable,previousPythonInstallations,pythonEnvironmentKey,pythonIssue,type PythonDecision,type PythonInstallFailure,type VerifiedPythonLocks} from './python-install-feedback.js'
import {verifyWithRecovery} from './paper2plugin/admission-loop.js'
import {pythonImportGuidance,pythonImportRequirements} from './paper2plugin/python-project.js'
import {importSiteEvidence,importSiteGuidance} from './paper2plugin/python-entries.js'
import {IncompatiblePythonImport, PythonStartupConfiguration, MissingPythonDistribution, MissingPythonModules, installedProbeHost, pythonArtifact, pythonArtifactLock, pythonSource, type ImportFailure} from './generated-python-install.js'
import {missingIndependentCheckReason, independentCheckPolicy, runIndependentCheck, verifiedCommandPaths, type IndependentObservation} from './user-entry-independent-check.js'
import {materializeUserPlugin} from './user-plugin-files.js'
import {formalInventoryRoot, isFormalAdmission} from '../../core/catalog/formal-inventory.js'
import {atomicWrite} from '../metaharness/store.js'

// 长任务可能缓存旧模块，后加载的检查器保留完整公开读取作为兼容路径。
const loadUserInventoryContents = userInventory.loadUserInventoryContents ?? userInventory.loadUserInventory
export type PluginRepairStage = 'plugin-verification' | 'independent-behavior' | 'independent-integration'

// Concurrent sandboxes may share one *in-flight* inventory read. Never keep a
// resolved trust decision across commits. The existing writer still holds the
// interprocess lock, reloads both stores and checks the version on every save.
export class EntryCheckInventory {
  private tail=Promise.resolve()
  private loading:ReturnType<typeof loadUserInventoryContents>|undefined
  constructor(readonly root:string,readonly onError:(error:unknown)=>void){}

  private enqueue<T>(operation:()=>Promise<T>) {
    const pending=this.tail.then(operation)
    this.tail=pending.then(()=>{},()=>{})
    return pending
  }
  read(){
    if(this.loading)return this.loading
    const pending=this.enqueue(()=>loadUserInventoryContents(this.root)).finally(()=>{
      if(this.loading===pending)this.loading=undefined
    })
    this.loading=pending
    return pending
  }
  save(id:string,version:string,check:UserInstallationCheck) {
    this.loading=undefined
    return this.enqueue(()=>saveUserInstallationCheck(id,version,check,this.root))
  }
}

/** 数据：实际错误；算法：复用统一安装验证流水线的凭据脱敏函数，不保存密钥或原始控制字符。 */
export const installationDiagnostic = redactInstallDiagnostic

/** 数据：本用户 Node 检查协议的锁 inode；算法：检查活跃进程的文件描述符，不能用隔离环境中的 PID 推断锁已释放。 */
async function assertCheckLockClosed(identity: Stats): Promise<{nodeProcesses: number; unobservableNonNodeProcesses: number[]}> {
  let nodeProcesses = 0
  const unobservableNonNodeProcesses: number[] = []
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    const directory = join('/proc', pid)
    try {
      if ((await stat(directory)).uid !== identity.uid) continue
      const status = await readFile(join(directory, 'stat'), 'utf8')
      if (status.slice(status.lastIndexOf(')') + 2).startsWith('Z')) continue
      const executable = (await readFile(join(directory, 'cmdline'))).toString().split('\0')[0] ?? ''
      const node = /^node(?:js)?$/.test(basename(executable)) || /\((?:node|MainThread)\)/.test(status.slice(0, status.lastIndexOf(')') + 1))
      if (node) nodeProcesses++
      let descriptors: string[]
      try {descriptors = await readdir(join(directory, 'fd'))}
      catch (error) {
        if (!node && (error as NodeJS.ErrnoException).code === 'EACCES') {unobservableNonNodeProcesses.push(Number(pid)); continue}
        throw error
      }
      for (const descriptor of descriptors) {
        try {
          const open = await stat(join(directory, 'fd', descriptor))
          assert(open.dev !== identity.dev || open.ino !== identity.ino, 'Entry check lock still has an active file-descriptor owner: ' + pid)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOENT' || code === 'ESRCH') continue
          if (!node && code === 'EACCES') {unobservableNonNodeProcesses.push(Number(pid)); break}
          throw error
        }
      }
    } catch (error) {
      if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) continue
      throw error
    }
  }
  return {nodeProcesses, unobservableNonNodeProcesses}
}

/** 数据：明确指定的旧检查锁摘要；算法：在原库存排他锁内核对 inode 与持有者，归档旧记录，再让原三层检查继续。 */
async function recoverEntryCheckLock(root: string, parent: string, id: string, recovery: {sha256: string; pidNamespace: string; waiter?: string}): Promise<string> {
  assert(process.platform === 'linux' && process.getuid, 'Entry check lock recovery requires local Linux process visibility')
  const own = await readFile('/proc/self/stat', 'utf8')
  assert(await readlink('/proc/self/ns/pid') === recovery.pidNamespace && Number(own.slice(0, own.indexOf(' '))) === process.pid, 'Entry check recovery must run in the audited host PID namespace and matching /proc view')
  const expected = recovery.sha256
  return withIntakeFileLock(join(root, '.inventory.lock'), async assertOwned => {
    const inventory = await loadUserInventoryContents(root)
    assert(!inventory._locked && inventory.entries.some(row => row.id === id), 'Entry check recovery requires an unlocked inventory and an existing Entry')
    const path = recovery.waiter ? join(root, '.inventory.lock.waiters', recovery.waiter) : join(parent, '.check.lock')
    const bytes = (await readIntakeFile(path, false, 4096))!, identity = await lstat(path)
    assert(identity.uid === process.getuid!() && identity.nlink === 1 && !(identity.mode & 0o002), 'Entry check lock recovery requires a single-link, same-user lock without public write access')
    assert(createHash('sha256').update(bytes).digest('hex') === expected, 'Entry check lock digest changed; refusing recovery')
    const record = JSON.parse(bytes.toString()) as Record<string, unknown>
    assert(record && typeof record === 'object' && !Array.isArray(record) && Object.keys(record).every(key => (recovery.waiter ? ['_locked', 'pid', 'arrived', 'deadline'] : ['_locked', 'pid']).includes(key)) && (record._locked === undefined || record._locked === false) && Number.isSafeInteger(record.pid) && Number(record.pid) > 0, 'invalid Entry check lock owner record')
    /** 数据：明确指定的排队票据；算法：只恢复仍阻塞队首的同一有界票据，不推断或清理其他等待者。 */
    const assertWaiterHead = async () => {
      if (!recovery.waiter) return
      const match = /^(\d{16})-(\d{16})-[a-f0-9-]{36}\.json$/.exec(recovery.waiter)!
      const now = Date.now(), arrived = Number(match[1]), deadline = Number(match[2])
      assert(record.arrived === arrived && record.deadline === deadline && arrived <= now && deadline > now && deadline > arrived && deadline - arrived <= maximumLockWaitMs, 'invalid or expired inventory waiter')
      const names = (await readdir(join(root, '.inventory.lock.waiters'))).filter(name => {
        const value = /^(\d{16})-(\d{16})-[a-f0-9-]{36}\.json$/.exec(name)
        return value && Number(value[1]) <= now && Number(value[2]) > now && Number(value[2]) > Number(value[1]) && Number(value[2]) - Number(value[1]) <= maximumLockWaitMs
      }).sort()
      assert(names[0] === recovery.waiter, 'inventory waiter is no longer the queue head')
    }
    await assertWaiterHead()
    const observation = await assertCheckLockClosed(identity)
    const current = await lstat(path), currentBytes = (await readIntakeFile(path, false, 4096))!
    assert(current.dev === identity.dev && current.ino === identity.ino && current.size === identity.size && current.mtimeMs === identity.mtimeMs && currentBytes.equals(bytes), 'Entry check lock changed during recovery; refusing to archive it')
    await assertOwned()
    const archive = join(parent, 'check-lock-recovery-' + randomUUID() + '.json')
    const evidence = {_locked: false, kind: 'dsh-med-entry-check-lock-recovery', target: recovery.waiter ? 'inventory-waiter' : 'entry-check', entryId: id, createdAt: new Date().toISOString(), lock: path, previousSha256: expected, previousContent: bytes.toString(), identity: {dev: identity.dev, ino: identity.ino, uid: identity.uid}, pidNamespace: recovery.pidNamespace, observation, protocol: 'local same-user Node Entry checker; not cross-host recovery'}
    await assertIntakePath(archive)
    await atomicWrite(archive, JSON.stringify({...evidence, status: 'prepared'}, null, 2) + '\n', assertOwned)
    const final = await lstat(path)
    assert(final.dev === identity.dev && final.ino === identity.ino && final.mtimeMs === identity.mtimeMs && (await readIntakeFile(path, false, 4096))!.equals(bytes), 'Entry check lock changed before archival; refusing recovery')
    await assertWaiterHead(); await assertOwned(); await unlink(path)
    await atomicWrite(archive, JSON.stringify({...evidence, status: 'archived', archivedAt: new Date().toISOString()}, null, 2) + '\n', assertOwned)
    return archive
  }, recovery.waiter ? 0 : entryWriterWaitMs())
}

/** 数据：已采纳 Entry ID；算法：在独立本机环境真实安装并核对回执，通过才保存 Formal，失败保留 Candidate。 */
export async function checkUserEntryInstallations(
  ids: string[], root = defaultUserInventoryRoot(),
  services: {plan: typeof planInstall; install: typeof installComponent} = {plan: planInstall, install: installComponent},
  verification: {batch?:EntryCheckInventory; wheelLock?: WheelLock; fetchWheels?:boolean; expectedVersion?:string; force?: boolean; checks?: Buffer; checksSubjectEntryId?: string; diagnostic?: boolean; reuseFailed?: boolean; recoverLock?: {sha256: string; pidNamespace: string; waiter?: string}} = {},
): Promise<Array<{entryId: string; trust: 'formal' | 'candidate'; check: UserInstallationCheck; missingResources?: string[]; missingPythonModules?: string[]; missingPythonDistribution?:string; pythonStartupConfigRefs?:string[]; pythonStartupAnyOf?:true; pythonStartupFile?:string; pythonSourceReview?:true; wheelConflict?:WheelConflict[]; unavailableVenv?:string; failedImport?:ImportFailure; attemptedWheelLockSha256?:string; pythonCheck?: PythonCheck; recoveredLock?: string; diagnostic?: true}>> {
  if (verification.diagnostic) {
    assert(verification.checks && !verification.recoverLock, 'diagnostic checks require explicit independent checks and cannot recover shared locks')
    verification = {...verification, force: true}
  }
  if (verification.recoverLock !== undefined) {
    assert(ids.length === 1 && /^[a-f0-9]{64}$/.test(verification.recoverLock.sha256) && /^pid:\[\d+\]$/.test(verification.recoverLock.pidNamespace), 'lock recovery requires one Entry, its exact lock SHA-256 and audited PID namespace')
    assert(verification.recoverLock.waiter === undefined || /^\d{16}-\d{16}-[a-f0-9-]{36}\.json$/.test(verification.recoverLock.waiter), 'invalid inventory waiter filename')
    verification = {...verification, force: true}
  }
  root = resolve(root)
  const batch=verification.batch
  if(batch)assert(batch.root===root && verification.expectedVersion && !verification.recoverLock,
    'parallel checks require the same inventory and an exact version')
  const logger = new my_logger('entry_add_install'), results = []
  for (const id of ids) {
    assert(/^(?:skill|mcp|cli|dsh-plugin):user\/added\/[a-f0-9]{24}$/.test(id), 'invalid installation check Entry ID')
    const parent = verification.diagnostic ? join(root, 'diagnostics', id.split('/').at(-1)!, randomUUID()) : join(root, 'checks', id.split('/').at(-1)!)
    await assertIntakePath(parent); await mkdir(parent, {recursive: true})
    const recoveredLock = verification.recoverLock ? await recoverEntryCheckLock(root, parent, id, verification.recoverLock) : undefined
    // 数据：同一真实验收流程；算法：诊断使用唯一目录和隔离策略，不占准入锁、不绑定策略、不保存信任状态。
    const evaluate = async () => {
      const inventory = await (batch ? batch.read() : loadUserInventoryContents(root))
      assert(!inventory._locked, 'user inventory is LOCKED; installation check not started')
      const row = inventory.entries.find(row => row.id === id)
      assert(row, 'user Entry disappeared before installation')
      if (verification.expectedVersion) assert(row.version===verification.expectedVersion,'Entry version changed during recovery')
      const python = row.entry.type === 'cli' && row.stableId.startsWith('paper-python:') ? pythonArtifact(row) : undefined
      const grant = python && !verification.diagnostic ? await pythonGrant(row) : undefined
      const declared=readRequiredResources(row.raw.requiredResources)
      for (const {ref,type} of grant?.cacheFiles ?? []) {
        if (!declared.some(r=>r.configRef===ref)) declared.push({type:type??'dataset',name:ref,required:true,configRef:ref})
      }
      const resources = withServiceRefs(declared,grant?.envRefs ?? [])
      const missing = missingResources(resources)
      // Configuration may have changed without changing the artifact. Never
      // reuse an earlier runtime verdict for externally configured inputs.
      const cacheable = !python && !resources.some(r => r.required)
      if (!missing.length) await materializeUserPlugin(row, root)
      let inheritedChecks: Buffer | undefined, inheritedSubject: string | undefined
      if (!verification.checks && isFormalAdmission(row) && !(await readIntakeFile(join(parent,'independent-policy.json'),true))) {
        const formal=formalInventoryRoot(root)
        const report=JSON.parse((await readIntakeFile(join(formal,row.installationCheck!.report),false,16*1024*1024))!.toString())
        inheritedChecks=(await readIntakeFile(join(formal,'checks',id.split('/').at(-1)!,report.independentCheck.policy.file),false,2*1024*1024))!
        inheritedSubject = report.independentCheck.policy.subjectEntryId
      }
      if (python && verification.checks) assert(python.spec.python.name,'Python JSON checks require a function or method')
      const policy = python ? undefined : await independentCheckPolicy(parent, row, verification.checks ?? inheritedChecks, verification.checksSubjectEntryId ?? inheritedSubject)
      const strict = row.entry.type === 'skill' || row.entry.type === 'mcp' && row.materials.some(m=>m.source==='mcp.json') || row.entry.type === 'dsh-plugin' && row.materials.some(m => m.source === 'index.mjs')
      const missingIndependent = missingIndependentCheckReason(id)
      if (cacheable && row.installationCheck?.status === 'passed' && (!strict || row.installationCheck.admissionVersion === 2) && !verification.force && !verification.checks) return {entryId: id, trust: row.entry.trust, check: row.installationCheck}
      if (!missing.length && strict && !policy && !verification.force && row.entry.trust === 'candidate' && row.installationCheck?.status === 'failed' && row.installationCheck.reason === missingIndependent) return {entryId: id, trust: 'candidate' as const, check: row.installationCheck}
      // 重复采纳相同本地制品只返回刚核对的失败观察，不重复安装。显式 check 或新规则仍完整执行。
      if (cacheable && verification.reuseFailed && strict && !verification.force && !verification.checks && row.entry.trust === 'candidate' && row.installationCheck?.status === 'failed' && row.installationCheck.admissionVersion === 2 && /^user-(?:plugin|skill|mcp):/.test(row.installationCheck.source ?? '')) {
        const previous = JSON.parse((await readIntakeFile(join(root, row.installationCheck.report), false, 16 * 1024 * 1024))!.toString())
        if (previous.preconditionOnly === false && (!previous.independentCheck || previous.independentCheck.policy.sha256 === policy?.sha256)) return {entryId: id, trust: 'candidate' as const, check: row.installationCheck}
      }
      const attempt = randomUUID(), report = (verification.diagnostic ? 'diagnostics/' + id.split('/').at(-1)! + '/' + basename(parent) : 'checks/' + id.split('/').at(-1)! + '/' + attempt) + '/result.json'
      const directory = verification.diagnostic ? parent : join(parent, attempt), home = join(directory, 'home')
      if (!verification.diagnostic) await mkdir(directory)
      await assertIntakePath(home)
      const check: UserInstallationCheck = {schemaVersion: 1, ...(strict ? {admissionVersion: 2 as const} : {}), entryVersion: row.version, status: 'failed', checkedAt: new Date().toISOString(), source: null, reason: '', report, reportSha256: '', installationId: null, installedPath: null}
      let outcome: InstallOutcome | null = null, receiptPath: string | null = null, receiptSha256: string | null = null
      let pythonPolicySha256:string|undefined
      let pythonCheck:PythonCheck|undefined
      let missingPythonDistribution:string|undefined,pythonStartupConfigRefs:string[]|undefined,pythonStartupFile:string|undefined,pythonStartupAnyOf:true|undefined
      let missingPythonModules:string[]|undefined,wheelConflict:WheelConflict[]|undefined,unavailableVenv:string|undefined
      let failedImport:ImportFailure|undefined,attemptedWheelLockSha256:string|undefined
      let independentCheck: IndependentObservation | undefined
      let repairStage: PluginRepairStage | undefined
      let preconditionOnly = false
      try {
        if (python && !verification.diagnostic && !verification.checks && row.installationCheck) {
          const prior=await readIntakeFile(join(root,row.installationCheck.report),false,16*1024*1024)
          pythonPolicySha256=JSON.parse(prior!.toString()).pythonPolicySha256
        }
        const cases=python ? await pythonCases(parent,row,verification.checks) : undefined
        if (pythonPolicySha256) assert(cases?.sha256===pythonPolicySha256,'Python checks missing or changed, supply reviewed --checks JSON')
        pythonPolicySha256=cases?.sha256
        if (missing.length) {
          preconditionOnly = true
          throw new ConfigureRequiredError(missing)
        }
        if (python?.spec.project?.functionPrefix?.importLine && !cases) {
          preconditionOnly = true
          throw Error('独立加载导入与函数需要用 --checks 提交审阅过的 Python 输入输出用例。')
        }
        const artifact = row.entry.type === 'skill' && (!row.entry.install || row.entry.install.source.startsWith('user-skill:')) ? generatedSkillArtifact(row) : undefined
        const plugin = row.entry.type === 'dsh-plugin' && (!row.entry.install || row.entry.install.source.startsWith('user-plugin:')) ? generatedPluginArtifact(row) : undefined
        const mcp = row.entry.type === 'mcp' && row.materials.some(m => m.source === 'mcp.json') ? generatedMcpArtifact(row) : undefined
        const request: EntryInstallRequest = python ? {type:'cli', source:pythonSource(python)} : artifact
          ? {type: 'skill', source: generatedSkillSource(artifact)}
          : plugin
            ? {type: 'dsh-plugin', source: generatedPluginSource(plugin)}
            : mcp
              ? {type: 'mcp', source: generatedMcpSource(mcp)}
              : entryInstallRequest(row.entry)
        assertSecretFreeInstallSource(request.source)
        check.source = request.source
        if (strict && !policy) {preconditionOnly = true; throw Error(missingIndependent)}
        const useProfile = request.type === 'dsh-plugin' || Boolean(artifact || plugin || mcp)
        const {installOptions: options} = buildEntryInstallOptions({
          resolvedSource: request.source,
          layer: 'system',
          entryRequest: request,
          cliFlags: {
            type: request.type,
            profile: useProfile ? (request.profile ?? 'entry-add-check') : undefined,
            allowUnreviewed: true,
          },
          generatedOptions: {
            ...(python ? {generatedPythonArtifact: python} : {}),
            ...(grant ? {pythonGrant:grant} : {}),
            ...(artifact ? {generatedSkillArtifact: artifact} : {}),
            ...(plugin ? {generatedPluginArtifact: plugin} : {}),
            ...(mcp ? {generatedMcpArtifact: mcp} : {}),
          },
          entryTrustOverride: 'candidate',
          explicitDshHome: home,
          configureUserPath: false,
          mcpValidationProfile: !useProfile && request.type === 'mcp' ? 'entry-add-check' : undefined,
        })
        if (python && !verification.diagnostic) {
          const lock=verification.wheelLock ?? await pythonArtifactLock(python,{row,root})
          if (lock) {
            options.pythonWheelLock=lock
            attemptedWheelLockSha256=lock.digest
          }
          options.pythonWheelCache=join(root,'python-wheels')
          options.fetchPythonWheels=verification.fetchWheels ?? restoreRecordedWheels()
        }
        logger.info('checking', {entryId: id})
        const {qa} = await runStagedInstallAndVerify<IndependentObservation|PythonCheck>({
          entryId: id,
          targetSource: request.source,
          installOptions: options,
          layer: 'user',
          verificationMode: 'startup',
          expectedPlanRevision: !artifact && !plugin && !mcp ? row.entry.source.revision : undefined,
          strictReceipt: true,
          expectedMcpTools: row.entry.type === 'mcp'
            ? (mcp ? mcp.launch.tools : [row.entry.sourceName ?? row.entry.selection ?? row.entry.name])
            : undefined,
          services,
          onOutcome: o => { outcome = o },
          onDiskReceipt: async r => {
            receiptPath = r.receiptPath
            receiptSha256 = r.sha256
            if (strict) await writeFile(join(directory, 'receipt.json'), r.bytes, {flag: 'wx'})
          },
          contractCheck: cases ? async ({outcome})=>{
            const {missingModule,missingDistribution,failedImport:api,configRefs,configAnyOf,...observation}=await checkPythonCases(cases,outcome.plan.details.shimPath,grant,outcome.plan.details.providerPath,
              python ? installedProbeHost(python) : undefined)
            pythonCheck=observation
            if (api) return {passed:false,value:pythonCheck,error:new IncompatiblePythonImport(api,'Python 固定用例运行失败。',python?.spec.project)}
            if (missingDistribution) return {passed:false,value:pythonCheck,error:new MissingPythonDistribution(missingDistribution)}
            if (missingModule) return {passed:false,value:pythonCheck,error:new MissingPythonModules([missingModule],python?.spec.project)}
            if (configRefs.length) return {passed:false,value:pythonCheck,
              error:new PythonStartupConfiguration(configRefs,'Python 固定用例调用时缺少服务配置。',undefined,configAnyOf)}
            return pythonCheck.passed ? {passed:true,value:pythonCheck} :
              {passed:false,value:pythonCheck,error:new Error('Python 输入输出验收未通过，第 '+pythonCheck.cases.length+' 个用例失败。'+
                (pythonCheck.cases.at(-1)?.actualSha256 ? '返回结果与固定预期不一致，请核对公开契约和用例依据。' :
                  '没有有效的 JSON 结果，请核对调用参数、配置和返回类型。'))}
          } : policy
            ? async ({installedPath}) => {
                independentCheck = await runIndependentCheck(parent, row, installedPath, policy, await verifiedCommandPaths(root, row, inventory.entries))
                const result = independentCheck.integration?.passed === false ? independentCheck.integration.result : independentCheck.result
                if (plugin && !independentCheck.passed) repairStage = independentCheck.integration ? 'independent-integration' : 'independent-behavior'
                if (independentCheck.passed) return {passed: true, value: independentCheck}
                return {
                  passed: false,
                  value: independentCheck,
                  error: new assert.AssertionError({
                    message: 'independent DSH behavior/integration check failed (exit ' + result.exitCode + '): ' + (result.stderr ? result.stderr.slice(0, 1600) : result.stdout.slice(-1600)) + '; see ' + join(root, report),
                  }),
                }
              }
            : undefined,
        })
        assert(qa.receiptSha256 === receiptSha256 && entryQaOutcome(qa) === 'verified',
          'installation QA requires a verified receipt and completed startup checks')
        check.status = 'passed'; check.installationId = outcome!.installationId!; check.installedPath = outcome!.installedPath!
        check.reason = pythonCheck ? '安装、启动与 '+pythonCheck.cases.length+' 个固定输入输出用例通过' : policy ? '原生安装、独立行为与最小集成任务通过，集成使用确定性模型适配器；真实模型与科学效果另行验证' : '实际安装检查通过；不代表业务运行或科学验证通过'
      } catch (error) {
        // This error becomes a failed report below and will no longer be
        // thrown to the outer scheduler. Notify it before redaction.
        batch?.onError(error)
        if (error instanceof IncompatiblePythonImport) failedImport=error.failedImport
        if (error instanceof PythonStartupConfiguration) {
          if (error.refs.length) pythonStartupConfigRefs=error.refs
          if (error.anyOf) pythonStartupAnyOf=true
          pythonStartupFile=error.file
        }
        if (error instanceof MissingPythonDistribution) missingPythonDistribution=error.distribution
        if (error instanceof MissingPythonModules) missingPythonModules=error.modules
        if (error instanceof WheelBootstrapFailure) unavailableVenv=error.python
        if (error instanceof WheelDependencyConflict) wheelConflict=error.conflicts
        if (error instanceof ConfigureRequiredError) {
          check.status = 'configure'
          if (!missing.length) missing.push(...error.envRefs)
        }
        if (error instanceof GeneratedPluginVerificationError || (row.entry.type === 'dsh-plugin' && !preconditionOnly && !repairStage)) repairStage = 'plugin-verification'
        check.reason = missing.length ? resourceHint(missing,resources) : installationDiagnostic(error)
      }
      const modules=missingPythonModules ?? (failedImport ? [failedImport.module] : [])
      const project=python?.spec.project
      if(python && project && missingPythonModules?.length && !missing.length) {
        // Diagnostic only. If the host lacks the optional AST interpreter,
        // keep the original sandbox error and the same repair decision.
        const observed=await importSiteEvidence(project,{...python.modules,[project.entry]:python.source},
          missingPythonModules.slice(0,32)).catch(()=>undefined)
        if(observed)check.reason=installationDiagnostic(check.reason+importSiteGuidance(observed))
      }
      const sourceReview=check.status==='failed' && (project?.missing.length || modules.some(module=>pythonImportGuidance(project,module)))
      const observations={...(grant?{pythonGrantedRefs:grant.envRefs}:{}),...(grant?.cacheFiles?{pythonCacheFiles:grant.cacheFiles}:{}),...(sourceReview?{pythonSourceReview:true as const}:{}),...(pythonStartupFile?{pythonStartupFile}:{}),
        ...(pythonStartupConfigRefs?{pythonStartupConfigRefs}:{}),...(pythonStartupAnyOf?{pythonStartupAnyOf}:{}),...(missingPythonDistribution?{missingPythonDistribution}:{}),
        ...(attemptedWheelLockSha256?{attemptedWheelLockSha256}:{}),...(failedImport?{failedImport}:{}),
        ...(wheelConflict?{wheelConflict}:{}),...(unavailableVenv?{unavailableVenv}:{}),...(pythonCheck?{pythonCheck}:{}),...(missingPythonModules?{missingPythonModules}:{})}
      const document = {_locked: false, platform:process.platform+'-'+process.arch, ...observations,
        ...(pythonPolicySha256?{pythonPolicySha256}:{}), kind: verification.diagnostic ? 'dsh-med-user-entry-diagnostic' : 'dsh-med-user-entry-install-check', ...(strict ? {admissionVersion: 2, receiptFile:'receipt.json'} : {}), entryId: id, entryVersion: row.version, status: check.status, ...(missing.length ? {missingResources:missing} : {}), preconditionOnly, source: check.source, checkedAt: check.checkedAt, reason: check.reason, outcome, receiptPath, receiptSha256, ...(policy ? {independentPolicy: policy} : {}), ...(independentCheck ? {independentCheck} : {}), ...(repairStage ? {repairStage} : {})}
      let bytes = JSON.stringify(document, null, 2) + '\n'
      for (const [name, secret] of Object.entries(process.env)) if (/(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(name) && secret && secret.length >= 8) bytes = bytes.split(JSON.stringify(secret).slice(1, -1)).join('[redacted]')
      check.reportSha256 = createHash('sha256').update(bytes).digest('hex')
      await writeFile(join(root, report), bytes, {flag: 'wx'})
      // 数据：新候选缺少独立前置条件；算法：保留报告和添加回执，不重复改写相同候选状态。显式复查及降级仍提交。
      if (!missing.length && !verification.diagnostic && (!preconditionOnly || verification.force || row.installationCheck || row.entry.trust !== 'candidate')) {
        if(batch)await batch.save(id,row.version,check)
        else await saveUserInstallationCheck(id,row.version,check,root)
      }
      logger.info('checked', {entryId: id, status: check.status, ...(verification.diagnostic ? {diagnostic: true} : {})})
      return {entryId: id, ...observations, trust: verification.diagnostic ? row.entry.trust : check.status === 'passed' ? 'formal' as const : 'candidate' as const, check, ...(missing.length ? {missingResources:missing} : {}), ...(verification.diagnostic ? {diagnostic: true as const} : {})}
    }
    const result = verification.diagnostic ? await evaluate() : await withIntakeFileLock(join(parent, '.check.lock'), evaluate)
    results.push(recoveredLock ? {...result, recoveredLock} : result)
  }
  return results
}

/** One per-target budget for transient retries and changes to the isolated
 * Python environment. The component, version and independent checks stay fixed. */
export async function verifyUserEntry(id:string,rounds:number,options:{
  checks?:Buffer;force?:boolean;offline?:boolean;verifiedLocks?:VerifiedPythonLocks
}={}) {
  const locked=new Set<string>(),required=new Set<string>(),observed=new Set<string>()
  const attempts:Array<{reportSha256:string;lockSha256?:string;missing?:string[]}>=[]
  const repairHistory:PythonDecision[]=[]
  const distributions=new Set<string>()
  const failedPins=new Set<string>(),unavailable=new Set<string>()
  const failedReleases=new Map<string,Set<string>>()
  const store=process.env.DSH_MED_PYTHON_WHEEL_STORE
  const fetchWheels=!options.offline && process.env.DSH_MED_OFFLINE!=='1' &&
    (restoreRecordedWheels() || (rounds>0 && process.env.DSH_MED_PYTHON_WHEEL_FETCH==='pypi'))
  let selected:WheelLock|undefined,version:string|undefined,projectKey:string|undefined
  let previousInstallations:PythonInstallFailure[]|undefined
  let guidance:string|undefined
  const result=await verifyWithRecovery(rounds,async round=>{
    const [row]=await checkUserEntryInstallations([id],undefined,undefined,{
      ...(options.checks?{checks:options.checks}:{}),force:round>0 || options.force===true,reuseFailed:!options.checks && !rounds,
      ...(version?{expectedVersion:version}:{}),...(selected?{wheelLock:selected}:{}),fetchWheels})
    assert(row,'missing installation check '+id)
    version=row.check.entryVersion
    if (row.attemptedWheelLockSha256) locked.add(row.attemptedWheelLockSha256)
    attempts.push({reportSha256:row.check.reportSha256,...(row.attemptedWheelLockSha256?{lockSha256:row.attemptedWheelLockSha256}:{}),
      ...(row.missingPythonModules?{missing:row.missingPythonModules}:{})})
    return row
  },row=>row.check.status==='passed'?undefined:row.missingResources?.length?'待补齐必需资源':row.check.reason,
  undefined,async row=>{
    if (row.pythonSourceReview) {
      guidance='需要复核固定提交内的文件、包根或导出符号。自动规划的草稿可用 create revise --draft ID --target TARGET --feedback 说明缺口，由 DSH 复核同版本补扫结果。'
      return false
    }
    const issue=pythonIssue(row)
    if (!issue || process.env.DSH_MED_PYTHON_WHEEL_LOCK) return false
    const entry=(await loadUserInventoryContents()).entries.find(e=>e.id===id)
    assert(entry && entry.version===version,'Entry version changed during recovery')
    const spec=pythonArtifact(entry).spec
    const {project}=spec
    if(!previousInstallations){
      previousInstallations=await previousPythonInstallations(defaultUserInventoryRoot(),id,row.check).catch(()=>[])
      // Earlier actual imports guide coverage ranking, while the current
      // error still determines the required module, distribution or API.
      const imports=previousInstallations.flatMap(prior=>prior.issue.kind==='missing-module'?
        prior.missingModules??[prior.issue.module]:prior.issue.kind==='import-api'?[prior.issue.module]:[])
      for(const module of [...new Set(imports)].slice(-32))observed.add(module)
    }
    // Share a preference within this one reviewed draft, never an approval,
    // cache path, venv, source change, check result or new dependency authority.
    if (options.verifiedLocks) projectKey=pythonEnvironmentKey(spec)
    const dependencies=project?.dependencies ?? []
    if (issue.kind==='venv-setup') {
      // Replacing a wheel cannot repair venv on the same interpreter.
      // An explicitly chosen interpreter must not be silently replaced.
      if (process.env.DSH_MED_PYTHON!==undefined) return false
      unavailable.add(issue.python)
    }
    if (issue.kind==='missing-module' || issue.kind==='import-api') {
      required.add(issue.module)
      for (const module of row.missingPythonModules ?? [issue.module]) observed.add(module.split('.')[0]!)
    }
    if (issue.kind==='missing-distribution') distributions.add(issue.distribution)
    if (!required.size && !distributions.size) return false
    // The new venv also needs imports that happened to be installed globally.
    const wanted=new Set(observed)
    for (const dep of dependencies) if (dep.scope==='direct') wanted.add(dep.module)
    const {reviewedLocks,matchingLocks,exclusionSummary,recordedImportProviders}=await import('./python-wheel-recovery.js')
    const locks=store?await reviewedLocks(store):[]
    // Only an observed API failure in the pinned distribution can justify
    // trying an alternate reviewed release. Never edit the source declaration.
    let repeatsFailure=(lock:WheelLock)=>false
    // A top-level import in a metadata-only store does not prove that its
    // submodule exists. Avoid spending the budget on that same release.
    if ((issue.kind==='import-api' || issue.kind==='missing-module' && issue.module.includes('.')) &&
        selected && row.attemptedWheelLockSha256===selected.digest) {
      const release=(lock:WheelLock)=>wheelRelease(issue.module,lock.wheels.map(w=>w.name))
      const version=release(selected)
      if (version) {
        const key=issue.kind==='import-api' ? issue.module+':'+issue.symbol : issue.module
        const failed=failedReleases.get(key) ?? new Set<string>()
        failed.add(version)
        failedReleases.set(key,failed)
        repeatsFailure=lock=>failed.has(release(lock) ?? '')
      }
      // A missing attribute need not mean the source pin is wrong.
      // The caller can be incompatible even when the provider is correct.
      if (issue.kind==='import-api' && issue.access!=='attribute') {
        const module=failedSourcePin(dependencies,issue.module,selected)
        if (module) failedPins.add(module)
      }
    }
    if (issue.kind==='import-version') {
      // Prefer changing one of the two observed versions, not an unrelated wheel.
      const pair=issue.conflicts.flatMap(c=>[c.owner,...(c.installed?[c.installed]:[])])
      repeatsFailure=lock=>pair.every(pin=>{
        const [pkg,version]=pin.split('==')
        return pkg && version && wheelRelease(pkg,lock.wheels.map(w=>w.name))===version
      })
    }
    const untried=locks.filter(lock=>!locked.has(lock.digest))
    const find=(rules:typeof dependencies)=>matchingLocks(untried,rules,[...required],[...wanted],fetchWheels,[...observed],unavailable,distributions)
    let eligible=await find(dependencies)
    if (failedPins.size && eligible.matches.every(repeatsFailure)) {
      // Retain the distribution name, platform checks and every unrelated rule.
      eligible=await find(dependencies.map(d=>d.declaration && failedPins.has(d.module)
        ? {...d,declaration:{...d.declaration,requirement:d.module}} : d))
    }
    // Prefer a different allowed release for the same missing API or
    // submodule. Keep other transitive combinations available as fallback.
    const fresh=eligible.matches.filter(lock=>!repeatsFailure(lock))
    const matches=fresh.length ? fresh : eligible.matches
    const {excluded}=eligible
    const priorLocks=projectKey ? options.verifiedLocks?.get(projectKey) : undefined
    const verified=matches.find(lock=>priorLocks?.has(lock.digest))?.digest
    const unmapped=pythonImportRequirements(dependencies,[...observed]).filter(d=>!d.requirement).map(d=>d.module)
    // Optional metadata cannot replace a sandbox result or make a lock eligible.
    const recordedProviders=await recordedImportProviders(locks,unmapped).catch(()=>[])
    const {lock:next,decision}=await chooseEnvironment({issue,required:[...required],dependencies,prior:repairHistory,locks,
      previousInstallations,
      recordedProviders,
      observed:[...observed],
      unconfirmedImports:eligible.unconfirmedImports,
      uncoveredModules:eligible.uncoveredModules,
      ...(verified ? {verified} : {}),
      ...(eligible.importCoverage?{importCoverage:eligible.importCoverage}:{}),
      ...(eligible.splitImports?{splitImports:true}:{}),
      ...(row.attemptedWheelLockSha256?{previous:row.attemptedWheelLockSha256}:{})},matches,options.offline===true)
    if (!matches.length) {
      decision.excluded=excluded
      if (eligible.versionConflicts.length) decision.versionConflicts=eligible.versionConflicts
    }
    repairHistory.push(decision)
    if (!next) {
      const pinned=dependencies.flatMap(d=>wanted.has(d.module) && d.declaration?[d.declaration.requirement]:[])
      const providers=recordedProviders.slice(0,8).map(({root,projects})=>root+' → '+projects.slice(0,4).join('、'))
      const reason=exclusionSummary(excluded,eligible.missingInterpreters)
      const summary=reason ? '筛选结果为'+reason+'。' : locked.size && locks.length ? '可选组合已全部尝试。' : ''
      // The final search excludes locks already tried. Preserve evidence of
      // a split from earlier attempts, including imports beyond the first error.
      const gap=(decision.splitImports || !matches.length && repairHistory.some(d=>d.splitImports))
        ? '本次筛选中，已观察到的导入曾分散在不同依赖锁中。请在同一 Python 环境中核对全部导入'+
          (observed.size ? '（'+[...observed].slice(0,32).join('、')+(observed.size>32?'等':'')+'）' : '')+
          '并提供一份已审阅的完整锁。' : ''
      const missing=decision.uncoveredModules?.length
        ? '已检查的兼容组合中未确认能提供 '+decision.uncoveredModules.join('、')+'。' : ''
      const recorded=providers.length?'已审阅锁的索引记录了顶层模块和发行包 '+providers.join('，')+
        '。仍需核对版本、子模块和同一环境的安装结果。':''
      guidance=gap+missing+recorded+(decision.by==='unavailable' ? environmentUnavailable(decision) :
        decision.by==='declined' ? 'DSH 未找到有依据的安装方案。保留当前配置，请核对导入错误、版本约束和依赖锁。' :
        decision.by==='rejected' ? '本轮 '+decision.rejections+' 份环境提案均未通过编号校验，保留原件。' :
        (issue.kind==='venv-setup'?'请先检查 Python '+issue.python+' 的 venv 与 ensurepip。':'')+
        (issue.kind==='import-api'?'无法从 '+issue.module+' 导入 '+issue.symbol+'。':'')+
        '没有新的已审阅组合能同时覆盖 '+[...required,...[...distributions].map(d=>'发行包 '+d)].join(', ')+'。'+summary+'核对固定提交的本地模块、Python 版本和依赖锁。'+
        (decision.versionConflicts?.map(c=>'已声明 '+c.declared+'，被排除的锁提供 '+c.available.join('、')+'。').join('') ??
          (pinned.length?'已声明 '+pinned.slice(0,16).join(', ')+'。':'缺少可对应的发行包声明。'))+
        (unmapped.length?'导入 '+unmapped.slice(0,16).join('、')+' 尚未匹配发行包声明。请核对固定源码和 wheel 实际提供的模块，不能据此安装同名包。':'')+
        (!store?'请设置 DSH_MED_PYTHON_WHEEL_STORE 指向已审阅的依赖目录。':''))
      return false
    }
    selected=next
    locked.add(next.digest)
    return true
  })
  const {verifiedLocks}=options
  if (verifiedLocks && result.value.trust==='formal' && result.value.check.status==='passed' && result.value.attemptedWheelLockSha256) {
    // A successful replay is useful even when this caller needed no repair.
    if (!projectKey) {
      const entry=(await loadUserInventoryContents()).entries.find(e=>e.id===id && e.version===version)
      if (entry) projectKey=pythonEnvironmentKey(pythonArtifact(entry).spec)
    }
    if (projectKey) {
      const seen=verifiedLocks.get(projectKey) ?? new Set<string>()
      seen.add(result.value.attemptedWheelLockSha256)
      verifiedLocks.set(projectKey,seen)
    }
  }
  return {...result.value,actualRechecks:result.actualRechecks,failures:result.failures,
    ...(attempts.length>1?{attempts}:{}),...(repairHistory.length?{repairHistory}:{}),...(guidance?{guidance}:{})}
}
