// LOCKED: false
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {randomUUID} from 'node:crypto'
import {mkdir} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {run} from '../../core/shared/process.js'
import {PACKAGE_ROOT} from '../../core/shared/paths.js'
import {atomicWrite, harnessStoreRoot} from './store.js'
import {effectiveHarnessTimeout, loadSettings} from './settings.js'
import {assertIntakePath, maximumLockWaitMs} from '../../core/shared/fs-lock.js'
import {mechanismNames} from '../create/entry-harness.js'
import {normalizeHarnessArgs} from './arguments.js'

interface ToolContext {tools: {register(definition: object): unknown}}
export const name = 'dsh-med-metaharness'
export const inject = ['tools']
/** 数据：过长的 CLI 结果；算法：保留身份与工作流状态，完整内容另存，避免关键机制被 DSH 中段裁剪丢失。 */
export function toolOutputSummary(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {kind: Array.isArray(value) ? 'list' : 'text', count: Array.isArray(value) ? value.length : undefined}
  const o = value as Record<string, any>, h = o.manifest ?? o
  if (o.repair?.workspace) return {repair: o.repair, directory: o.directory, finishReason: o.finishReason}
  if (o.scope === 'metaharness') return {scope: o.scope, status: o.status, trialReady: o.trialReady,
    harnessId: o.harnessId, revision: o.revision, round: o.round, maxRounds: o.maxRounds, stage: o.stage,
    error: typeof o.error === 'string' ? o.error.slice(0, 900) : o.error, report: o.report, bundleDirectory: o.bundleDirectory}
  if (o.scope === 'entry' && Array.isArray(o.checks)) return {scope: 'entry', ready: o.ready, ...(o.diagnostic ? {diagnostic: true, inventoryUpdated: false} : {}), total: o.checks.length + (o.interrupted?.length ?? 0), passed: o.checks.filter((r: any) => r.check.status === 'passed').length,
    inventoryRoot: o.inventoryRoot,
    ...(o.plugins?.length ? {plugins: o.plugins.slice(0, 4)} : {}),
    interrupted: o.interrupted?.slice(0, 10), retryEntryIds: o.retryEntryIds?.slice(0, 10),
    checks: o.checks.slice(0, 10).map((r: any) => ({entryId: r.entryId, trust: r.trust, status: r.check.status, reason: r.check.reason, report: r.check.report, reportPath: (r.evidenceRoot ?? o.inventoryRoot) && r.check.report ? join(r.evidenceRoot ?? o.inventoryRoot, r.check.report) : undefined})), nextStep: o.diagnostic ? '仅诊断，索引、已绑定检查和准入状态未更新。passed 不是 Formal。冻结检查后省略 --diagnostic 重新执行 check，才可晋级。失败先读取 reportPath。' : '已完成项保留回执。retryEntryIds 仅列中断项，稍后只重试这些 ID。真实行为失败先读取 reportPath，完整结果见 fullOutputPath，勿删除共享锁。'}
  // Long create responses go through this projection before the host reads
  // the review guidance. Preserve null while work is still in progress.
  const progress = Object.hasOwn(o, 'endpoint') ? {endpoint:o.endpoint, componentCounts:o.componentCounts,
    readyCount:o.readyCount, totalCount:o.totalCount,
    ...(Array.isArray(o.components) ? {components:o.components.map(({id,entryId,status,reason,revisionTarget,missingResources}: import('../create/component-status.js').Component) =>
      ({id,entryId,status,reason,revisionTarget,missingResources}))} : {})} : {}
  if (o.draft) return {
    ...progress, completed: o.completed, ready: o.ready, status: o.status, blockedReason: o.blockedReason,
    ...(o.generation ? {generation: o.generation} : {}),
    ...(o.routingPlan ? {pending: o.routingPlan.pending, targets: o.routingPlan.items.map(({id, type, role, decision, requires, expected}: import('../create/paper2plugin/routing.js').Target) =>
      ({id, type, role, decision, requires, expected, result: o.outcomes?.find((r: any) => r.id === id)?.outcome,
        reason: o.outcomes?.find((r: any) => r.id === id)?.reason})), admissions: o.admissions} : {}),
    ...(o.jointCheck ? {readyCount: o.readyCount, totalCount: o.totalCount, usableEntryIds: o.usableEntryIds, jointCheck: o.jointCheck} : {}),
    ...(o.plugins ? {plugins: o.plugins} : {}),
    ...(Array.isArray(o.repairs) ? {repairs: o.repairs.map(({initialEntryId, entryId, status, reportPath, reason, proposalAttempts, actualRechecks, checksCorrections}) =>
      ({initialEntryId, entryId, status, reportPath, reason, proposalAttempts, actualRechecks, checksCorrections})), checksDisputes: o.checksDisputes, interruptedRepairs: o.interruptedRepairs} : {}),
    error: o.error ?? o.draft.error,
    draft: {draftId: o.draft.draftId, revision: o.draft.revision, status: o.draft.status},
    review: {phase: o.review?.phase, digest: o.review?.digest},
    inventoryRoot: o.inventoryRoot,
    entryIds: o.entryIds ?? o.draft.localInventory?.entryIds ?? o.review?.entries?.map((e: any) => e.id).filter((id: unknown) => typeof id === 'string'),
    installationChecks: o.draft.localInventory?.installationChecks?.map((r: any) => ({entryId: r.entryId, trust: r.trust, status: r.check.status, reason: r.check.reason, report: r.check.report, reportPath: o.inventoryRoot && r.check.report ? join(o.inventoryRoot, r.check.report) : undefined})),
    verificationError: o.draft.localInventory?.verificationError,
    ...(o.mechanisms ? {mechanisms: o.mechanisms.mechanisms.map((m: Record<string, unknown>) => ({role: m.role, targetId:m.targetId, status: m.status, outcome: m.outcome, entryId: m.entryId}))} : {}),
    nextActions: o.nextActions, materialFileCount: o.materialFiles?.length ?? 0,
    nextStep: o.next ?? (o.ready ? '准入通过。按 nextActions 检查本次返回的 Formal Entry。' : o.completed ? '已登记。失败时读取 installationChecks.reportPath，按 nextActions 复查或修订。' : o.status === 'draft' ? '等待采纳。读取 fullOutputPath 中的 review.entries 和 materialFiles，审阅后按 nextActions 调用 create build。' : '读取 error 和 fullOutputPath，按实际状态及 nextActions 处理。')
  }
  const summary: Record<string, unknown> = {}
  if (typeof o.kind === 'string' && o.kind.startsWith('create-')) Object.assign(summary, {
    ...progress, kind: o.kind, status: o.status, ready: o.ready, blockedReason:o.blockedReason, plugins: o.plugins, unavailable: o.unavailable?.slice(0, 10),
    ...(o.kind === 'create-checks' ? {draftId:o.draftId, generated:o.generated, buildArgs:o.buildArgs,
      out:o.out, sha256:o.sha256, checkFailures:o.checkFailures, nextStep:o.next} : {}),
    ...(o.kind === 'create-repair' ? {entryId: o.entryId, initialEntryId: o.initialEntryId, reportPath: o.reportPath, reason: o.reason} : {}),
    ...(o.kind === 'create-install' ? {entryId: o.entryId, installation: {status: o.installation?.status, profile: o.installation?.plan?.profile, installedPath: o.installation?.installedPath}} : {}),
  })
  const errorMessage = typeof o.error === 'string' ? o.error : o.error?.message
  if (typeof errorMessage === 'string') {
    summary.error = {message: errorMessage.slice(0,1200), ...(typeof o.error?.code === 'string' ? {code:o.error.code.slice(0,100)} : {})}
  }
  const directoryPage = o.protocol === 'dsh-med-directory-action-v1' && Array.isArray(o.items)
  if (directoryPage) {
    Object.assign(summary, {protocol:o.protocol,snapshotId:o.snapshotId,total:o.total,next:o.next,
      kind:o.context?.kind, mode:o.context?.mode,
      pageItems:o.items.slice(0,3).map((item: any) => item.kind === 'json-fragment'
        ? {kind:item.kind,index:item.index,start:item.start,length:item.length,totalCharacters:item.totalCharacters}
        : {kind:item.kind,index:item.index,entryId:item.value?.entryId,relation:item.value?.componentRelation?.type}),
    })
  }
  // Keep a navigable excerpt even when the source is larger than the tool reply.
  const excerpt = directoryPage ? o.items[0]?.value : undefined
  if (excerpt?.evidenceKind === 'source-excerpt' && typeof excerpt.content === 'string' && Number.isInteger(excerpt.start)) {
    const chars = Array.from(excerpt.content)
    const window = chars.slice(0, 1000)
    const nextStart = excerpt.start + window.length
    summary.excerpt = {materialId: excerpt.material?.id, start: excerpt.start, content: window.join(''), offsetUnit: 'unicode-code-point',
      nextStart: nextStart < excerpt.material?.characters || chars.length > window.length ? nextStart : null}
  }
  const participation = o.capabilityVerification?.participation ?? o.participation
  if (Array.isArray(participation) && participation.length) {
    summary.componentCount = participation.length
    // Surface missing required evidence before optional entries when the host receives a compact receipt.
    const priority = (row: {use: string; status: string; callId?: string}) => {
      const passed = row.status === 'observed' || row.status === 'check-passed'
      if (row.use === 'required') return passed ? 1 : 0
      return passed || row.callId ? 2 : 3
    }
    summary.participation = [...participation].sort((a, b) => priority(a) - priority(b)).slice(0, 10)
      .map(({entryId, use, status, callId, checkId, invocation, checkPassed}) => ({entryId, use, status, callId, checkId, invocation, checkPassed}))
  }
  if (o.primaryCheck) summary.primaryCheck = o.primaryCheck
  for (const key of ['id', 'harnessId', 'revision', 'runId', 'stage', 'status', 'workflowStatus', 'iteration', 'previousRunId', 'feedbackRequired', 'path', 'directory', 'profile', 'elapsedMs', 'usage', 'diagnostics', 'efficiency', 'decision', 'nextAction']) {
    if (h[key] !== undefined || o[key] !== undefined) summary[key] = h[key] ?? o[key]
  }
  if (Array.isArray(o.entries)) {
    summary.queryId = o.queryId
    summary.total = o.total ?? o.entries.length
    summary.entries = o.entries.slice(0, 8).map((e: {id: string; type: string; name?: string; description?: string; tags?: string[]; harness?: {role?: string}; runtimeCompatibility?: {status?: string; missingDeps?: string[]; requiresGpu?: boolean}; mirrorCount?: number}) => ({
      id: e.id, type: e.type, name: e.name?.slice(0, 65), role: e.harness?.role ?? 'environment',
      ...(e.runtimeCompatibility ? {compat: e.runtimeCompatibility.status, ...(e.runtimeCompatibility.missingDeps?.length ? {missingDeps: e.runtimeCompatibility.missingDeps} : {})} : {}),
      ...(e.mirrorCount && e.mirrorCount > 1 ? {mirrorsCollapsed: e.mirrorCount} : {}),
      ...(e.description ? {description: e.description.slice(0, 95)} : {}),
    }))
  }
  if (h.mechanisms) {
    summary.mechanisms = Object.fromEntries(Object.entries(h.mechanisms).map(([role, m]) => {
      const v = m as Record<string, any>
      return [role, {plugins: v.plugins ?? [v.plugin], entries: (v.entries ?? []).map((e: {entryId: string}) => e.entryId)}]
    }))
    summary.reviewState = h.review ? 'recorded' : 'required'
    summary.readSections = ['mechanisms', 'review', 'task', 'environment']
  }
  if (o.nextActions) summary.nextActions = o.nextActions
  // 任务说明、组件描述与检查证据可能很长，完整内容以文件为准，不把省略内容当作不存在。
  if (Array.isArray(o.entries) && Buffer.byteLength(JSON.stringify(summary)) > 3000) {
    const compact = {queryId:o.queryId,total:o.total ?? o.entries.length,entries:[] as Array<Record<string,unknown>>,
      nextStep:'读取 fullOutputPath 查看完整候选与描述。'}
    for (const entry of o.entries.slice(0,8)) {
      compact.entries.push({id:entry.id,type:entry.type,name:entry.name?.slice(0,60),role:entry.harness?.role ?? 'environment'})
      if (Buffer.byteLength(JSON.stringify(compact)) > 3000) {compact.entries.pop(); break}
    }
    return compact
  }
  if (JSON.stringify(summary).length > 3000) {
    if (o.kind === 'create-checks') return {...progress, kind:o.kind, draftId:o.draftId,
      generatedCount:o.generated?.length ?? (o.out ? 1 : 0), failureCount:o.checkFailures?.length ?? 0,
      failedTargets:o.checkFailures?.slice(0,10).map((item: {target?: string}) => item.target).filter(Boolean),
      nextStep:'从 fullOutputPath 读取检查结果。保留已生成的文件，按 checkFailures 中的 retryArgs 只重做脚本无效的目标。'}
    return {...progress, ...(summary.error ? {error:summary.error} : {}),id: h.id ?? h.harnessId, revision: h.revision, runId: h.runId, status: h.status, workflowStatus: h.workflowStatus, decisionAction: h.decision?.action, iteration: h.iteration, reviewState: h.review ? 'recorded' : 'required', mechanismRoles: Object.keys(h.mechanisms ?? {}), nextStep: '读取 fullOutputPath，按所需字段定向读取，避免重复请求整个结果。'}
  }
  return summary
}
/** 数据：DSH 宿主与统一存储位置；算法：常驻注册一个真实工具，以无 shell 的 argv 调用同一 CLI。 */
export function apply(ctx: ToolContext, config: {root?: string}): void {
  const root = harnessStoreRoot(config.root)
  const hostStartedAtMs = performance.now()
  ctx.tools.register({name: 'med_cli', description: '医学能力与 Meta Harness 工具，args 是 dsh-med 后的 argv。先调用 ["metaharness","guidance"]。支持 search、inspect、neighbors、install（含 install verify / install repair）、create（draft/review/revise/checks/build/history）、metaharness、check --scope entry 和 check --scope metaharness --id ID。Preset 试跑按回执修订并重验，最多五轮。独立检查用 install verify ENTRY_ID --checks FILE（兼容 check --scope entry --id ENTRY_ID --checks FILE），复查可省略 --checks 复用冻结检查。独立审阅可加 --diagnostic 测试检查代码，不绑定策略或改变准入；正式晋级须省略 --diagnostic 重新检查。执行前在 YAML review 评估执行编排、上下文与记忆、权限治理、评价反馈。可改参数或替换兼容 Plugin，包括 ReAct 控制实现。执行后必须反馈质量与效率，并明确 revise 或 stop，最多一轮修订。主 Agent 的压缩问题由主 Profile 处理。超长结果保存在 fullOutputPath，读取该文件或用 show --section 定向查看。通过本工具执行 run，保留部署环境。create draft --paper 默认按四维生成独立机制 Plugin，审阅 fullOutputPath 中的证据和源码后调用 create build 或 create revise。completed 只表示登记完成，ready 才表示准入通过。', parameters: {type: 'object', properties: {args: {type: 'array', items: {type: 'string'}, minItems: 1, maxItems: 40}}, required: ['args'], additionalProperties: false}, output: {schema: {}, render: (_args: unknown, value: unknown) => [{type: 'text', text: JSON.stringify(value)}]}, execute: async (value: unknown) => {
    const input = (value as {args?: unknown})?.args
    assert(Array.isArray(input) && input.length >= 1 && input.length <= 40 && input.every(s => typeof s === 'string' && s.length <= 24000), 'invalid med_cli args')
    assert(!(input[0] === 'metaharness' && input[1] === 'paper2plugin'), 'publication and literature operations use create')
    const args: string[] = input[0] === 'metaharness' ? ['metaharness', ...normalizeHarnessArgs(input.slice(1))] : input
    const checkScope = args[0] === 'check' && args[1] === '--scope' ? args[2] : undefined
    assert(['search', 'inspect', 'neighbors', 'install', 'metaharness', 'create'].includes(args[0] ?? '') || checkScope === 'entry' || checkScope === 'metaharness', 'command is not part of med_cli')
    if (checkScope === 'metaharness') assert(args.length === 5 && args[3] === '--id', 'use check --scope metaharness --id ID with the configured runtime')
    assert(!(args[0] === 'metaharness' && args[1] === 'setup'), 'deployment setup belongs to the operator')
    const executesSession = args[0] === 'metaharness' && ['run', 'agent'].includes(args[1] ?? '')
    // 每个 Entry 的检查可等待一次库存提交，恢复旧检查锁还会额外等待一次。
    // 外层预算覆盖这些串行步骤，避免在持有 Entry 检查锁时提前终止子进程。
    const creates = args[0] === 'create'
    const builds = creates && args[1] === 'build'
    const repairsPaper = creates && (args[1] === 'repair' || builds && args.some(arg => arg === '--repair' || arg === '--repair-rounds' || arg.startsWith('--repair-rounds=')))
    const isInstallVerify = args[0] === 'install' && ['verify', 'check'].includes(args[1] ?? '')
    const entryChecks = args[0] === 'check' || isInstallVerify || creates && args[1] === 'check'
      ? Math.max(1, args.filter(arg => arg === '--id' || arg.startsWith('--id=')).length)
      : 0
    const sessionSettings = executesSession ? await loadSettings(root) : null
    const sessionTimeout = sessionSettings ? effectiveHarnessTimeout(sessionSettings.timeoutMs) : null
    const reserveMs = sessionTimeout === null ? 0 : sessionTimeout >= 900000 ? 180000 : Math.floor(sessionTimeout * 0.1)
    const remainingBudgetMs = sessionTimeout !== null && sessionTimeout > 0
      ? Math.floor(sessionTimeout - (performance.now() - hostStartedAtMs) - reserveMs) : null
    if (remainingBudgetMs !== null && remainingBudgetMs <= 0) {
      return {exitCode:124,output:{status:'time-budget'},diagnostic:'med_cli host session budget is exhausted'}
    }
    let timeoutMs = entryChecks ? entryChecks * (maximumLockWaitMs + 900000) + (args.includes('--recover-lock') ? maximumLockWaitMs : 0)
      : builds ? maximumLockWaitMs * (mechanismNames.length + 1) + 3600000
      : sessionTimeout === 0 ? 0
      : remainingBudgetMs !== null ? remainingBudgetMs + 30000 : 3600000
    if (repairsPaper) {
      const {maxPaperRepairRounds} = await import('../create/paper2plugin/repair.js')
      const modelTimeoutMs = await loadSettings(root).then(settings => effectiveHarnessTimeout(settings.timeoutMs), () => 2400000)
      const rounds = maxPaperRepairRounds * (builds ? mechanismNames.length : 1)
      timeoutMs = modelTimeoutMs === 0 ? 0 : Math.min(2_147_483_647, timeoutMs + rounds * (modelTimeoutMs + 2 * maximumLockWaitMs + 900000))
    }
    const childEnv: Record<string, string | undefined> = {...process.env, DSH_MED_METAHARNESS_HOME: root, DSH_MED_ENTRY_WAIT_MS: String(maximumLockWaitMs)}
    if (remainingBudgetMs !== null) childEnv.DSH_MED_REMAINING_TIMEOUT_MS = String(remainingBudgetMs)
    const result = await run([process.execPath, resolve(PACKAGE_ROOT, 'dist/bin/sagemed-cli.js'), ...args], {cwd: process.cwd(), env: childEnv, timeoutMs, maxOutputBytes: (creates ? 32 : 3) * 1024 * 1024})
    let output: unknown = result.stdout
    try {output = JSON.parse(result.stdout)} catch { /* 原有 CLI 可返回文本，保留原文。 */ }
    // 操作指引必须直接交给宿主，不能被通用长结果摘要省略。
    if (!(args[0] === 'metaharness' && args[1] === 'guidance') && JSON.stringify(output).length + result.stderr.length > 4500) {
      const directory = join(root, '_tool-results'); await assertIntakePath(directory); await mkdir(directory, {recursive: true})
      const fullOutputPath = join(directory, randomUUID() + '.json')
      await atomicWrite(fullOutputPath, JSON.stringify({exitCode: result.exitCode, output, diagnostic: result.stderr}, null, 2) + '\n')
      // 可选摘要字段可能为 undefined；在工具边界按 JSON 序列化，符合 DSH 的 lossless JSON 契约。
      return {exitCode: result.exitCode, output: JSON.parse(JSON.stringify(toolOutputSummary(output))), fullOutputPath, summarized: true,
        ...(result.exitCode ? {diagnostic: result.stderr.slice(-800)} : {}), note: '完整结果已保存，省略字段不表示不存在。请读取文件或 show --section。'}
    }
    return {exitCode: result.exitCode, output, ...(result.exitCode ? {diagnostic: result.stderr.slice(-6000)} : {})}
  }})
}
