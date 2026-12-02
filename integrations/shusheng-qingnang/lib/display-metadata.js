/** Version-bound presentation metadata; never rewrites an installable Entry or its evidence. */
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {dataFilePath,readDataText} from './data-file.js'

export const DISPLAY_DOMAINS=Object.freeze(['general','bioinformatics','clinical-medicine','clinical-research','genomics','health-data','literature','medical-imaging','metabolomics','molecular-biology','pharmacology','proteomics','public-health','transcriptomics'])
export const DISPLAY_FIELDS=Object.freeze(['name_zh','name_en','description_zh','description_en','short_title_zh','short_title_en'])
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
export const displaySourceHash=component=>hash(JSON.stringify({summary:component.summary,detail:component.detail}))
const validText=(value,max)=>typeof value==='string'&&value.trim()===value&&value.length>0&&Array.from(value).length<=max&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/u.test(value)
const limit=key=>key==='short_title_zh'?40:key==='short_title_en'?80:key.startsWith('description_')?10000:1000

export function parseDisplayEntry(value,component){
 if(!value||typeof value!=='object'||Array.isArray(value)||value.id!==component.summary.id||value.sourceHash!==displaySourceHash(component))return null
 if(!DISPLAY_FIELDS.every(key=>validText(value[key],limit(key))))return null
 if(!/\p{Script=Han}/u.test(value.description_zh))return null
 if(DISPLAY_FIELDS.some(key=>key.endsWith('_en')&&/\p{Script=Han}/u.test(value[key])||!key.startsWith('description_')&&/[\r\n\u2028\u2029]/u.test(value[key])||key.startsWith('short_title_')&&/(?:…|\.{3})$/u.test(value[key])))return null
 if(!Array.isArray(value.domains)||value.domains.length>3||new Set(value.domains).size!==value.domains.length||value.domains.some(domain=>!DISPLAY_DOMAINS.includes(domain)))return null
 if(value.provenance?.method!=='model-standardization')return null
 // Only allowlisted presentation data can reach the runtime projection.
 return {...Object.fromEntries(DISPLAY_FIELDS.map(key=>[key,value[key]])),domains:[...value.domains],displayMetadata:{sourceHash:value.sourceHash,method:value.provenance.method}}
}

/** A missing/stale optional overlay falls back to original text, without blocking discovery. */
export function loadDisplayMetadata(dataDir,snapshotBytes,components){
 const entries=new Map(),status={state:'missing',matched:0,rejected:0}
 let data
 try{
  const file=dataFilePath(dataDir,'display-metadata.json'),stat=fs.lstatSync(file)
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>128*1024*1024)throw Error('Invalid display metadata file')
  data=JSON.parse(readDataText(dataDir,'display-metadata.json',128*1024*1024))
 }catch(error){if(error.code!=='ENOENT')status.state='invalid';return {entries,status}}
 if(!data||data.schemaVersion!==1||!Array.isArray(data.entries)||data.entries.length>components.length||data.sourceSnapshotSha256!==hash(snapshotBytes)){
  status.state='stale-or-invalid';return {entries,status}
 }
 const byId=new Map(components.map(component=>[component.summary.id,component])),seen=new Set()
 for(const value of data.entries){
  const id=value?.id,component=byId.get(id)
  if(seen.has(id)){entries.delete(id);status.rejected++;continue}
  seen.add(id)
  const parsed=component?parseDisplayEntry(value,component):null
  if(parsed)entries.set(id,parsed);else status.rejected++
 }
 status.matched=entries.size;status.state=status.rejected||entries.size<components.length?'partial':'current'
 return {entries,status}
}

/** Keep paginated payloads bounded; detail records retain the complete translated description. */
export function displaySummary(row){
 if(!row.displayMetadata)return {}
 return {...Object.fromEntries(DISPLAY_FIELDS.map(key=>[key,key.startsWith('description_')?Array.from(row[key]).slice(0,360).join(''):row[key]])),domains:[...row.domains]}
}
