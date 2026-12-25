// LOCKED: false
import assert from 'node:assert/strict'
import {hostObservationGap,pluginEntryIssue, selfTestIssues,unboundTestedExports} from './module-references.js'
import {pairedControlIssue, pluginSyntaxDraft, toolResultIssue} from './tool-contract.js'
import {hostCheckFailure, validateDispute, reviewChecks, type ChecksReview, type Verdict, type Dispute} from './checks-review.js'
import {maxCheckSourceBytes} from './check-preparation.js'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {generatedPluginArtifact} from '../generated-plugin-install.js'
import {parsePaperInput} from '../entry-add-paper.js'
import {checkUserEntryInstallations, installationDiagnostic, type PluginRepairStage} from '../user-entry-install-check.js'
import {independentCheckPolicy} from '../user-entry-independent-check.js'
import {loadCliCapabilityRegistry} from '../../../core/catalog/cli-inventory.js'
import {intakeChild, intakeHash, readIntakeFile, withManagedProcessLock} from '../../../core/shared/fs-lock.js'
import {formalInventoryRoot, isFormalAdmission} from '../../../core/catalog/formal-inventory.js'
import {addUserEntries, defaultUserInventoryRoot, loadUserInventoryContents, userEntryId, type UserEntry, type UserInstallationCheck} from '../../../core/catalog/user-inventory.js'
import {object} from '../../metaharness/manifest.js'
import {EditAnchorError, implementation, requirePluginChange, repairedModule, firstChange,readCompletePluginProposal} from './plugin-edits.js'
import {loadSettings, type ModelUsage} from '../../metaharness/settings.js'
import {atomicWrite} from '../../metaharness/store.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {callDshAuthor, DshTaskInterruption, type AuthorSession} from './dsh-session.js'
import {extractJsonObject, lintGeneratedPluginHostContract, paperPluginPrompt, validateGeneratedPluginImports, normalizeLimitations} from './index.js'

import {admissionLoop, maxRechecks, maxProposals, taskRecoveryBudget} from './admission-loop.js'
import {carriedProposalFeedback,previousRepair,type RepairCarry} from './repair-resume.js'
import type {EntryAddDraft} from '../entry-add-draft.js'
import {redactInstallDiagnostic} from '../../../core/installer/engine/install-execution.js'
import {section} from './prompt-section.js'
import type {TargetAdmission} from '../entry-auto-admission.js'
export const maxPaperRepairRounds = maxRechecks
export const maxProposalAttemptsPerRound = maxProposals

// A completed round's check is the input to the NEXT round. Keep the
// original failure, and never count the current observation as a recurrence.
export function priorFailureHistory(initial:string|undefined, previous:readonly {
  stage:string; reason?:string; check?:{reason?:string}; rejections?:readonly string[];verdicts?:readonly Verdict[]
}[]) {
  return previous.map((attempt,index)=>{
    const failure=index ? previous[index-1]!.check?.reason : initial
    return {round:index+1,stage:attempt.stage,
      ...(attempt.reason ? {reason:attempt.reason.slice(0,600)} : {}),
      ...(failure ? {failure} : {}),
      ...(attempt.rejections?.length?{rejections:[...attempt.rejections]}:{}),
      ...(attempt.verdicts?.length?{adjudications:attempt.verdicts.map(v=>({status:v.status,reason:v.reason.slice(0,600)}))}:{})}
  })
}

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
type Status = 'running' | 'formal' | 'blocked' | 'exhausted' | 'no-progress' | 'checks-disputed' | 'interrupted' | 'error'
interface Round {
  proposals: number; verdicts?: Verdict[]; inputEntryId: string; failureReport: string; stage: PluginRepairStage
  reason?: string; usage?: ModelUsage; sessions?: AuthorSession[]; entryId?: string; check?: UserInstallationCheck; proposalRetries?: number
  rejections?: string[]
}
interface RepairRecord {
  schemaVersion: 1; kind: 'paper2plugin-repair'; initialEntryId: string; initialEntryVersion: string
  entryId: string; maxRounds: number; status: Status; ready: boolean; reportPath: string
  proposalAttempts: number; actualRechecks: number; checksCorrections: number
  retryable?:boolean; attempts?:number; remainingRechecks?:number; resumeRepairRounds?:number
  interruptionKind?:DshTaskInterruption['kind']
  checksSha256?: string; reason?: string; checksDefect?: string; rounds: Round[]
  continuedFrom?: RepairCarry
}

