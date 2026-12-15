// LOCKED: false
import assert from 'node:assert/strict'
import {toolResultIssue} from './checks-gen.js'
import {hostCheckFailure, readDispute, reviewChecks, type ChecksReview, type Verdict, type Dispute} from './checks-review.js'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {generatedPluginArtifact} from '../generated-plugin-install.js'
import {parsePaperInput} from '../entry-add-paper.js'
import {checkUserEntryInstallations, installationDiagnostic, type PluginRepairStage} from '../user-entry-install-check.js'
import {independentCheckPolicy} from '../user-entry-independent-check.js'
import {loadCliCapabilityRegistry} from '../../../core/catalog/cli-inventory.js'
import {intakeChild, intakeHash, readIntakeFile, withManagedProcessLock} from '../../../core/shared/fs-lock.js'
import {formalInventoryRoot, isFormalAdmission} from '../../../core/catalog/formal-inventory.js'
import {addUserEntries, loadUserInventoryContents, userEntryId, type UserEntry, type UserInstallationCheck} from '../../../core/catalog/user-inventory.js'
import {object, text} from '../../metaharness/manifest.js'
import {loadSettings, type ModelUsage} from '../../metaharness/settings.js'
import {atomicWrite} from '../../metaharness/store.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {callHarnessModelResilient, extractJsonObject, lintGeneratedPluginHostContract, paperPluginPrompt, validateGeneratedPluginImports} from './index.js'

import {admissionLoop, maxRechecks, maxProposals} from './admission-loop.js'
export const maxPaperRepairRounds = maxRechecks
export const maxProposalAttemptsPerRound = maxProposals

/** Rejected proposals consume the current proposal budget, never a recheck. */
class RepairProposalRejected extends Error {}

function sanitizeRepairReason(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, 2000)
  return cleaned ? installationDiagnostic(cleaned) : fallback
}

function addUsage(acc: ModelUsage | undefined, next: ModelUsage): ModelUsage {
  if (!acc) return {...next}
  return {
    inputTokens: acc.inputTokens + next.inputTokens,
    outputTokens: acc.outputTokens + next.outputTokens,
    totalTokens: acc.totalTokens + next.totalTokens,
    cachedInputTokens: acc.cachedInputTokens !== null && next.cachedInputTokens !== null
      ? acc.cachedInputTokens + next.cachedInputTokens
      : acc.cachedInputTokens ?? next.cachedInputTokens,
  }
}
type Status = 'running' | 'formal' | 'blocked' | 'exhausted' | 'no-progress' | 'checks-disputed' | 'error'
interface Round {
  proposals: number; verdicts?: Verdict[]; inputEntryId: string; failureReport: string; stage: PluginRepairStage
  reason?: string; usage?: ModelUsage; entryId?: string; check?: UserInstallationCheck; proposalRetries?: number
}
interface RepairRecord {
  schemaVersion: 1; kind: 'paper2plugin-repair'; initialEntryId: string; initialEntryVersion: string
  entryId: string; maxRounds: number; status: Status; ready: boolean; reportPath: string
  proposalAttempts: number; actualRechecks: number; checksCorrections: number
  checksSha256?: string; reason?: string; checksDefect?: string; rounds: Round[]
}

export function isPaperPlugin(row: UserEntry): boolean {
  return row.origin === 'paper' && row.entry.type === 'dsh-plugin' && row.materials.some(file => file.source === 'paper.json')
}

function entryOf(entries: UserEntry[], id: string): UserEntry {
  const row = entries.find(value => value.id === id)
  assert(row && isPaperPlugin(row), 'unknown paper Plugin Entry: ' + id)
  return row
}

function implementation(source: string): string {
  return source.replace(/^(?:\/\/ LOCKED: false\r?\n)+/, '').trim()
}

