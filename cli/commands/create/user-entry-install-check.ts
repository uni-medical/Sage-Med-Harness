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
import {entryInstallRequest, type EntryInstallRequest} from '../../core/catalog/entry-index.js'
import {generatedSkillArtifact, generatedSkillSource} from './generated-skill-install.js'
import {GeneratedPluginVerificationError, generatedPluginArtifact, generatedPluginSource} from './generated-plugin-install.js'
import {generatedMcpArtifact, generatedMcpSource} from './generated-mcp-install.js'
import {assertIntakePath, readIntakeFile, withIntakeFileLock, maximumLockWaitMs, entryWriterWaitMs} from '../../core/shared/fs-lock.js'
import {defaultUserInventoryRoot, saveUserInstallationCheck, type UserInstallationCheck} from '../../core/catalog/user-inventory.js'
import * as userInventory from '../../core/catalog/user-inventory.js'
import {my_logger} from '../../core/shared/my-logger.js'
import {missingResources, readRequiredResources, resourceHint} from '../../core/catalog/required-resources.js'
import {ConfigureRequiredError} from '../../core/installer/engine/source-fallback.js'
import {pythonArtifact, pythonSource} from './generated-python-install.js'
import {missingIndependentCheckReason, independentCheckPolicy, runIndependentCheck, verifiedCommandPaths, type IndependentObservation} from './user-entry-independent-check.js'
import {materializeUserPlugin} from './user-plugin-files.js'
import {formalInventoryRoot, isFormalAdmission} from '../../core/catalog/formal-inventory.js'
import {atomicWrite} from '../metaharness/store.js'

