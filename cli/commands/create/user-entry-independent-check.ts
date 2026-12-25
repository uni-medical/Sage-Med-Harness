// LOCKED: false
import assert from 'node:assert/strict'
import {createHash, randomUUID} from 'node:crypto'
import {dirname, join, resolve} from 'node:path'
import {mkdir, writeFile} from 'node:fs/promises'
import {intakeChild, readIntakeFile} from '../../core/shared/fs-lock.js'
import {atomicWrite} from '../metaharness/store.js'
import type {EntryHarness} from './entry-harness.js'
import {runtimePaths} from '../metaharness/runtime.js'
import {probeGeneratedMechanism, probeRuntime} from './generated-plugin-probe.js'
import type {UserEntry} from '../../core/catalog/user-inventory.js'

interface NativeTaskObservation {sessionId:string;modelRequests:number;eventTypes:string[]}
interface SessionReplay {validated:true;sessions:number;events:number}
interface CheckPolicy {schemaVersion: 1; entryVersion: string; file: string; sha256: string; subjectEntryId?: string}
export interface IndependentObservation {
  policy: CheckPolicy; passed: boolean; result: Awaited<ReturnType<typeof probeGeneratedMechanism>>
  observation: {nativeProfile: true; hotReload?: boolean; runtimeAssertions: number; hostCalls: string[]; phase?: string; tasks?: NativeTaskObservation[]; modelMode?: string; sessionReplay?: SessionReplay; baselineTasks?: Array<NativeTaskObservation & {sessionReplay:SessionReplay}>} | null
  integration?: {passed: boolean; result: Awaited<ReturnType<typeof probeGeneratedMechanism>>; observation: IndependentObservation['observation']}
}
export function missingIndependentCheckReason(id: string): string {
  return 'Formal requires independent behavior and integration checks. Run sagemed-cli install verify ' + id + ' --checks FILE (exports runtimeCheck and integrationCheck)'
}
const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const validSubject = (id: unknown) => id === undefined || typeof id === 'string' && /^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(id)