export async function readPaperAdmission(row: UserEntry, root: string) {
  const check = row.installationCheck
  if (!check) return undefined
  const path = intakeChild(isFormalAdmission(row) ? formalInventoryRoot(root) : root, check.report)
  const bytes = (await readIntakeFile(path, false, 16 * 1024 * 1024))!
  assert(intakeHash(bytes) === check.reportSha256, 'paper Plugin admission report changed')
  const report = object(JSON.parse(bytes.toString('utf8')))
  assert(report.entryId === row.id && report.entryVersion === row.version && report.status === check.status, 'paper Plugin admission report identity mismatch')
  const stage = (['plugin-verification', 'independent-behavior', 'independent-integration'] as const).find(value => report.repairStage === value)
  const policy = report.independentPolicy === undefined ? undefined : object(report.independentPolicy)
  return {path, stage, checksSha256: policy?.sha256, subjectEntryId: policy?.subjectEntryId ?? row.id}
}

/** 生成模型只提交源码，登记和准入由宿主使用已有库存与检查器执行。 */
export async function repairPaperPlugin(entryId: string, root: string, maxRounds: number, approvedChecksSha256?: string, review?: ChecksReview): Promise<RepairRecord> {
  assert(/^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(entryId), 'repair requires a generated Plugin Entry ID')
  assert(Number.isSafeInteger(maxRounds) && maxRounds >= 1 && maxRounds <= maxPaperRepairRounds, 'invalid paper repair round limit')
  const directory = join(root, 'repairs', entryId.split('/').at(-1)!)
  return withManagedProcessLock(join(directory, '.repair.lock'), async assertOwned => {
    const {entries} = await loadUserInventoryContents(root)
    const initial = entryOf(entries, entryId)
    const record: RepairRecord = {schemaVersion: 1, kind: 'paper2plugin-repair', initialEntryId: entryId, initialEntryVersion: initial.version,
      entryId, maxRounds, proposalAttempts: 0, actualRechecks: 0, checksCorrections: 0, status: 'running', ready: false, reportPath: join(directory, randomUUID() + '.json'), rounds: []}
    const save = () => atomicWrite(record.reportPath, JSON.stringify(record, null, 2) + '\n', assertOwned)
    const finish = async (status: Exclude<Status, 'running'>, reason?: string) => {
      record.status = status
      record.ready = status === 'formal'
      if (reason) record.reason = reason
      await save()
      return record
    }

    try {
      if (isFormalAdmission(initial)) {
        if (approvedChecksSha256 && (await readPaperAdmission(initial, root))?.checksSha256 !== approvedChecksSha256) return finish('blocked', 'Formal Entry was not checked with the approved module')
        return finish('formal')
      }
      const checkRoot = join(root, 'checks', entryId.split('/').at(-1)!)
      const policy = await independentCheckPolicy(checkRoot, initial)
      if (!policy) return finish('blocked', 'No independent check is bound. Run sagemed-cli install verify ' + entryId + ' --checks FILE first.')
      if (approvedChecksSha256 && policy.sha256 !== approvedChecksSha256) return finish('blocked', 'The bound independent check differs from the approved build input.')
      let checks = (await readIntakeFile(intakeChild(checkRoot, policy.file), false, 2 * 1024 * 1024))!
      assert(intakeHash(checks) === policy.sha256, 'paper Plugin independent check source changed')
      record.checksSha256 = policy.sha256
      await save()

      const subjectEntryId = policy.subjectEntryId ?? entryId
      let lineage = {entryId, entryVersion: initial.version, checksSha256: policy.sha256, subjectEntryId}
      const known = entries.filter(row => isPaperPlugin(row) && isFormalAdmission(row) && snapshotDigest(row.raw.paperRepair ?? null) === snapshotDigest(lineage))
      for (const row of known) {
        const previous = await readPaperAdmission(row, root)
        if (previous?.checksSha256 === policy.sha256 && previous.subjectEntryId === subjectEntryId) {
          record.entryId = row.id
          return finish('formal')
        }
      }

      let current = initial, evidence = await readPaperAdmission(initial, root)
      // Recheck older reports and interrupted admissions under their existing policy before diagnosing the implementation.
      if (evidence?.checksSha256 !== policy.sha256 || evidence.subjectEntryId !== subjectEntryId || /\[eval1\][\s\S]*SyntaxError/.test(current.installationCheck?.reason ?? '')) {
        await checkUserEntryInstallations([entryId], root, undefined, {force: true})
        current = entryOf((await loadUserInventoryContents(root)).entries, entryId)
        evidence = await readPaperAdmission(current, root)
      }

      const original = generatedPluginArtifact(initial)
      const file = (name: string) => original.files.find(value => value.path === name)!.content
      const materials = parsePaperInput({materials: object(JSON.parse(file('paper.json'))).materials}).materials
      let plugin = implementation(file('index.mjs'))
      let tests = implementation(file('tests.mjs'))
      const tested = new Set([intakeHash(plugin + '\n---TESTS---\n' + tests)])
      const registry = initial.relations.length ? await loadCliCapabilityRegistry() : undefined
      for (const relation of initial.relations) {
        const target = registry?.implementations.find(value => value.id === relation.to)
        assert(target && snapshotDigest({source: target.source, componentId: target.componentId}) === snapshotDigest(relation.target), 'a related Entry changed since this paper Plugin was produced')
      }

      return await admissionLoop<RepairRecord>(maxRounds, async (round, exhausted) => {
        assert.equal(round, record.actualRechecks)
        if (evidence?.checksSha256 !== lineage.checksSha256 || evidence.subjectEntryId !== subjectEntryId) return finish('blocked', 'Admission evidence does not match the frozen independent check.')
        if (isFormalAdmission(current)) return finish('formal')
        const check = current.installationCheck!, stage = evidence.stage
        // tests.mjs 缺少 runtimeCheck 在 plugin-verification 阶段可由修复补齐；只有独立阶段的冻结检查缺导出才不可修复。
        const unrepairable = /independent runtimeCheck must call real DSH host services|integrationCheck must complete a real Agent task/.test(check.reason)
          || stage !== 'plugin-verification' && /independent checks must export/.test(check.reason)
        if (exhausted) return finish('exhausted', check.reason)
        if (!stage) return finish('blocked', check.reason)

        const attempt: Round = {proposals: 0, inputEntryId: current.id, failureReport: evidence.path, stage}
        record.rounds.push(attempt)
        await save()
        const allowTestsRepair = stage === 'plugin-verification'
        // 独立阶段把冻结 checks.mjs 作为只读数据提供，便于定位断言并使实现兼容验收期望。
        const allowChecksDispute = stage === 'independent-behavior' || stage === 'independent-integration'
        const checksSource = allowChecksDispute ? checks.toString('utf8').slice(0, 24000) : undefined
        const history = record.rounds.slice(0, -1).map((prev, idx) => ({
          round: idx + 1,
          stage: prev.stage,
          ...(prev.reason ? {reason: prev.reason.slice(0, 600)} : {}),
          ...(prev.check?.reason ? {failure: prev.check.reason.slice(0, 320)} : {}),
        }))
        let nextPlugin: string | undefined, nextTests: string | undefined, hash: string | undefined
        const adjudicate = async (dispute?: Dispute) => {
          if (!review || !allowChecksDispute) return
          const decision = await reviewChecks(review, {entryId, role: initial.entry.harness?.role ?? 'environment',
            checks, failure: check.reason, materials, ...(dispute ? {dispute} : {})})
          if (!decision) return
          const {verdict} = decision
          ;(attempt.verdicts ??= []).push(verdict)
          await save()
          if (decision.checks) {
            checks = decision.checks
            record.checksCorrections++
            record.checksSha256 = intakeHash(checks)
            lineage = {...lineage, checksSha256: record.checksSha256}
            nextPlugin = plugin
            nextTests = tests
            hash = intakeHash(plugin + '\n---TESTS---\n' + tests)
            attempt.reason = verdict.reason
            delete record.checksDefect
          } else if (verdict.status === 'blocked') record.checksDefect = verdict.reason
          return verdict.status
        }
        // Correcting a host assertion requires a separate review of the check.
        const issue = review && allowChecksDispute && toolResultIssue(checks.toString('utf8'), stage)
        if (issue) {
          record.checksDefect = issue
          return finish('checks-disputed', issue)
        }
        if (review && allowChecksDispute && hostCheckFailure(checks.toString('utf8'), check.reason)) {
          const decision = await adjudicate()
          if (decision === 'blocked') return finish('checks-disputed', record.checksDefect)
        }
        if (unrepairable && !hash) return finish('blocked', check.reason)
        const basePrompt = paperPluginPrompt(initial.entry.description, materials, initial.entry.harness,
          {plugin, tests, failure: check.reason, allowTestsRepair, allowChecksDispute, ...(checksSource ? {checks: checksSource} : {}), ...(history.length ? {history} : {})})
        const settings = await loadSettings()
        const baseTemp = round === 0 ? 0 : Math.min(0.15 + round * 0.05, 0.5)
        const tempSchedule = [baseTemp, 0.35, 0.55, 0.75, 0.9, 1.0]
        const rejections: string[] = []

        for (let sub = 0; !hash && sub < maxProposalAttemptsPerRound; sub++) {
          attempt.proposals++
          record.proposalAttempts++
          await save()
          const temperature = tempSchedule[Math.min(sub, tempSchedule.length - 1)]!
          const enableThinking = sub >= 1 || round >= 2
          const prompt = rejections.length === 0
            ? basePrompt
            : basePrompt + '\n\n【重要：本轮前序提案未获准入，必须换用实质不同的实现方案】\n'
              + rejections.map((r, idx) => `${idx + 1}. ${r}`).join('\n')
              + '\n要求：必须返回完整合法的 JSON 对象，plugin 字段必须是与所有已测版本实质不同的非空完整 index.mjs 源码（严禁原样返回已测代码，严禁返回 plugin:null 提前放弃；若上一方案受宿主服务契约限制，请改用符合 DSH 契约的替代结构、参数兼容归一化或原生 Loader 组合以同时满足自测与独立检查）。'
          try {
            let reply: Awaited<ReturnType<typeof callHarnessModelResilient>>
            try {
              reply = await callHarnessModelResilient(prompt, {...settings, maxTokens: Math.max(settings.maxTokens, 65536)}, {callOptions: {temperature, enableThinking}})
            } catch (error) {
              if (error instanceof Error && /did not complete the requested text/.test(error.message)) {
                throw new RepairProposalRejected('model output was truncated (length); return a shorter, complete JSON implementation without redundant comments')
              }
              throw error
            }
            attempt.usage = addUsage(attempt.usage, reply.usage)
            let rawProposal: Record<string, unknown>
            try {rawProposal = extractJsonObject(reply.content)}
            catch (error) {throw new RepairProposalRejected('invalid repair JSON: ' + (error instanceof Error ? error.message : String(error)))}
            attempt.reason = sanitizeRepairReason(rawProposal.reason ?? rawProposal.reason_note, `repair round ${round + 1} (${stage})`)
            const dispute = allowChecksDispute && readDispute(rawProposal.checksDefect, checks.toString('utf8'))
            if (dispute) {
              record.checksDefect = sanitizeRepairReason(JSON.stringify(dispute), 'disputed independent check')
              const decision = await adjudicate(dispute)
              if (decision === 'accepted') break
              if (decision === 'blocked') return finish('checks-disputed', record.checksDefect)
              if (decision === 'rejected') delete record.checksDefect
            }
            if (allowChecksDispute && typeof rawProposal.checksDefect === 'string' && rawProposal.checksDefect.trim()) {
              record.checksDefect = sanitizeRepairReason(rawProposal.checksDefect, 'disputed independent check')
            }
            if (rawProposal.plugin === null || rawProposal.plugin === undefined) {
              const note = typeof rawProposal.checksDefect === 'string' && rawProposal.checksDefect.trim()
                ? `checksDefect noted (${rawProposal.checksDefect.trim().slice(0, 240)}), but frozen checks cannot be edited during repair: adapt index.mjs (e.g. accept flexible input shapes/defaults/aliases) to satisfy both contracts instead of returning plugin:null`
                : `returned plugin:null (${attempt.reason.slice(0, 240)}); do not give up early before exhausting repair rounds — switch to an alternative DSH-compliant architecture (e.g. remount native AgentLoop without setFactory, or expose plugin-prefixed services/hooks)`
              throw new RepairProposalRejected(note)
            }
            let candidatePlugin: string, candidateTests = tests
            try {
              candidatePlugin = implementation(text(rawProposal.plugin, 'repaired index.mjs', 600000))
              assert(candidatePlugin, 'repair returned an empty implementation')
              if (allowTestsRepair && rawProposal.tests !== undefined && rawProposal.tests !== null) {
                const parsedTests = implementation(text(rawProposal.tests, 'repaired tests.mjs', 600000))
                assert(parsedTests, 'repair returned empty tests.mjs')
                assert(/\bexport\s+(?:async\s+)?function\s+runtimeCheck\b|\bexport\s+(?:const|let|var)\s+runtimeCheck\b/.test(parsedTests),
                  'repaired tests.mjs must keep exported runtimeCheck(ctx, assert)')
                assert(/\btest\s*\(/.test(parsedTests), 'repaired tests.mjs must keep node:test unit tests')
                candidateTests = parsedTests
              }
              validateGeneratedPluginImports(candidatePlugin, candidateTests)
              lintGeneratedPluginHostContract(candidatePlugin, initial.entry.harness)
            } catch (error) {
              throw new RepairProposalRejected(error instanceof Error ? error.message : String(error))
            }
            const candidateHash = intakeHash(candidatePlugin + '\n---TESTS---\n' + candidateTests)
            if (tested.has(candidateHash)) {
              const hint = allowTestsRepair
                ? 'Both index.mjs and tests.mjs were identical to an already-tested version; modify index.mjs and/or tests.mjs to fix the actual failing assertion.'
                : 'index.mjs was identical to an already-tested version (note: tests.mjs is frozen in ' + stage + ', so only changes to index.mjs take effect!). Modify index.mjs substantively.'
              throw new RepairProposalRejected('The repair returned source that was already checked. ' + hint)
            }
            nextPlugin = candidatePlugin
            nextTests = candidateTests
            hash = candidateHash
            if (sub > 0) attempt.proposalRetries = sub
            break
          } catch (error) {
            if (!(error instanceof RepairProposalRejected)) throw error
            rejections.push(error.message.slice(0, 400))
            attempt.proposalRetries = sub + 1
          }
        }

        if (nextPlugin === undefined || nextTests === undefined || hash === undefined) {
          attempt.reason = installationDiagnostic('all ' + maxProposalAttemptsPerRound + ' proposal attempts in round ' + (round + 1) + ' were rejected: ' + (rejections.at(-1) ?? 'no valid proposal')).slice(0, 2000)
          return finish(record.checksDefect ? 'checks-disputed' : 'no-progress', attempt.reason)
        }
        plugin = nextPlugin
        tests = nextTests
        tested.add(hash)

        const stableId = 'paper-plugin:repair:' + snapshotDigest({lineage, hash})
        const nextId = userEntryId('dsh-plugin', stableId)
        attempt.entryId = nextId
        await save()
        // Every round preserves the original metadata, paper bytes and frozen external checks.mjs; plugin-verification may also repair self-tests (tests.mjs).
        const entry = {entry: {...initial.raw, stable_id: stableId, paperRepair: lineage}, capabilities: initial.capabilities,
          relations: initial.relations, materials: initial.materials.map(value =>
            value.source === 'index.mjs' ? {...value, content: '// LOCKED: false\n' + plugin + '\n'}
            : value.source === 'tests.mjs' ? {...value, content: '// LOCKED: false\n' + tests + '\n'}
            : value)}
        const added = await addUserEntries(entry, {apply: true, root, origin: 'paper', ...(registry ? {registry} : {})})
        assert(added.entryIds.length === 1 && added.entryIds[0] === nextId, 'unexpected repaired Entry identity')
        record.entryId = nextId
        await save()
        const [checked] = await checkUserEntryInstallations([nextId], root, undefined, {checks, force: true, checksSubjectEntryId: subjectEntryId})
        assert(checked, 'repair did not produce an admission check')
        record.actualRechecks++
        attempt.check = checked.check
        await save()
        current = entryOf((await loadUserInventoryContents(root)).entries, nextId)
        evidence = await readPaperAdmission(current, root)
      })
    } catch (error) {
      return finish('error', installationDiagnostic(error))
    }
  })
}
