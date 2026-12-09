import {createHash} from 'node:crypto'
import {stableJson} from './stable-json.js'

const snapshots=new WeakMap<object,string>()
export function snapshotDigest(value:unknown):string {
 const previous=value!==null&&typeof value==='object'?snapshots.get(value):undefined
 return previous??createHash('sha256').update(stableJson(value)).digest('hex')
}
/** Only explicitly deep-frozen JSON snapshots are memoized. Mutable callers retain fresh hashing. */
export function freezeDigestSnapshot<T extends object>(value:T):T {
 if(snapshots.has(value))return value
 const digest=snapshotDigest(value),seen=new Set<object>(),freeze=(v:unknown)=>{
  if(!v||typeof v!=='object'||seen.has(v))return
  seen.add(v);for(const child of Object.values(v))freeze(child);Object.freeze(v)
 }
 freeze(value);snapshots.set(value,digest);return value
}
