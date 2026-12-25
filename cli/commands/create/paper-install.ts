// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {pythonPinChanges} from './python-wheels.js'
import type {paperGraph} from './paper-graph.js'
import {completedReuse} from './paper2plugin/admission-loop.js'
import {assertPaperGraph,assertPaperInstall} from '../../core/graph/paper-graph-schema.js'
import {assertIntakePath,intakeHash,readIntakeFile,saveImmutableIntake} from '../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {assertSecretFreeInstallSource} from '../../core/installer/engine/install-execution.js'
import {object,parseUnambiguousJson} from '../metaharness/manifest.js'

type Graph=Awaited<ReturnType<typeof paperGraph>>
type Node=Graph['nodes'][number]
const hash=(value:unknown):value is string=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)

// A paper can have fewer deliverable components than passed single-entry
// checks. This manifest follows the final graph, including joint admission.
export function paperInstallRecord(graph:Graph,node:Node,bytes:Buffer,approvedLock?:string) {
  assert(node.origin==='generated' && node.runStatus==='formal' && node.installationStatus==='formal' &&
    !node.missingResources.length && !node.pythonProject?.missing.length && hash(node.version) &&
    node.reportSha256===intakeHash(bytes),'missing or changed Formal installation evidence')
  const report=object(parseUnambiguousJson(bytes.toString()))
  assert(report.kind==='dsh-med-user-entry-install-check' && report.status==='passed' &&
    report.entryId===node.entryId && report.entryVersion===node.version && report.preconditionOnly===false &&
    hash(report.receiptSha256),'wrong Formal installation report')
  const outcome=object(report.outcome),plan=object(outcome.plan),details=object(plan.details)
  assert(outcome.status==='installed' && plan.type===node.componentType &&
    typeof report.source==='string' && report.source===plan.requestedSource &&
    /^(?:user-(?:skill|plugin|cli|mcp):[a-f0-9]{24}@[a-f0-9]{64}|github:[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?(?:\?bin=[\w.-]+)?#[a-f0-9]{40})$/.test(report.source),
    'invalid pinned paper component source')
  if (report.source.startsWith('user-')) {
    const type=node.componentType==='dsh-plugin'?'plugin':node.componentType
    assert(report.source.startsWith('user-'+type+':'+node.entryId.split('/').at(-1)+'@'),'unexpected paper component identity')
  } else assert(node.componentType==='cli' && report.source.split('#')[1]===plan.revision,'unexpected source revision')
  const stages=object(outcome.stages)
  const install=object(stages.installation).status,probe=object(stages.startup).status
  assert(typeof install==='string' && typeof probe==='string' && completedReuse({stage1_install:install,stage2_probe:probe}),
    'incomplete installation checks')
  const policy=report.independentPolicy && object(report.independentPolicy)
  if (policy) assert(object(report.independentCheck).passed===true && object(policy).entryVersion===node.version,
    'missing independent check')
  if (report.pythonPolicySha256 || report.pythonCheck || node.pythonCheck) {
    const check=object(report.pythonCheck)
    assert(!policy && node.pythonProject && node.pythonCheck && check.passed===true &&
      hash(report.pythonPolicySha256) && check.sha256===report.pythonPolicySha256 &&
      snapshotDigest(check)===snapshotDigest(node.pythonCheck),'missing or changed Python case results')
  }
  const checks=policy?object(policy).sha256:report.pythonPolicySha256
  assert(checks===undefined || hash(checks),'invalid checks digest')
  const lock=details.pythonWheelLockSha256 ?? approvedLock
  assert(!approvedLock || lock===approvedLock,'different wheel lock in report')
  const packages:Record<string,string>={}
  if (details.dependencyIntegrities && node.pythonProject) {
    assert(hash(lock),'missing Python wheel lock')
    for (const [name,digest] of Object.entries(object(details.dependencyIntegrities))) {
      assert(/^[a-zA-Z0-9][\w.+-]{1,215}\.whl$/.test(name) && hash(digest),'invalid wheel integrity')
      packages[name]=digest
    }
  }
  assert(lock===undefined || hash(lock) && Object.keys(packages).length>0,'empty wheel lock')
  const required=graph.relations.filter(r=>r.type==='requires' && r.from===node.entryId)
    .map(r=>{
      const dep=graph.nodes.find(n=>n.entryId===r.to)
      assert(dep?.runStatus==='formal','required entry did not pass this build')
      return {entryId:r.to,version:dep.version}
    })
  const changed=pythonPinChanges(node.pythonProject?.dependencies ?? [],Object.keys(packages))
  const runtime=details.pythonRuntime
  assert(runtime===undefined || typeof runtime==='string' && /^[\w.+-]{1,100}$/.test(runtime),'invalid Python runtime')
  const name=details.bin ?? details.skill ?? details.packageName
  assert(name===undefined || typeof name==='string' && /^@?[\w.-]+(?:\/[\w.-]+)?$/.test(name),'invalid component name')
  const granted=report.pythonGrantedRefs ?? []
  assert(Array.isArray(granted) && granted.every(ref=>typeof ref==='string' && /^[A-Z][A-Z0-9_]{1,127}$/.test(ref)))
  if (granted.length || details.providerKind==='generated-python') {
    assert(details.providerKind==='generated-python' && node.componentType==='cli')
    assert.deepEqual(granted,details.requiredEnvRefs ?? [],'unbound Python configuration')
  }
  const config={source:report.source,...(name?{name}:{}),
    ...(typeof plan.revision==='string' && /^[a-f0-9]{40}$/.test(plan.revision)?{revision:plan.revision}:{}),
    requiredEnvRefs:[...new Set([...node.requiredResources.filter(r=>r.required).map(r=>r.configRef),...granted])].sort(),
    ...(granted.length?{pythonGrantedRefs:granted}:{}),
    ...(report.pythonCacheFiles!==undefined?{pythonCacheFiles:report.pythonCacheFiles}:{}),
    requires:required,bindings:node.interface.bindings,
    ...(changed.length?{pythonPinChanges:changed}:{}),
    ...(runtime?{pythonRuntime:runtime}:{}),...(lock?{wheelLockSha256:lock}:{}),
    ...(checks?{checksSha256:checks}:{}),receiptSha256:report.receiptSha256,reportSha256:node.reportSha256}
  assertSecretFreeInstallSource(JSON.stringify(config))
  return {entryId:node.entryId,version:node.version,type:node.componentType,targetId:node.targetId,config,packages}
}

// Resolve by digest under the supplied inventory. Never follow absolute
// receipt, provider or interpreter paths written inside the report.
export async function paperReport(root:string,node:Node) {
  const key=node.entryId.split('/').at(-1)!
  assert(/^[a-f0-9]{24}$/.test(key) && hash(node.reportSha256),'invalid paper entry identity')
  const parent=join(root,'checks',key)
  await assertIntakePath(parent)
  for (const dir of await readdir(parent,{withFileTypes:true})) {
    if (!dir.isDirectory() || !/^[a-f0-9-]{36}$/.test(dir.name)) continue
    const raw=await readIntakeFile(join(parent,dir.name,'result.json'),true,16*1024*1024)
    if (!raw || intakeHash(raw)!==node.reportSha256) continue
    const report=object(parseUnambiguousJson(raw.toString()))
    assert(report.entryId===node.entryId && report.entryVersion===node.version,'wrong paper report version')
    // A failed or precondition-only check may have no receipt. It cannot support installation.
    if (node.installationStatus==='candidate' && ['failed','configure'].includes(String(report.status))) return raw
    const id=object(report.outcome).installationId
    assert(typeof id==='string' && /^(?:skill|cli|mcp|dsh-plugin)-[a-f0-9]{24}$/.test(id),'invalid installation ID')
    const path=report.receiptFile==='receipt.json'
      ? join(parent,dir.name,'receipt.json')
      : join(parent,dir.name,'home','dsh-med','receipts',id+'.json')
    const receipt=(await readIntakeFile(path,false,16*1024*1024))!
    assert(intakeHash(receipt)===report.receiptSha256,'paper installation receipt changed')
    return raw
  }
  throw Error('missing installation report for '+node.entryId)
}

export async function paperInstallSnapshot(graph:Graph,inventory:string) {
  assertPaperGraph(graph)
  assert(/^a-[0-9a-f]{20}$/.test(graph.draftId),'invalid installation draft ID')
  const entries=[],wheelLocks:Record<string,Record<string,string>>={}
  for (const node of graph.nodes) {
    if (node.origin!=='generated' || node.runStatus!=='formal') continue
    const {packages,...entry}=paperInstallRecord(graph,node,await paperReport(inventory,node))
    if (entry.config.wheelLockSha256) {
      const key=entry.config.wheelLockSha256
      if (wheelLocks[key]) assert.deepEqual(wheelLocks[key],packages,'different packages for the same lock')
      wheelLocks[key]=packages
    }
    entries.push(entry)
  }
  const body={schemaVersion:1,kind:'dsh-med-paper-install',draftId:graph.draftId,
    reviewDigest:graph.reviewDigest,graphDigest:graph.digest,entries,wheelLocks}
  const result={...body,digest:snapshotDigest(body)}
  assertPaperInstall(result)
  return result
}

export async function savePaperInstall(graph:Graph,inventory:string,formal:string) {
  const result=await paperInstallSnapshot(graph,inventory)
  const directory=join(formal,'paper',graph.draftId)
  await assertIntakePath(directory)
  await mkdir(directory,{recursive:true,mode:0o700})
  await assertIntakePath(directory)
  const file=join(directory,graph.digest+'.json')
  await assertIntakePath(file)
  await saveImmutableIntake(file,Buffer.from(JSON.stringify(result,null,2)+'\n'))
  return {file,digest:result.digest,entries:result.entries.length}
}
