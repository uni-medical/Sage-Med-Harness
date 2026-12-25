// LOCKED: false
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {intakeHash} from '../../core/shared/fs-lock.js'
import {isFormalAdmission} from '../../core/catalog/formal-inventory.js'
import {readPaperAdmission} from './paper2plugin/repair.js'
import {chargePluginReplay,previousRepair,type PluginReplay} from './paper2plugin/repair-resume.js'
import {defaultUserInventoryRoot} from '../../core/catalog/user-inventory.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {loadUserInventoryContents} from '../../core/catalog/user-inventory.js'
import {autoReceipt, generatedEntry, targetFiles, type AutoReceipt, type Outcome} from './entry-add-auto.js'
import type {EntryAddDraft} from './entry-add-draft.js'
import {registerProducedEntries, verifyReuse} from './entry-edit-cli.js'
import {missingResources, resourceHint} from '../../core/catalog/required-resources.js'
import {checkReuseIdentity, routeCatalog, routeSources} from './paper2plugin/route-sources.js'
import {dependencyOrder, resolveTarget, workflowBindingGap, type Candidate} from './paper2plugin/routing.js'
import {installationDiagnostic, type checkUserEntryInstallations} from './user-entry-install-check.js'

export interface TargetAdmission {
  pluginReplay?: PluginReplay
  requiresRevision?: true
  missingResources?: string[]
  verification?: {source:'catalog' | 'installation'; actualRechecks:number; failures:string[]; stages?:Record<string,string>; repairReportSha256?:string}
  id: string; entryId?: string; entryVersion?: string; checksSha256?: string; available: boolean; reason?: string
}

// A mismatch against reviewed inputs requires a new approval. Runtime
// availability is checked separately and never changes the approved binding.
function verifyReviewedInput<T>(target: TargetAdmission, verify: () => T): T {
  try { return verify() } catch (error) {
    target.requiresRevision = true
    throw error
  }
}

// argparse scripts have no reviewed JSON call surface.
export function pythonTargets(receipt:AutoReceipt) {
  return receipt.routingPlan.items.filter(item=>item.type==='cli' && item.binRef &&
    receipt.routingPlan.bins.some(b=>b.ref===item.binRef && b.command.python?.name) &&
    receipt.outcomes.some(o=>o.id===item.id && o.outcome==='generated'))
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
  return {...draft, receipt: {entries: [generatedEntry(receipt, outcome)]}, input: files, materialFiles: [],
    selectedChecksTarget: {item,needs}}
}

/** First registration includes optional peers available at that point.
 * On recheck, rebuild the original optional edges from the reviewed plan
 * and the installed IDs. Required edges still depend on this run. */
export function registrationClaims(plan: AutoReceipt['routingPlan'], item: AutoReceipt['routingPlan']['items'][number],
  sources: ReadonlyMap<string,string>, targets: readonly TargetAdmission[],
  registered?: {outcomes: readonly Outcome[]; uses: readonly string[]}) {
  const relations = item.relations.flatMap(r => {
    const dep = plan.items.find(t => 'item:' + t.id === r.targetRef || t.reuseRef === r.targetRef)!
    const peer = targets.find(t => t.id === dep.id)
    let to = peer && (peer.available || r.type === 'requires' && peer.missingResources?.length) ? peer.entryId : undefined
    if (registered && r.type==='uses') {
      const reviewed=registered.outcomes.find(o=>o.id===dep.id)?.entryId
      to=peer && reviewed && registered.uses.includes(reviewed) ? reviewed : undefined
      assert(!to || !peer?.entryId || peer.entryId===to,'optional peer identity changed')
    }
    if (!to && r.type === 'uses') return []
    const {sourceRef, quote} = r.evidence
    const source = sources.get(sourceRef)
    assert(source && source.includes(quote) && to, 'unresolved evidence or relation ' + r.targetRef)
    const pos = source.indexOf(quote)
    return [{type: r.type, to, condition: r.condition, evidence: {source: sourceRef,
      content: source.slice(Math.max(0, pos - 400), pos + quote.length + 400), quote}}]
  })
  if (registered) assert(registered.uses.every(id=>relations.some(r=>r.type==='uses' && r.to===id)),
    'registered optional relation is not in the reviewed plan')
  const capabilities = item.capabilities.map(({evidence, ...claim}) => claim)
  return {capabilities,relations}
}

