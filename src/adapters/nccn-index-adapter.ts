import {parseDocument,visit,isAlias} from 'yaml'
import {interfaceTextDigest,type InterfaceContractStore} from '../relations/interface-contracts.js'
import type {CapabilityRegistry} from '../relations/capability-registry.js'

/** Local conversion policy for one pinned producer/consumer pair; no network or upstream execution. */
export const nccnIndexAdapter={
  id:'nccn-guideline-index-v1',
  from:'mcp:gscfwid/nccn_guidelines_mcp/get_index',to:'mcp:gscfwid/nccn_guidelines_mcp/download_pdf',
  repository:'https://github.com/gscfwid/NCCN_guidelines_MCP',revision:'dcc65a6392a67ba26eab697c1d87f446dc1cfc21',
  sourcePath:'server.py',sourceSha256:'c4f675f2676daceaf1c7d79643a01f16124ab13a0989d86935c94a59ed5979f6',
  outputPath:'/nccn_guidelines/*/guidelines/*/url',inputPath:'/url',
  selection:{kind:'nccn-category-title',match:'exactly-one'},
  inputLayer:'handler-result',transportEnvelope:'unverified',
  urlPolicy:{protocol:'https:',hosts:['nccn.org','www.nccn.org'],credentials:false,fragment:false},
  limits:{bytes:300000,nodes:10000,depth:20,categories:200,guidelines:1000},
} as const

export function nccnAdapterSource(from:string,to:string,registry:CapabilityRegistry,store:InterfaceContractStore){
  if(from!==nccnIndexAdapter.from||to!==nccnIndexAdapter.to)return null
  for(const id of [from,to]){const e=registry.implementations.find(e=>e.id===id);if(!e||e.source.repository.toLowerCase()!==nccnIndexAdapter.repository.toLowerCase()||e.source.revision!==nccnIndexAdapter.revision)return null}
  return store.snapshots.find(s=>s.repository.toLowerCase()===nccnIndexAdapter.repository.toLowerCase()&&s.revision===nccnIndexAdapter.revision&&s.source===`${nccnIndexAdapter.repository}/blob/${nccnIndexAdapter.revision}/${nccnIndexAdapter.sourcePath}`&&s.sha256===nccnIndexAdapter.sourceSha256&&interfaceTextDigest(s.content)===s.sha256)??null
}

export function nccnAdapterDiscovery(from:string,to:string,registry:CapabilityRegistry,store:InterfaceContractStore){
  const s=nccnAdapterSource(from,to,registry,store);if(!s)return null
  const chunks=['@mcp.tool()\nasync def get_index() -> str:','index_path = current_dir / GUIDELINES_INDEX_FILE',"with open(index_path, 'r', encoding='utf-8') as f:\n            content = f.read()",'return content','return yaml.safe_load(f)','if "nccn_guidelines" in guidelines_data:\n        for category_data in guidelines_data["nccn_guidelines"]:\n            category = category_data.get("category", "Unknown Category")\n            guidelines = category_data.get("guidelines", [])','for guideline in guidelines:\n                title = guideline.get("title", "Unknown Title")\n                url = guideline.get("url", "No URL")','@mcp.tool()\nasync def download_pdf(url: str) -> str:']
  if(chunks.some(q=>q.length<8||q.length>1200||!s.content.includes(q)))throw Error('pinned NCCN adapter evidence fixture changed')
  return {...nccnIndexAdapter,decode:{kind:'source-adapter',adapterId:nccnIndexAdapter.id,path:''},transform:'select-one',evidence:chunks.map(quote=>({snapshotId:s.id,quote})),implementation:nccnAdapterImplementation(),preconditions:['Use only a successful raw YAML handler result; reject error text and malformed or unsupported YAML.','The caller must select one exact category and title; zero or multiple matching records are errors.','The selected URL must satisfy the local HTTPS NCCN host policy. Authentication, download access, runtime envelopes and PDF results remain unverified.'],runtimeVerified:false}
}

