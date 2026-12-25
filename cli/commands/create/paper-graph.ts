// LOCKED: false
import assert from 'node:assert/strict'
import type {CapabilityRegistry} from '../../core/graph/capability-registry.js'
import {assertPaperGraph} from '../../core/graph/paper-graph-schema.js'
import {pythonArtifact, pythonSourceManifest} from './generated-python-install.js'
import {pythonInterfaceStore} from '../../core/graph/python-interfaces.js'
import {loadCliCapabilityRegistry} from '../../core/catalog/cli-inventory.js'
import {loadUserInventoryContents, type UserEntry} from '../../core/catalog/user-inventory.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {jointCheckView, jointPassed, type JointCheck} from './paper2plugin/joint.js'
import type {entryAddDraftView} from './entry-add-draft.js'

type View=ReturnType<typeof entryAddDraftView>

// Report evidence depth without changing the component lifecycle or the
// graph digest. Omit unregistered, reused and non-Python entries.
export function pythonVerification(nodes:readonly {origin:string;runStatus:string;pythonProject?:unknown;pythonCheck?:{passed:boolean}}[]) {
  const totals={formalStartupOnly:0,formalWithCases:0,failedCases:0}
  for (const n of nodes) {
    if (n.origin!=='generated' || !n.pythonProject) continue
    if (n.pythonCheck?.passed===false) totals.failedCases++
    else if (n.runStatus==='formal') {
      if (n.pythonCheck) totals.formalWithCases++
      else totals.formalStartupOnly++
    }
  }
  return totals
}

// This is a review artifact. A successful installation alone says nothing
// about availability of a particular composition or publication approval.
export async function paperGraph(view:Pick<View,'components'|'draft'|'review'|'ready'|'routingPlan'|'outcomes'>,
  joint:JointCheck, registry:CapabilityRegistry, inventory:UserEntry[]) {
  const ids=new Set(view.components.map(c=>c.entryId))
  const generated=new Set(view.components.filter(c=>c.origin==='generated').map(c=>c.entryId))
  const rows=inventory.filter(r=>generated.has(r.id))
  const byId=new Map(rows.map(r=>[r.id,r]))
  const implementations=registry.implementations.filter(i=>generated.has(i.id) && byId.has(i.id))
  const byEntry=new Map(implementations.map(i=>[i.id,i]))
  for (const row of rows) assert(byEntry.get(row.id)?.userEntry?.version===row.version,'user inventory changed during graph preparation')
  const interfaces=await pythonInterfaceStore(registry,rows)
  const nodes=view.components.map(c=>{
    const row=byId.get(c.entryId)
    const item=view.routingPlan?.items.find(t=>t.id===c.id)
    const outcome=view.outcomes?.find(o=>o.id===c.id)
    const verified=row?.installationCheck
    const pythonProject=row?.entry.type==='cli' && row.stableId.startsWith('paper-python:')
      ? pythonSourceManifest(pythonArtifact(row).spec) : undefined
    const contract=interfaces.interfaces.find(t=>t.entryId===c.entryId)
    const references=item?.capabilities.map(claim=>claim.evidence) ?? []
    return {targetId:c.id,entryId:c.entryId,origin:c.origin,componentType:c.type,
      ...(pythonProject ? {pythonProject} : {}),
      ...(c.missingPythonModules?.length ? {missingPythonModules:c.missingPythonModules} : {}),
      ...(c.missingPythonDistribution ? {missingPythonDistribution:c.missingPythonDistribution} : {}),
      ...(c.pythonStartupCondition ? {pythonStartupCondition:c.pythonStartupCondition} : {}),
      ...(c.pythonStartupFile ? {pythonStartupFile:c.pythonStartupFile} : {}),
      ...(c.pythonSourceReview ? {pythonSourceReview:true} : {}),
      ...(c.pythonStartupAnyOf ? {pythonStartupAnyOf:true} : {}),
      ...(c.pythonStartupConfigRefs?.length ? {pythonStartupConfigRefs:c.pythonStartupConfigRefs} : {}),
      ...(c.pythonCheck ? {pythonCheck:c.pythonCheck} : {}),
      runStatus:c.status,installationStatus:row?.entry.trust ?? null,
      version:row?.version ?? outcome?.version ?? null,reportSha256:verified?.reportSha256 ?? null,
      functionIds:item?.functionIds ?? [],capabilityEvidence:references,
      requiredResources:c.requiredResources ?? [],missingResources:c.missingResources ?? [],
      interface:{coverage:contract?.inputCoverage ?? (item?.skill?'partial':'missing'),contractDigest:contract?.contractDigest ?? null,
        command:outcome?.bin ?? row?.entry.selection ?? null,tool:outcome?.tool ?? null,bindings:outcome?.bindings ?? [],
        ...(item?.skill ? {workflow:{input:item.skill.input,output:item.skill.output,success:item.skill.success}} : {})},
      ...(c.reason ? {reason:c.reason} : {})}
  })
  const capabilities=registry.capabilities.filter(c=>byEntry.has(c.implementationId))
  const relations=registry.relations.filter(r=>byEntry.has(r.from))
  const unresolved=registry.unresolved.filter(u=>generated.has(u.from))
  const references=registry.implementations.filter(i=>!byEntry.has(i.id) &&
    (ids.has(i.id) || relations.some(r=>r.to===i.id))).map(({id,source,componentId})=>({id,source,componentId}))
  const gaps:string[]=[]
  if (!view.ready || !jointPassed(joint)) gaps.push('incomplete-delivery')
  for (const node of nodes) {
    if (node.origin==='generated' && (!node.reportSha256 || node.installationStatus!=='formal')) gaps.push('admission:'+node.entryId)
    if (node.origin==='reuse' && !references.some(r=>r.id===node.entryId)) gaps.push('unresolved-reference:'+node.entryId)
    if (node.pythonProject?.missing.length) gaps.push('missing-python-source:'+node.entryId)
    if (node.runStatus!=='formal') gaps.push('unavailable-in-run:'+node.entryId)
  }
  if (unresolved.length) gaps.push('unresolved-relations')
  const body={schemaVersion:1 as const,artifact:'dsh-med-paper-graph' as const,draftId:view.draft.draftId,
    reviewDigest:view.review.digest,implementations,capabilities,relations,unresolved,references,interfaces,nodes,
    jointCheck:jointCheckView(joint),reviewGaps:gaps,readyForReview:nodes.length>0 && !gaps.length}
  return {...body,digest:snapshotDigest(body)}
}

export async function preparePaperGraph(view:View,joint:JointCheck) {
  const inventory=await loadUserInventoryContents(view.inventoryRoot)
  const registry=await loadCliCapabilityRegistry(undefined,view.inventoryRoot)
  const graph=await paperGraph(view,joint,registry,inventory.entries)
  assertPaperGraph(graph)
  return graph
}
