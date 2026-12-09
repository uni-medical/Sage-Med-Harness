import {createHash} from 'node:crypto'
import {open,readFile,lstat,mkdir,writeFile,rename,unlink,type FileHandle} from 'node:fs/promises'
import {dirname,resolve,basename} from 'node:path'
import {fileURLToPath} from 'node:url'
import {snapshotDigest} from '../shared/snapshot-digest.js'

interface Span {offset:number;length:number;sha256:string;order:number}
interface Archive {sha256:string;size:number;header:Record<string,unknown>;groups:Record<string,Record<string,Span>>}
export interface DirectoryRecordIndex {
 schemaVersion:1;artifact:'dsh-med-directory-record-index';registryDigest:string
 dependency:Archive;evidence:Archive;sourceLookup:Record<string,string[]>
 receipts:Array<{path:string;sha256:string}>
}
const sha=(b:Uint8Array|string)=>createHash('sha256').update(b).digest('hex')
const hashPattern=/^[a-f0-9]{64}$/
import {PACKAGE_ROOT} from '../shared/paths.js'
export const defaultDirectoryIndexPath=()=>resolve(PACKAGE_ROOT,'dist/indexes/record-index-current.json')

/** Structural UTF-8 byte scanner; records are individually JSON-parsed, never regex-extracted. */
export function scanArchive(bytes:Buffer,keys:Record<string,(value:any)=>string>):Archive {
 let p=0
 const ws=()=>{while([32,9,10,13].includes(bytes[p]??-1))p++}
 const stringEnd=()=>{if(bytes[p++]!==34)throw Error('expected JSON string');while(p<bytes.length){const c=bytes[p++]!;if(c===92)p++;else if(c===34)return}throw Error('unterminated JSON string')}
 const valueEnd=()=>{
  if(bytes[p]===34){stringEnd();return}
  if(bytes[p]===123||bytes[p]===91){const stack=[bytes[p++]===123?125:93];while(stack.length&&p<bytes.length){const c=bytes[p];if(c===34){stringEnd();continue}p++;if(c===123||c===91)stack.push(c===123?125:93);else if(c===125||c===93){if(stack.pop()!==c)throw Error('unbalanced JSON')}}if(stack.length)throw Error('incomplete JSON');return}
  while(p<bytes.length&&![44,93,125,32,9,10,13].includes(bytes[p]!))p++
 }
 const header:Record<string,unknown>={},groups:Archive['groups']={},seen=new Set<string>()
 ws();if(bytes[p++]!==123)throw Error('archive must be an object');ws()
 while(bytes[p]!==125){
  const start=p;stringEnd();const key=JSON.parse(bytes.subarray(start,p).toString('utf8')) as string
  if(seen.has(key))throw Error('duplicate archive property');seen.add(key);ws();if(bytes[p++]!==58)throw Error('missing JSON colon');ws()
  if(Object.hasOwn(keys,key)){
   if(bytes[p++]!==91)throw Error('archive group must be array');ws();const group:Record<string,Span>=Object.create(null);let order=0
   while(bytes[p]!==93){const offset=p;valueEnd();const part=bytes.subarray(offset,p),record=JSON.parse(part.toString('utf8')),id=keys[key]!(record)
    if(typeof id!=='string'||!id||Object.hasOwn(group,id))throw Error('invalid/duplicate indexed identity')
    group[id]={offset,length:p-offset,sha256:sha(part),order:order++};ws();if(bytes[p]===93)break;if(bytes[p++]!==44)throw Error('missing JSON comma');ws();if(bytes[p]===93)throw Error('trailing JSON comma')
   }p++;groups[key]=group
  }else{const start=p;valueEnd();header[key]=JSON.parse(bytes.subarray(start,p).toString('utf8'))}
  ws();if(bytes[p]===125)break;if(bytes[p++]!==44)throw Error('missing JSON comma');ws();if(bytes[p]===125)throw Error('trailing JSON comma')
 }
 if(bytes[p++]!==125)throw Error('incomplete archive');ws();if(p!==bytes.length)throw Error('trailing archive bytes')
 for(const key of Object.keys(keys))if(!groups[key])throw Error('missing archive group')
 return {sha256:sha(bytes),size:bytes.length,header,groups}
}
async function regular(path:string){const s=await lstat(path);if(!s.isFile()||s.isSymbolicLink())throw Error('index input must be a regular file');return s}
const signature=(s:{size:number;mtimeMs:number;ctimeMs:number;ino:number;dev:number})=>`${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.ino}:${s.dev}`
async function bytesAt(h:FileHandle,span:Span){
 if(!Number.isSafeInteger(span.offset)||span.offset<0||!Number.isSafeInteger(span.length)||span.length<1||span.length>128e6||!hashPattern.test(span.sha256))throw Error('invalid index span')
 const bytes=Buffer.alloc(span.length);let read=0
 while(read<bytes.length){const r=await h.read(bytes,read,bytes.length-read,span.offset+read);if(!r.bytesRead)throw Error('short indexed read');read+=r.bytesRead}
 if(sha(bytes)!==span.sha256)throw Error('indexed record digest mismatch');return JSON.parse(bytes.toString('utf8'))
}
/** Both real writer protocols must bind the current canonical bytes; this is not a semantic audit. */
export function directoryIndexReceiptBinds(r:any,dependencySha256:string,evidenceSha256:string):boolean {
 if(r?.status==='migrated-additive-catalog')return r.afterBundleSha256===dependencySha256&&r.afterEvidenceSha256===evidenceSha256&&r.originalAnalysesUnchanged===true&&r.originalModelArchivesUnchanged===true&&r.reviewAncestorsVerified===true&&r.modelRequests===0&&r.sourceRequests===0&&r.runtimeVerified===false&&r.externalPublication===false&&hashPattern.test(r.beforeRegistryDigest)&&hashPattern.test(r.registryDigest)&&r.beforeRegistryDigest!==r.registryDigest
 if(r?.status==='published-retained-local-candidates')return r.afterBundleSha256===dependencySha256&&r.afterEvidenceSha256===evidenceSha256
 return r?.status==='published-local-candidates'&&r.acceptancePolicy==='conservative-source-candidates-v1'
  &&r.bundleDigest===dependencySha256&&r.evidenceDigest===evidenceSha256&&r.allSelectedClaimsRetained===true
  &&Number.isSafeInteger(r.selectedEntries)&&r.selectedEntries>0&&Number.isSafeInteger(r.selectedClaims)&&r.selectedClaims>0
  &&Number.isSafeInteger(r.offlineDiscoveryChecks)&&r.offlineDiscoveryChecks>=r.selectedEntries
  &&Number.isSafeInteger(r.proposals)&&r.proposals>=r.selectedClaims&&r.offlineIntegrityPassed===r.proposals
  &&r.runtimeVerified===false&&r.externalPublication===false
}
export async function buildDirectoryRecordIndex(registryDigest:string,dependencyPath:string,evidencePath:string,receipts:string[]=[]):Promise<DirectoryRecordIndex>{
 const load=async(path:string,keys:Record<string,(value:any)=>string>)=>{const before=await regular(path),bytes=await readFile(path),archive=scanArchive(bytes,keys);if(signature(before)!==signature(await regular(path)))throw Error('archive changed during indexing');return {archive,bytes}}
 const dependency=(await load(dependencyPath,{analyses:a=>a.context.entry.id})).archive
 const {archive:evidence,bytes}=await load(evidencePath,{modelArtifacts:a=>a.sha256,sourceSnapshots:a=>a.id}),sourceLookup:Record<string,string[]>=Object.create(null)
 if(dependency.header.registryDigest!==registryDigest||evidence.header.registryDigest!==registryDigest||dependency.header.artifact!=='dsh-med-llm-dependencies'||evidence.header.artifact!=='dsh-med-relation-evidence'||dependency.header.schemaVersion!==1||evidence.header.schemaVersion!==1)throw Error('stale index inputs')
 // Existing writers emit stable JSON. Noncanonical inputs remain supported by the full reader.
 if(evidence.header.dependencyBundleDigest!==dependency.sha256)throw Error('indexed dependency archive must have canonical bytes matching evidence binding')
 for(const [id,s]of Object.entries(evidence.groups.sourceSnapshots!)){const r=JSON.parse(bytes.subarray(s.offset,s.offset+s.length).toString('utf8'));for(const ref of r.originalReferences){const key=JSON.stringify([ref,r.sha256]);(sourceLookup[key]??=[]).push(id)}}
 const bindings=[];for(const path of receipts){await regular(path);const bytes=await readFile(path),r=JSON.parse(bytes.toString('utf8'));if(!directoryIndexReceiptBinds(r,dependency.sha256,evidence.sha256))throw Error('activation receipt does not bind current archives');bindings.push({path:resolve(path),sha256:sha(bytes)})}
 return {schemaVersion:1,artifact:'dsh-med-directory-record-index',registryDigest,dependency,evidence,sourceLookup,receipts:bindings}
}
export async function writeDirectoryRecordIndex(index:DirectoryRecordIndex,pointer=defaultDirectoryIndexPath(),guard?:{expectedPointerDigest:string|null;beforeCommit:()=>Promise<void>}){
 const dir=dirname(pointer);await mkdir(dir,{recursive:true});const info=await lstat(dir);if(!info.isDirectory()||info.isSymbolicLink())throw Error('index directory must be real')
 const lockPath=pointer+'.writer-lock.json',token=sha(`${process.pid}:${Date.now()}:${Math.random()}`)
 const lock=await open(lockPath,'wx');try{await lock.writeFile(JSON.stringify({pid:process.pid,token}))}finally{await lock.close()}
 try{
 const assertPointer=async()=>{if(!guard)return;let actual:string|null=null;try{await regular(pointer);actual=sha(await readFile(pointer))}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}if(actual!==guard.expectedPointerDigest)throw Error('index pointer changed during finalization')}
 await assertPointer()
 const text=JSON.stringify(index),digest=sha(text),file=`record-index-${digest}.json`,path=resolve(dir,file)
 try{await writeFile(path,text,{flag:'wx'})}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||sha(await readFile(path))!==digest)throw e}
 if(guard)await guard.beforeCommit();await assertPointer()
 const temporary=pointer+`.${process.pid}.tmp`;await writeFile(temporary,JSON.stringify({schemaVersion:1,file,sha256:digest})+'\n',{flag:'wx'});await rename(temporary,pointer)
 return {pointer,file:path,sha256:digest,bytes:Buffer.byteLength(text),records:Object.fromEntries(['dependency','evidence'].map(k=>[k,Object.fromEntries(Object.entries(index[k as 'dependency'|'evidence'].groups).map(([g,r])=>[g,Object.keys(r).length]))]))}
 }finally{const current=JSON.parse(await readFile(lockPath,'utf8'));if(current.token!==token)throw Error('index lock ownership changed');await unlink(lockPath)}
}
export async function openDirectoryRecordIndex(registryDigest:string,dependencyPath:string,evidencePath:string,pointer=defaultDirectoryIndexPath()){
 let p:any;try{await regular(pointer);p=JSON.parse(await readFile(pointer,'utf8'))}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw e}
 if(p.schemaVersion!==1||typeof p.file!=='string'||basename(p.file)!==p.file||!/^record-index-[a-f0-9]{64}\.json$/.test(p.file)||!hashPattern.test(p.sha256))throw Error('invalid record index pointer')
 const file=resolve(dirname(pointer),p.file);if((await regular(file)).size>32e6)throw Error('oversize record index');const text=await readFile(file,'utf8');if(sha(text)!==p.sha256)throw Error('record index manifest digest mismatch')
 const index=JSON.parse(text) as DirectoryRecordIndex
 if(index.schemaVersion!==1||index.artifact!=='dsh-med-directory-record-index'||index.registryDigest!==registryDigest)throw Error('stale directory record index; rebuild index or explicitly select full archive mode')
 const handles:FileHandle[]=[],before:string[]=[]
 try{
  // Full streaming hashes on every query. Timestamp-only freshness never authorizes a hit.
  for(const [path,a]of [[dependencyPath,index.dependency],[evidencePath,index.evidence]] as const){await regular(path);const h=await open(path,'r');handles.push(h);const stat=await h.stat();before.push(signature(stat));if(stat.size!==a.size)throw Error('stale directory index size');const hash=createHash('sha256');for await(const b of h.createReadStream({autoClose:false,start:0,highWaterMark:1024*1024}))hash.update(b);if(hash.digest('hex')!==a.sha256)throw Error('stale directory index archive digest')}
  for(const r of index.receipts){await regular(r.path);if(sha(await readFile(r.path))!==r.sha256)throw Error('stale activation receipt binding')}
  const read=async(kind:'dependency'|'evidence',group:string,ids:string[])=>{const h=handles[kind==='dependency'?0:1]!,a=index[kind],records=[];for(const id of new Set(ids)){const s=a.groups[group]?.[id];if(s){if(s.offset+s.length>a.size)throw Error('index span outside archive');records.push({value:await bytesAt(h,s),order:s.order})}}return records.sort((a,b)=>a.order-b.order).map(r=>r.value)}
  return {index,read,async close(){try{for(let n=0;n<handles.length;n++)if(signature(await handles[n]!.stat())!==before[n])throw Error('archive changed during indexed query')}finally{await Promise.all(handles.map(h=>h.close()))}}}
 }catch(e){await Promise.all(handles.map(h=>h.close()));throw e}
}
