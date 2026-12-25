// LOCKED: false
// This is a projection of the existing admission. It never runs a plugin or grants trust.
import assert from 'node:assert/strict'
import {dirname,join,resolve} from 'node:path'
import {readIntakeFile,intakeChild,assertIntakePath} from '../../../dist/core/shared/fs-lock.js'
import {parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {loadUserInventoryContents} from '../../../dist/core/catalog/user-inventory.js'
import {isFormalAdmission} from '../../../dist/core/catalog/formal-inventory.js'
import {generatedPluginArtifact,generatedPluginSource} from '../../../dist/commands/create/generated-plugin-install.js'
import {isPublicHttpsUrl} from '../../../dist/commands/create/paper2plugin/literature.js'
import {userPluginDirectory} from '../../../dist/commands/create/user-plugin-files.js'
import {read,hash,digest,validHash,validTarget} from './paper-batch-io.mjs'
import {writePaperControls} from './paper-resources.mjs'

const json = value=>JSON.stringify(value,null,2)+'\n'
const localPath=/(?:\/(?:mnt\/disks|home|Users)\/|[A-Z]:\\Users\\)/i
const roles = ['orchestration','contextMemory','permissions','evaluationFeedback']
const byId = entries=>{
  const result=new Map(entries.map(e=>[e.entryId,e]))
  assert(result.size===entries.length,'duplicate mechanism identity')
  return result
}
const counts = entries=>({
  papers:new Set(entries.map(e=>e.source.number)).size, entries:entries.length, by_type:{'dsh-plugin':entries.length},
  by_role:Object.fromEntries(roles.map(role=>[role,entries.filter(e=>e.details.harness.role===role).length])),
})
// A public literature identifier can be a path or a search parameter.
// Only retain a provider's complete canonical identity. Never forward
// arbitrary download queries, credentials or fragments to the catalog.
export function literatureUrl(value) {
  const invalid='unexpected source URL'
  assert(typeof value==='string' && value.length<=4000 && !/[\s\\#]/.test(value),invalid)
  const url=new URL(value)
  if(url.protocol==='http:' && url.host==='arxiv.org' && /^\/abs\/\d{4}\.\d{4,5}(?:v\d+)?$/.test(url.pathname))
    url.protocol='https:'
  assert(isPublicHttpsUrl(url.href),invalid)
  if(url.hostname==='openreview.net' && ['/forum','/pdf'].includes(url.pathname)){
    assert(/^\?id=[a-zA-Z0-9_-]{1,128}$/.test(url.search),invalid)
  }else assert(!url.href.includes('?'),invalid)
  return url.href
}

// A repaired download index can supply missing bibliographic metadata.
// A changed file, a title match or a new URL on an existing row is never
// sufficient to retarget the source of a reviewed mechanism.
export function bindLiteratureLinks(items,selection,references) {
  const links=[]
  const resolved=items.map(item=>{
    if(!selection.has(item.number))return item
    if(item.paperUrl!==null && item.paperUrl!==undefined){
      literatureUrl(item.paperUrl)
      return item
    }
    const {medId:id,number,sha256}=item
    assert(Number.isSafeInteger(number) && number>0 && id==='MED-AG-'+String(number).padStart(4,'0') &&
      item.kind==='downloaded_pdf' && validHash(sha256),'unbound literature reference')
    const matches=references.filter(entry=>entry.id===id)
    assert(matches.length===1 && matches[0].sha256===sha256,'missing, ambiguous or changed literature source')
    const paper_url=literatureUrl(matches[0].paper_url)
    links.push({id,sha256,paper_url})
    return {...item,paperUrl:paper_url}
  })
  return {items:resolved,links}
}

function literature(row,item) {
  assert(item && item.number===row.paperNumber && Number.isSafeInteger(item.number) && item.number>0 &&
    validHash(item.sha256) && validHash(row.sourceSha256) && item.artifact?.sha256===row.sourceSha256 &&
    typeof item.name==='string' && item.name.trim() && ['auto','mechanisms'].includes(item.route),'unbound paper mechanism source')
  const url=literatureUrl(item.paperUrl)
  return {kind:'literature',number:item.number,label:item.medId,title:item.name,url,
    ...(item.kind==='downloaded_pdf'?{pdf_sha256:item.sha256}:{material_sha256:item.sha256}),
    material_kind:item.kind,source_sha256:row.sourceSha256,route:item.route}
}

async function verified(path,sha) {
  const bytes=await readIntakeFile(path,false,16*1024*1024)
  assert(validHash(sha) && hash(bytes)===sha,'mechanism file differs from reviewed content')
  return bytes
}

// Full text and local machine paths stay in the private store. Hashes for the
// portable observation and the original evidence are deliberately separate.
async function project(files,root,record,row,source,role,qa) {
  assert(isFormalAdmission(record) && record.id===row.entryId && record.version===row.version &&
    record.entry.type==='dsh-plugin' && record.entry.harness?.role===role,'mechanism does not match Formal inventory')
  const {entry,installationCheck:check}=record, config=row.installation
  assert(check.source===config.source && check.reportSha256===config.reportSha256 &&
    qa?.eligible===true && qa.status==='installed' && qa.evidenceSha256===config.receiptSha256 &&
    qa.observedAt===check.checkedAt,'mechanism missing matching installation QA')
  const suffix=record.id.split('/').at(-1), base='plugins/'+suffix+'/'+record.version
  const plug=userPluginDirectory(record,root)
  assert(plug===intakeChild(root,base))
  const fixed=generatedPluginArtifact(record)
  const archive='artifacts/'+suffix+'/'+record.version+'.json'
  const artifact=await readIntakeFile(intakeChild(root,archive),false,32*1024*1024)
  assert.deepEqual(parseUnambiguousJson(artifact.toString()),fixed,'pinned plugin artifact changed')
  assert.equal(generatedPluginSource(fixed),config.source)
  const manifest=await read(join(plug,'manifest.json'))
  assert(manifest.entryId===row.entryId && manifest.entryVersion===row.version && manifest.description===entry.description)
  assert.deepEqual(manifest.harness,entry.harness)
  assert.deepEqual(manifest.files,fixed.files.map(f=>({path:f.path,sha256:hash(f.content)})))
  for(const file of manifest.files) {
    const bytes=await verified(join(plug,file.path),file.sha256)
    if(file.path==='paper.json'){
      const paper=parseUnambiguousJson(bytes.toString())
      assert(paper.materials.some(m=>m.sha256===row.sourceSha256),'wrong frozen paper for plugin')
    } else if((file.path==='index.mjs' || file.path==='tests.mjs') && !localPath.test(bytes.toString())) {
      files.set(base+'/'+file.path,bytes)
    }
  }
  files.set(base+'/manifest.json',json({...manifest,inventory:'../../../inventory.json',
    files:manifest.files.filter(f=>files.has(base+'/'+f.path)),
    private_files:manifest.files.filter(f=>!files.has(base+'/'+f.path))}))
  const raw=await verified(intakeChild(root,check.report),check.reportSha256)
  const report=parseUnambiguousJson(raw.toString())
  const {outcome,independentCheck:ind,independentPolicy:policy}=report
  const replay=ind.integration.observation.sessionReplay
  assert(report.admissionVersion===2 && report.status==='passed' && report.source===config.source &&
    report.receiptSha256===config.receiptSha256 && report.preconditionOnly===false &&
    report.receiptFile==='receipt.json' && outcome.status==='installed' && ind.passed===true &&
    ind.integration.passed===true && replay.validated===true && policy.sha256===config.checksSha256,
    'missing installation, independent behavior, or native session validation')
  assert.deepEqual(policy,ind.policy)
  assert(/^independent\/[a-f0-9-]{36}\.mjs$/.test(policy.file))
  const independent='checks/'+suffix+'/'+policy.file
  files.set(independent,await verified(intakeChild(root,independent),policy.sha256))
  const receiptFile=dirname(check.report)+'/receipt.json'
  const receipt=parseUnambiguousJson((await verified(intakeChild(root,receiptFile),report.receiptSha256)).toString())
  assert.deepEqual(receipt.plan,outcome.plan)
  const {type,requestedSource,resolvedSource,installability,requiresAllowUnreviewed}=receipt.plan
  const plan={type,requestedSource,resolvedSource,installability,requiresAllowUnreviewed}
  const publicReceipt=json({kind:'paper-installation-receipt-summary',installationId:receipt.installationId,
    installedAt:receipt.installedAt,plan,originalSha256:report.receiptSha256})
  files.set(receiptFile,publicReceipt)
  const publicReport=json({kind:'paper-admission-summary',entryId:record.id,entryVersion:record.version,
    admissionVersion:2,status:report.status,checkedAt:report.checkedAt,platform:report.platform,
    source:config.source,originalSha256:check.reportSha256,receiptFile:'receipt.json',receiptSha256:hash(publicReceipt),
    stages:Object.fromEntries(['installation','activation','startup','business'].map(s=>[s,outcome.stages[s].status])),
    independentPolicy:policy,independentCheck:{passed:ind.passed,integration:{passed:ind.integration.passed,
      sessionReplay:{validated:replay.validated,sessions:replay.sessions,events:replay.events}}}})
  files.set(check.report,publicReport)
  return {id:record.id,stable_id:record.stableId,entry_version:record.version,type:entry.type,
    name:entry.name,description:entry.description,trust:entry.trust,source,target_id:row.targetId,
    locator:{manifest:base+'/manifest.json',
      ...(files.has(base+'/index.mjs')?{definition_file:base+'/index.mjs'}:{private_definition:true}),
      ...(files.has(base+'/tests.mjs')?{}:{private_tests:true})},details:{harness:entry.harness},
    installation:{kind:entry.type,source:config.source,private_artifact:{path:archive,sha256:hash(artifact)},
      artifact_digest:fixed.digest,installability,requires_allow_unreviewed:requiresAllowUnreviewed,
      qa_identity:row.distribution.qaIdentity},
    evidence:{admission_version:2,status:'passed',checked_at:check.checkedAt,report:check.report,
      report_sha256:hash(publicReport),original_report_sha256:check.reportSha256,original_receipt_sha256:report.receiptSha256,
      independent_policy:independent,independent_policy_sha256:policy.sha256,native_session_replay:replay.validated}}
}

// The caller supplies reviewed locations. A relative path in a graph or a
// report never decides which inventory is trusted.
export async function paperControlFiles({ledger,policy,candidates,items,locations}) {
  const files=new Map(), entries=[], pending=[], inventories=new Map()
  assert(ledger.source==='paper' && ledger.scope==='local-verification' && policy.schemaVersion===1)
  const selection=ledger.entries.filter(r=>r.type==='dsh-plugin')
  const selected=byId(selection),observed=byId(candidates.entries.filter(r=>r.type==='dsh-plugin'))
  assert(selected.size===locations.size && selection.length===ledger.byType['dsh-plugin'].total)
  const sources=new Map(items.map(item=>[item.number,item]))
  assert(sources.size===items.length,'duplicate paper source')
  for(const row of selection.sort((a,b)=>a.paperNumber-b.paperNumber || (a.targetId<b.targetId?-1:1))) {
    const {entryId:id,version:entry_version,targetId:target_id}=row
    assert(/^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(id) && validHash(entry_version) && validTarget(target_id))
    const {role,root}=locations.get(id)
    assert(roles.includes(role),'unexpected mechanism role')
    const source=literature(row,sources.get(row.paperNumber))
    if(row.status==='candidate') {
      const obs=observed.get(id)
      assert(!row.installation && obs?.targetId===target_id && obs.version===entry_version &&
        obs.reviewDigest===row.reviewDigest && obs.paperNumber===source.number &&
        (!obs.qaIdentity || policy.records[obs.qaIdentity]?.eligible===false),'unbound mechanism gap')
      observed.delete(id)
      pending.push({id,entry_version,target_id,type:row.type,trust:row.status,source,details:{harness:{role}},
        reason_code:obs.reasonCode,next_action:obs.nextAction,missing_resource_refs:obs.missingResourceRefs??[],
        pending_dependencies:obs.pendingDependencies??[],review_digest:row.reviewDigest,
        ...(obs.basisReportSha256?{original_report_sha256:obs.basisReportSha256}:{})})
      continue
    }
    assert(row.status==='formal' && row.installation && resolve(root)===root)
    if(!inventories.has(root)) {
      const formalRoot=join(root,'formal')
      await assertIntakePath(root)
      const store=await loadUserInventoryContents(join(root,'inventory'),{formalRoot})
      const install=await read(join(formalRoot,'install.json'))
      assert(install.kind==='dsh-med-formal-install')
      inventories.set(root,{index:new Map(store.entries.map(s=>[s.id,s])),installed:byId(install.entries),formalRoot})
    }
    const {index,installed,formalRoot}=inventories.get(root)
    const record=index.get(id)
    assert(record && installed.get(id)?.evidence===record.installationCheck?.report &&
      installed.get(id).entryVersion===entry_version && installed.get(id).source===row.installation.source,
      'unbound mechanism installation')
    entries.push(await project(files,formalRoot,record,row,source,role,policy.records[row.distribution.qaIdentity]))
  }
  assert(observed.size===0 && entries.length===ledger.byType['dsh-plugin'].formal && pending.length===ledger.byType['dsh-plugin'].candidate)
  const snapshot={kind:'paper-plugin-metadata-export',scope:ledger.scope,counting_unit:'generated-entry',
    selected_plugins_sha256:digest(selection),projection:'portable-admission-summary'}
  files.set('inventory.json',json({_locked:false,schema_version:'dsh-med-paper-plugin-inventory-v1',
    snapshot,counts:counts(entries),entries}))
  files.set('candidates.json',json({_locked:false,schema_version:'dsh-med-paper-plugin-candidates-v1',
    snapshot,counts:counts(pending),entries:pending}))
  for(const [name,bytes] of files) {
    assert(!localPath.test(bytes.toString()) && !/\b(?:sk-|ghp_|github_pat_)[\w-]{20,}/i.test(bytes.toString()),
      'non-portable mechanism output: '+name)
  }
  return files
}
export async function exportPaperControls({resources,out,items,locations}) {
  const [ledger,policy,candidates]=await Promise.all(['paper-components.json','policies/entry-qa-policy.json',
    'observations/candidates.json'].map(name=>read(join(resources,name))))
  const files=await paperControlFiles({ledger,policy,candidates,items,locations})
  await writePaperControls(out,files)
  return {formal:parseUnambiguousJson(files.get('inventory.json')).counts,
    candidate:parseUnambiguousJson(files.get('candidates.json')).counts}
}
