// LOCKED: false
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir, readdir, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {assertIntakePath, readIntakeFile} from '../../core/shared/fs-lock.js'
import {PACKAGE_ROOT} from '../../core/shared/paths.js'
import {loadPaperPlugin} from '../create/paper2plugin/index.js'
import {editEntry} from '../../core/catalog/entry-edit-policy.js'
import {loadCliEntryIndex} from '../../core/catalog/cli-inventory.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {MAX_HARNESS_ENTRIES, selectedHarnessEntries, text, type HarnessManifest} from './manifest.js'
import {atomicWrite, harnessDirectory, harnessStoreRoot, loadHarnessRevision, loadStoredHarness, reconcileInterruptedRun, withHarnessLock} from './store.js'
import {assessEfficiency, parseFeedbackDecision} from './review.js'
import {readEvaluation, stageComponents, type componentParticipation} from './participation.js'

/** 数据：明确的上轮运行与当前修订；算法：沿反馈链最多重跑一次，拒绝无决策、无实际改动及同轮重复提交。调用方持有运行锁。 */
export async function feedbackIteration(h: HarnessManifest, previousRunId?: string, root?: string, stage?: string,
  binding?: {fieldRulesSha256?: string; referenceSha256?: string; inputDigest?: string; workspace?: string}) {
  if (!previousRunId) return {iteration: 0, previousRunId: null}
  assert(/^run-[a-f0-9-]{36}$/.test(previousRunId), 'invalid previous run ID')
  const directory = harnessDirectory(h.id, root)
  const previous = JSON.parse((await readIntakeFile(join(directory, 'runs', previousRunId, 'result.json'), false, 2 * 1024 * 1024))!.toString())
  assert(previous.harnessId === h.id && previous.runId === previousRunId, 'previous run identity mismatch')
  assert(previous.stage === stage, 'a feedback retry must use the same stage')
  if (previous.inputDigest !== undefined) {
    assert(binding?.inputDigest === previous.inputDigest && binding?.workspace === previous.workspace,
      'a feedback retry must preserve the original task input and workspace')
  }
  if (previous.fieldRulesSha256 !== undefined) {
    assert(binding?.fieldRulesSha256 === previous.fieldRulesSha256 && binding?.referenceSha256 === previous.reference?.sha256,
      'a feedback retry must preserve its field rules and reference')
  }
  const feedbacks = []
  const feedbackNames = await readdir(join(directory, 'feedback')).catch(error => {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error})
  for (const name of feedbackNames) {
    if (!name.endsWith('.json')) continue
    const f = JSON.parse((await readIntakeFile(join(directory, 'feedback', name), false, 2 * 1024 * 1024))!.toString())
    if (f.runId === previousRunId && f.decision && f.publication !== 'pending') feedbacks.push(f)
  }
  feedbacks.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  const feedback = feedbacks.at(-1)
  assert(feedback?.decision?.action === 'revise', 'previous run requires an explicit revise decision')
  const prior = await loadHarnessRevision(h.id, previous.revision, root, previous.manifestDigest)
  assert(prior.review?.primaryCheck === h.review?.primaryCheck, 'a feedback retry must preserve the primary check')
  const iteration = (previous.iteration ?? 0) + 1
  assert(iteration <= Math.min(prior.review?.maxRevisions ?? 1, h.review?.maxRevisions ?? 1), 'feedback revision budget exhausted')
  assert(h.revision > previous.revision, 'edit and assemble a new Harness revision before retrying')
  const changed = ['task', 'environment', 'mechanisms', 'dsh', 'launch', 'outputs'].some(key =>
    snapshotDigest((h as unknown as Record<string, unknown>)[key]) !== snapshotDigest((prior as unknown as Record<string, unknown>)[key]))
  const useChanged = snapshotDigest(h.review?.componentUse ?? []) !== snapshotDigest(prior.review?.componentUse ?? [])
  assert(changed || useChanged, 'feedback retry requires an actual task, component or mechanism change')
  for (const name of await readdir(join(directory, 'runs'))) {
    if (!/^run-[a-f0-9-]{36}$/.test(name)) continue
    const bytes = await readIntakeFile(join(directory, 'runs', name, 'result.json'), true, 2 * 1024 * 1024)
    assert(!bytes || JSON.parse(bytes.toString()).previousRunId !== previousRunId, 'this feedback revision has already been attempted')
  }
  return {iteration, previousRunId}
}

