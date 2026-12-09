// LOCKED: false
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {readIntakeFile} from '../../core/shared/fs-lock.js'
import {checkUserEntryInstallations, installationDiagnostic} from '../../commands/create/user-entry-install-check.js'
import {defaultUserInventoryRoot} from '../../core/catalog/user-inventory.js'
import * as userInventory from '../../core/catalog/user-inventory.js'
import {formalInventoryRoot} from '../../core/catalog/formal-inventory.js'

const loadUserInventoryContents = userInventory.loadUserInventoryContents ?? userInventory.loadUserInventory

export const entryCheckHelp = `dsh-med check --scope entry --id ENTRY_ID [--id ENTRY_ID] [--checks FILE] [--diagnostic] [--recover-lock [WAITER_FILENAME:]SHA256@PID_NAMESPACE]

复用原安装器，逐项重新检查用户增量 Entry，保存新回执并更新 Candidate/Formal。
--checks 为独立审阅的 ESM 文件，生成 Plugin、Skill 和本地 MCP 晋级 Formal 时必须提供或已绑定。
模块导出 runtimeCheck(ctx, assert, {entryId, role}) 和 integrationCheck(ctx, assert, {entryId, role, runTask})。
两者在不同的真实 DSH Profile 上执行。集成检查必须通过 runTask({prompt,responses,before?,after?}) 完成真实 Agent 回合，并断言组件实际作用。
responses 是确定性模型响应序列，元素为文本或 {tool,arguments}。runTask 返回真实 requests/events，不代表真实模型效果。
检查文件按 Entry 版本冻结，后续省略 --checks 仍复用已绑定的检查。源码改变需显式重新提供文件。
--diagnostic 配合显式 --checks 测试检查代码，使用独立诊断目录完成同样的真实安装、行为与集成检查，不绑定正式策略、不更新索引或 Candidate/Formal、不占用准入和库存写锁。passed 表示诊断结果，ready 始终为 false。诊断回执不能作为晋级证据，正式准入须省略此选项重新执行。
--recover-lock 仅用于单个 Entry 的已中断检查，值为旧 .check.lock 的准确摘要加 @pid:[编号]，编号取自事先核对的宿主 PID 命名空间。CLI 必须在该命名空间与对应 /proc 视图中运行。Linux 本机同用户 Node 协议下，CLI 在原库存锁内确认没有活跃 Node 描述符持有者后归档旧锁并重新检查。活跃或无法核对的 Node 持有者拒绝恢复，不能凭 PID 或时间删除锁。全局写锁不由此选项恢复。
队首临时票据已中断时，在同一值的摘要前添加完整票据文件名及冒号。CLI 即时取得原全局排他锁，核对队首、有限期限、准确内容与同用户 Node 描述符，先保存恢复证据再移除该票据，随后强制重新检查 Entry。全局锁忙则拒绝本次恢复，不在被阻塞队列中再排队，不恢复全局锁。
多 ID 检查逐项保存结果。中断项记录在 interrupted/retryEntryIds，其他项继续执行，不丢弃已完成回执。
检查不调用生成模型。通过不等于医疗任务有效性，源码审阅和任务评价仍需单独完成。
失败退出码 2，输入错误 1，通过 0。旧报告和生成源码均保留。
`

type Recovery = {sha256: string; pidNamespace: string; waiter?: string}

export async function readEntryChecks(path: string): Promise<Buffer> {
  const checks = (await readIntakeFile(resolve(path), false, 2 * 1024 * 1024))!
  assert(checks.toString('utf8').trim(), 'provide a nonempty independent check module')
  return checks
}

/** 数据：命令行选项；算法：解析独立检查、诊断和锁恢复请求，交给共用验收流程。 */
export async function entryCheckCommand(args: string[]) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {process.stdout.write(entryCheckHelp); return}
  const ids: string[] = []; let checksPath: string | undefined, diagnostic = false, recoverLock: Recovery | undefined
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') continue
    if (args[i] === '--diagnostic') {assert(!diagnostic, 'duplicate --diagnostic'); diagnostic = true; continue}
    const key = args[i], value = args[++i]
    assert(value && !value.startsWith('--'), 'missing Entry check option value')
    if (key === '--id') {assert(!ids.includes(value), 'duplicate Entry ID'); ids.push(value)}
    else if (key === '--checks') {assert(!checksPath, 'duplicate --checks'); checksPath = resolve(value)}
    else if (key === '--recover-lock') {const match = /^(?:(\d{16}-\d{16}-[a-f0-9-]{36}\.json):)?([a-f0-9]{64})@(pid:\[\d+\])$/.exec(value); assert(!recoverLock && match, 'provide one exact [WAITER_FILENAME:]lock SHA-256@PID_NAMESPACE'); recoverLock = {sha256: match[2]!, pidNamespace: match[3]!, ...(match[1] ? {waiter: match[1]} : {})}}
    else throw Error('unknown Entry check option: ' + key)
  }
  const result = await runEntryChecks(ids, checksPath ? await readEntryChecks(checksPath) : undefined, {diagnostic, ...(recoverLock ? {recoverLock} : {})})
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  process.exitCode = (result.diagnostic ? result.passed : result.ready) ? 0 : 2
}

/** 数据：明确的 Entry 列表与独立检查；算法：先校验全部输入，再串行复用安装准入。 */
export async function runEntryChecks(ids: string[], checks?: Buffer, {diagnostic = false, recoverLock}: {diagnostic?: boolean; recoverLock?: Recovery} = {}) {
  assert(ids.length > 0 && ids.length <= 1000 && new Set(ids).size === ids.length, 'provide 1 to 1000 distinct --id values')
  assert(!recoverLock || ids.length === 1, '--recover-lock requires exactly one Entry')
  assert(!diagnostic || checks && !recoverLock, '--diagnostic requires --checks and cannot use --recover-lock')
  const inventory = await loadUserInventoryContents()
  assert(!inventory._locked, 'user inventory is LOCKED')
  for (const id of ids) {
    const row = inventory.entries.find(row => row.id === id)
    assert(row, 'unknown user Entry ID: ' + id)
    if (checks) assert(row.entry.type === 'skill' || row.entry.type === 'mcp' && row.materials.some(m=>m.source==='mcp.json') || row.entry.type === 'dsh-plugin' && row.materials.some(m => m.source === 'index.mjs'), '--checks requires Skill or generated Plugin/MCP Entries')
  }
  const results: Awaited<ReturnType<typeof checkUserEntryInstallations>> = [], interrupted: Array<{entryId: string; reason: string}> = []
  for (const id of ids) {
    try {results.push(...await checkUserEntryInstallations([id], undefined, undefined, {force: true, ...(diagnostic ? {diagnostic: true} : {}), ...(checks ? {checks} : {}), ...(recoverLock ? {recoverLock} : {})}))}
    catch (error) {interrupted.push({entryId: id, reason: installationDiagnostic(error)})}
  }
  const passed = results.length === ids.length && !interrupted.length && results.every(r => r.check.status === 'passed')
  const inventoryRoot = defaultUserInventoryRoot(), formalRoot = formalInventoryRoot(inventoryRoot)
  return {scope: 'entry', ready: !diagnostic && passed, ...(diagnostic ? {diagnostic: true, passed, inventoryUpdated: false} : {}), inventoryRoot,
    formalInventoryRoot: formalRoot, interrupted, retryEntryIds: interrupted.map(row => row.entryId),
    checks: results.map(row => ({...row, evidenceRoot: !row.diagnostic && row.check.admissionVersion === 2 && row.check.status === 'passed' ? formalRoot : inventoryRoot}))}
}
