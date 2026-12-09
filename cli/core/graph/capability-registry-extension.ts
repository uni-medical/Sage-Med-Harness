import {createHash} from 'node:crypto'
import {parseCapabilityRegistry,type CapabilityRegistry} from './capability-registry.js'
import {stableJson} from '../shared/stable-json.js'
import {gzipSync,gunzipSync} from 'node:zlib'

const digest=(value:unknown)=>createHash('sha256').update(stableJson(value)).digest('hex')
export interface RegistryAncestor {registryDigest:string;encoding:'gzip-base64';content:string}
export function archiveRegistryAncestor(registry:CapabilityRegistry):RegistryAncestor {
  parseCapabilityRegistry(registry)
  return{registryDigest:digest(registry),encoding:'gzip-base64',content:gzipSync(stableJson(registry)).toString('base64')}
}

/** An additive catalog extension cannot change any previously reviewed identity or contract. */
export function assertAdditiveRegistryExtension(previous:CapabilityRegistry,current:CapabilityRegistry):void {
  parseCapabilityRegistry(previous);parseCapabilityRegistry(current)
  if(previous.implementations.length>=current.implementations.length)throw Error('registry extension must add implementations')
  for(const key of ['implementations','capabilities','relations','bindings'] as const){
    const next=new Map<string,string>(current[key].map(row=>[row.id,digest(row)]))
    for(const row of previous[key])if(next.get(row.id)!==digest(row))throw Error(`registry extension changed historical ${key}: ${row.id}`)
  }
  const unresolved=new Set(current.unresolved.map(digest))
  for(const row of previous.unresolved)if(!unresolved.has(digest(row)))throw Error('registry extension removed an unresolved source reference')
}

/** Keep complete, hash-replayable ancestor snapshots; never rewrite an old review identity. */
export function validateRegistryAncestors(raw:unknown,current:CapabilityRegistry):Set<string>{
  if(raw===undefined)return new Set<string>()
  if(!Array.isArray(raw)||raw.length<1||raw.length>20)throw Error('invalid registry ancestor archive')
  const seen=new Set<string>()
  for(const value of raw){
    if(!value||typeof value!=='object'||Object.keys(value).sort().join(',')!=='content,encoding,registryDigest'||value.encoding!=='gzip-base64'||typeof value.registryDigest!=='string'||!/^[a-f0-9]{64}$/.test(value.registryDigest)||typeof value.content!=='string'||value.content.length>16*1024*1024)throw Error('invalid registry ancestor encoding')
    const bytes=Buffer.from(value.content,'base64')
    if(bytes.toString('base64')!==value.content)throw Error('noncanonical registry ancestor encoding')
    const ancestor=parseCapabilityRegistry(JSON.parse(gunzipSync(bytes,{maxOutputLength:64*1024*1024}).toString('utf8')))
    const id=digest(ancestor);if(id!==value.registryDigest)throw Error('registry ancestor digest mismatch')
    assertAdditiveRegistryExtension(ancestor,current)
    if(seen.has(id))throw Error('duplicate registry ancestor');seen.add(id)
  }
  return seen
}
