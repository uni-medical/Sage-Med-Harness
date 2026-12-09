/** Market v6: host-only exact identity binding; never ship the full score map. */
import fs from 'node:fs'
import path from 'node:path'
import {marketMetadata,materialScore} from './market-metadata.js'
import {createReferenceMarket, loadMarketInstallEntries, marketInstallFingerprint} from './market-reference.js'
import {readDataJson} from './data-file.js'
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj?.[k] !== undefined).map(k => [k,obj[k]]))
export const USER_CARD_METHODS=new Set(['cli_npm_package_bin_selection','cli_dot_root_command_selection_install','cli_exact_source_root_entryfile_command','exact_component_identity','plugin_unique_root_package_name','mcp_unique_closure_member_selection_tool','card_source_service_exact_closure_member','card_source_exact_unit_root_selection','service_card_exact_tool_closure_member','placeholder_component_exact_skill_root'])
const LEGACY_ALIGNMENT='2b8d9959b8a34e671242a3a2e48abc6534b1f1b09596aca0dc20b24a2ef38a66'
const ENTRY_SOURCE={source:'user-card-per-entry-evaluation-20261120',commit:'009f4dcf6fc75049fb170c13d22d1be86366d860',alignmentSha256:'d252ee2cc9203f62df82abfcae602c1d569007b366a938f590177288f81de368',sha256:{cards:'a1477afb014cf45a6bb25dbe621c19967b678dc320ad597cc1290fa4fc0e4ff4',profiles:'4cee902e8f4e2f6e37477b6719e2a8aaab7bc2805ddd3859c2e897c4787bc6e2',units:'2e8390fc2e212a23244f4e22b3ab1d0d744822110af6d0b3643b76d8c2a09e9d'}}
export function currentUserCard(row, card) {
 const b=card?.binding,c=b?.current,src=b?.source,e=b?.evidence
 const identity=!!row?.id&&!!row.repo&&!!row.revision&&card?.classification==='current'&&b?.verified===true&&c?.entryId===row.id&&c.repo===row.repo&&c.revision===row.revision&&c.componentId===row.componentId&&src?.repo?.toLowerCase()===row.repo.toLowerCase()&&src.revision===row.revision
 if(!identity)return false
 const p=card.provenance
 if(p?.source===ENTRY_SOURCE.source){
   if(p.commit!==ENTRY_SOURCE.commit||p.alignmentSha256!==ENTRY_SOURCE.alignmentSha256||Object.entries(ENTRY_SOURCE.sha256).some(([key,value])=>p.sha256?.[key]!==value))return false
   const tool=e?.tool,ownTool=!!tool&&tool.name===row.name&&src.serverUnitId===tool.serverUnitId&&src.unitId===tool.serverUnitId?.replace(/^install:/,'entry:')+':'+tool.name
   if(row.sourceOnly===true)return b.method==='per_entry_source_only'&&b.normalizedScope==='tool'&&ownTool&&row.sourceCardId===src.unitId&&row.id===src.unitId&&row.componentId===tool.serverUnitId.replace(/^install:/,'')&&row.install?.installability==='source-only'
   if(b.method==='per_entry_install_tool'){
     const packageName=/^pypi:([^@?]+)/.exec(row.install?.specifier??'')?.[1]
     return row.type==='mcp'&&b.normalizedScope==='tool'&&ownTool&&e.installSpecifier===row.install.specifier&&tool.serverUnitId===`install:${src.repo}:mcp:pypi:${packageName}`
   }
   if(b.method!=='per_entry_legacy_bridge'||e?.legacy?.alignmentSha256!==LEGACY_ALIGNMENT||!USER_CARD_METHODS.has(e.legacy.method))return false
   if(row.type!=='mcp')return b.normalizedScope==='component'&&src.unitId.startsWith('install:')&&src.unitId===e.legacy.unitId
   return b.normalizedScope==='tool'&&e.toolName===row.name&&(ownTool&&tool.serverUnitId===e.legacy.unitId||!tool&&src.unitId===e.legacy.unitId&&src.unitId.startsWith('install:')&&e.memberCount===1)
 }
 return p?.alignmentSha256===LEGACY_ALIGNMENT&&USER_CARD_METHODS.has(b.method)&&src.unitId?.startsWith('install:')&&['component','component-shared','tool'].includes(b.normalizedScope)&&(row.type!=='mcp'||(b.normalizedScope==='component-shared'&&(!e?.toolRoot||(e.toolRoot.tool_name===row.name&&e.toolRoot.entry_id===e.sourceEntryId))))
}
export function createMarket(catalog,installEntries) {
 return createReferenceMarket(catalog,createLegacyMarket(catalog),installEntries)
}
export function createMarketLoader(catalog, cfg, inventoryRoot) {
  let service, version
  return () => {
    const fingerprint = marketInstallFingerprint(cfg, inventoryRoot)
    if (!service || version !== fingerprint) {
      version = fingerprint
      service = loadMarketInstallEntries(cfg, inventoryRoot).catch(error => {
        console.warn('[qingnang] could not load current market install entries:', error.message)
        return new Map()
      }).then(entries => createMarket(catalog, entries))
    }
    return service
  }
}

