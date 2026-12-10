/** Public ecosystem projection. Catalog identities and runtime installation remain owned by DSH-Med. */
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {gunzipSync} from 'node:zlib'
import {materialScore} from './market-metadata.js'
import {loadDisplayMetadata,displaySummary,DISPLAY_FIELDS} from './display-metadata.js'
import {loadMarketCardBindings} from './market-card-bindings.js'
import {compileMarketQuery,matchesMarketQuery,rankMarketSearch,rankMarketBrowse,normalizeMarketSearchText,repoOriginAffinity} from './market-search.js'
import {cliDistFile} from './cli-dist.js'
import {assertInventoryPaths,inventoryScope} from './inventory-scope.js'
import {reviewedLongevityMetadataEntry} from './creator/longevity-mcp-queries.js'
import {dataFilePath} from './data-file.js'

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
const skillRelDir=sourceUrl=>{const m=/\/(?:blob|tree)\/[a-f0-9]{40}\/(.+?)\/SKILL\.md$/i.exec(text(sourceUrl));return m?m[1].replace(/^\/+|\/+$/g,''):null}
const HIDDEN_MIRROR_RE=/^(?:\.(?:claude|agents|opencode|gemini|codex|cursor|github)|hermes_home|src-tauri)\//i
const MIRROR_PATH_RE=/^(?:(?:\.(?:claude|agents|opencode|gemini|codex|cursor|github)|hermes_home|src-tauri|cli-tool|library-skills)\/)*(?:(?:plugin|plugins\/([^/]+))\/)?(?:skills?|protocols)\/([^/]+)$/i
function skillPathPriority(relDir){
 if(!relDir)return 4
 if(/^skills?\/[^/]+$/i.test(relDir))return 0
 if(HIDDEN_MIRROR_RE.test(relDir))return 3
 if(/^(?:plugin|plugins\/[^/]+)\//i.test(relDir))return 2
 return 1
}
function extractSubcomponent(row){
 const repoSlug=repoKey(row.repo).split('/').pop()??''
 if(row.type==='mcp'){
  const m=/^mcp:[^/]+\/[^/]+?--([a-z0-9][a-z0-9._-]*)$/i.exec(text(row.provider))||/^mcp:[^/]+\/[^/]+?--([a-z0-9][a-z0-9._-]*)\//i.exec(text(row.id))
  const sub=m?.[1]??''
  if(sub&&!/^[a-f0-9]{8}$/i.test(sub)&&sub.toLowerCase()!==repoSlug){
   return sub.replace(/^anthropic-ai-mcp-server-/i,'').replace(/-mcp-server$/i,'').replace(/-server$/i,'')||sub
  }
 }
 if(row.type==='cli'){
  const m=/--cli-(.+)$/i.exec(text(row.id))
  if(m){
   const raw=m[1],cmdSlug=normalizeMarketSearchText(row.name).replace(/\s+/g,'-')
   if(raw.startsWith('npm-'))return 'npm'
   const pkgIdx=raw.indexOf('-packages-')
   if(pkgIdx>0)return raw.slice(0,pkgIdx)
   if(raw.startsWith('packages-')){
    const parts=raw.slice('packages-'.length).split('-').filter(Boolean)
    const trimmed=parts.filter(p=>p.toLowerCase()!==repoSlug&&p.toLowerCase()!==cmdSlug)
    if(trimmed.length)return `packages/${trimmed.slice(0,2).join('-')}`
   }
   let clean=raw
   while(cmdSlug&&clean.toLowerCase().endsWith(`-${cmdSlug}`))clean=clean.slice(0,-(cmdSlug.length+1))
   while(repoSlug&&clean.toLowerCase().endsWith(`-${repoSlug}`))clean=clean.slice(0,-(repoSlug.length+1))
   if(clean&&clean!=='.'&&clean.toLowerCase()!==repoSlug&&clean.toLowerCase()!==cmdSlug&&!/^[a-f0-9]{8}$/i.test(clean))return clean
  }
 }
 return null
}
function extractSkillRolePrefix(row){
 const repoSlug=repoKey(row.repo).split('/').pop()??'',dir=skillRelDir(row.sourceUrl)
 if(!dir||HIDDEN_MIRROR_RE.test(dir)||/^(?:plugin|plugins\/[^/]+|skills?|protocols)\//i.test(dir))return null
 const segs=dir.split('/').filter(Boolean)
 if(segs.some(s=>/^\.(?:claude|agents|opencode|gemini|codex|cursor|github)$/i.test(s)||/^(?:hermes_home|src-tauri)$/i.test(s)))return null
 const idx=segs.findIndex(s=>/^skills?$/i.test(s))
 if(idx>0){
  const prefix=segs.slice(0,idx).join('/')
  if(prefix.toLowerCase()!==repoSlug)return prefix
 }
 return null
}
const integrableRank=v=>v==='ready'?3:v==='configure'?2:v==='native'?1:0
const riskRank=v=>v==='green'?3:v==='amber'?2:v==='grey'||v==='none'?1:0
function compareVariantWinner(a,b){
 return (repoOriginAffinity(b)-repoOriginAffinity(a))
  ||(integrableRank(b.integrable)-integrableRank(a.integrable))
  ||(riskRank(b.risk)-riskRank(a.risk))
  ||(skillPathPriority(skillRelDir(a.sourceUrl))-skillPathPriority(skillRelDir(b.sourceUrl)))
  ||((b.materialScore??0)-(a.materialScore??0))
  ||((b.stars??-1)-(a.stars??-1))
  ||(a.nativeEntryId??a.id).localeCompare(b.nativeEntryId??b.id)
}
function collapseSameRepoSkillMirrors(rows){
 const byRepoSlug=new Map(),mirrorDrop=new Set()
 for(const r of rows){
  if(r.type!=='skill')continue
  const dir=skillRelDir(r.sourceUrl);if(!dir)continue
  const segs=dir.split('/').filter(Boolean),slug=(segs.at(-1)??'').toLowerCase();if(!slug)continue
  const key=`${repoKey(r.repo)}|${r.revision}|${slug}`
  if(!byRepoSlug.has(key))byRepoSlug.set(key,[])
  byRepoSlug.get(key).push({row:r,dir})
 }
 for(const items of byRepoSlug.values()){
  if(items.length<=1)continue
  const repoSlug=repoKey(items[0].row.repo).split('/').pop()??''
  const isPureMirror=({dir})=>{
   const m=MIRROR_PATH_RE.exec(dir);if(!m)return false
   const pkg=(m[1]??'').toLowerCase(),slug=(m[2]??'').toLowerCase()
   return !pkg||pkg===repoSlug||pkg===slug||repoSlug.includes(pkg)||pkg.includes(repoSlug)
  }
  const nonHidden=items.filter(({dir})=>!HIDDEN_MIRROR_RE.test(dir))
  const eligible=items.every(isPureMirror)?items:(nonHidden.length===1&&items.some(({dir})=>HIDDEN_MIRROR_RE.test(dir))?items:null)
  if(!eligible||eligible.length<=1)continue
  const ordered=eligible.map(x=>x.row).slice().sort(compareVariantWinner)
  for(const d of ordered.slice(1)){mirrorDrop.add(d.id);d.sameRepoPrimaryId=ordered[0].id}
 }
 return {primaryRows:rows.filter(r=>!mirrorDrop.has(r.id)),mirrorDrop}
}
const cloneFoldKey=row=>row?.cloneGroup??null
const DUPLICATE_BASES=new Set(['same-repo-mirror','exact-git-tree','exact-skill-body','near-identical-skill-body'])
function loadMarketDuplicateBindings(dataDir,snapshotBytes,components){
 const entries=new Map(),aliases=[],mirrorsByCanonical=new Map(),status={state:'missing',matched:0,groups:0,sameRepoAliases:0,crossRepoAliases:0}
 const file=dataFilePath(dataDir,'market-duplicate-bindings.json')
 let stat,data
 try{
  stat=fs.lstatSync(file)
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4*1024*1024)throw Error('Invalid marketplace duplicate binding file')
  data=JSON.parse(fs.readFileSync(file,'utf8'))
 }catch(error){if(error.code!=='ENOENT')status.state='invalid';return {entries,aliases,mirrorsByCanonical,status}}
 if(data?.sourceSnapshotSha256!==createHash('sha256').update(snapshotBytes).digest('hex')){
  status.state='stale-or-invalid';return {entries,aliases,mirrorsByCanonical,status}
 }
 const validIds=new Set(components.map(c=>c.summary?.id))
 if(data?.schemaVersion===2&&Array.isArray(data.aliases)){
  const seenDropped=new Set()
  for(const row of data.aliases){
   const droppedReferenceId=text(row?.droppedReferenceId),canonicalReferenceId=text(row?.canonicalReferenceId),basis=text(row?.basis)
   if(!droppedReferenceId||!canonicalReferenceId||droppedReferenceId===canonicalReferenceId||seenDropped.has(droppedReferenceId)||validIds.has(droppedReferenceId)||!validIds.has(canonicalReferenceId)||!DUPLICATE_BASES.has(basis))continue
   seenDropped.add(droppedReferenceId)
   const item={droppedReferenceId,droppedEntryId:text(row?.droppedEntryId)||null,canonicalReferenceId,canonicalEntryId:text(row?.canonicalEntryId)||null,basis,repo:text(row?.repo),stars:typeof row?.stars==='number'?row.stars:null,materialScore:typeof row?.materialScore==='number'?row.materialScore:null,risk:RISKS.includes(row?.risk)?row.risk:'none',integrable:text(row?.integrable)||null}
   aliases.push(item)
   if(basis==='same-repo-mirror')status.sameRepoAliases++
   else{
    status.crossRepoAliases++
    if(!mirrorsByCanonical.has(canonicalReferenceId))mirrorsByCanonical.set(canonicalReferenceId,[])
    mirrorsByCanonical.get(canonicalReferenceId).push(item)
   }
  }
  status.matched=aliases.length;status.groups=mirrorsByCanonical.size;status.state='current'
  return {entries,aliases,mirrorsByCanonical,status}
 }
 if(data?.schemaVersion!==1||!Array.isArray(data.entries)){
  status.state='stale-or-invalid';return {entries,aliases,mirrorsByCanonical,status}
 }
 const byGroup=new Map(),seen=new Set()
 for(const row of data.entries){
  const id=text(row?.referenceId),group=text(row?.cloneGroup),basis=text(row?.basis)
  if(!validIds.has(id)||seen.has(id)||!/^clone:(?:skill|mcp|cli|dsh-plugin):[a-f0-9]{16}$/.test(group)||!DUPLICATE_BASES.has(basis))continue
  seen.add(id)
  if(!byGroup.has(group))byGroup.set(group,[])
  byGroup.get(group).push({id,group,basis})
 }
 for(const [group,members] of byGroup.entries()){
  if(members.length<2)continue
  status.groups++
  for(const m of members)entries.set(m.id,{cloneGroup:group,basis:m.basis})
 }
 status.matched=entries.size;status.state='current'
 return {entries,aliases,mirrorsByCanonical,status}
}
function buildDisambiguatedTitle(row,lang){
 const raw=String(row.displayName||row.name||row.id).trim()
 const hasCjk=/\p{Script=Han}/u
 const base=lang==='en'&&hasCjk.test(raw)&&typeof row.name_en==='string'&&row.name_en.trim()&&!hasCjk.test(row.name_en)?row.name_en.trim():raw
 const baseNorm=normalizeMarketSearchText(base),baseWords=baseNorm.split(' ').filter(Boolean)
 const shortT=text(lang==='en'?row.short_title_en:row.short_title_zh).trim()
 const fullT=text(lang==='en'?row.name_en:row.name_zh).trim()
 const paper=row.mechanism&&row.paper?.label?text(row.paper.label).trim():''
 if(paper&&(!lang||lang!=='en'||!hasCjk.test(paper))){
  const head=lang==='en'&&shortT&&!hasCjk.test(shortT)?shortT:base
  return `${head} · ${paper}`
 }
 const formatCandidate=candidate=>{
  if(!candidate||(lang==='en'&&hasCjk.test(candidate))||normalizeMarketSearchText(candidate)===baseNorm)return ''
  const escBase=base.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
  const m=new RegExp(`^${escBase}(?:[\\s·:\\-—/]+|(?=[\\u4e00-\\u9fff]))(.+)$`,'iu').exec(candidate)
  if(m){
   const rem=m[1].trim()
   if(rem&&!/^(?:and|or|for|with|in|of|to|on|via|by)\b/iu.test(rem)&&!/^[与和及的]/.test(rem))return `${base} · ${rem}`
  }
  if(lang==='en'&&baseWords.length>=2){
   const candWords=new Set(normalizeMarketSearchText(candidate).split(' ').filter(Boolean))
   if(baseWords.every(w=>candWords.has(w)))return candidate
  }
  return `${base} · ${candidate}`
 }
 return formatCandidate(shortT)||formatCandidate(fullT)||(row.subcomponent?`${base} · ${row.subcomponent}`:base)
}
function assignCollisionDisambiguators(primaryRows,foldGroups){
 const visible=primaryRows.filter(r=>{const g=r.cloneGroup?foldGroups.get(r.cloneGroup):null;return !g||g[0]===r})
 const byBase=new Map()
 for(const r of visible){
  const k=`${r.type}|${normalizeMarketSearchText(r.displayName||r.name)}`
  if(!byBase.has(k))byBase.set(k,[])
  byBase.get(k).push(r)
 }
 let collidingGroups=0,disambiguatedEntries=0
 for(const group of byBase.values()){
  if(group.length<2)continue
  collidingGroups++
  for(const lang of ['zh','en']){
   const drafts=group.map(r=>buildDisambiguatedTitle(r,lang))
   const counts=new Map();for(const t of drafts)counts.set(t,(counts.get(t)??0)+1)
   const slugCounts=new Map()
   group.forEach((r,i)=>{if((counts.get(drafts[i])??0)>1){const slug=(r.subcomponent||text(r.repo).split('/').pop()||r.id).toLowerCase();slugCounts.set(`${drafts[i]}|${slug}`,(slugCounts.get(`${drafts[i]}|${slug}`)??0)+1)}})
   group.forEach((r,i)=>{
    let finalTitle=drafts[i]
    if((counts.get(finalTitle)??0)>1){
     const shortTag=r.subcomponent||text(r.repo).split('/').pop()||r.id
     const tag=(slugCounts.get(`${finalTitle}|${shortTag.toLowerCase()}`)??0)>1?(r.repo||r.id):shortTag
     finalTitle=`${finalTitle} (${tag})`
    }
    const members=r.cloneGroup&&foldGroups.has(r.cloneGroup)?foldGroups.get(r.cloneGroup):[r]
    for(const m of members)m[`disambiguated_${lang}`]=finalTitle
   })
  }
  disambiguatedEntries+=group.length
 }
 return {collidingGroups,disambiguatedEntries}
}

export function marketInstallFingerprint(cfg, inventoryRoot) {
 const root=cfg.ecosystemDir||cfg.catalogDir
 if(typeof root!=='string'||!root)return ''
 const files=['entry-index.json','entry-index.json.gz'].map(file=>path.join(root,'domain_resources',file))
 if(inventoryRoot!==undefined){
  const scope=inventoryScope(inventoryRoot)
  files.push(path.join(scope.formal,'index.json'),path.join(scope.formal,'install.json'),path.join(scope.user,'index.json'))
 }
 return files.map(file=>{
  const stat=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false})
  return stat?[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':'):'absent'
 }).join('|')
}