/** 数据：宿主提供的检查代码或已冻结策略；算法：在 Entry 检查锁内保存版本绑定的模块，后续复查不能省略已有独立检查。 */
export async function independentCheckPolicy(parent: string, row: UserEntry, content?: Buffer, subjectEntryId?: string): Promise<CheckPolicy | undefined> {
  const existing = await readIntakeFile(join(parent, 'independent-policy.json'), true)
  if (!content && !existing) return
  assert(row.entry.type === 'skill' || row.entry.type === 'mcp' && row.materials.some(m=>m.source==='mcp.json') || row.entry.type === 'dsh-plugin' && row.materials.some(m => m.source === 'index.mjs'), 'independent runtime checks require a Skill or generated Plugin/MCP Entry')
  if (content) {
    assert(validSubject(subjectEntryId), 'invalid independent check subject')
    assert(content.length > 0 && content.length <= 2 * 1024 * 1024, 'independent check must be a nonempty module up to 2 MiB')
    for (const [name, secret] of Object.entries(process.env)) if (/(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(name) && secret && secret.length >= 8) assert(!content.includes(secret), 'independent check must not embed credentials')
    const digest = sha(content)
    if (subjectEntryId === undefined && existing) {
      let previous: CheckPolicy | null = null
      try {previous = JSON.parse(existing.toString()) as CheckPolicy | null} catch { /* 显式提供的检查文件可以恢复损坏的绑定。 */ }
      if (previous?.schemaVersion === 1 && previous.entryVersion === row.version && previous.sha256 === digest && validSubject(previous.subjectEntryId)) subjectEntryId = previous.subjectEntryId
    }
    const policy: CheckPolicy = {schemaVersion: 1, entryVersion: row.version, file: 'independent/' + randomUUID() + '.mjs', sha256: digest, ...(subjectEntryId ? {subjectEntryId} : {})}
    await mkdir(join(parent, 'independent'), {recursive: true})
    await writeFile(join(parent, policy.file), content, {flag: 'wx'})
    await atomicWrite(join(parent, 'independent-policy.json'), JSON.stringify(policy, null, 2) + '\n')
    return policy
  }
  const policy = JSON.parse(existing!.toString()) as CheckPolicy
  assert(policy.schemaVersion === 1 && policy.entryVersion === row.version && /^independent\/[a-f0-9-]+\.mjs$/.test(policy.file) && /^[a-f0-9]{64}$/.test(policy.sha256) && validSubject(policy.subjectEntryId), 'invalid or stale independent check policy')
  assert(sha((await readIntakeFile(join(parent, policy.file), false, 2 * 1024 * 1024))!) === policy.sha256, 'independent check source changed')
  return policy
}

/** 数据：固定检查模块和真实安装；算法：在独立 DSH Profile 中执行宿主断言，无模型密钥、不使用生成测试替代独立检查。 */
export async function verifiedCommandPaths(root: string, row: UserEntry, inventory: UserEntry[]) {
  const paths = new Set<string>(), bins = new Set<string>()
  if (row.entry.type !== 'skill') return []
  for (const relation of row.relations.filter(r => r.type === 'requires' && r.to.startsWith('cli:user/added/'))) {
    const dep = inventory.find(e => e.id === relation.to)
    const check = dep?.installationCheck
    assert(dep && dep.entry.type === 'cli' && dep.entry.trust === 'formal' && dep.entry.source.revision === relation.target.source.revision &&
      dep.entry.source.repository === relation.target.source.repository && dep.entry.componentId === relation.target.componentId &&
      check?.status === 'passed' && check.entryVersion === dep.version, 'required CLI changed or unavailable ' + relation.to)
    const name = dep.entry.selection
    assert(name && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(name) && !bins.has(name), 'invalid or ambiguous required command')
    bins.add(name)
    const path = intakeChild(root, check.report)
    const bytes = (await readIntakeFile(path, false, 16 * 1024 * 1024))!
    assert(sha(bytes) === check.reportSha256, 'required CLI report changed')
    const report = JSON.parse(bytes.toString('utf8'))
    const details = report.outcome?.plan?.details
    const bin = join(dirname(path), 'home', 'dsh-med', 'bin')
    const shim = join(bin, process.platform === 'win32' ? name + '.cmd' : name)
    assert(report.entryId === dep.id && report.entryVersion === dep.version && report.status === 'passed' &&
      details?.commandName === name && details.shimPath === shim && sha((await readIntakeFile(shim, false, 1024 * 1024))!) === details.shimSha256,
      'missing or changed required CLI launcher ' + name)
    paths.add(bin)
  }
  return [...paths]
}

export async function runIndependentCheck(parent: string, row: UserEntry, installed: string, policy: CheckPolicy, commandPaths: string[] = []): Promise<IndependentObservation> {
  const path = resolve(parent, policy.file)
  assert(sha((await readIntakeFile(path, false, 2 * 1024 * 1024))!) === policy.sha256, 'independent check source changed')
  // A repaired version runs its own bundle while the frozen checker can still select the original logical Entry.
  const parameters = {path, commandPaths, entryId: policy.subjectEntryId ?? row.id, role: row.entry.harness?.role ?? 'environment', type: row.entry.type as 'skill' | 'dsh-plugin' | 'mcp'}
  const {runtime, passed, integration} = await probeIndependentContract(installed, parameters, row.entry.harness)
  assert(sha((await readIntakeFile(path, false, 2 * 1024 * 1024))!) === policy.sha256, 'independent check changed during execution')
  return {policy, passed, result:runtime.result, observation:runtime.observation, ...(integration ? {integration} : {})}
}

// Both catalog and user Entries run the same checks in a fresh named probe
// Profile. With deterministic integration replies only the local SDK is needed.
export async function probeIndependentContract(
  installed: string,
  parameters: Omit<NonNullable<Parameters<typeof probeGeneratedMechanism>[2]>, 'phase'>,
  harness?: EntryHarness,
  cwd = process.cwd(),
) {
  const runtime = await runtimePaths(await probeRuntime(cwd))
  const result = await probeGeneratedMechanism(installed, runtime.modules, {...parameters, phase: 'runtime'}, harness)
  const observation = probeObservation(result)
  const behavior = {passed:observedBehavior(result, observation), result, observation}
  let integration: IndependentObservation['integration']
  if (behavior.passed) {
    const result = await probeGeneratedMechanism(installed, runtime.modules, {...parameters, phase: 'integration'}, harness)
    const observation = probeObservation(result)
    integration = {result, observation, passed: observedBehavior(result, observation) && completedIntegration(observation)}
  }
  return {runtime:behavior, integration, passed:integration?.passed === true}
}

/** 数据：独立进程输出；算法：只接受唯一宿主回执，避免混入额外伪造标记。 */
function probeObservation(result: IndependentObservation['result']): IndependentObservation['observation'] {
  const markers = result.stdout.split('\n').filter(line => line.startsWith('DSH_MED_PROBE:'))
  return markers.length === 1 ? JSON.parse(markers[0]!.slice('DSH_MED_PROBE:'.length)) as IndependentObservation['observation'] : null
}
/** 数据：实际宿主观察；算法：要求成功退出、非空断言和真实服务调用。 */
function observedBehavior(result: IndependentObservation['result'], observation: IndependentObservation['observation']): boolean {
  return result.exitCode === 0 && observation?.nativeProfile === true && observation.runtimeAssertions > 0 && Array.isArray(observation.hostCalls) && observation.hostCalls.length > 0
}
/** 数据：集成观察；算法：要求独立 Profile 中有模型请求和完整真实 Agent 回合，注明确定性适配器。 */
function completedIntegration(observation: IndependentObservation['observation']): boolean {
  const complete=(task:NativeTaskObservation)=>typeof task.sessionId==='string'&&Boolean(task.sessionId)&&
    task.modelRequests>0&&Array.isArray(task.eventTypes)&&task.eventTypes.includes('turn/start')&&task.eventTypes.includes('turn/end')
  if(observation?.phase!=='integration'||observation.modelMode!=='deterministic-adapter'||
    !Array.isArray(observation.tasks)||!observation.tasks.length||!observation.tasks.every(complete))return false
  if(observation.baselineTasks===undefined)return true
  const ids=new Set(observation.tasks.map(task=>task.sessionId))
  return Array.isArray(observation.baselineTasks)&&observation.baselineTasks.length>0&&observation.baselineTasks.every(task=>{
    if(!complete(task)||ids.has(task.sessionId)||task.sessionReplay?.validated!==true||
      task.sessionReplay.sessions!==1||!(task.sessionReplay.events>0))return false
    ids.add(task.sessionId)
    return true
  })
}

/** 数据：已存安装报告的附加观察；算法：读取时再次校验检查源码、版本和实际断言，拒绝缺失或漂移的通过证据。 */
export async function verifyIndependentObservation(parent: string, version: string, value: IndependentObservation, passed: boolean, requireIntegration = false) {
  assert(value?.policy?.schemaVersion === 1 && value.policy.entryVersion === version && /^independent\/[a-f0-9-]+\.mjs$/.test(value.policy.file) && /^[a-f0-9]{64}$/.test(value.policy.sha256) && validSubject(value.policy.subjectEntryId), 'invalid independent check evidence')
  assert(sha((await readIntakeFile(join(parent, value.policy.file), false, 2 * 1024 * 1024))!) === value.policy.sha256, 'independent check evidence changed')
  if (passed) assert(value.passed && value.result.exitCode === 0 && value.observation?.nativeProfile && value.observation.runtimeAssertions > 0 && value.observation.hostCalls.length > 0, 'independent check did not prove host behavior')
  if (passed && requireIntegration) assert(value.integration?.passed && observedBehavior(value.integration.result, value.integration.observation) && completedIntegration(value.integration.observation), 'independent check did not prove a complete integration task')
}
