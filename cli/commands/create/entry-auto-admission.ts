// LOCKED: false
import assert from 'node:assert/strict'
import {intakeHash} from '../../core/shared/fs-lock.js'
import {isFormalAdmission} from '../../core/catalog/formal-inventory.js'
import {readPaperAdmission} from './paper2plugin/repair.js'
import {defaultUserInventoryRoot} from '../../core/catalog/user-inventory.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {loadUserInventoryContents} from '../../core/catalog/user-inventory.js'
import {autoReceipt, generatedEntry, targetFiles, type AutoReceipt, type Outcome} from './entry-add-auto.js'
import type {EntryAddDraft} from './entry-add-draft.js'
import {registerProducedEntries, verifyReuse} from './entry-edit-cli.js'
import {checkReuse, routeCatalog, routeSources} from './paper2plugin/route-sources.js'
import {dependencyOrder, resolveTarget, workflowBindingGap} from './paper2plugin/routing.js'
import {installationDiagnostic, type checkUserEntryInstallations} from './user-entry-install-check.js'

export interface TargetAdmission {
  verification?: {source:'catalog' | 'installation'; actualRechecks:number; failures:string[]; stages?:Record<string,string>}
  id: string; entryId?: string; entryVersion?: string; checksSha256?: string; available: boolean; reason?: string
}

export function checkTargets(receipt: AutoReceipt) {
  return receipt.routingPlan.items.filter(item => ['skill', 'dsh-plugin'].includes(item.type) &&
    receipt.outcomes.some(o => o.id === item.id && o.outcome === 'generated'))
}
export function checkedOutcome(receipt: AutoReceipt, selector?: string) {
  const items = checkTargets(receipt)
  assert(selector || items.length === 1, 'specify --target ' + items.map(i => i.id).join('|'))
  const item = selector ? resolveTarget(items, selector) : items[0]!
  return receipt.outcomes.find(o => o.id === item.id)!
}

export function checkDraft(draft: EntryAddDraft, outcome: Outcome) {
  const receipt = autoReceipt(draft)!
  const item = receipt.routingPlan.items.find(t => t.id === outcome.id)!
  const files = targetFiles(draft, outcome)
  const needs = receipt.routingPlan.needs.filter(n => item.functionIds.includes(n.id))
  const evidence = needs.flatMap(n => n.parts ?? [n]).flatMap(n => [n.evidence, ...n.supplementaryEvidence ?? []])
  return {...draft, query: draft.query + '\n目标及正反例要求 ' + JSON.stringify({item, evidence}),
    receipt: {entries: [generatedEntry(receipt, outcome)]}, input: files, materialFiles: [], selectedChecksTarget: outcome.id}
}