// Pin identity before attempting the real installation. A timeout must
// still identify the reviewed version, without making the target usable.
export function identifyReuseTarget(target:TargetAdmission,current:Candidate,ref:Candidate) {
  const resources=verifyReviewedInput(target,()=>checkReuseIdentity(current,ref))
  target.entryId=ref.entryId
  target.entryVersion=ref.version
  return resources
}

// Limit execution to one reviewed target and its providers. The receipt and
// graph retain the entire plan, so untested siblings cannot become Formal.
export function admissionScope(receipt:AutoReceipt, target:string) {
  const {outcomes,routingPlan:{items}}=receipt
  assert(typeof target==='string' && target.length && items.some(t=>t.id===target) &&
    outcomes.some(o=>o.id===target && o.outcome==='generated' && o.entryId),'--target must identify one generated component')
  const selected=new Set([target])
  for (const id of selected) {
    const item=items.find(i=>i.id===id)
    assert(item,'unknown required target')
    for (const dep of item.requires) selected.add(dep)
    for (const binding of outcomes.find(o=>o.id===id)?.bindings ?? []) {
      const providers=outcomes.filter(o=>o.entryId===binding.entryId)
      assert(providers.length===1,'missing or ambiguous bound provider')
      selected.add(providers[0]!.id)
    }
  }
  return selected
}