function readRuntimeJson(root, rel) {
 for (const file of [path.join(root, rel), path.join(root, rel + '.gz')]) {
  try {
   const bytes = fs.readFileSync(file)
   return JSON.parse((file.endsWith('.gz') ? gunzipSync(bytes, {maxOutputLength: 96 * 1024 * 1024}) : bytes).toString('utf8'))
  } catch (e) { if (e.code !== 'ENOENT') return null }
 }
 return null
}
function entryQaHash(entry) {
 return createHash('sha256').update(JSON.stringify([
  text(entry.source?.repository).toLowerCase().replace(/\.git\/?$/, '').replace(/\/$/, ''),
  entry.source?.revision, entry.type, entry.componentId,
  entry.sourceName ?? entry.name, entry.selection ?? null,
 ])).digest('hex')
}
function attachRuntimeMetadata(map, root) {
 const catDoc = readRuntimeJson(root, 'dist/indexes/catalog-index.json') ?? readRuntimeJson(root, 'data/catalog-index.json')
 const byKey = new Map()
 const byRepoSel = new Map()
 for (const item of catDoc?.entries ?? []) {
  const e = item?.entry ?? item
  if (!e?.provider_ref || !e?.install?.specifier) continue
  const meta = {
   specifier: e.install.specifier,
   revision: e.source?.revision ?? null,
   checkedAt: e.verification?.checked_at ?? null,
   testedPlatforms: Array.isArray(e.verification?.tested_platforms) ? e.verification.tested_platforms : [],
   status: e.verification?.status ?? null,
  }
  const sel = e.install.selector ?? ''
  byKey.set(`${e.provider_ref}|${sel}`, meta)
  if (e.type && e.source?.repository) byRepoSel.set(`${e.type}|${repoKey(e.source.repository)}|${sel}`, meta)
 }
 const qaDoc = readRuntimeJson(root, 'domain_resources/policies/entry-qa-policy.json') ?? readRuntimeJson(root, 'data/entry-qa-policy.json')
 const qaRecords = qaDoc?.records ?? null
 const catalogTargets = new Map(), qaByEntryId = new Map()
 for (const [id, entry] of map) {
  const src = text(entry.install?.source)
  const sel = /[?&](?:mcp|cli|skill|plugin)=([^&#]+)/.exec(src)?.[1] ?? ''
  const baseProvider = text(entry.provider).replace(/--[^/]+$/, '')
  const target = byKey.get(`${entry.provider}|${sel}`)
   ?? byKey.get(`${baseProvider}|${sel}`)
   ?? (entry.type && entry.source?.repository ? byRepoSel.get(`${entry.type}|${repoKey(entry.source.repository)}|${sel}`) : undefined)
  if (target) catalogTargets.set(id, target)
  else if (entry.type === 'skill' && src.startsWith('github:') && !/#[a-f0-9]{40}$/i.test(src) && /^[a-f0-9]{40}$/i.test(text(entry.source?.revision))) {
   catalogTargets.set(id, { specifier: `${src}#${entry.source.revision}`, revision: entry.source.revision, checkedAt: null, testedPlatforms: [], status: null })
  }
  if (qaRecords) {
   const qa = qaRecords[entryQaHash(entry)]
   if (qa) qaByEntryId.set(id, { status: qa.status, installation: qa.installation, startup: qa.startup, observedAt: qa.observedAt, eligible: qa.eligible })
  }
 }
 map.catalogTargets = catalogTargets
 map.qaByEntryId = qaByEntryId
 return map
}

/** Use the same native reader and Profile inventory as the installation command. */
export async function loadMarketInstallEntries(cfg, inventoryRoot){
 const root=cfg.ecosystemDir||cfg.catalogDir
 if(typeof root!=='string'||!root||!fs.existsSync(path.join(root,'dist','bin','sagemed-cli.js')))return undefined
 if(inventoryRoot!==undefined){
  const scope=inventoryScope(inventoryRoot)
  if(fs.existsSync(path.join(scope.formal,'index.json'))){
   try{
    await assertInventoryPaths(scope)
    const scoped=await import(pathToFileURL(cliDistFile(path.resolve(root),'cli-inventory.js')).href)
    if(scoped.inventoryScopeVersion===1){
     const index=await scoped.loadCliEntryIndex(undefined,scope.user,{formalRoot:scope.formal})
     return attachRuntimeMetadata(new Map(index.entries.map(entry=>[entry.id,entry])), path.resolve(root))
    }
   }catch(error){console.warn('[qingnang] could not verify market Formal inventory:', error.message)}
  }
 }
 const native=await import(pathToFileURL(cliDistFile(path.resolve(root),'entry-index.js')).href)
 const index=await native.loadEntryIndex()
 return attachRuntimeMetadata(new Map(index.entries.map(entry=>[entry.id,entry])), path.resolve(root))
}

function formalMarketEntry(summary,detail,entry){
 if(detail.install?.formalInventory!==true||detail.install.entryId!==summary.id||summary.type!=='dsh-plugin'
   ||repoKey(summary.repo)!=='uni-medical/awesome-dsh-med-plugin'||entry?.id!==summary.id||entry.type!=='dsh-plugin'
   ||entry.trust!=='formal'||entry.harness?.role!==summary.mechanism||!entry.install)return null
 const id=/^dsh-plugin:user\/added\/([a-f0-9]{24})$/.exec(entry.id)?.[1]
 const locator=/^https:\/\/github\.com\/uni-medical\/awesome-dsh-med-plugin\/blob\/[a-f0-9]{40}\/data\/formal-inventory\/plugins\/([a-f0-9]{24})\/([a-f0-9]{64})\/index\.mjs$/.exec(text(detail.sourceUrl))
 return id&&locator?.[1]===id&&locator[2]===entry.source.revision&&entry.source.repository===`user-inventory:${id}`
   &&new RegExp(`^user-plugin:${id}@[a-f0-9]{64}$`).test(entry.install.source)?entry:null
}

function currentInstall(entry, formalInventory, catalogTarget){
 if(!entry.install)return null
 return {entryId:entry.id,installability:entry.install.installability,verification:entry.install.verification,
  requiresAllowUnreviewed:entry.install.requiresAllowUnreviewed,trust:entry.trust,specifier:entry.install.source,
  ...(catalogTarget?.specifier?{catalogSpecifier:catalogTarget.specifier}:{}),
  ...(formalInventory?{formalInventory:true}:{})}
}

function currentCatalogTool(entry) {
 const query = reviewedLongevityMetadataEntry(entry)
 if (!query) return null
 return {
  id: entry.id,
  nativeEntryId: entry.id,
  name: entry.name,
  displayName: entry.name,
  desc: entry.description,
  type: entry.type,
  repo: query.repository,
  provider: entry.provider,
  revision: entry.source.revision,
  repositoryUrl: entry.source.repository,
  sourceUrl: `${entry.source.repository}/tree/${entry.source.revision}`,
  sourceOnly: false,
  localAvailability: 'catalogued',
  catalogOnly: true,
  install: currentInstall(entry, false),
  userCard: null,
 }
}

function loadMarketInstallBindings(dataDir,snapshotBytes){
 const file=dataFilePath(dataDir,'market-install-bindings.json')
 let stat
 try{stat=fs.lstatSync(file)}catch(error){if(error.code==='ENOENT')return new Map();throw error}
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)throw Error('Invalid marketplace install binding file')
 const bindings=JSON.parse(fs.readFileSync(file,'utf8'))
 if(bindings?.schemaVersion!==1||!Array.isArray(bindings.entries)||!/^[a-f0-9]{64}$/.test(text(bindings.sourceSnapshotSha256)))throw Error('Invalid marketplace install bindings')
 if(bindings.sourceSnapshotSha256!==createHash('sha256').update(snapshotBytes).digest('hex'))return new Map()
 const entries=new Map(),targets=new Set()
 for(const row of bindings.entries){
  if(!/^(?:mcp|cli|dsh-plugin):[a-z0-9@_.:/-]{1,420}$/.test(text(row?.referenceId))||!/^(?:mcp|cli|dsh-plugin):[a-z0-9_.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(text(row?.entryId))||
     !row?.componentId||typeof row.componentId!=='string'||!/^[a-f0-9]{40}$/.test(text(row.revision))||entries.has(row.referenceId)||targets.has(row.entryId))throw Error('Invalid or duplicate marketplace install binding')
  entries.set(row.referenceId,row);targets.add(row.entryId)
 }
 return entries
}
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
export function createReferenceMarket(catalog,legacy,installEntries){
 const file=dataFilePath(catalog.dataDir,'market-reference.json.gz')
 let bytes;try{bytes=fs.readFileSync(file)}catch(e){if(e.code==='ENOENT')return legacy;throw e}
 const data=JSON.parse(gunzipSync(bytes,{maxOutputLength:80*1024*1024}).toString('utf8'))
 if(data.schemaVersion!==1||!Array.isArray(data.components)||!data.provenance?.referenceCommit)throw Error('Unsupported marketplace reference snapshot')
 let enCards=null
 const getEnCards=()=>{if(enCards===null){try{enCards=JSON.parse(gunzipSync(fs.readFileSync(dataFilePath(catalog.dataDir,'market-user-cards.en.json.gz')),{maxOutputLength:64*1024*1024}).toString('utf8')).cards??{}}catch{enCards={}}}return enCards}
 const displayMetadata=loadDisplayMetadata(catalog.dataDir,bytes,data.components)
 const cardBindings=loadMarketCardBindings(catalog.dataDir,bytes,data.components)
 const installBindings=loadMarketInstallBindings(catalog.dataDir,bytes)
 const duplicateBindings=loadMarketDuplicateBindings(catalog.dataDir,bytes,data.components)
 const rows=[],byId=new Map(),referenceIds=new Map(),nativeIds=new Map(),details=new Map(),search=new Map()
 for(const {summary:s,detail:d} of data.components){
  if(!s?.id||s.id!==d?.id||byId.has(s.id)||!TYPES.includes(s.type)||s.mechanism&&!MARKET_LAYERS.slice(1).includes(s.mechanism))throw Error('Invalid marketplace reference identity')
  const sourceRevision=/\/(?:blob|tree)\/([a-f0-9]{40})(?:\/|$)/.exec(d.sourceUrl??'')?.[1]
  // A reviewed binding can supply a missing installer identity for this snapshot.
  const binding=d.install==null&&s.native!==true?installBindings.get(s.id):undefined
  const entryId=d.install?.entryId??binding?.entryId??s.id
  const native=catalog.row(entryId),live=installEntries?.get(entryId)
  const archived=native&&repoKey(native.repo)===repoKey(s.repo)&&native.type===s.type&&
    (binding===undefined||native.install?.kind===s.type&&native.revision===binding.revision&&native.componentId===binding.componentId&&
      (sourceRevision===undefined||sourceRevision===binding.revision))?native:null
  const bound=archived&&(installEntries===undefined||live&&live.type===archived.type&&repoKey(live.source.repository)===repoKey(archived.repo)
    &&live.source.revision===archived.revision&&live.componentId===archived.componentId)?archived:null
  const formal=formalMarketEntry(s,d,live)
  const catalogTarget=installEntries?.catalogTargets?.get(entryId)??null
  const qaRecord=installEntries?.qaByEntryId?.get(entryId)??null
  let install
  if(formal)install=currentInstall(formal,true,catalogTarget)
  else if(bound&&live)install=currentInstall(live,false,catalogTarget)
  else if(d.install?.formalInventory)install={...d.install,installability:'configure'}
  else if(installEntries!==undefined&&!bound)install=null
  else if(binding!==undefined&&bound)install={entryId:bound.id,installability:bound.install.installability,
    requiresAllowUnreviewed:bound.install.requiresAllowUnreviewed,verification:bound.verification?.status,trust:bound.trust}
  else install=d.install??null
  const previous=bound?legacy.detail(bound.id):null
  const specifier=String(bound?.install?.specifier??install?.specifier??'')
  const readyInstall=!!install&&install.installability==='ready'&&!install.requiresAllowUnreviewed
  const deadUpstreamSkill=s.type==='skill'&&repoKey(bound?.repo??s.repo)==='jaechang-hits/sciagent-skills'&&(bound?.revision??sourceRevision)==='fe505cae14d20b6c33be2e49666425be98f005bb'
  const integrable=s.native===true?'native':(!install||(!bound&&!formal)||deadUpstreamSkill)?'unsupported'
   :s.type==='skill'&&readyInstall?'ready'
   :s.type==='mcp'&&readyInstall&&s.id!=='mcp:aks129/healthclawguardrails/care_gaps'&&(specifier.startsWith('pypi:')||specifier.startsWith('npm:')||specifier.startsWith('mcp+https:')||specifier.startsWith('github:'))?'ready'
   :s.type==='cli'&&readyInstall&&specifier.startsWith('npm:')&&!specifier.startsWith('npm:create-medplum@')&&!/(?:^|[-_/?=])mcp(?:$|[-_/#?&])/i.test(`${specifier} ${bound?.id??s.id}`)?'ready'
   :install.installability==='configure'?'configure':'unsupported'
  const currentVerification=qaRecord||catalogTarget?{
   trust:live?.trust??bound?.trust??null,
   installability:install?.installability??null,
   qaStatus:qaRecord?.status??null,
   installation:qaRecord?.installation??null,
   startup:qaRecord?.startup??null,
   observedAt:qaRecord?.observedAt??catalogTarget?.checkedAt??null,
   testedPlatforms:catalogTarget?.testedPlatforms??[],
  }:null
  const row={id:s.id,name:s.name,displayName:s.name,repo:bound?.repo??s.repo,type:s.type,provider:d.provider,revision:catalogTarget?.revision??bound?.revision??sourceRevision??data.provenance.upstream.entries.commit,
   desc:d.description||s.description,mechanism:s.mechanism??null,group:s.group,domain:s.domain,tasks:s.tasks??[],tags:s.tags??[],functionPrimary:s.functionPrimary,functionLabels:s.functionLabels??[],
   risk:s.risk??'none',native:s.native===true,nativeEntryId:bound?.id??formal?.id??null,sourceOnly:!install&&!s.native,integrable,currentVerification,
   localAvailability:bound||formal?'catalogued':d.install?.formalInventory?'inventory-required':s.native?'host-version-required':'source-required',
   sourceUrl:safeUrl(d.sourceUrl),repositoryUrl:safeUrl(d.repositoryUrl),paper:d.paper?{...d.paper,url:safeUrl(d.paper.url)}:null,
   stars:previous?.stars??null,license:previous?.license??{expression:d.license||null,scope:'component',evidence:[]},popularity:previous?.popularity??null,
   capabilities:previous?.capabilities?.length?previous.capabilities:(d.capabilities??[]).map(c=>({...c,inputs:(c.inputs??[]).map(type=>({type})),outputs:(c.outputs??[]).map(type=>({type})),database:c.databases??[]})),
   install,provenance:data.provenance,...displayMetadata.entries.get(s.id)}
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
  row.subcomponent=extractSubcomponent(row)
  const dup=duplicateBindings.entries.get(s.id)
  if(dup){row.cloneGroup=dup.cloneGroup;row.cloneBasis=dup.basis}
  rows.push(row);byId.set(row.id,row);referenceIds.set(row.id,row.id);details.set(row.id,{relations:d.relations??[]})
  if(row.nativeEntryId&&!nativeIds.has(row.nativeEntryId))nativeIds.set(row.nativeEntryId,row.id)
  search.set(row.id,normalizeMarketSearchText([row.id,row.nativeEntryId,row.name,row.subcomponent,row.desc,...DISPLAY_FIELDS.map(key=>row[key]),...(row.domains??[]),row.repo,row.paper?.label,row.paper?.title,...row.tags,...row.tasks,row.domain,row.functionPrimary,...row.functionLabels,...row.capabilities.flatMap(c=>[c.domain,c.subdomain,c.task,...c.database,...c.inputs.map(i=>i.type),...c.outputs.map(i=>i.type)])].join(' ')))
 }
 for(const a of duplicateBindings.aliases){
  if(!referenceIds.has(a.droppedReferenceId))referenceIds.set(a.droppedReferenceId,a.canonicalReferenceId)
  if(a.droppedEntryId&&!nativeIds.has(a.droppedEntryId))nativeIds.set(a.droppedEntryId,a.canonicalReferenceId)
 }
 for(const [canonicalRefId,mirrors] of duplicateBindings.mirrorsByCanonical.entries()){
  const r=byId.get(canonicalRefId)
  if(!r)continue
  r.mirrorVariants=mirrors.filter(m=>repoKey(m.repo)&&repoKey(m.repo)!==repoKey(r.repo))
 }
 const {primaryRows,mirrorDrop}=collapseSameRepoSkillMirrors(rows)
 const sameRepoSkillTitles=new Map()
 for(const r of primaryRows){
  if(r.type!=='skill')continue
  const k=`${repoKey(r.repo)}|${normalizeMarketSearchText(r.displayName||r.name||r.name_en)}`
  sameRepoSkillTitles.set(k,(sameRepoSkillTitles.get(k)??0)+1)
 }
 for(const r of primaryRows){
  if(r.type==='skill'&&(sameRepoSkillTitles.get(`${repoKey(r.repo)}|${normalizeMarketSearchText(r.displayName||r.name||r.name_en)}`)??0)>1){
   r.subcomponent=extractSkillRolePrefix(r)
   if(r.subcomponent)search.set(r.id,normalizeMarketSearchText(`${search.get(r.id)} ${r.subcomponent}`))
  }
 }
 const foldGroups=new Map()
 for(const r of primaryRows){const fk=cloneFoldKey(r);if(fk){if(!foldGroups.has(fk))foldGroups.set(fk,[]);foldGroups.get(fk).push(r)}}
 for(const [fk,group] of foldGroups.entries()){
  if(group.length<2){foldGroups.delete(fk);for(const r of group)r.cloneGroup=null}
  else group.sort(compareVariantWinner)
 }
 const collisionStats=assignCollisionDisambiguators(primaryRows,foldGroups)
 for(const r of primaryRows){
  r.canonicalId=(r.cloneGroup&&foldGroups.get(r.cloneGroup)?.[0]?.id)??r.id
  if(r.disambiguated_zh||r.disambiguated_en){
   search.set(r.id,normalizeMarketSearchText(`${search.get(r.id)} ${r.disambiguated_zh??''} ${r.disambiguated_en??''}`))
  }
 }
 for(const r of rows){
  if(!r.sameRepoPrimaryId)continue
  const p=byId.get(r.sameRepoPrimaryId)
  if(p){r.canonicalId=p.canonicalId??p.id;r.disambiguated_zh??=p.disambiguated_zh;r.disambiguated_en??=p.disambiguated_en}
 }
 const foldedCloneCount=[...foldGroups.values()].reduce((acc,g)=>acc+g.length-1,0)
 const serverKeyOf=r=>r?.type==='mcp'?(r.userCard?.binding?.source?.serverUnitId??(r.nativeEntryId?catalog.row(r.nativeEntryId)?.componentId:null)??repoKey(r.repo)):null
 const serverToolCounts=new Map();for(const r of rows){const k=serverKeyOf(r);if(k)serverToolCounts.set(k,(serverToolCounts.get(k)??0)+1)}
 const compare=(a,b)=>(a.nativeEntryId??a.id).localeCompare(b.nativeEntryId??b.id),descending=(a,b)=>a==null?b==null?0:1:b==null?-1:b-a
 const disambiguatedFields=r=>r.disambiguated_zh?{disambiguated_zh:r.disambiguated_zh,disambiguated_en:r.disambiguated_en}:{}
 const totalVariantCount=(r,foldedVariants=0)=>Math.max(foldedVariants,r.mirrorVariants?.length??0)
 const summary=(r,variantCount=0)=>{const vc=totalVariantCount(r,variantCount);return {id:r.nativeEntryId??r.id,referenceId:r.id,name:r.name,displayName:r.displayName,type:r.type,repo:r.repo,subcomponent:r.subcomponent,revision:r.revision,desc:Array.from(r.desc).slice(0,360).join(''),...displaySummary(r),...disambiguatedFields(r),stars:r.stars,license:r.license,materialScore:r.materialScore,assessmentStatus:r.assessmentStatus,mechanism:r.mechanism,native:r.native,paper:r.paper?{label:r.paper.label}:null,risk:r.risk,sourceOnly:r.sourceOnly,nativeEntryId:r.nativeEntryId,localAvailability:r.localAvailability,installability:r.install?.installability??null,integrable:r.integrable,...(vc>0?{variantCount:vc}:{}),capabilities:[...new Set(r.capabilities.map(c=>c.subdomain).filter(Boolean))].map(subdomain=>({subdomain}))}}
 const mapped=rows.filter(r=>r.userCard).length
 const maxStars=Math.max(1,...primaryRows.map(r=>r.stars??0))
 const status={...legacy.status,source:'public-market-snapshot',catalogEntries:rows.length,visibleEntries:primaryRows.length-foldedCloneCount,collapsedSameRepoMirrors:mirrorDrop.size+(duplicateBindings.status.sameRepoAliases??0),collapsedTrueClones:foldedCloneCount+(duplicateBindings.status.crossRepoAliases??0),collidingTitleGroups:collisionStats.collidingGroups,disambiguatedEntries:collisionStats.disambiguatedEntries,duplicateBindings:duplicateBindings.status,mapped,unmapped:rows.length-mapped,sourceOnlyEntries:rows.filter(r=>r.sourceOnly).length,mechanismEntries:rows.filter(r=>r.mechanism).length,referenceCommit:data.provenance.referenceCommit,upstream:data.provenance.upstream,archivedSourceOnlyEntries:legacy.status.sourceOnlyEntries,displayMetadata:displayMetadata.status,cardBindings:cardBindings.status,auditDataAvailable:true}
 let cachedList=null
 function foldFilteredRows(ordered,preferRepresentative=true){
  const grouped=new Map(),slots=[]
  for(const r of ordered){
   const fk=cloneFoldKey(r)
   if(!fk||!foldGroups.has(fk)){slots.push({row:r,rows:null});continue}
   let entry=grouped.get(fk)
   if(!entry){entry={rows:[r]};grouped.set(fk,entry);slots.push(entry)}
   else entry.rows.push(r)
  }
  return slots.map(slot=>{
   if(!slot.rows)return {row:slot.row,variantCount:0}
   const chosen=preferRepresentative&&slot.rows.length>1?slot.rows.slice().sort(compareVariantWinner)[0]:slot.rows[0]
   const totalGlobal=foldGroups.get(cloneFoldKey(chosen))?.length??slot.rows.length
   return {row:chosen,variantCount:Math.max(0,totalGlobal-1)}
  })
 }
 function resultPage(folded,coverage,themes,rawPage){
  const pages=Math.max(1,Math.ceil(folded.length/24)),page=Math.min(Number(rawPage),pages-1)
  return {entries:folded.slice(page*24,page*24+24).map(({row,variantCount})=>summary(row,variantCount)),total:folded.length,page,pages,coverage:{...coverage},themes:{...themes}}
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
  if(cachedList?.key===key)return resultPage(cachedList.folded,cachedList.coverage,cachedList.themes,rawPage)
  const compiled=compileMarketQuery(q)
  let filtered=primaryRows.filter(r=>(!compiled.length||matchesMarketQuery(search.get(r.id),compiled,{normalized:true}))&&(type==='all'||r.type===type)&&(risk==='all'||r.risk===risk)&&(fn==='all'||r.functionPrimary===fn)&&(domain==='all'||r.capabilities.some(c=>c.domain===domain&&(subdomain==='all'||c.subdomain===subdomain))||(r.domain===domain||r.domains?.includes(domain))&&subdomain==='all'))
  const preFolded=foldFilteredRows(filtered,false).map(x=>x.row)
  const themes=Object.fromEntries(Object.keys(groups).map(key=>[key,preFolded.filter(r=>inTheme(r,groups[key])&&(layer==='all'||(r.mechanism??'capability')===layer)).length]))
  if(theme!=='all')filtered=filtered.filter(r=>inTheme(r,groups[theme]))
  const layerFolded=foldFilteredRows(filtered,false).map(x=>x.row)
  const coverage=emptyCoverage();for(const r of layerFolded)coverage[r.mechanism??'capability']++
  if(layer!=='all')filtered=filtered.filter(r=>(r.mechanism??'capability')===layer)
  if(sort==='name'){const title=r=>{if(lang==='en'&&r.disambiguated_en)return r.disambiguated_en;if(lang!=='en'&&r.disambiguated_zh)return r.disambiguated_zh;const raw=String(r.displayName||r.name||r.id);return lang==='en'&&/[\u4e00-\u9fff]/.test(raw)&&typeof r.name_en==='string'&&r.name_en.trim()?r.name_en:raw;};filtered.sort((a,b)=>title(a).localeCompare(title(b),lang??undefined)||compare(a,b))}
  else if(sort==='stars')filtered.sort((a,b)=>descending(a.stars,b.stars)||compare(a,b))
  else if(sort==='quality')filtered.sort((a,b)=>descending(a.materialScore,b.materialScore)||compare(a,b))
  else if(q)filtered=rankMarketSearch(filtered,q,{compiled,maxStars})
  else filtered=rankMarketBrowse(filtered,{maxStars})
  const folded=foldFilteredRows(filtered,sort==='default')
  cachedList={key,folded,coverage,themes}
  return resultPage(folded,coverage,themes,rawPage)
 }
 let cachedFacets=null
 return {status,list,
  presentation(input){const id=input.id??input.entryId,key=referenceIds.get(id)??nativeIds.get(id),row=byId.get(key),repo=input.source?.repository??input.repository??input.repo,revision=input.source?.revision??input.revision;return row?.displayMetadata&&input.type===row.type&&revision===row.revision&&repoKey(repo)&&repoKey(repo)===repoKey(row.repo)?{...displaySummary(row),...disambiguatedFields(row)}:{}},
  facets(){if(cachedFacets)return cachedFacets;const domains=new Map();for(const r of primaryRows){for(const domain of r.domains??[])if(!domains.has(domain))domains.set(domain,new Set());for(const c of r.capabilities){if(!c.domain)continue;if(!domains.has(c.domain))domains.set(c.domain,new Set());if(c.subdomain)domains.get(c.domain).add(c.subdomain)}}domains.set('agent-mechanism',new Set());return cachedFacets={...status,coverage:list(new URLSearchParams()).coverage,themes:list(new URLSearchParams()).themes,functions:[...new Set(primaryRows.map(r=>r.functionPrimary).filter(Boolean))].sort(),domains:[...domains].sort(([a],[b])=>a.localeCompare(b)).map(([domain,subs])=>({domain,subdomains:[...subs].sort()}))}},
  detail(id,lang){
   const key=referenceIds.get(id)??nativeIds.get(id),r=byId.get(key)
   if(!r) return legacy.detail(id)??currentCatalogTool(installEntries?.get(id))
   const d=details.get(key)
   const baseCard=r.userCard?{...r.userCard,binding:{...r.userCard.binding,current:{...r.userCard.binding.current,entryId:id}}}:null
   const enOverlay=lang==='en'&&baseCard?getEnCards()[key]:null
   const userCard=enOverlay?mergeCardLocale(baseCard,enOverlay):baseCard
   const fk=cloneFoldKey(r)
   const liveVariants=fk?(foldGroups.get(fk)??[]).filter(v=>v.id!==r.id&&repoKey(v.repo)!==repoKey(r.repo)).map(v=>({id:v.nativeEntryId??v.id,referenceId:v.id,name:v.name,displayName:v.displayName,...displaySummary(v),...disambiguatedFields(v),repo:v.repo,subcomponent:v.subcomponent,stars:v.stars,materialScore:v.materialScore,risk:v.risk,integrable:v.integrable})):[]
   const archivedVariants=(r.mirrorVariants??[]).map(m=>({id:m.droppedEntryId??m.droppedReferenceId,referenceId:m.droppedReferenceId,name:r.name,displayName:r.displayName,...displaySummary(r),...disambiguatedFields(r),repo:m.repo,subcomponent:null,stars:m.stars,materialScore:m.materialScore,risk:m.risk,integrable:m.integrable}))
   const sourceVariants=liveVariants.length?liveVariants:archivedVariants
   const relations=(d.relations??[]).filter(e=>byId.has(e.otherId))
     .map(e=>{const o=byId.get(e.otherId);return {...e,name:o.name,...displaySummary(o),...disambiguatedFields(o),mechanism:o.mechanism}})
   return {...r,id,userCard,serverToolCount:r.type==='mcp'?(serverToolCounts.get(serverKeyOf(r))??1):1,sourceVariants,relations,quality:r.nativeEntryId?legacy.detail(r.nativeEntryId)?.quality??{}:{}}
  },
 }
}