// 长任务可能缓存旧模块，后加载的检查器保留完整公开读取作为兼容路径。
const loadUserInventoryContents = userInventory.loadUserInventoryContents ?? userInventory.loadUserInventory
export type PluginRepairStage = 'plugin-verification' | 'independent-behavior' | 'independent-integration'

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
  verification: {force?: boolean; checks?: Buffer; checksSubjectEntryId?: string; diagnostic?: boolean; reuseFailed?: boolean; recoverLock?: {sha256: string; pidNamespace: string; waiter?: string}} = {},
): Promise<Array<{entryId: string; trust: 'formal' | 'candidate'; check: UserInstallationCheck; missingResources?: string[]; recoveredLock?: string; diagnostic?: true}>> {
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
  const logger = new my_logger('entry_add_install'), results = []
  for (const id of ids) {
    assert(/^(?:skill|mcp|cli|dsh-plugin):user\/added\/[a-f0-9]{24}$/.test(id), 'invalid installation check Entry ID')
    const parent = verification.diagnostic ? join(root, 'diagnostics', id.split('/').at(-1)!, randomUUID()) : join(root, 'checks', id.split('/').at(-1)!)
    await assertIntakePath(parent); await mkdir(parent, {recursive: true})
    const recoveredLock = verification.recoverLock ? await recoverEntryCheckLock(root, parent, id, verification.recoverLock) : undefined
    // 数据：同一真实验收流程；算法：诊断使用唯一目录和隔离策略，不占准入锁、不绑定策略、不保存信任状态。
    const evaluate = async () => {
      const inventory = await loadUserInventoryContents(root)
      assert(!inventory._locked, 'user inventory is LOCKED; installation check not started')
      const row = inventory.entries.find(row => row.id === id)
      assert(row, 'user Entry disappeared before installation')
      const resources = readRequiredResources(row.raw.requiredResources)
      const missing = missingResources(resources)
      // Configuration may have changed without changing the artifact. Never
      // reuse an earlier runtime verdict for externally configured inputs.
      const cacheable = !resources.some(r => r.required)
      if (!missing.length) await materializeUserPlugin(row, root)
      let inheritedChecks: Buffer | undefined, inheritedSubject: string | undefined
      if (!verification.checks && isFormalAdmission(row) && !(await readIntakeFile(join(parent,'independent-policy.json'),true))) {
        const formal=formalInventoryRoot(root)
        const report=JSON.parse((await readIntakeFile(join(formal,row.installationCheck!.report),false,16*1024*1024))!.toString())
        inheritedChecks=(await readIntakeFile(join(formal,'checks',id.split('/').at(-1)!,report.independentCheck.policy.file),false,2*1024*1024))!
        inheritedSubject = report.independentCheck.policy.subjectEntryId
      }
      const policy = await independentCheckPolicy(parent, row, verification.checks ?? inheritedChecks, verification.checksSubjectEntryId ?? inheritedSubject)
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
      let independentCheck: IndependentObservation | undefined
      let repairStage: PluginRepairStage | undefined
      let preconditionOnly = false
      try {
        if (missing.length) {
          preconditionOnly = true
          throw new ConfigureRequiredError(missing)
        }
        const artifact = row.entry.type === 'skill' && (!row.entry.install || row.entry.install.source.startsWith('user-skill:')) ? generatedSkillArtifact(row) : undefined
        const plugin = row.entry.type === 'dsh-plugin' && (!row.entry.install || row.entry.install.source.startsWith('user-plugin:')) ? generatedPluginArtifact(row) : undefined
        const mcp = row.entry.type === 'mcp' && row.materials.some(m => m.source === 'mcp.json') ? generatedMcpArtifact(row) : undefined
        const python = row.entry.type === 'cli' && row.stableId.startsWith('paper-python:') ? pythonArtifact(row) : undefined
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
            ...(artifact ? {generatedSkillArtifact: artifact} : {}),
            ...(plugin ? {generatedPluginArtifact: plugin} : {}),
            ...(mcp ? {generatedMcpArtifact: mcp} : {}),
          },
          entryTrustOverride: 'candidate',
          explicitDshHome: home,
          configureUserPath: false,
          mcpValidationProfile: !useProfile && request.type === 'mcp' ? 'entry-add-check' : undefined,
        })
        logger.info('checking', {entryId: id})
        await runStagedInstallAndVerify({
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
          contractCheck: policy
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
        check.status = 'passed'; check.installationId = outcome!.installationId!; check.installedPath = outcome!.installedPath!
        check.reason = policy ? '原生安装、独立行为与最小集成任务通过，集成使用确定性模型适配器；真实模型与科学效果另行验证' : '实际安装检查通过；不代表业务运行或科学验证通过'
      } catch (error) {
        if (error instanceof ConfigureRequiredError) {
          check.status = 'configure'
          if (!missing.length) missing.push(...error.envRefs)
        }
        if (error instanceof GeneratedPluginVerificationError || (row.entry.type === 'dsh-plugin' && !preconditionOnly && !repairStage)) repairStage = 'plugin-verification'
        check.reason = missing.length ? resourceHint(missing) : installationDiagnostic(error)
      }
      const document = {_locked: false, kind: verification.diagnostic ? 'dsh-med-user-entry-diagnostic' : 'dsh-med-user-entry-install-check', ...(strict ? {admissionVersion: 2, receiptFile:'receipt.json'} : {}), entryId: id, entryVersion: row.version, status: check.status, ...(missing.length ? {missingResources:missing} : {}), preconditionOnly, source: check.source, checkedAt: check.checkedAt, reason: check.reason, outcome, receiptPath, receiptSha256, ...(policy ? {independentPolicy: policy} : {}), ...(independentCheck ? {independentCheck} : {}), ...(repairStage ? {repairStage} : {})}
      let bytes = JSON.stringify(document, null, 2) + '\n'
      for (const [name, secret] of Object.entries(process.env)) if (/(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(name) && secret && secret.length >= 8) bytes = bytes.split(JSON.stringify(secret).slice(1, -1)).join('[redacted]')
      check.reportSha256 = createHash('sha256').update(bytes).digest('hex')
      await writeFile(join(root, report), bytes, {flag: 'wx'})
      // 数据：新候选缺少独立前置条件；算法：保留报告和添加回执，不重复改写相同候选状态。显式复查及降级仍提交。
      if (!missing.length && !verification.diagnostic && (!preconditionOnly || verification.force || row.installationCheck || row.entry.trust !== 'candidate')) await saveUserInstallationCheck(id, row.version, check, root)
      logger.info('checked', {entryId: id, status: check.status, ...(verification.diagnostic ? {diagnostic: true} : {})})
      return {entryId: id, trust: verification.diagnostic ? row.entry.trust : check.status === 'passed' ? 'formal' as const : 'candidate' as const, check, ...(missing.length ? {missingResources:missing} : {}), ...(verification.diagnostic ? {diagnostic: true as const} : {})}
    }
    const result = verification.diagnostic ? await evaluate() : await withIntakeFileLock(join(parent, '.check.lock'), evaluate)
    results.push(recoveredLock ? {...result, recoveredLock} : result)
  }
  return results
}
