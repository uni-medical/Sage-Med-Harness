/** Public ecosystem projection. Catalog identities and runtime installation remain owned by DSH-Med. */
import fs from 'node:fs'
import path from 'node:path'
import {gunzipSync} from 'node:zlib'
import {materialScore} from './market-metadata.js'
import {loadDisplayMetadata,displaySummary,DISPLAY_FIELDS} from './display-metadata.js'
import {loadMarketCardBindings} from './market-card-bindings.js'
import {compileMarketQuery,matchesMarketQuery,rankMarketSearch,rankMarketBrowse,normalizeMarketSearchText} from './market-search.js'

export const MARKET_LAYERS=['capability','orchestration','contextMemory','permissions','evaluationFeedback']
const TYPES=['skill','mcp','cli','dsh-plugin'],RISKS=['green','amber','red','grey','none']
const groups={literature:'literature',omics:'omics',drug:'drug',clinical:'clinical',imaging:'imaging',research:'tools',tools:'tools'}
const domainThemes={general:'tools',bioinformatics:'omics','clinical-medicine':'clinical','clinical-research':'clinical',genomics:'omics','health-data':'clinical',literature:'literature','medical-imaging':'imaging',metabolomics:'omics','molecular-biology':'omics',pharmacology:'drug',proteomics:'omics','public-health':'clinical',transcriptomics:'omics'}
// A standardized display domain overrides earlier keyword-inferred groups. Empty means unclassified.
const inTheme=(row,theme)=>row.displayMetadata?row.domains.some(domain=>domainThemes[domain]===theme):row.group===theme
const emptyCoverage=()=>Object.fromEntries(MARKET_LAYERS.map(key=>[key,0]))
const bad=message=>Object.assign(new Error(message),{status:400})
const safeUrl=value=>typeof value==='string'&&/^https:\/\//.test(value)?value:null
const text=value=>typeof value==='string'?value:''
const repoKey=value=>text(value).trim().replace(/^https?:\/\/(?:www\.)?github\.com\//i,'').replace(/\.git\/?$/,'').replace(/\/$/,'').toLowerCase()
function referenceCard(row,detail,provenance,assessment){
 const e=detail.evaluation
 if(detail.link?.status!=='unique'||!e?.unitId||detail.link.cardUnitId!==e.unitId)return null
 const labels={safety_disclosure:'风险披露',completeness:'文档完备',static_executability:'接口一致',maintainability:'可维护性',cost:'成本透明'}
 const verified=assessment?.status==='version-verified'
 return {classification:verified?'current':'historical',binding:{verified,status:assessment?.status??'unverified',verificationScope:assessment?.verificationScope??'unverified',artifactHashRecomputed:false,current:{entryId:row.id,repo:row.repo,revision:row.revision,...(verified?{entryVersion:assessment.current.entryVersion}:{})},normalizedScope:'component',source:{unitId:e.unitId,repo:assessment?.evaluated.repository??null,revision:assessment?.evaluated.revision??null}},
  review:e.review??{},compatibility:e.compatibility,risk:{...e.risk,verdict:({green:'暂未发现风险',amber:'需确认',red:'不建议安装',grey:'尚未评估'})[e.risk?.level]??'尚未评估'},
  function:{...e.function,primary:row.functionPrimary||e.function?.primary,sub_labels:row.functionLabels??e.function?.subLabels??[]},behaviour:e.behaviour,
  quality:(e.quality??[]).map(q=>({...q,label:labels[q.key]??q.key})),medical:{...e.medical,no_medical_content:e.medical?.noMedicalContent,none_reason:e.medical?.noneReason,author_statements:e.medical?.authorStatements,expert_review:e.medical?.expertReview},
  provenance:{source:'public-market-snapshot',referenceCommit:provenance.referenceCommit,cardFooter:e.footer??[],upstream:provenance.upstream,assessmentBinding:assessment??null}}
}
function mergeCardLocale(base, en) {
 if(!base||!en)return base
 const quality=Array.isArray(base.quality)?base.quality.map(q=>{
  const eq=Array.isArray(en.quality)?en.quality.find(x=>x.key===q.key):null
  if(!eq)return q
  return {...q,label:eq.label??q.label,notes:eq.notes??q.notes,drivers:eq.drivers??q.drivers,reason:q.reason??eq.reason}
 }):en.quality
 return {...base,risk:en.risk??base.risk,function:en.function??base.function,behaviour:en.behaviour??base.behaviour,compatibility:en.compatibility??base.compatibility,quality,medical:en.medical??base.medical}
}
export function createReferenceMarket(catalog,legacy){
 const file=path.join(catalog.dataDir,'market-reference.json.gz')
 let bytes;try{bytes=fs.readFileSync(file)}catch(e){if(e.code==='ENOENT')return legacy;throw e}
 const data=JSON.parse(gunzipSync(bytes,{maxOutputLength:80*1024*1024}).toString('utf8'))
 if(data.schemaVersion!==1||!Array.isArray(data.components)||!data.provenance?.referenceCommit)throw Error('Unsupported marketplace reference snapshot')
 let enCards=null
 const getEnCards=()=>{if(enCards===null){try{enCards=JSON.parse(gunzipSync(fs.readFileSync(path.join(catalog.dataDir,'market-user-cards.en.json.gz')),{maxOutputLength:64*1024*1024}).toString('utf8')).cards??{}}catch{enCards={}}}return enCards}
 const displayMetadata=loadDisplayMetadata(catalog.dataDir,bytes,data.components)
 const cardBindings=loadMarketCardBindings(catalog.dataDir,bytes,data.components)
 const rows=[],byId=new Map(),referenceIds=new Map(),nativeIds=new Map(),details=new Map(),search=new Map()
 for(const {summary:s,detail:d} of data.components){
  if(!s?.id||s.id!==d?.id||byId.has(s.id)||!TYPES.includes(s.type)||s.mechanism&&!MARKET_LAYERS.slice(1).includes(s.mechanism))throw Error('Invalid marketplace reference identity')
  const native=catalog.row(d.install?.entryId??s.id)
  const bound=native&&native.repo.toLowerCase()===s.repo.toLowerCase()&&native.type===s.type?native:null
  const previous=bound?legacy.detail(bound.id):null
  // The public index uses source identities; its install.entryId is the native CLI identity.
  // Keep both. Do not guess a runtime binding from a similar display name.
  const sourceRevision=/\/(?:blob|tree)\/([a-f0-9]{40})(?:\/|$)/.exec(d.sourceUrl??'')?.[1]
  const row={id:s.id,name:s.name,displayName:s.name,repo:bound?.repo??s.repo,type:s.type,provider:d.provider,revision:bound?.revision??sourceRevision??data.provenance.upstream.entries.commit,
   desc:d.description||s.description,mechanism:s.mechanism??null,group:s.group,domain:s.domain,tasks:s.tasks??[],tags:s.tags??[],functionPrimary:s.functionPrimary,functionLabels:s.functionLabels??[],
   risk:s.risk??'none',native:s.native===true,nativeEntryId:bound?.id??null,sourceOnly:!d.install&&!s.native,
   localAvailability:bound?'catalogued':d.install?.formalInventory?'inventory-required':s.native?'host-version-required':'source-required',
   sourceUrl:safeUrl(d.sourceUrl),repositoryUrl:safeUrl(d.repositoryUrl),paper:d.paper?{...d.paper,url:safeUrl(d.paper.url)}:null,
   stars:previous?.stars??null,license:previous?.license??{expression:d.license||null,scope:'component',evidence:[]},popularity:previous?.popularity??null,
   capabilities:previous?.capabilities?.length?previous.capabilities:(d.capabilities??[]).map(c=>({...c,inputs:(c.inputs??[]).map(type=>({type})),outputs:(c.outputs??[]).map(type=>({type})),database:c.databases??[]})),
   install:d.install??null,provenance:data.provenance,...displayMetadata.entries.get(s.id)}
  // Existing detailed cards retain their exact-version reasons. A public snapshot
  // is a different evidence source, never fabricated into an installed observation.
  row.userCard=previous?.userCard??referenceCard(row,d,data.provenance,cardBindings.entries.get(s.id))
  if(previous?.userCard)row.userCard={...previous.userCard,binding:{...previous.userCard.binding,current:{...previous.userCard.binding.current,entryId:row.id}}}
  // A badge, its filter and the detail must describe one evidence record.
  if(RISKS.includes(row.userCard?.risk?.level))row.risk=row.userCard.risk.level
  if(text(row.userCard?.function?.primary))row.functionPrimary=row.userCard.function.primary
  if(Array.isArray(row.userCard?.function?.sub_labels))row.functionLabels=row.userCard.function.sub_labels
  row.assessmentStatus=row.userCard?.classification??null
  row.materialScore=row.userCard?.classification==='current'&&row.userCard.binding?.verified===true?materialScore(row.userCard):null
  rows.push(row);byId.set(row.id,row);referenceIds.set(row.id,row.id);details.set(row.id,{relations:d.relations??[]})
  if(bound&&!nativeIds.has(bound.id))nativeIds.set(bound.id,row.id)
  search.set(row.id,normalizeMarketSearchText([row.id,row.nativeEntryId,row.name,row.desc,...DISPLAY_FIELDS.map(key=>row[key]),...(row.domains??[]),row.repo,row.paper?.label,row.paper?.title,...row.tags,...row.tasks,row.domain,row.functionPrimary,...row.functionLabels,...row.capabilities.flatMap(c=>[c.domain,c.subdomain,c.task,...c.database,...c.inputs.map(i=>i.type),...c.outputs.map(i=>i.type)])].join(' ')))
 }
 const compare=(a,b)=>(a.nativeEntryId??a.id).localeCompare(b.nativeEntryId??b.id),descending=(a,b)=>a==null?b==null?0:1:b==null?-1:b-a
 const summary=r=>({id:r.nativeEntryId??r.id,referenceId:r.id,name:r.name,displayName:r.displayName,type:r.type,repo:r.repo,revision:r.revision,desc:Array.from(r.desc).slice(0,360).join(''),...displaySummary(r),stars:r.stars,license:r.license,materialScore:r.materialScore,assessmentStatus:r.assessmentStatus,mechanism:r.mechanism,native:r.native,paper:r.paper?{label:r.paper.label}:null,risk:r.risk,sourceOnly:r.sourceOnly,nativeEntryId:r.nativeEntryId,localAvailability:r.localAvailability,capabilities:[...new Set(r.capabilities.map(c=>c.subdomain).filter(Boolean))].map(subdomain=>({subdomain}))})
 const mapped=rows.filter(r=>r.userCard).length
 const maxStars=Math.max(1,...rows.map(r=>r.stars??0))
 const status={...legacy.status,source:'public-market-snapshot',catalogEntries:rows.length,mapped,unmapped:rows.length-mapped,sourceOnlyEntries:rows.filter(r=>r.sourceOnly).length,mechanismEntries:rows.filter(r=>r.mechanism).length,referenceCommit:data.provenance.referenceCommit,upstream:data.provenance.upstream,archivedSourceOnlyEntries:legacy.status.sourceOnlyEntries,displayMetadata:displayMetadata.status,cardBindings:cardBindings.status,auditDataAvailable:true}
 let cachedList=null
 function resultPage(filtered,coverage,themes,rawPage){
  const pages=Math.max(1,Math.ceil(filtered.length/24)),page=Math.min(Number(rawPage),pages-1)
  return {entries:filtered.slice(page*24,page*24+24).map(summary),total:filtered.length,page,pages,coverage:{...coverage},themes:{...themes}}
 }
 function list(params){
  const q=(params.get('q')??'').trim().toLowerCase(),type=params.get('type')??'all',layer=params.get('layer')??'all',theme=params.get('theme')??'all',risk=params.get('risk')??'all',fn=params.get('function')??'all',domain=params.get('domain')??'all',subdomain=params.get('subdomain')??'all',sort=params.get('sort')??'default',rawPage=params.get('page')??'0',lang=params.get('lang')
  if(!['all',...MARKET_LAYERS].includes(layer))throw bad('Invalid layer')
  if(!['all',...RISKS].includes(risk))throw bad('Invalid risk')
  if(!['all',...TYPES].includes(type))throw bad('Invalid type')
  if(!['all',...Object.keys(groups)].includes(theme))throw bad('Invalid theme')
  if(!['default','stars','quality','name'].includes(sort))throw bad('Invalid sort')
  if(lang!==null&&!['en','zh'].includes(lang))throw bad('Invalid language')
  if(!/^\d{1,6}$/.test(rawPage))throw bad('Invalid page')
  const key=JSON.stringify([q,type,layer,theme,risk,fn,domain,subdomain,sort,sort==='name'?lang:null])
  if(cachedList?.key===key)return resultPage(cachedList.filtered,cachedList.coverage,cachedList.themes,rawPage)
  const compiled=compileMarketQuery(q)
  let filtered=rows.filter(r=>(!compiled.length||matchesMarketQuery(search.get(r.id),compiled,{normalized:true}))&&(type==='all'||r.type===type)&&(risk==='all'||r.risk===risk)&&(fn==='all'||r.functionPrimary===fn)&&(domain==='all'||r.capabilities.some(c=>c.domain===domain&&(subdomain==='all'||c.subdomain===subdomain))||(r.domain===domain||r.domains?.includes(domain))&&subdomain==='all'))
  const themes=Object.fromEntries(Object.keys(groups).map(key=>[key,filtered.filter(r=>inTheme(r,groups[key])&&(layer==='all'||(r.mechanism??'capability')===layer)).length]))
  if(theme!=='all')filtered=filtered.filter(r=>inTheme(r,groups[theme]))
  const coverage=emptyCoverage();for(const r of filtered)coverage[r.mechanism??'capability']++
  if(layer!=='all')filtered=filtered.filter(r=>(r.mechanism??'capability')===layer)
  if(sort==='name'){const title=r=>{const raw=String(r.displayName||r.name||r.id);return lang==='en'&&/[\u4e00-\u9fff]/.test(raw)&&typeof r.name_en==='string'&&r.name_en.trim()?r.name_en:raw;};filtered.sort((a,b)=>title(a).localeCompare(title(b),lang??undefined)||compare(a,b))}
  else if(sort==='stars')filtered.sort((a,b)=>descending(a.stars,b.stars)||compare(a,b))
  else if(sort==='quality')filtered.sort((a,b)=>descending(a.materialScore,b.materialScore)||compare(a,b))
  else if(q)filtered=rankMarketSearch(filtered,q,{compiled,maxStars})
  else filtered=rankMarketBrowse(filtered,{maxStars})
  cachedList={key,filtered,coverage,themes}
  return resultPage(filtered,coverage,themes,rawPage)
 }
 let cachedFacets=null
 return {status,list,
  presentation(input){const id=input.id??input.entryId,key=referenceIds.get(id)??nativeIds.get(id),row=byId.get(key),repo=input.source?.repository??input.repository??input.repo,revision=input.source?.revision??input.revision;return row?.displayMetadata&&input.type===row.type&&revision===row.revision&&repoKey(repo)&&repoKey(repo)===repoKey(row.repo)?displaySummary(row):{}},
  facets(){if(cachedFacets)return cachedFacets;const domains=new Map();for(const r of rows){for(const domain of r.domains??[])if(!domains.has(domain))domains.set(domain,new Set());for(const c of r.capabilities){if(!c.domain)continue;if(!domains.has(c.domain))domains.set(c.domain,new Set());if(c.subdomain)domains.get(c.domain).add(c.subdomain)}}domains.set('agent-mechanism',new Set());return cachedFacets={...status,coverage:list(new URLSearchParams()).coverage,themes:list(new URLSearchParams()).themes,functions:[...new Set(rows.map(r=>r.functionPrimary).filter(Boolean))].sort(),domains:[...domains].sort(([a],[b])=>a.localeCompare(b)).map(([domain,subs])=>({domain,subdomains:[...subs].sort()}))}},
  detail(id,lang){const key=referenceIds.get(id)??nativeIds.get(id),r=byId.get(key);if(!r)return legacy.detail(id);const d=details.get(key);const baseCard=r.userCard?{...r.userCard,binding:{...r.userCard.binding,current:{...r.userCard.binding.current,entryId:id}}}:null;const enOverlay=lang==='en'&&baseCard?getEnCards()[key]:null;const userCard=enOverlay?mergeCardLocale(baseCard,enOverlay):baseCard;return {...r,id,userCard,relations:(d.relations??[]).filter(e=>byId.has(e.otherId)).map(e=>({...e,name:byId.get(e.otherId).name,...displaySummary(byId.get(e.otherId)),mechanism:byId.get(e.otherId).mechanism})),quality:r.nativeEntryId?legacy.detail(r.nativeEntryId)?.quality??{}:{}}},
 }
}