export async function registerAuto(draft: EntryAddDraft, receipt: AutoReceipt, checks?: Buffer | Map<string, Buffer>, rounds = 0) {
  const {routingPlan: plan, outcomes} = receipt
  const sources = routeSources(draft.paper!, plan.candidates).sources
  const entryIds: string[] = [], addedEntryIds: string[] = [], reusedEntryIds: string[] = []
  const targets: TargetAdmission[] = [], installationChecks: Awaited<ReturnType<typeof checkUserEntryInstallations>> = []
  const errors: string[] = []
  const catalog = outcomes.some(o => o.outcome === 'reuse') ? await routeCatalog() : undefined
  await catalog?.assertCurrent()
  const ordered = dependencyOrder(plan.items)
  // Resolve all catalog references before registration, including optional uses.
  for (const item of [...ordered.filter(i => i.decision === 'reuse'), ...ordered.filter(i => i.decision === 'generate')]) {
    const outcome = outcomes.find(o => o.id === item.id)!
    if (!outcome.entryId) continue
    const id = outcome.entryId
    const target: TargetAdmission = {id: item.id, available: false}
    targets.push(target)
    try {
      if (outcome.outcome === 'reuse') {
        const ref = plan.candidates.find(c => c.ref === item.reuseRef)!
        checkReuse(catalog!.read(id, ref.ref, ref.matches), ref)
        const {passed, verification} = await verifyReuse(id, rounds, draft.paper?.offline)
        target.verification = verification
        assert(passed, verification.failures.at(-1))
        reusedEntryIds.push(id)
        entryIds.push(id)
        Object.assign(target, {entryId: id, entryVersion: ref.version, available: true})
        continue
      }
      // Previously approved drafts may predate required tool binding checks.
      const gap = workflowBindingGap(item)
      if (gap) {
        target.reason = gap
        continue
      }
      const missing = item.requires.filter(dep => !targets.find(t => t.id === dep)?.available)
      if (missing.length) {
        target.reason = '必需依赖尚未通过 ' + missing.join(', ')
        continue
      }
      const entry = generatedEntry(receipt, outcome), files = targetFiles(draft, outcome)
      assert(outcome.version === snapshotDigest({entry, files}), 'reviewed artifact changed')
      const relations = item.relations.flatMap(r => {
        const dep = plan.items.find(t => 'item:' + t.id === r.targetRef || t.reuseRef === r.targetRef)!
        const to = targets.find(t => t.id === dep.id && t.available)?.entryId
        if (!to && r.type === 'uses') return []
        const {sourceRef, quote} = r.evidence
        const source = sources.get(sourceRef)
        assert(source && source.includes(quote) && to, 'unresolved evidence or relation ' + r.targetRef)
        const pos = source.indexOf(quote)
        return [{type: r.type, to, condition: r.condition, evidence: {source: sourceRef,
          content: source.slice(Math.max(0, pos - 400), pos + quote.length + 400), quote}}]
      })
      const slice = Buffer.isBuffer(checks) ? checks : checks?.get(id)
      const capabilities = item.capabilities.map(({evidence, ...claim}) => claim)
      const prior = slice && (await loadUserInventoryContents()).entries.find(e => e.id === id)
      const unchanged = prior && isFormalAdmission(prior) &&
        (await readPaperAdmission(prior, defaultUserInventoryRoot()))?.checksSha256 === intakeHash(slice!)
      const result = await registerProducedEntries({entries: [{entry, capabilities, relations, materials: files}]}, undefined, 'paper', unchanged ? undefined : slice, rounds)
      if (result.status === 'registration-blocked' || !result.entryIds) throw Error(result.reason)
      assert(result.entryIds.length === 1 && result.entryIds[0] === id, 'unexpected registration identity')
      target.entryId = id
      entryIds.push(id)
      addedEntryIds.push(...result.addedEntryIds ?? [])
      reusedEntryIds.push(...result.reusedEntryIds ?? [])
      if (slice) target.checksSha256 = intakeHash(slice)
      if ('verificationError' in result) throw Error(result.verificationError)
      assert(result.installationChecks, 'missing installation results')
      installationChecks.push(...result.installationChecks)
      const observed = result.installationChecks[0]
      if (observed) target.verification = {source:'installation', actualRechecks:observed.actualRechecks, failures:observed.failures}
      const row = (await loadUserInventoryContents()).entries.find(e => e.id === id)!
      target.entryVersion = row.version
      if (!slice && isFormalAdmission(row)) {
        const policy = await readPaperAdmission(row, defaultUserInventoryRoot())
        if (typeof policy?.checksSha256 === 'string') target.checksSha256 = policy.checksSha256
      }
      target.available = result.installationChecks.some(r => r.entryId === id && r.trust === 'formal' && r.check.status === 'passed')
      if (!target.available) target.reason = result.installationChecks[0]?.check.reason || '待独立验收'
    } catch (error) {
      target.reason = installationDiagnostic(error)
      errors.push(item.id + ' ' + target.reason)
    }
  }
  if (!entryIds.length) return {status: 'registration-blocked' as const, reason: errors.join('，') || '没有可登记的目标', next: '核对依赖后重新构建。', targets}
  return {status: 'added' as const, entryIds, addedEntryIds, reusedEntryIds, installationChecks, targets, digest: snapshotDigest(targets),
    ...(errors.length ? {verificationError: errors.join('，')} : {})}
}