// Only a typed interruption from the DSH caller is a transport failure.
// The source and checks of the admitted parent still own the next attempt.
export function pluginTaskInterruption(error:unknown,limit:number,used:number) {
  if (!(error instanceof DshTaskInterruption)) return
  return {retryable:error.retryable,attempts:error.attempts,interruptionKind:error.kind,
    ...taskRecoveryBudget(limit,used,true)}
}

export function isPaperPlugin(row: UserEntry): boolean {
  return row.origin === 'paper' && row.entry.type === 'dsh-plugin' && row.materials.some(file => file.source === 'paper.json')
}

function entryOf(entries: UserEntry[], id: string): UserEntry {
  const row = entries.find(value => value.id === id)
  assert(row && isPaperPlugin(row), 'unknown paper Plugin Entry: ' + id)
  return row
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

type RepairLineage = {entryId:string;entryVersion:string;checksSha256:string;subjectEntryId:string}
function repairId(lineage:RepairLineage,hash:string) {
  return 'paper-plugin:repair:' + snapshotDigest({lineage,hash})
}

// A prior build may point to a derivative that has since failed an explicit
// install verification. Only the two DSH-authored modules may differ.
export function matchesRepair(initial:UserEntry,row:UserEntry,lineage:RepairLineage) {
  if (!isPaperPlugin(row) || initial.id!==lineage.entryId || initial.version!==lineage.entryVersion ||
      snapshotDigest(row.raw.paperRepair ?? null)!==snapshotDigest(lineage)) return false
  const code=(path:string)=>implementation(row.materials.find(m=>m.source===path)?.content ?? '')
  const stableId=repairId(lineage,intakeHash(code('index.mjs')+'\n---TESTS---\n'+code('tests.mjs')))
  const fixed=(entry:UserEntry)=>[entry.capabilities,entry.relations,
    entry.materials.filter(m=>m.source!=='index.mjs' && m.source!=='tests.mjs')]
  return row.stableId===stableId && row.id===userEntryId('dsh-plugin',stableId) &&
    snapshotDigest(row.raw)===snapshotDigest({...initial.raw,stable_id:stableId,paperRepair:lineage}) &&
    snapshotDigest(fixed(row))===snapshotDigest(fixed(initial))
}

// A reviewed revision of a failed target should start with the last
// installed candidate, including a derivative produced by an earlier repair.
// The original draft, frozen check and complete repair lineage still own the
// public contract. Never select a module by directory order or by its name.
export async function reviewedFailedPluginRevision(parent:EntryAddDraft,targetId:string,root=defaultUserInventoryRoot(),
    expectedReportSha256?:string) {
  const {autoReceipt,generatedEntry,targetFiles}=await import('../entry-add-auto.js')
  const {entryAddAcceptanceDigest}=await import('../entry-add-draft.js')
  const receipt=autoReceipt(parent)
  const outcome=receipt?.outcomes.find(row=>row.id===targetId)
  const local=parent.localInventory
  const target=local?.status==='added'&&'targets' in local?local.targets.find(row=>row.id===targetId):undefined
  if(!receipt||outcome?.outcome!=='generated'||!outcome.entryId||!target||target.available||
    !target.entryId||!target.entryVersion||!target.checksSha256||!target.verification||
    !(target.verification.repairReportSha256||target.verification.actualRechecks>0||expectedReportSha256))return
  assert(parent.additionApprovedDigest===entryAddAcceptanceDigest(parent),
    'previous Plugin repair is not bound to this reviewed draft')
  const {entries}=await loadUserInventoryContents(root)
  const initial=entries.find(row=>row.id===outcome.entryId)
  const current=entries.find(row=>row.id===target.entryId)
  // A transferred draft may include the review but omit its local
  // installation files. The ordinary frozen-source revision remains usable.
  if(!initial||!current)return {unavailable:true as const}
  assert(isPaperPlugin(initial)&&isPaperPlugin(current)&&current.version===target.entryVersion&&
    snapshotDigest(initial.raw)===snapshotDigest(generatedEntry(receipt,outcome)),
    'previous Plugin repair artifact changed')
  const files=targetFiles(parent,outcome)
  assert(files.length===initial.materials.length&&files.every(file=>
    initial.materials.some(saved=>saved.source===file.filename&&saved.content===file.content)),
    'original Plugin source changed')
  const checkRoot=join(root,'checks',initial.id.split('/').at(-1)!)
  const policy=await independentCheckPolicy(checkRoot,initial)
  assert(policy?.sha256===target.checksSha256,'previous Plugin check changed')
  const subjectEntryId=policy.subjectEntryId??initial.id
  const lineage={entryId:initial.id,entryVersion:initial.version,checksSha256:policy.sha256,subjectEntryId}
  assert(current===initial||matchesRepair(initial,current,lineage),'previous Plugin derivative does not match the reviewed implementation')
  const directory=join(root,'repairs',initial.id.split('/').at(-1)!)
  const approved={initialEntryId:initial.id,initialEntryVersion:initial.version,checksSha256:policy.sha256}
  const replay=await previousRepair(directory,approved,target)
  if(expectedReportSha256!==undefined)assert(replay.carry.reportSha256===expectedReportSha256,
    'previous Plugin repair report changed')
  assert(replay.carry.entryId===current.id&&replay.carry.entryVersion===current.version&&replay.carry.reportSha256&&
    (!target.verification.repairReportSha256||replay.carry.reportSha256===target.verification.repairReportSha256)&&
    current.installationCheck?.status==='failed',
    'previous Plugin repair does not match the latest failed installation')
  const admission=await readPaperAdmission(current,root)
  assert(admission?.checksSha256===policy.sha256&&admission.subjectEntryId===subjectEntryId,
    'previous Plugin repair has no matching independent check')
  const history=await carriedProposalFeedback(directory,approved,replay.carry)
  const artifact=generatedPluginArtifact(current)
  const source=(name:string)=>implementation(artifact.files.find(file=>file.path===name)!.content)
  assert(typeof current.raw.description==='string' && current.raw.description.trim(),'missing previous Plugin description')
  return {plugin:source('index.mjs'),tests:source('tests.mjs'),description:current.raw.description,
    limitations:normalizeLimitations(current.raw.limitations),stage:admission.stage,summary:{
    entryId:current.id,entryVersion:current.version,checksSha256:policy.sha256,
    repairReportSha256:replay.carry.reportSha256,installationReportSha256:current.installationCheck.reportSha256,
    status:replay.status,usedRechecks:replay.carry.used,limit:replay.carry.limit,proposals:replay.carry.proposals,
    failure:redactInstallDiagnostic(current.installationCheck.reason).slice(0,2400),
    previousFailures:target.verification.failures.slice(-6).map(value=>redactInstallDiagnostic(value).slice(0,600)),
    rejections:history.rejections,adjudications:history.adjudications}}
}

/** 生成模型只提交源码，登记和准入由宿主使用已有库存与检查器执行。 */
export async function repairPaperPlugin(entryId: string, root: string, maxRounds: number, approvedChecksSha256?: string, review?: ChecksReview,
  priorFormal:readonly string[]=[], previous?:TargetAdmission): Promise<RepairRecord> {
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
      let checks = (await readIntakeFile(intakeChild(checkRoot, policy.file), false, maxCheckSourceBytes))!
      assert(intakeHash(checks) === policy.sha256, 'paper Plugin independent check source changed')
      record.checksSha256 = policy.sha256
      await save()

      const subjectEntryId = policy.subjectEntryId ?? entryId
      let lineage = {entryId, entryVersion: initial.version, checksSha256: policy.sha256, subjectEntryId}
      let current = initial
      const known = entries.filter(row => (isFormalAdmission(row) || priorFormal.includes(row.id)) && matchesRepair(initial,row,lineage))
      known.sort((a,b)=>Number(priorFormal.includes(b.id))-Number(priorFormal.includes(a.id)))
      for (const row of known) {
        const previous = await readPaperAdmission(row, root)
        if (previous?.checksSha256 === policy.sha256 && previous.subjectEntryId === subjectEntryId) {
          // A new approved build must use today's installer on its previously
          // accepted repair. Recheck the same version and the same checks.
          if (approvedChecksSha256 && priorFormal.includes(row.id)) {
            const [tested]=await checkUserEntryInstallations([row.id],root,undefined,{
              expectedVersion:row.version,force:true,checks,checksSubjectEntryId:subjectEntryId})
            assert(tested && tested.entryId===row.id,'missing prior repair verification')
            current=entryOf((await loadUserInventoryContents(root)).entries,row.id)
            assert(current.version===row.version && current.installationCheck?.reportSha256===tested.check.reportSha256,
              'prior repair verification changed')
            record.entryId=current.id
            break
          }
          if (!isFormalAdmission(row)) continue
          record.entryId = row.id
          return finish('formal')
        }
      }

      if(previous?.pluginReplay) {
        const {carry,status}=previous.pluginReplay
        assert(!previous.available && previous.entryId===entryId && previous.checksSha256===policy.sha256 &&
          previous.verification?.actualRechecks===carry.used && carry.registrations>0,
          'missing Plugin recheck charge')
        const resumed=entryOf(entries,carry.entryId)
        assert(resumed.version===carry.entryVersion && (resumed===initial || matchesRepair(initial,resumed,lineage)),
          'previous Plugin repair does not match the approved implementation')
        const verified=await readPaperAdmission(resumed,root)
        assert(verified?.checksSha256===lineage.checksSha256 && verified.subjectEntryId===subjectEntryId,
          'previous Plugin repair has no matching admission')
        current=resumed
        record.entryId=current.id
        record.continuedFrom=carry
        maxRounds=record.maxRounds=Math.min(maxRounds,carry.limit-carry.used)
        if(!maxRounds)return finish('exhausted','没有剩余复验次数。请核对原安装记录。')
        if(carry.proposals>=maxProposals || status==='no-progress')
          return finish('no-progress','本轮提案已用完。请核对失败记录，修订后重新审阅。')
        if(status!=='registered' && status!=='checks-disputed' && status!=='interrupted')
          return finish('blocked','请先复核上一次未完成的插件修复。')
        await save()
      }
      let evidence = await readPaperAdmission(current, root)
      // Recheck older reports and interrupted admissions under their existing policy before diagnosing the implementation.
      if (evidence?.checksSha256 !== policy.sha256 || evidence.subjectEntryId !== subjectEntryId || /\[eval1\][\s\S]*SyntaxError/.test(current.installationCheck?.reason ?? '')) {
        await checkUserEntryInstallations([current.id], root, undefined, {force: true,expectedVersion:current.version})
        current = entryOf((await loadUserInventoryContents(root)).entries, current.id)
        evidence = await readPaperAdmission(current, root)
      }

      const firstFailure=current.installationCheck?.reason
      let currentChecksSince=(record.continuedFrom?.used??0)+1
      const original = generatedPluginArtifact(current)
      const file = (name: string) => original.files.find(value => value.path === name)!.content
      const source = object(JSON.parse(file('paper.json')))
      const materials = parsePaperInput({materials:source.materials}).materials
      // Runtime line numbers include the writer's header and all original blank lines.
      // Keep the exact installed bytes separate from the modules sent for editing.
      const installed = {plugin:file('index.mjs'), tests:file('tests.mjs')}
      let plugin = implementation(installed.plugin)
      let tests = implementation(installed.tests)
      let lastAppliedChanges: {plugin:ReturnType<typeof firstChange>;tests:ReturnType<typeof firstChange>} | undefined
      const tested = new Set([intakeHash(plugin + '\n---TESTS---\n' + tests)])
      if(record.continuedFrom)for(const row of entries){
        if(row!==initial && !matchesRepair(initial,row,lineage))continue
        const code=(path:string)=>implementation(row.materials.find(m=>m.source===path)!.content)
        tested.add(intakeHash(code('index.mjs')+'\n---TESTS---\n'+code('tests.mjs')))
      }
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
        const checksSource = allowChecksDispute ? checks.toString('utf8') : undefined
        const history = priorFailureHistory(firstFailure,record.rounds.slice(0,-1))
        const spent=record.continuedFrom?.used??0
        if(spent && previous?.verification){
          const earlier=previous.verification.failures.slice(-spent).map((failure,i)=>({round:i+1,stage:'previous',failure:failure.slice(0,500)}))
          for(const item of history)item.round+=spent
          history.unshift(...earlier)
        }
        let nextPlugin: string | undefined, nextTests: string | undefined, hash: string | undefined
        const adjudicate = async (dispute?: Dispute) => {
          if (!review || !allowChecksDispute) return
          const previousSessions=review.sessions?.length??0
          const decision = await reviewChecks(review, {entryId, role: initial.entry.harness?.role ?? 'environment',
            checks, failure: check.reason, materials, evidence:source.evidence, ...(dispute ? {dispute} : {})}).finally(async()=>{
              const sessions=review.sessions?.slice(previousSessions)??[]
              if(sessions.length){
                (attempt.sessions??=[]).push(...sessions)
                await save()
              }
            })
          if (!decision) return
          const {verdict} = decision
          ;(attempt.verdicts ??= []).push(verdict)
          await save()
          if (decision.checks) {
            checks = decision.checks
            // This round was triggered by the old script. The next failure
            // is the first one that can refer to the corrected script.
            currentChecksSince=spent+record.rounds.length+1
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
        const observation=allowChecksDispute?hostObservationGap(checksSource!,stage,check.reason):undefined
        const issue = observation?.reason ?? (review && allowChecksDispute && toolResultIssue(checks.toString('utf8'), stage))
        if (issue) {
          record.checksDefect = issue
          return finish('checks-disputed', issue)
        }
        if (review && allowChecksDispute && hostCheckFailure(checks.toString('utf8'), check.reason)) {
          const decision = await adjudicate()
          if (decision === 'blocked') return finish('checks-disputed', record.checksDefect)
        }
        if (unrepairable && !hash) return finish('blocked', check.reason)
        const settings = await loadSettings()
        const syntax=pluginSyntaxDraft(plugin,tests,allowTestsRepair,[
          (p,t)=>validateGeneratedPluginImports(p,t),
          p=>lintGeneratedPluginHostContract(p,initial.entry.harness),
          p=>{const issue=pluginEntryIssue(p); if (issue) throw new Error(issue)},
          (_,t)=>{
            if (!allowTestsRepair) return
            const missing=selfTestIssues(t)
            if (missing.length) throw new Error(missing.join('\n'))
          },
          async (_,t)=>{
            if (!source.mechanism || !allowTestsRepair) return
            const issue=await pairedControlIssue(t)
            if (issue) throw new Error(issue)
          },
        ])
        const carried=round===0 && record.continuedFrom
          ? await carriedProposalFeedback(directory,{initialEntryId:entryId,initialEntryVersion:initial.version,checksSha256:policy.sha256},record.continuedFrom)
          : {rejections:[],adjudications:[]}
        const rejections=carried.rejections
        if(rejections.length)attempt.rejections=[...rejections]
        let lastRejection: string|undefined
        let invalidProposal: string|undefined

        const priorAttempts=round===0 ? record.continuedFrom?.proposals??0 : 0
        let rejectedWithoutProgress=carried.rejections.length
        for (let sub = 0; !hash && sub + priorAttempts < maxProposalAttemptsPerRound; sub++) {
          attempt.proposals++
          record.proposalAttempts++
          await save()
          const base=syntax.current
          const contract=[await syntax.contractIssue(),...(source.mechanism?unboundTestedExports(base.plugin,base.tests):[])]
            .filter(Boolean).join('\n')
          // Repeated rejected exact edits can reflect a damaged envelope or
          // an unworkable series of anchors. Keep the last validated scratch
          // and use the existing full-module parser for remaining proposals.
          const completeSource=rejectedWithoutProgress>=2
          const request = paperPluginPrompt(initial.entry.description, materials, initial.entry.harness, {
            plugin:base.plugin, tests:base.tests, remainingSyntax:await syntax.diagnostics(), remainingContract:contract||undefined, installed, stage, failure:check.reason, mechanism:source.mechanism, evidence:source.evidence, allowTestsRepair, allowChecksDispute, history, rejections, lastAppliedChanges,
            outputMode:completeSource?'complete-source':'edits',
            adjudications:[...carried.adjudications,...(attempt.verdicts??[]).map(v=>({status:v.status,reason:v.reason.slice(0,600)}))],
            ...(checksSource ? {checks:checksSource,currentChecksSince} : {}),
          })
          const prompt=invalidProposal===undefined?request:[
            section('previous_invalid_proposal',{excerpt:invalidProposal}),request,
          ].join('\n')
          invalidProposal=undefined
          try {
            let reply: Awaited<ReturnType<typeof callDshAuthor>>
            try {
              reply = await callDshAuthor('5-05',prompt,settings,attempt.sessions??=[])
            } catch (error) {
              if (error instanceof DshTaskInterruption && error.truncated) {
                rejectedWithoutProgress=0
                throw new RepairProposalRejected('model output was truncated (length); return only exact before/after edits as one JSON object')
              }
              if (error instanceof DshTaskInterruption && error.retryable) {
                // A clean provider refusal produced no proposal. Keep
                // rejected edits and malformed responses charged as usual.
                attempt.proposals--
                record.proposalAttempts--
              }
              throw error
            }
            attempt.usage = addUsage(attempt.usage, reply.usage)
            let rawProposal: Record<string, unknown>
            const sourceBlocks=completeSource&&reply.content.trimStart().startsWith('<answer')
            try {
              rawProposal=sourceBlocks?readCompletePluginProposal(reply.content,allowTestsRepair):extractJsonObject(reply.content)
            } catch (error) {
              // Retain the failure and use the current modules for the next
              // proposal. All returned source still faces the same checks.
              invalidProposal=redactInstallDiagnostic(reply.content)
              throw new RepairProposalRejected('invalid repair '+(sourceBlocks?'source blocks: ':'JSON: ')+
                (error instanceof Error?error.message:String(error)))
            }
            attempt.reason = sanitizeRepairReason(rawProposal.reason ?? rawProposal.reason_note, `repair round ${round + 1} (${stage})`)
            if (Object.hasOwn(rawProposal,'checksDefect')) {
              let dispute:Dispute
              try {
                assert(allowChecksDispute,'checksDefect is only permitted during independent behavior or integration checks')
                object(rawProposal,['plugin','checksDefect','reason'])
                assert(rawProposal.plugin===null,'a check dispute must use plugin:null without implementation or test edits')
                dispute=validateDispute(rawProposal.checksDefect,checks.toString('utf8'))
              } catch(error) {
                throw new RepairProposalRejected('Invalid checksDefect: '+(error instanceof Error?error.message:String(error))+
                  '. Return plugin:null, a checksDefect object with line, input, expected, actual and basis, and reason as specified in 2.2.')
              }
              const decision = await adjudicate(dispute)
              if (decision === 'accepted') break
              if (decision === 'blocked') return finish('checks-disputed', record.checksDefect)
              if(!review){
                record.checksDefect=sanitizeRepairReason(JSON.stringify(dispute),'disputed independent check')
                return finish('checks-disputed',record.checksDefect)
              }
              delete record.checksDefect
              throw new RepairProposalRejected('The independent referee did not uphold this dispute. Review sameRoundAdjudications and the original failure, then submit a supported implementation change or a different evidence-backed dispute.')
            }
            if (rawProposal.plugin === null || rawProposal.plugin === undefined) {
              const note = `returned plugin:null (${attempt.reason.slice(0, 240)}). ` + (allowTestsRepair ? 'For a self-test-only fix use plugin:[] and supply the exact tests edit. ' : '') +
                (allowChecksDispute ? 'For a check dispute return the structured checksDefect object. Otherwise submit only the implementation changes.' : 'Locate the first failing operation and submit an evidence-backed implementation change.')
              throw new RepairProposalRejected(note)
            }
            let candidatePlugin: string, candidateTests = base.tests
            try {
              assert(allowTestsRepair || !Object.hasOwn(rawProposal,'tests'), 'tests.mjs is frozen. Omit tests and change only plugin.')
              candidatePlugin = repairedModule(base.plugin, rawProposal.plugin, 'index.mjs')
              assert(candidatePlugin, 'repair returned an empty implementation')
              if (allowTestsRepair && rawProposal.tests !== undefined && rawProposal.tests !== null) {
                const parsedTests = repairedModule(base.tests, rawProposal.tests, 'tests.mjs')
                assert(parsedTests, 'repair returned empty tests.mjs')
                const issue = toolResultIssue(parsedTests)
                if (issue) throw new Error('tests.mjs: ' + issue)
                candidateTests = parsedTests
              }
              requirePluginChange(base,{plugin:candidatePlugin,tests:candidateTests})
              if (syntax.remaining) requirePluginChange({plugin,tests},{plugin:candidatePlugin,tests:candidateTests})
              await syntax.check(candidatePlugin,candidateTests)
            } catch (error) {
              if (error instanceof EditAnchorError) throw error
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
            if (!(error instanceof RepairProposalRejected || error instanceof EditAnchorError)) throw error
            lastRejection=error.message.slice(0,400)
            const scratch=syntax.current
            const changed=[base.plugin!==scratch.plugin?'index.mjs':undefined,
              base.tests!==scratch.tests?'tests.mjs':undefined].filter(Boolean)
            // A partial compiler repair may advance the scratch copy even
            // when the complete proposal cannot be installed. Preserve that
            // actual progress in the same feedback journal as the rejection.
            rejectedWithoutProgress=changed.length?0:rejectedWithoutProgress+1
            const progress=changed.length?'Static progress retained in that attempt\'s scratch: '+changed.join(', ')+
              '. Inspect the current artifacts and remaining diagnostics. ':''
            const feedback=progress+lastRejection
            rejections.push(error instanceof EditAnchorError && error.excerpts.length
              ? feedback+' editLocations='+JSON.stringify(error.excerpts) : feedback)
            attempt.rejections??=[]
            attempt.rejections.push(installationDiagnostic(feedback).slice(0,400))
            attempt.proposalRetries = sub + 1
            await save()
          }
        }

        if (nextPlugin === undefined || nextTests === undefined || hash === undefined) {
          attempt.reason = installationDiagnostic('all ' + maxProposalAttemptsPerRound + ' proposal attempts in round ' + (spent + round + 1) + ' were rejected: ' + (lastRejection ?? 'no valid proposal')).slice(0, 2000)
          return finish(record.checksDefect ? 'checks-disputed' : 'no-progress', attempt.reason)
        }
        lastAppliedChanges={plugin:firstChange(plugin,nextPlugin),tests:firstChange(tests,nextTests)}
        if (nextPlugin !== plugin) installed.plugin = '// LOCKED: false\n' + nextPlugin + '\n'
        if (nextTests !== tests) installed.tests = '// LOCKED: false\n' + nextTests + '\n'
        plugin = nextPlugin
        tests = nextTests
        tested.add(hash)

        const stableId = repairId(lineage,hash)
        const nextId = userEntryId('dsh-plugin', stableId)
        attempt.entryId = nextId
        await save()
        // Every round preserves the original metadata, paper bytes and frozen external checks.mjs; plugin-verification may also repair self-tests (tests.mjs).
        const entry = {entry: {...initial.raw, stable_id: stableId, paperRepair: lineage}, capabilities: initial.capabilities,
          relations: initial.relations, materials: initial.materials.map(value =>
            value.source === 'index.mjs' ? {...value, content: installed.plugin}
            : value.source === 'tests.mjs' ? {...value, content: installed.tests}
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
      const interruption=pluginTaskInterruption(error,maxRounds,record.actualRechecks)
      if (interruption) {
        Object.assign(record,interruption)
        return finish('interrupted',installationDiagnostic(error))
      }
      return finish('error', installationDiagnostic(error))
    }
  })
}
