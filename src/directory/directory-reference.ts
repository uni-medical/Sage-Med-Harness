import type {CapabilityRegistry} from '../relations/capability-registry.js'
import {resolveBundledEntryAlias} from '../entry/entry-aliases.js'

export class DirectoryReferenceError extends Error {
  readonly code='unknown-directory-reference'
  readonly automaticResolution=false
  constructor(readonly requestedId:string,readonly suggestions:Array<{id:string;name:string;type:string;source:{repository:string;revision:string};status:'catalog-candidate-only';commands:{companions:string[];relations:string[]}}>){
    super(`unknown Entry or capability: ${requestedId}${suggestions.length?'. Current catalog candidates require explicit selection: '+suggestions.map(s=>s.id).join(', '):''}`)
    this.name='DirectoryReferenceError'
  }
}

/** Exact identity lookup (with deduplicated verified-clone alias fallback). */
export function requireDirectoryReference(registry:CapabilityRegistry,id:string){
  if(typeof id!=='string'||!id.trim()||id.length>1200||/[\u0000-\u001f\u007f-\u009f]/.test(id))throw Error('invalid directory reference')
  const capability=registry.capabilities.find(c=>c.id===id),entry=registry.implementations.find(e=>e.id===(capability?.implementationId??id))
  if(entry)return {entry,capability:capability??null}
  const aliasTarget=resolveBundledEntryAlias(id)
  if(aliasTarget&&aliasTarget!==id){
    const aliased=registry.implementations.find(e=>e.id===aliasTarget)
    if(aliased)return {entry:aliased,capability:null}
  }
  const match=id.match(/^(skill|mcp|cli|dsh-plugin):([^/]+)\/([^/]+)\/(.+)$/),suffix=match?.[4],hash=suffix?.match(/-([a-f0-9]{8})$/)?.[1],name=suffix?.replace(/-[a-f0-9]{8}$/,'').toLowerCase()
  const prefix=match?`${match[1]}:${match[2]}/${match[3]}/`.toLowerCase():null
  const suggestions=prefix?registry.implementations.filter(e=>e.id.toLowerCase().startsWith(prefix)).map(e=>({e,score:(hash&&e.id.endsWith('-'+hash)?10:0)+(name&&e.name.toLowerCase()===name?5:0)})).filter(x=>x.score>0).sort((a,b)=>b.score-a.score||a.e.id.localeCompare(b.e.id)).slice(0,5).map(({e})=>({id:e.id,name:e.name,type:e.type,source:e.source,status:'catalog-candidate-only' as const,commands:{companions:['dsh-med','companions',e.id,'--json'],relations:['dsh-med','relations',e.id,'--json']}})):[]
  throw new DirectoryReferenceError(id,suggestions)
}
