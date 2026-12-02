import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {legacyStateUnavailable} from './legacy-state.js'

const clone=value=>JSON.parse(JSON.stringify(value))
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const retryable=new Set(['EPERM','EBUSY','EACCES'])
const sleeping=new Int32Array(new SharedArrayBuffer(4))
const error=(code,message,status=503)=>Object.assign(new Error(message),{code,status,legacyAtomicWrite:true})
const conflict=()=>Object.assign(error('LEGACY_STATE_CONFLICT','Legacy state changed; reload it before making another change',409),{reloadRequired:true})

/** One synchronous writer transaction. The exclusive lock is never stolen or
 * expired automatically: an unknown lock needs inspection rather than replay.
 * There is deliberately no destination unlink or in-place-write fallback. */
export function createLegacyAtomicState(file,{kind,initialState,validate,io=fs,retryDelays=[15,30,60,90],pause=ms=>Atomics.wait(sleeping,0,0,ms),createParents=true,singleLink=false,guard=()=>{}}={}){
 file=path.resolve(file)
 const parent=path.dirname(file),lock=file+'.write.lock'
 let expected,committed,loaded=false,cleanupWarning=null
 if(!Array.isArray(retryDelays)||retryDelays.length>8||retryDelays.some(ms=>!Number.isSafeInteger(ms)||ms<0||ms>250))throw new Error('Invalid legacy atomic retry policy')
 const stat=target=>{try{return io.lstatSync(target)}catch(err){if(err?.code==='ENOENT')return null;throw err}}
 const safeFile=target=>{
  const info=stat(target)
  if(info&&(!info.isFile()||info.isSymbolicLink()||info.size>64*1024*1024||singleLink&&info.nlink!==1))throw legacyStateUnavailable(kind)
  return info
 }
 function parents(create=false){
  const parsed=path.parse(parent)
  let current=parsed.root
  for(const segment of parent.slice(parsed.root.length).split(path.sep).filter(Boolean)){
   current=path.join(current,segment)
   let info=stat(current)
   if(!info&&create){try{io.mkdirSync(current)}catch(err){if(err?.code!=='EEXIST')throw err}info=stat(current)}
   if(!info)return false
   if(!info.isDirectory()||info.isSymbolicLink())throw legacyStateUnavailable(kind)
  }
  return true
 }
 function bytes(){
  guard()
  if(!parents())return null
  const before=safeFile(file)
  if(!before)return null
  const value=io.readFileSync(file),after=safeFile(file)
  if(!after||before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs||value.length!==after.size)throw conflict()
  return value
 }
 function read(){
  try{
   const raw=bytes()
   if(raw===null&&loaded&&expected!==null)throw legacyStateUnavailable(kind)
   const state=raw===null?initialState():JSON.parse(raw.toString('utf8'))
   if(!validate(state))throw legacyStateUnavailable(kind)
   expected=raw===null?null:sha(raw);committed=clone(state);loaded=true
   return clone(committed)
  }catch{throw legacyStateUnavailable(kind)}
 }
 function retry(operation){
  for(let attempt=0;;attempt++){
   try{return operation()}
   catch(err){if(!retryable.has(err?.code)||attempt>=retryDelays.length)throw err;pause(retryDelays[attempt])}
  }
 }
 function commit(input){
  cleanupWarning=null
  let text,next
  try{next=clone(input);if(!validate(next))throw Error('invalid');text=Buffer.from(JSON.stringify(next,null,2))}
  catch{throw error('LEGACY_STATE_INVALID','Invalid legacy state; nothing was saved',400)}
  if(text.length>64*1024*1024)throw error('LEGACY_STATE_INVALID','Legacy state exceeds its storage limit; nothing was saved',413)
  const nonce=randomUUID(),tmp=file+'.'+nonce+'.tmp',token=Buffer.from(JSON.stringify({schemaVersion:1,owner:nonce,pid:process.pid}))
  let lockFd,tmpFd,lockInfo,tmpInfo,lockCreated=false,tmpCreated=false,published=false,problem
  const sameFile=(target,known)=>{const info=stat(target);return !!info&&!info.isSymbolicLink()&&info.isFile()&&info.dev===known?.dev&&info.ino===known?.ino}
  const ownsLock=()=>sameFile(lock,lockInfo)&&io.readFileSync(lock).equals(token)
  const currentDigest=()=>{const raw=bytes();return raw===null?null:sha(raw)}
  try{
   guard()
   if(!parents(createParents))throw legacyStateUnavailable(kind)
   // wx also rejects a dangling symlink. Never inspect/remove an unknown lock.
   try{lockFd=io.openSync(lock,'wx',0o600);lockCreated=true;lockInfo=io.fstatSync(lockFd)}
   catch(err){if(err?.code==='EEXIST')throw error('LEGACY_STATE_LOCKED','Legacy state has an active or unknown writer lock; inspect it before retrying',409);throw err}
   io.writeFileSync(lockFd,token);io.fsyncSync(lockFd);io.closeSync(lockFd);lockFd=undefined
   if(currentDigest()!==expected)throw conflict()
   tmpFd=io.openSync(tmp,'wx',0o600);tmpCreated=true;tmpInfo=io.fstatSync(tmpFd)
   io.writeFileSync(tmpFd,text);io.fsyncSync(tmpFd);io.closeSync(tmpFd);tmpFd=undefined
   retry(()=>{
    if(!parents()||!ownsLock())throw error('LEGACY_STATE_LOCK_CHANGED','Legacy writer identity changed; nothing was saved',409)
    if(currentDigest()!==expected)throw conflict()
    io.renameSync(tmp,file)
   })
   published=true;tmpCreated=false
   expected=sha(text);committed=next
  }catch(err){
   problem=err?.legacyAtomicWrite||err?.code==='LEGACY_STATE_UNAVAILABLE'?err:error(typeof err?.code==='string'?err.code:'LEGACY_STATE_WRITE_FAILED','Legacy state could not be saved; original data preserved')
   problem.legacyAtomicWrite=true
  }finally{
   for(const fd of [tmpFd,lockFd])if(fd!==undefined){try{io.closeSync(fd)}catch{}}
   if(tmpCreated){try{if(sameFile(tmp,tmpInfo))retry(()=>io.unlinkSync(tmp));else if(stat(tmp))throw Error('Temporary identity changed')}catch(err){problem??=error('LEGACY_STATE_CLEANUP_FAILED','Legacy save stopped; its temporary file requires inspection');problem.cleanupRequired=true}}
   if(lockCreated){
    try{if(ownsLock())retry(()=>io.unlinkSync(lock));else if(stat(lock))throw error('LEGACY_STATE_LOCK_CHANGED','Legacy writer identity changed; inspect its lock',409)}
    catch(err){
     // A committed replacement is authoritative even if lock cleanup fails.
     // Do not report a failed transaction after the destination was replaced.
     if(!published){problem??=err;problem.cleanupRequired=true}
     else cleanupWarning={code:'LEGACY_STATE_CLEANUP_REQUIRED',message:'Legacy state was saved; its writer lock requires inspection before another change',cleanupRequired:true}
    }
   }
  }
  if(problem)throw problem
  return clone(committed)
 }
 return{read,commit,snapshot:()=>clone(committed),warning:()=>cleanupWarning&&clone(cleanupWarning)}
}
