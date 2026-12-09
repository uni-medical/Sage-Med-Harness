/** Independently reconstructed assessment bindings, scoped to the published source. */
import fs from 'node:fs'
import {createHash} from 'node:crypto'
import {dataFilePath} from './data-file.js'
const hash=value=>createHash('sha256').update(value).digest('hex')
const sha=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
const revision=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value)
const repository=value=>typeof value==='string'&&/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value
export const evaluationHash=evaluation=>hash(JSON.stringify(canonical(evaluation)))

function parseBinding(record,component){
 const d=component.detail,e=d.evaluation
 if(!record||record.entryId!==component.summary.id||d.id!==record.entryId||d.link?.status!=='unique'||!e?.unitId||record.cardUnitId!==e.unitId||d.link.cardUnitId!==e.unitId||record.evaluationSha256!==evaluationHash(e))return null
 if(!repository(record.evaluated?.repository)||!revision(record.evaluated?.revision)||!sha(record.evaluated?.judgeInputSha256))return null
 if(!sha(record.evidence?.rawCardSha256)||!sha(record.evidence?.profileSha256))return null
 if(record.status==='version-verified'){
  const current=record.current,version=/\/([a-f0-9]{64})\/index\.mjs(?:$|[?#])/.exec(d.sourceUrl??'')?.[1]
  if(record.method!=='qc-converter-published-source-exact-revision'||record.verificationScope!=='published-source'||record.artifactHashRecomputed!==false||!sha(version)||current?.entryVersion!==version||current.revision!==record.evaluated.revision||!sha(current.artifactSha256)||!sha(current.artifactDigest))return null
  if(!['index.mjs','manifest.json','tests.mjs'].every(name=>sha(record.sourceFiles?.[name])))return null
 }else if(record.status!=='identity-only'||record.method!=='exact-unit-id-with-evaluated-revision'||record.verificationScope!=='assessment-source'||record.current?.revision!==null)return null
 return {status:record.status,method:record.method,verificationScope:record.verificationScope,artifactHashRecomputed:record.artifactHashRecomputed===true,
  current:{...record.current},evaluated:{...record.evaluated},evaluationSha256:record.evaluationSha256,evidence:{...record.evidence}}
}

export function loadMarketCardBindings(dataDir,snapshotBytes,components){
 const entries=new Map(),status={state:'missing',versionVerified:0,identityOnly:0,rejected:0}
 let data
 try{
  const file=dataFilePath(dataDir,'market-card-bindings.json'),stat=fs.lstatSync(file)
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16*1024*1024)throw Error('Invalid card binding file')
  data=JSON.parse(fs.readFileSync(file,'utf8'))
 }catch(error){if(error.code!=='ENOENT')status.state='invalid';return {entries,status}}
 if(data?.schemaVersion!==1||data.sourceSnapshotSha256!==hash(snapshotBytes)||!Array.isArray(data.entries)||data.entries.length>components.length){status.state='stale-or-invalid';return {entries,status}}
 const byId=new Map(components.map(component=>[component.summary.id,component])),seen=new Set()
 for(const record of data.entries){
  const id=record?.entryId
  if(seen.has(id)){entries.delete(id);status.rejected++;continue}
  seen.add(id)
  const component=byId.get(id),binding=component?parseBinding(record,component):null
  if(binding)entries.set(id,binding);else status.rejected++
 }
 for(const binding of entries.values())status[binding.status==='version-verified'?'versionVerified':'identityOnly']++
 status.state=status.rejected?'partial':'current'
 return {entries,status}
}