const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x)
function label(x:unknown,name:string):string{if(typeof x!=='string'||!x.trim()||x.length>500||/[\u0000-\u001f\u007f]/.test(x))throw Error(`NCCN adapter: invalid ${name}`);return x}
function urlValue(x:unknown):string{
  if(typeof x!=='string'||x.length>4096||x.trim()!==x||/[\s\\\u0000-\u001f]/.test(x))throw Error('NCCN adapter: invalid URL')
  let url:URL;try{url=new URL(x)}catch{throw Error('NCCN adapter: invalid URL')}
  if(url.protocol!=='https:'||!nccnIndexAdapter.urlPolicy.hosts.some(h=>h===url.hostname)||url.port||url.username||url.password||url.hash)throw Error('NCCN adapter: URL violates local HTTPS NCCN host policy')
  return x
}

/** Synthetic/local handler-result preview only. Returns one parameter; never calls download_pdf. */
export function selectNccnGuideline(raw:unknown,selection:unknown){
  if(typeof raw!=='string'||Buffer.byteLength(raw,'utf8')>nccnIndexAdapter.limits.bytes||!raw.trim()||/^\s*Error\b/i.test(raw))throw Error('NCCN adapter: expected bounded successful raw YAML handler result')
  if(!object(selection)||Object.keys(selection).length!==2||!Object.keys(selection).every(k=>['category','title'].includes(k)))throw Error('NCCN adapter: exact category/title selection is required')
  const selectedCategory=label(selection.category,'selected category'),selectedTitle=label(selection.title,'selected title')
  const doc=parseDocument(raw,{strict:true,uniqueKeys:true,merge:false,schema:'core',version:'1.2'})
  if(doc.errors.length||doc.warnings.length)throw Error('NCCN adapter: malformed or unsupported YAML')
  let nodes=0
  visit(doc,(_key,node,path)=>{if(++nodes>nccnIndexAdapter.limits.nodes||path.length>nccnIndexAdapter.limits.depth)throw Error('NCCN adapter: YAML structure budget exceeded');if(isAlias(node)||(node&&typeof node==='object'&&(('anchor' in node&&node.anchor)||('tag' in node&&node.tag))))throw Error('NCCN adapter: YAML aliases, anchors and explicit tags are unsupported')})
  const root:unknown=doc.toJS({mapAsMap:true,maxAliasCount:0})
  if(!(root instanceof Map)||root.has('error')||!Array.isArray(root.get('nccn_guidelines'))||root.get('nccn_guidelines').length>nccnIndexAdapter.limits.categories)throw Error('NCCN adapter: invalid guidelines index root')
  const matches:Array<{category:string;title:string;url:string}>=[];let count=0
  for(const group of root.get('nccn_guidelines')){
    if(!(group instanceof Map)||!Array.isArray(group.get('guidelines')))throw Error('NCCN adapter: invalid category record')
    const category=label(group.get('category'),'category')
    for(const item of group.get('guidelines')){
      if(++count>nccnIndexAdapter.limits.guidelines)throw Error('NCCN adapter: guideline count budget exceeded')
      if(!(item instanceof Map))throw Error('NCCN adapter: invalid guideline record')
      const title=label(item.get('title'),'title'),url=urlValue(item.get('url'))
      if(category===selectedCategory&&title===selectedTitle)matches.push({category,title,url})
    }
  }
  if(matches.length!==1)throw Error(`NCCN adapter: selection must match exactly one guideline; found ${matches.length}`)
  const chosen=matches[0]!
  return {adapterId:nccnIndexAdapter.id,inputLayer:'handler-result' as const,selection:{category:chosen.category,title:chosen.title},arguments:{url:chosen.url},executed:false,runtimeVerified:false,externalPublication:false}
}

/** Source supplied to the reviewer as LOCAL implementation evidence, never as an upstream quotation. */
export function nccnAdapterImplementation(){
  const code=["import {parseDocument,visit,isAlias} from 'yaml'",'const nccnIndexAdapter='+JSON.stringify(nccnIndexAdapter),'const object='+object.toString(),label.toString(),urlValue.toString(),selectNccnGuideline.toString()].join('\n')
  return {scope:'local adapter implementation and policy; not upstream behavior or runtime observation',language:'JavaScript',module:'nccn-index-adapter',sha256:interfaceTextDigest(code),code}
}