export async function registerAuto(draft: EntryAddDraft, receipt: AutoReceipt, checks?: Buffer | Map<string, Buffer>, rounds = 0, {deferUnchecked=false,resume=false,joint,verifyProviders=false}:{
  deferUnchecked?:boolean; resume?:boolean; verifyProviders?:boolean; joint?:import('./paper2plugin/joint.js').JointProfile|undefined
}={}) {
  const {routingPlan: plan, outcomes} = receipt
  const scope=draft.admissionTarget===undefined ? undefined : admissionScope(receipt,draft.admissionTarget)
  const sources = routeSources(draft.paper!, plan.candidates).sources
  const entryIds: string[] = [], addedEntryIds: string[] = [], reusedEntryIds: string[] = []
  const targets: TargetAdmission[] = [], installationChecks: Awaited<ReturnType<typeof checkUserEntryInstallations>> = []
  const errors: string[] = []
  const catalog = outcomes.some(o => o.outcome === 'reuse') ? await routeCatalog() : undefined
  await catalog?.assertCurrent()
  const ordered = dependencyOrder(plan.items)
  const verifiedLocks:import('./python-install-feedback.js').VerifiedPythonLocks = new Map()
  const previousInventory=resume&&draft.localInventory&&'targets' in draft.localInventory?draft.localInventory:undefined
  // Resolve all catalog references before registration, including optional uses.
  for (const item of [...ordered.filter(i => i.decision === 'reuse'), ...ordered.filter(i => i.decision === 'generate')]) {
    const outcome = outcomes.find(o => o.id === item.id)!
    if (!outcome.entryId) continue
    const id = outcome.entryId
    const target: TargetAdmission = {id: item.id, available: false}
    targets.push(target)
    if (scope && !scope.has(item.id)) {
      target.reason='本次仅验收 '+draft.admissionTarget+' 及其依赖，该项尚未复验'
      continue
    }
    try {
      if (outcome.outcome === 'reuse') {
        const ref = plan.candidates.find(c => c.ref === item.reuseRef)!
        const current = catalog!.read(id, ref.ref, ref.matches)
        if (!current) {
          target.reason = '原复用入口当前不可用，恢复后按原版本重验 ' + id
          continue
        }
        const resources = identifyReuseTarget(target, current, ref)
        const waitForResources = (refs: string[]) => {
          Object.assign(target, {missingResources:refs, reason:resourceHint(refs,resources)})
        }
        const missing = missingResources(resources)
        if (missing.length) {
          waitForResources(missing)
          continue
        }
        // A reviewed build can explicitly test providers of a locally sourced
        // draft. This does not enable new source discovery or change the draft.
        const checked = await verifyReuse(id, rounds, draft.paper?.offline===true && !verifyProviders, joint?.ids.has(id) ? joint : undefined)
        target.verification = checked.verification
        if ('missingResources' in checked && checked.missingResources?.length) {
          waitForResources(checked.missingResources)
          continue
        }
        assert(checked.passed, checked.verification.failures.at(-1))
        reusedEntryIds.push(id)
        entryIds.push(id)
        target.available = true
        continue
      }
      // Previously approved drafts may predate required tool binding checks.
      // A failed case or missing script must not inherit an earlier installation.
      if (deferUnchecked && (item.type==='skill' || item.type==='dsh-plugin' ||
          draft.requirePythonChecks && pythonTargets(receipt).includes(item)) && !(checks instanceof Map && checks.has(id))) {
        target.reason='独立检查尚未通过，暂缓登记'
        continue
      }
      const gap = workflowBindingGap(item)
      if (gap) {
        target.reason = gap
        continue
      }
      const missing = item.requires.filter(dep => !targets.find(t => t.id === dep)?.available)
      const {entry, files} = verifyReviewedInput(target, () => {
        const entry = generatedEntry(receipt, outcome), files = targetFiles(draft, outcome)
        assert(outcome.version === snapshotDigest({entry, files}), 'reviewed artifact changed')
        return {entry, files}
      })
      const savedTarget=previousInventory?.targets.find(row=>row.id===item.id)
      const previous=item.type==='dsh-plugin'?savedTarget:undefined
      // A failed prerequisite can defer this target before registration.
      // Its prior repair budget still belongs to the same approved caller.
      if (previous && !previous.available && previous.verification && previous.checksSha256) {
        Object.assign(target,previous)
        delete target.missingResources
        delete target.requiresRevision
      }
      // Register the caller only when its own gate also covers every missing
      // dependency. Other callers must wait until the provider passes.
      const waiting = missingResources(entry.requiredResources ?? [])
      const prerequisites = missing.map(dep => targets.find(t => t.id === dep)?.missingResources)
      if (prerequisites.some(refs => !refs?.length)) {
        const causes=missing.map(dep=>{
          const provider=targets.find(t=>t.id===dep)
          return dep+(provider?.reason?'（'+provider.reason.slice(0,240)+'）':'')
        })
        target.reason = '必需依赖尚未通过 ' + causes.join(', ').slice(0,800)
        continue
      }
      const discovered = prerequisites.flatMap(refs => refs ?? []).filter(ref => !waiting.includes(ref))
      if (discovered.length) {
        // A late installer finding is an observation, not a change to the approved artifact.
        target.missingResources = [...new Set([...waiting,...discovered])]
        target.reason = resourceHint(target.missingResources,entry.requiredResources)
        continue
      }
      const slice = Buffer.isBuffer(checks) ? checks : checks?.get(id)
      const rechecking=draft.buildHistory?.some(build=>build.entryIds.includes(id)) && item.relations.some(r=>r.type==='uses')
      const prior = slice || rechecking || savedTarget?.available ? (await loadUserInventoryContents()).entries.find(e => e.id === id) : undefined
      const registered = rechecking && prior ? {outcomes,uses:prior.relations.filter(r=>r.type==='uses').map(r=>r.to)} : undefined
      const {capabilities,relations} = registrationClaims(plan,item,sources,targets,registered)
      const policyDigest=slice?intakeHash(slice):savedTarget?.available?savedTarget.checksSha256:undefined
      const unchanged = policyDigest && prior && isFormalAdmission(prior) &&
        (await readPaperAdmission(prior, defaultUserInventoryRoot()))?.checksSha256 === policyDigest
      // On the same approved build, the normal installation cache can
      // retain a verified, unchanged target. Resource-dependent entries
      // still take the installer's live verification path.
      const dependencies=new Set(item.requires)
      for(const relation of item.relations){
        const provider=plan.items.find(peer=>'item:'+peer.id===relation.targetRef||peer.reuseRef===relation.targetRef)
        if(provider)dependencies.add(provider.id)
      }
      const retainedPass=Boolean(resume&&!verifyProviders&&unchanged&&savedTarget?.available&&
        savedTarget.entryId===id&&savedTarget.entryVersion===prior?.version&&savedTarget.checksSha256===policyDigest&&
        [...dependencies].every(dependency=>{
          const before=previousInventory?.targets.find(peer=>peer.id===dependency)
          const after=targets.find(peer=>peer.id===dependency)
          if(!before?.available||!after?.available||before.entryId!==after.entryId||before.entryVersion!==after.entryVersion)return false
          const oldCheck=previousInventory&&'installationChecks' in previousInventory
            ?previousInventory.installationChecks?.find(check=>check.entryId===before.entryId)?.check:undefined
          const currentCheck=installationChecks.find(check=>check.entryId===after.entryId)?.check
          return oldCheck?.reportSha256!==undefined&&oldCheck.reportSha256===currentCheck?.reportSha256
        }))
      let replay:PluginReplay|undefined
      if(slice && previous && !previous.available && previous.entryId && previous.checksSha256 &&
          previous.verification && (!previous.missingResources?.length || previous.pluginReplay ||
            previous.verification.repairReportSha256 || previous.verification.actualRechecks>0)) {
        assert(prior && prior.id===id,'missing previously checked Plugin')
        replay=await previousRepair(join(defaultUserInventoryRoot(),'repairs',id.split('/').at(-1)!),
          {initialEntryId:id,initialEntryVersion:prior.version,checksSha256:intakeHash(slice)},previous)
        if(replay.carry.used>=replay.carry.limit) {
          target.reason='原判据的重验次数已用完，请核对上次安装报告。'
          continue
        }
      }
      const result = await registerProducedEntries({entries: [{entry, capabilities, relations, materials: files}]}, undefined, 'paper', unchanged ? undefined : slice, rounds,{offline:draft.paper?.offline===true,force:resume&&!retainedPass,verifiedLocks})
      if (result.status === 'registration-blocked' || !result.entryIds) throw Error(result.reason)
      assert(result.entryIds.length === 1 && result.entryIds[0] === id, 'unexpected registration identity')
      target.entryId = id
      entryIds.push(id)
      addedEntryIds.push(...result.addedEntryIds ?? [])
      reusedEntryIds.push(...result.reusedEntryIds ?? [])
      if (slice) target.checksSha256 = item.type==='cli' ?
        snapshotDigest((await import('../metaharness/manifest.js')).parseUnambiguousJson(slice.toString('utf8'))) : intakeHash(slice)
      if ('verificationError' in result) throw Error(result.verificationError)
      assert(result.installationChecks, 'missing installation results')
      installationChecks.push(...result.installationChecks)
      const observed = result.installationChecks[0]
      if (observed?.missingResources?.length) target.missingResources = observed.missingResources
      if (observed) {
        if (replay && previous) {
          // A resource precondition has no runtime result. A completed
          // reinstallation consumes one recheck, even without a repair.
          if (!observed.missingResources?.length) replay=chargePluginReplay(replay)
          target.pluginReplay=replay
          target.verification={source:'installation',actualRechecks:replay.carry.used,
            ...(replay.carry.reportSha256?{repairReportSha256:replay.carry.reportSha256}:{}),
            failures:[...previous.verification!.failures,...observed.failures]}
          if (!observed.missingResources?.length)delete target.missingResources
        } else target.verification = {source:'installation', actualRechecks:observed.actualRechecks, failures:observed.failures}
      }
      const row = (await loadUserInventoryContents()).entries.find(e => e.id === id)!
      target.entryVersion = row.version
      if (!slice && isFormalAdmission(row)) {
        const policy = await readPaperAdmission(row, defaultUserInventoryRoot())
        if (typeof policy?.checksSha256 === 'string') target.checksSha256 = policy.checksSha256
      }
      target.available = result.installationChecks.some(r => r.entryId === id && r.trust === 'formal' && r.check.status === 'passed')
      if(target.available){delete target.reason;delete target.pluginReplay}
      if (!target.available) target.reason = [observed?.check.reason,observed?.guidance].filter(Boolean).join(' ') || '待独立验收'
    } catch (error) {
      target.reason = installationDiagnostic(error)
      errors.push(item.id + ' ' + target.reason)
    }
  }
  if (!entryIds.length) return {status: 'registration-blocked' as const, reason: errors.join('，') || targets.find(t => t.reason)?.reason || '没有可登记的目标', next: '核对依赖后重新构建。', targets}
  return {status: 'added' as const, entryIds, addedEntryIds, reusedEntryIds, installationChecks, targets, digest: snapshotDigest(targets),
    ...(errors.length ? {verificationError: errors.join('，')} : {})}
}