/** 数据：实际运行与独立评价；算法：保存双向反馈，失败 Entry 复用原有版本绑定的排除策略。 */
export async function recordHarnessFeedback(id: string, options: {runId: string; outcome: 'pass' | 'fail' | 'partial'; evidence: string; improvement: string; gaps?: string[]; failedEntries?: string[]; decision?: unknown; evaluation?: unknown; root?: string}) {
  assert(/^run-[a-f0-9-]{36}$/.test(options.runId), 'invalid run ID')
  assert(['pass', 'fail', 'partial'].includes(options.outcome), 'invalid outcome')
  const evidence = text(options.evidence, 'evaluation evidence', 12000), improvement = text(options.improvement, 'improvement', 12000)
  const directory = harnessDirectory(id, options.root)
  await loadStoredHarness(id, options.root)
  return withHarnessLock(join(directory, '.feedback.lock'), async (assertOwned) => {
    const runPath = join(directory, 'runs', options.runId, 'result.json')
    let run = JSON.parse((await readIntakeFile(runPath, false, 4 * 1024 * 1024))!.toString('utf8'))
    assert(run.harnessId === id && run.runId === options.runId && Number.isSafeInteger(run.revision) && run.revision > 0, 'run identity mismatch')
    run = await reconcileInterruptedRun(runPath, run, assertOwned) ?? run
    assert(run.status !== 'running', 'wait for execution to finish before recording feedback')
    const gaps = options.gaps ?? []; gaps.forEach(g => text(g, 'gap', 2000))
    const failedEntries = options.failedEntries ?? []
    assert(new Set(failedEntries).size === failedEntries.length && failedEntries.length <= MAX_HARNESS_ENTRIES, 'invalid failed Entry selection')
    assert(options.outcome !== 'pass' || run.status !== 'invalid-output', 'pass requires valid structured output')
    assert(options.outcome !== 'pass' || run.status === 'completed', 'pass requires completed execution; record fail or partial for an interrupted run')
    assert(options.outcome !== 'pass' || failedEntries.length === 0, 'pass feedback cannot exclude Entries')
    const h = await loadHarnessRevision(id, run.revision, options.root, run.manifestDigest)
    const evaluation = options.evaluation === undefined ? undefined : readEvaluation(options.evaluation, run.runId)
    const primary = h.review?.primaryCheck
    const primaryResult = primary && evaluation && Object.hasOwn(evaluation.checks, primary) ? evaluation.checks[primary] : null
    const observed: ReturnType<typeof componentParticipation> = run.capabilityVerification?.participation ?? []
    const participation = stageComponents(h, run.stage).map(rule => {
      const trace = observed.find(row => row.entryId === rule.entryId)
      if (rule.checkId && evaluation && Object.hasOwn(evaluation.checks, rule.checkId)) {
        const checkPassed = evaluation.checks[rule.checkId]!
        const status = !checkPassed ? 'check-failed' : trace?.invocation === 'not-observed' ? 'not-observed' : 'check-passed'
        return {...trace, ...rule, checkPassed, status}
      }
      return {...trace, ...rule, status: trace?.status ?? 'unverified'}
    })
    if (options.outcome === 'pass') {
      if (primary) assert(primaryResult === true, 'pass requires the declared primary check to pass')
      assert(participation.every(row => row.use !== 'required' || ['observed', 'check-passed'].includes(row.status)), 'pass requires evidence of every required component')
    }
    const efficiency = assessEfficiency(run, h.review)
    const decision = options.decision === undefined ? null : parseFeedbackDecision(options.decision)
    if (decision?.action === 'revise') assert((run.iteration ?? 0) < (h.review?.maxRevisions ?? 1), 'revision budget exhausted; record stop with unresolved issues')
    if (decision?.stopReason === 'satisfied') {
      assert(options.outcome === 'pass' && efficiency.status === 'within-observed-limits' && run.status === 'completed', 'satisfied requires quality pass, completed execution and observed efficiency within limits')
      assert(!(options.gaps?.length), 'unresolved gaps require an explicit blocked or budget-exhausted stop')
    }
    const selected = failedEntries.map(entryId => {
      const entry = selectedHarnessEntries(h).find(e => e.entryId === entryId)
      assert(entry, 'failed Entry was not selected in this Harness revision')
      return entry
    })
    const current = selected.length ? (await loadCliEntryIndex()).entries : []
    for (const entry of selected) {
      if (entry.source.repository.startsWith('paper2plugin:')) await loadPaperPlugin(entry.source.repository, options.root)
      else assert(snapshotDigest(current.find(e => e.id === entry.entryId)) === entry.entryDigest, 'failed Entry version changed; review before excluding the current version')
    }
    const local = join(directory, 'feedback'), shared = join(harnessStoreRoot(options.root), '_ecosystem', 'feedback')
    for (const dir of [local, shared]) {await assertIntakePath(dir); await mkdir(dir, {recursive: true})}
    const intent = {harnessId: id, revision: run.revision, runId: run.runId, outcome: options.outcome, evidence, improvement, gaps, failedEntries, decision,
      ...(evaluation ? {evaluation} : {})}
    let feedback = {schemaVersion: 1, id: 'feedback-' + randomUUID(), ...intent, efficiency,
      ...(primary ? {primaryCheck: {id: primary, passed: primaryResult}} : {}), ...(participation.length ? {participation} : {}),
      workflowStatus: !decision ? 'decision-required' : decision.action === 'revise' ? 'revision-required' : 'closed',
      createdAt: new Date().toISOString(), evidenceKind: 'caller-supplied-evaluation', automaticScientificValidation: false}
    for (const filename of await readdir(local)) {
      if (!/^feedback-[a-f0-9-]{36}\.json$/.test(filename)) continue
      const existing = JSON.parse((await readIntakeFile(join(local, filename), false, 2 * 1024 * 1024))!.toString())
      if (existing.runId !== options.runId || !(existing.publication === 'pending' || existing.decision && decision)) continue
      const sameIntent = snapshotDigest(Object.fromEntries(Object.keys(intent).filter(key => Object.hasOwn(existing, key))
        .map(key => [key, existing[key]]))) === snapshotDigest(intent)
      const mayResume = existing.publication === 'pending' || existing.publication === undefined
        && !await readIntakeFile(join(shared, filename), true, 2 * 1024 * 1024)
      assert(sameIntent && mayResume, 'this run already has a decision or pending feedback: ' + existing.id)
      assert(existing.id + '.json' === filename, 'feedback file identity differs')
      feedback = {...feedback, id: existing.id, createdAt: existing.createdAt}
      break
    }
    const filename = feedback.id + '.json'
    await atomicWrite(join(local, filename), JSON.stringify({...feedback, publication: 'pending'}, null, 2) + '\n', assertOwned)
    for (const entry of selected) {
      await assertOwned()
      if (entry.source.repository.startsWith('paper2plugin:')) {
        // 旧声明只保留读取与失败隔离，不再创建独立论文插件。
        const plugin = await loadPaperPlugin(entry.source.repository, options.root)
        await writeFile(join(plugin.directory, 'quarantine.json'), JSON.stringify({feedbackId: feedback.id, runId: options.runId, evidence}, null, 2) + '\n', {flag: 'wx'}).catch(e => {if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e})
      } else await editEntry({id: entry.entryId, operation: 'exclude', reason: (feedback.id + ': ' + evidence).slice(0, 2000), apply: true, catalogRoot: PACKAGE_ROOT, expectedDigest: entry.entryDigest!, reuseIdenticalExclusion: true})
    }
    const complete = {...feedback, publication: 'complete'}, contents = JSON.stringify(complete, null, 2) + '\n'
    await atomicWrite(join(shared, filename), contents, assertOwned)
    await atomicWrite(join(local, filename), contents, assertOwned)
    return {...feedback, nextActions: {ecosystem: 'create draft QUERY --paper FILE --role ROLE', composition: 'metaharness edit --id ' + id + ' --revision CURRENT --reason TEXT --add-entry ID | --remove-entry ID | --patch FILE',
      continuation: !decision ? '提交 --decision-file，明确 revise 或 stop，不把反馈记录当作闭环完成。' : decision.action === 'stop' ? '交付结果、证据与未解决项，结束本轮。' : '修改实际配置和 review，重新 assemble，再使用以下 after-run 关联验证。',
      ...(decision?.action === 'revise' ? {run: ['metaharness', 'run', '--id', id, '--after-run', run.runId]} : {})}}
  })
}
