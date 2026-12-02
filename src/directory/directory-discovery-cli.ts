// LOCKED: false
import {loadCliCapabilityRegistry as loadCapabilityRegistry} from '../catalog/cli-inventory.js'
import {applyRegistryEdits} from '../entry/entry-edit-policy.js'
import {loadDiscoveryArchive} from './directory-discovery-archive.js'
import {requireDirectoryReference} from './directory-reference.js'
import {searchComponents} from '../search/search.js'
import {entryIndexResult,loadBoundEntrySlice} from '../entry/entry-index.js'
import {catalogResultForPlatform,loadCatalog} from '../catalog/catalog.js'
import {directoryDiscovery,discoveryLimits,type DiscoveryLimits} from './directory-discovery.js'
import type {ComponentType,SearchResult} from '../catalog/marketplace-types.js'
import {readFile,writeFile} from 'node:fs/promises'
import {freezeDigestSnapshot} from '../shared/snapshot-digest.js'
import {buildTaskSelectionRequest,parseTaskSelectionDecision,taskSelectionPrompt,type TaskSelectionDecision} from './directory-task-selection.js'
import {buildCapabilityRetrievalIndex,retrieveCapabilities,retrievalSearchReport} from '../search/capability-retrieval.js'

/** 数据：原 discover 参数；算法：验证查询、视图与读取范围，拒绝执行选项。 */
export function parseDiscoveryArguments(args:string[]){
 let query:string|undefined,type:ComponentType|undefined,json=false,timings=false,ranking:'legacy'|'task-relevance'|'ontology-rrf'='legacy',archiveMode:'auto'|'full'='auto',candidatePool=20,selectionRequest:string|undefined,selectionResponse:string|undefined;const limits:Partial<DiscoveryLimits>={},seen=new Set<string>()
 const names:Record<string,keyof DiscoveryLimits>={'--limit':'limit','--max-depth':'maxDepth','--max-entries':'maxEntries','--max-edges':'maxEdges'}
 for(let i=0;i<args.length;i++){
  const a=args[i]!
  if(a==='--json'){if(json)throw Error('duplicate --json');json=true;continue}
  if(a==='--timings'){if(timings)throw Error('duplicate --timings');timings=true;continue}
  if(['--ranking','--archive-mode','--candidate-pool','--selection-request','--selection-response'].includes(a)){
   if(seen.has(a))throw Error('duplicate '+a);seen.add(a);const v=args[++i];if(!v||v.startsWith('--'))throw Error(a+' requires a value')
   if(a==='--ranking'){if(v!=='legacy'&&v!=='task-relevance'&&v!=='ontology-rrf')throw Error('invalid ranking');ranking=v}
   if(a==='--archive-mode'){if(v!=='auto'&&v!=='full')throw Error('invalid archive mode');archiveMode=v}
   if(a==='--candidate-pool'){if(!/^\d+$/.test(v)||Number(v)<1||Number(v)>100)throw Error('candidate pool must be 1-100');candidatePool=Number(v)}
   if(a==='--selection-request')selectionRequest=v
   if(a==='--selection-response')selectionResponse=v
   continue
  }
  if(a==='--type'||names[a]){
   if(seen.has(a))throw Error('duplicate '+a);seen.add(a);const value=args[++i];if(!value||value.startsWith('--'))throw Error(a+' requires a value')
   if(a==='--type'){if(!['skill','mcp','cli','dsh-plugin'].includes(value))throw Error('invalid discover type');type=value as ComponentType}else{if(!/^\d+$/.test(value))throw Error('invalid discover limit');limits[names[a]!]=Number(value)}
  }else if(a.startsWith('--'))throw Error('unknown discover option: '+a)
  else if(query!==undefined)throw Error('discover requires one quoted query or exact Entry/capability ID')
  else query=a
 }
 if(!query||!query.trim()||query.length>1200||/[\u0000-\u001f\u007f-\u009f]/.test(query))throw Error('discover requires one bounded query or exact Entry/capability ID')
 if(selectionRequest&&selectionResponse)throw Error('export selection request and apply response are separate commands')
 if((selectionRequest||selectionResponse)&&/^(?:skill|mcp|cli|dsh-plugin|cap):/.test(query))throw Error('task selection requires a task query, not an exact ID')
 return {query:query.trim(),type,json,limits:discoveryLimits(limits),timings,ranking,archiveMode,candidatePool,selectionRequest,selectionResponse}
}
/** 数据：只读检索请求和当前目录；算法：复用原召回与档案核验，按编辑策略约束可选候选。 */
export async function discoverCommand(args:string[]){
 const started=performance.now(),phases:Record<string,number>={},mark=(name:string)=>{const now=performance.now();phases[name]=now-started-Object.values(phases).reduce((a,b)=>a+b,0)}
 const options=parseDiscoveryArguments(args),registry=freezeDigestSnapshot(await loadCapabilityRegistry()),exact=/^(?:skill|mcp|cli|dsh-plugin|cap):/.test(options.query);mark('registryMs')
 const entry=exact?requireDirectoryReference(registry,options.query).entry:undefined
 if(entry&&applyRegistryEdits(registry).searchExcludedEntryIds?.includes(entry.id))throw Error('Entry excluded from search: '+entry.id)
 if(entry&&options.type&&entry.type!==options.type)throw Error('discover --type does not match exact Entry')
 const selectionEnabled=Boolean(options.selectionRequest||options.selectionResponse)
 const retrievalIndex=!entry&&options.ranking==='ontology-rrf'?buildCapabilityRetrievalIndex(registry):undefined
 const retrievalBaseline=retrievalIndex?await searchComponents(options.query,{ranking:'task-relevance',limit:selectionEnabled?options.candidatePool:Math.max(20,options.limits.limit),...(options.type?{types:[options.type]}:{}),remote:false,groupMcpProviders:false,configuredEnvRefs:[]}):undefined
 const retrieval=retrievalIndex?retrieveCapabilities(retrievalIndex,options.query,{limit:selectionEnabled?options.candidatePool:options.limits.limit,...(options.type?{types:[options.type]}:{}),baseline:retrievalBaseline!.results}):undefined
 let report=entry?undefined:retrievalIndex&&retrieval?retrievalSearchReport(retrievalIndex,retrieval):await searchComponents(options.query,{ranking:options.ranking==='ontology-rrf'?'task-relevance':options.ranking,limit:selectionEnabled?options.candidatePool:options.limits.limit,...(options.type?{types:[options.type]}:{}),remote:false,groupMcpProviders:false,configuredEnvRefs:[]});mark('searchMs')
 let rootIds=entry?[entry.id]:report!.results.map(r=>{requireDirectoryReference(registry,r.id);return r.id})
 let selection:TaskSelectionDecision|undefined
 if(!rootIds.length){const result={...directoryDiscovery(registry,undefined,undefined,{query:options.query,mode:'query',rootIds:[],limits:options.limits,...(report?{search:report}:{})}),...(retrieval?{retrieval}:{})};process.stdout.write(options.json?JSON.stringify(result,null,2)+'\n':'未找到本地目录结果；可调整检索词。\n'+(retrieval?.diagnostics.crossLanguageRewriteSuggested?'可按同一问题尝试英文操作或数据词；当前查询不能证明不存在合适工具。\n':''));return}
 const {bundle,store,entryIds}=await loadDiscoveryArchive(registry,rootIds,options.limits,options.archiveMode==='full'?{indexPath:false}:{})
 if(bundle)freezeDigestSnapshot(bundle);mark('archiveAndProofMs')
 if(selectionEnabled){
  const contexts=[];for(let n=0;n<rootIds.length;n+=10)contexts.push(...directoryDiscovery(registry,bundle,store,{query:options.query,mode:'query',rootIds:rootIds.slice(n,n+10),limits:{...options.limits,limit:10}}).roots)
  const request=buildTaskSelectionRequest(registry,options.query,report!.results,contexts,{maxCandidates:options.candidatePool,maxSelected:options.limits.limit})
  if(options.selectionRequest){await writeFile(options.selectionRequest,JSON.stringify({request,prompt:taskSelectionPrompt(request)},null,2)+'\n',{flag:'wx'});process.stdout.write(JSON.stringify({status:'awaiting-model-selection',requestId:request.requestId,candidates:request.candidates.length,path:options.selectionRequest,networkRequests:0},null,2)+'\n');return}
  selection=parseTaskSelectionDecision(JSON.parse(await readFile(options.selectionResponse!,'utf8')),request)
  rootIds=selection.selected.map(s=>s.id);report={...report!,results:rootIds.map(id=>report!.results.find(r=>r.id===id)!)}
 }
 const entrySlice=registry.userInventory || registry.runtimeEntries?(await (await import('../catalog/cli-inventory.js')).loadCliEntryIndex()).entries.filter(entry=>entryIds.includes(entry.id)):await loadBoundEntrySlice(entryIds,registry.productIndexSha256)
 const [entries,catalog]=await Promise.all([entrySlice,loadCatalog()]),products=new Map(entries.map(e=>[e.id,e])),targets=new Map(catalog.map(e=>[e.install.specifier,e])),installation=new Map<string,SearchResult>()
 const scopedIds=new Set(entryIds)
 for(const e of registry.implementations.filter(e=>scopedIds.has(e.id))){
  const p=products.get(e.id);if(!p||p.source.repository.toLowerCase()!==e.source.repository.toLowerCase()||p.source.revision!==e.source.revision||p.componentId!==e.componentId)throw Error('discover product identity differs from capability registry: '+e.id)
  const item=entryIndexResult(p),target=p.trust==='formal'&&p.install?targets.get(p.install.source):undefined,current=target?catalogResultForPlatform(target,`${process.platform}-${process.arch}`,new Set()):undefined
  installation.set(e.id,current?{...item,installability:current.installability,requiredEnvRefs:current.requiredEnvRefs??[],requiresAllowUnreviewed:current.requiresAllowUnreviewed}:item)
 }
 mark('installationMs')
 const result={...directoryDiscovery(registry,bundle,store,{query:options.query,mode:entry?'exact-reference':'query',rootIds,installation,limits:options.limits,...(report?{search:report}:{})}),...(retrieval?{retrieval}:{}),archiveScope:{verification:'returned-context-artifacts-only',entryIds,fullCatalogAudit:false},...(selection?{taskSelection:{status:'model-selected-read-layer',decision:selection,runtimeVerified:false}}:{})};mark('assemblyMs')
 if(options.timings)process.stderr.write(JSON.stringify({kind:'directory-discovery-timings',phases,totalMs:performance.now()-started,ranking:options.ranking,archiveMode:options.archiveMode})+'\n')
 if(options.json){process.stdout.write(JSON.stringify(result,null,2)+'\n');return}
 process.stdout.write(`目录发现：${result.summary.roots} 个结果，${result.summary.companionEntries} 个配套 Entry；需要选择任务和核对 Profile。\n`)
 for(const root of result.roots){
  process.stdout.write(`\n${root.entry.name} (${root.entry.type})\n  ${root.entry.id}\n`)
  for(const edge of root.dependencyContext.edges){const target=root.dependencyContext.nodes.find(n=>n.entry.id===edge.to)!.entry;process.stdout.write(`  ${edge.relation} [${edge.necessity}${edge.supportRole?'; '+edge.supportRole:''}]: ${target.name}\n    ${edge.to}\n    条件：${edge.condition??'需核对具体任务'}\n    证据：${edge.id}\n`)}
  for(const r of root.dependencyContext.requirements)process.stdout.write(`  前提/资源 [${r.dependencyKind}; ${r.necessity}; ${r.relation}] ${r.toolHint}\n    条件：${r.condition}\n    证据：${r.id}\n`)
  for(const n of root.dependencyContext.nodes)if(n.configuration.requiredEnvRefs.length||n.configuration.requirements.length)process.stdout.write(`  配置 [${n.entry.id}；尚未检查]：${[...n.configuration.requiredEnvRefs,...n.configuration.requirements.map(r=>r.name)].join(', ')}\n`)
  for(const proof of root.evidenceIndex){process.stdout.write(`  ${proof.id}: 原文/档案 ${proof.integrityStatus}\n`);for(const c of proof.citations.slice(0,1))process.stdout.write(`    来源：${c.source}\n    引文：${c.quoteExcerpt.slice(0,240).replace(/\s+/g,' ')}\n`)}
  if(root.integrityHolds.length)process.stdout.write(`  ${root.integrityHolds.length} 条证据未通过，未作为配套展示。\n`)
  if(root.dependencyContext.truncated)process.stdout.write('  结果达到读取边界；请查 frontier 或调整范围。\n')
  process.stdout.write(`  查看：${JSON.stringify(root.commands.compose)}\n`)
 }
 process.stdout.write('\nProfile工具暴露、配置/输入和真实配对运行尚未检查；未推断执行顺序或参数连接。\n')
}