function createLegacyMarket(catalog) {
  let cardData={}
  try {cardData=readDataJson(catalog.dataDir,'market-user-cards.json')} catch {}
  const cardRecords=cardData.entries??[],entries=[...catalog.entries],rowsById=new Map(entries.map(row=>[row.id,row]))
  // Evaluated generated tools are market-only records; native CLI and install
  // identities stay unchanged. These records cannot be added to a runnable plan.
  for(const row of cardData.sourceEntries??[])if(row.sourceOnly===true&&!rowsById.has(row.id)&&currentUserCard(row,cardRecords.find(card=>card.entryId===row.id))){entries.push(row);rowsById.set(row.id,row)}
  let declarations=[]
  try { declarations=readDataJson(catalog.dataDir,'market-v6-capabilities.json').entries??[] } catch {}
  const capabilities=new Map(), seenCaps=new Set()
  for(const d of declarations){
    if(seenCaps.has(d.entryId)){capabilities.delete(d.entryId);continue}seenCaps.add(d.entryId)
    const r=catalog.row(d.entryId)
    if(r?.repo&&r?.revision&&r.repo===d.repo&&r.revision===d.revision&&Array.isArray(d.capabilities))capabilities.set(d.entryId,d.capabilities)
  }
  const userCards=new Map(),seenCards=new Set()
  for(const card of cardRecords){if(seenCards.has(card.entryId)){userCards.delete(card.entryId);continue}seenCards.add(card.entryId);const row=rowsById.get(card.entryId);if(currentUserCard(row,card))userCards.set(card.entryId,card)}
  const serverKeyOf=r=>r?.type==='mcp'?(userCards.get(r.id)?.binding?.source?.serverUnitId??r.componentId??r.repo??null):null
  const serverToolCounts=new Map();for(const r of entries){const k=serverKeyOf(r);if(k)serverToolCounts.set(k,(serverToolCounts.get(k)??0)+1)}
  const caps=r=>capabilities.get(r.id)??r.caps??r.capabilities??[]
  const metadata=marketMetadata(catalog.dataDir),facts=new Map(entries.map(r=>[r.id,metadata(r)])),scores=new Map(entries.map(r=>[r.id,materialScore(userCards.get(r.id))]))
  const name=r=>String(facts.get(r.id).displayName||r.name||r.id)
  const purpose=r=>{const d=String(facts.get(r.id).displayDescription||r.desc||'').trim(),norm=s=>String(s||'').toLowerCase().replace(/[\s_\-:/.]+/g,'');return d&&![r.name,r.id,name(r)].some(x=>norm(x)===norm(d))?d:[...new Set(caps(r).map(c=>c.task).filter(Boolean))].slice(0,3).join('、')}
  const completeness=r=>Number(!!purpose(r))+['task','domain'].reduce((n,k)=>n+Number(caps(r).some(c=>c[k])),0)+['inputs','outputs','database'].reduce((n,k)=>n+Number(caps(r).some(c=>c[k]?.length)),0)
  // Browsing keeps source diversity; observed repository popularity leads.
  // Material review is a small tie-break, not runtime/medical effectiveness.
  const stable=(a,b)=>a.id.localeCompare(b.id),knownDesc=(a,b)=>a==null?b==null?0:1:b==null?-1:b-a
  const browse=(a,b)=>knownDesc(facts.get(a.id).stars,facts.get(b.id).stars)||(completeness(b)+(scores.get(b.id)??0)*0.05)-(completeness(a)+(scores.get(a.id)??0)*0.05)||stable(a,b)
  const pools=new Map();for(const r of entries){const k=r.repo||r.provider||r.id;if(!pools.has(k))pools.set(k,[]);pools.get(k).push(r)}
  for(const pool of pools.values())pool.sort(browse)
  const ordered=[];for(let i=0;[...pools.values()].some(p=>p[i]);i++)ordered.push(...[...pools.values()].filter(p=>p[i]).map(p=>p[i]).sort(browse))
  const search=new Map(entries.map(r=>[r.id,[r.id,r.name,name(r),purpose(r),r.desc,r.repo,...caps(r).map(c=>[c.domain,c.subdomain,c.task,...(c.database??[]),...(c.inputs??[]).map(x=>x.type),...(c.outputs??[]).map(x=>x.type)].join(' '))].join(' ').toLowerCase()]))
  const summary=r=>{const {displayDescription,...visibleFacts}=facts.get(r.id);return {...pick(r,['id','name','type','provider','repo','revision','sourceOnly']),...visibleFacts,materialScore:scores.get(r.id),desc:Array.from(purpose(r)).slice(0,360).join(''),capabilities:[...new Set(caps(r).map(c=>c.subdomain).filter(Boolean))].map(subdomain=>({subdomain}))}}
  return {
    status:{catalogEntries:entries.length,nativeCatalogEntries:catalog.entries.length,sourceOnlyEntries:entries.length-catalog.entries.length,mapped:userCards.size,unmapped:entries.length-userCards.size,source:cardData.provenance?.source??'alignment-audit-v3',auditDataAvailable:Array.isArray(cardData.entries)},
    list(params) {
      const q=(params.get('q')??'').trim().toLowerCase(),type=params.get('type')??'all',domain=params.get('domain')??'all',subdomain=params.get('subdomain')??'all',theme=params.get('theme')??'all'
      const rawPage=params.get('page')??'0';if(!/^\d{1,6}$/.test(rawPage))throw Object.assign(new Error('Invalid page'),{status:400})
      const sort=params.get('sort')??'default';if(!['default','stars','quality','name'].includes(sort))throw Object.assign(new Error('Invalid sort'),{status:400})
      const themes={literature:['literature','information-retrieval','scientific-writing','academic-writing','writing','web-research','web-search'],omics:['genomics','transcriptomics','proteomics','metabolomics','epigenomics','comparative-genomics','immunogenomics','microbiome','molecular-biology','systems-biology','bioinformatics'],drug:['pharmacology','cheminformatics','chemistry','computational-chemistry','toxicology','structural-biology','intellectual-property','patents'],clinical:['clinical-medicine','clinical-research','health-data','public-health','population-health','oncology','mental-health','medical-education','medical-devices','regulatory-affairs','regulatory','immunology','neuroscience'],imaging:['medical-imaging','bioimaging','computer-vision'],research:['general','research-data','scientific-research','scientific-computing','statistics','data-science','data-visualization','laboratory-informatics','research-funding','software-development','software-engineering','developer-tools','computational-science','software-tools','system-monitoring','science-communication','science','biology','microbiology','materials-science','astrodynamics','meta','web','immunoinformatics']}
      let rows=ordered.filter(r=>(!q||search.get(r.id).includes(q))&&(type==='all'||r.type===type)&&(theme==='all'||caps(r).some(c=>(themes[theme]??[]).includes(c.domain)))&&(domain==='all'||caps(r).some(c=>c.domain===domain&&(subdomain==='all'||c.subdomain===subdomain))))
      if(sort==='name')rows=rows.slice().sort((a,b)=>name(a).localeCompare(name(b))||stable(a,b))
      if(sort==='stars')rows=rows.slice().sort((a,b)=>knownDesc(facts.get(a.id).stars,facts.get(b.id).stars)||stable(a,b))
      if(sort==='quality')rows=rows.slice().sort((a,b)=>knownDesc(scores.get(a.id),scores.get(b.id))||stable(a,b))
      if(sort==='default'&&q){const relevance=r=>r.id.toLowerCase()===q||name(r).toLowerCase()===q?1000:name(r).toLowerCase().startsWith(q)?100:name(r).toLowerCase().includes(q)?50:purpose(r).toLowerCase().includes(q)?10:1;rows=rows.slice().sort((a,b)=>relevance(b)-relevance(a)||((scores.get(b.id)??0)-(scores.get(a.id)??0))*0.05||stable(a,b))}
      const pages=Math.max(1,Math.ceil(rows.length/24)),page=Math.min(Number(rawPage),pages-1)
      return {entries:rows.slice(page*24,page*24+24).map(summary),total:rows.length,page,pages}
    },
    facets(){const domains=new Map();for(const r of entries)for(const c of caps(r)){if(!c.domain)continue;if(!domains.has(c.domain))domains.set(c.domain,new Set());if(c.subdomain)domains.get(c.domain).add(c.subdomain)}return {domains:[...domains].sort(([a],[b])=>a.localeCompare(b)).map(([domain,subs])=>({domain,subdomains:[...subs].sort()})),...this.status}},
    detail(id){const r=rowsById.get(id);if(!r)return null;const q=catalog.quality[id]??{};return {...summary(r),desc:purpose(r),install:pick(r.install,['installability','kind','specifier']),capabilities:caps(r),userCard:userCards.get(id)??null,serverToolCount:r.type==='mcp'?(serverToolCounts.get(serverKeyOf(r))??1):1,quality:{judge:q.judge??null,installObservation:q.installObservation??null}}},
  }
}
