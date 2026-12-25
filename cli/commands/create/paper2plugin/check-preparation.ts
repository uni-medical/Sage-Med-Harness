// LOCKED: false
// Checkpoint an authored, statically verified script at the independent review
// boundary. The ordinary reviewer and installation checks are still required.
import assert from 'node:assert/strict'
import {mkdir,readdir} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {defaultUserInventoryRoot} from '../../../core/catalog/user-inventory.js'
import {assertIntakePath,intakeHash,readIntakeFile,withManagedProcessLock} from '../../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {atomicWrite} from '../../metaharness/store.js'
import {object,parseUnambiguousJson} from '../../metaharness/manifest.js'
import type {ModelUsage} from '../../metaharness/settings.js'
import {recordDshAuthors,type AuthorSession} from './dsh-session.js'
import {loadCheckFeedback,type CheckFeedbackScope} from './check-feedback.js'
import {verifyCaseAuthorBatchRecord} from './case-author-batch.js'

const validHash=(value:unknown)=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)
export async function checkAuthorEvidence(sessions:unknown,rawUsage:unknown,profile:string,model:string,directory:string) {
  assert(Array.isArray(sessions)&&sessions.length>0&&sessions.length<=64,'invalid generated checks author receipt')
  const ids=new Set<string>()
  for(const value of sessions) {
    const session=object(value,['stage','sessionId','profile','model','attempts','reasoningEffort','promptSha256','responseSha256','jsonSha256','batch'])
    assert(session.stage==='5-02' && typeof session.sessionId==='string' && session.sessionId.length>0 &&
      session.sessionId.length<=200 && !ids.has(session.sessionId) && session.profile===profile && session.model===model &&
      Number.isSafeInteger(session.attempts) && Number(session.attempts)>=1 && Number(session.attempts)<=6 &&
      validHash(session.promptSha256) && validHash(session.responseSha256) &&
      (session.jsonSha256===undefined || validHash(session.jsonSha256)) &&
      (session.reasoningEffort===undefined || ['off','high'].includes(String(session.reasoningEffort))),
      'invalid generated checks author session')
    if(session.batch!==undefined)await verifyCaseAuthorBatchRecord(directory,session as unknown as AuthorSession)
    ids.add(session.sessionId)
  }
  const usage=object(rawUsage,['inputTokens','outputTokens','totalTokens','cachedInputTokens'])
  const count=(value:unknown)=>Number.isSafeInteger(value) && Number(value)>=0
  assert(count(usage.inputTokens) && count(usage.outputTokens) && count(usage.totalTokens) &&
    (usage.cachedInputTokens===null || count(usage.cachedInputTokens)),'invalid generated checks author usage')
  return {sessions:sessions as AuthorSession[],usage:usage as unknown as ModelUsage}
}

export const maxCheckSourceBytes=2*1024*1024
// The checkpoint contains JSON-escaped source and actual author receipts.
const maxCheckCheckpointBytes=maxCheckSourceBytes*6+512*1024
export interface PendingCheckScript {attempt:number;code:string}
interface PendingCheckReview extends PendingCheckScript {sessions:AuthorSession[];usage:ModelUsage}
interface CheckReviewIdentity {
  scope:CheckFeedbackScope;profile:string;model:string;authorSha256:string;directorySha256:string
}
interface CheckReviewCheckpoint {
  pending?:PendingCheckReview
  save(value:PendingCheckScript,sessions:AuthorSession[],usage:ModelUsage|null):Promise<void>
  original<T>(code:string,read:()=>Promise<T>,resumed:string[]):Promise<T>
  review<T>(read:()=>Promise<T>,resumed:string[]):Promise<T>
  close():Promise<void>
}

async function checkedPending(raw:unknown,profile:string,model:string,directory:string):Promise<PendingCheckReview> {
  const saved=object(raw,['attempt','code','sessions','usage'])
  assert(Number.isSafeInteger(saved.attempt)&&Number(saved.attempt)>=1&&Number(saved.attempt)<=3&&
    typeof saved.code==='string'&&saved.code.trim()&&Buffer.byteLength(saved.code)<=maxCheckSourceBytes,'invalid pending check script')
  const evidence=await checkAuthorEvidence(saved.sessions,saved.usage,profile,model,directory)
  return {attempt:Number(saved.attempt),code:saved.code,...evidence}
}

// A new prompt can supply a missing host capability or correct a review
// format. Keep the exact statically checked script and its actual authors
// when the approved source, named model, output directory and last observed
// review defect all still identify that same script.
async function previousReviewedScript(folder:string,identity:CheckReviewIdentity,directory:string,root:string) {
  const observed=(await loadCheckFeedback(identity.scope,root)).findLast(row=>row.stage==='review'||row.stage==='scenarios')
  if(!observed)return
  const matching:PendingCheckReview[]=[]
  for(const name of await readdir(folder)){
    if(!/^[a-f0-9]{64}\.json$/.test(name))continue
    const raw=await readIntakeFile(join(folder,name),false,maxCheckCheckpointBytes)
    const {sha256,...record}=object(parseUnambiguousJson(raw!.toString('utf8')),['schemaVersion','identity','open','review','sha256'])
    const old=object(record.identity,['scope','profile','model','authorSha256','directorySha256'])
    if(snapshotDigest(old.scope)!==snapshotDigest(identity.scope)||old.profile!==identity.profile||
      old.model!==identity.model||old.directorySha256!==identity.directorySha256||old.authorSha256===identity.authorSha256)continue
    assert(record.schemaVersion===1&&snapshotDigest(record)===sha256&&snapshotDigest(old)+'.json'===name&&
      validHash(old.authorSha256)&&typeof record.open==='boolean','earlier check review checkpoint changed')
    const saved=await checkedPending(record.review,identity.profile,identity.model,directory)
    if(intakeHash(saved.code)===observed.scriptSha256)matching.push(saved)
  }
  // A revised review prompt can add reader sessions without generating
  // another script. Preserve the most complete receipt and the highest
  // generation attempt already spent on these same approved inputs and bytes.
  matching.sort((a,b)=>b.sessions.length-a.sessions.length)
  if(matching.length)return {...matching[0]!,attempt:matching.reduce((n,row)=>Math.max(n,row.attempt),0)}
}

export async function withCheckReviewCheckpoint<T>(scope:CheckFeedbackScope,profile:string,model:string,
    authorSha256:string,directory:string,operation:(checkpoint:CheckReviewCheckpoint)=>Promise<T>,
    root=defaultUserInventoryRoot()):Promise<T> {
  assert(validHash(authorSha256),'invalid check author scope')
  const identity:CheckReviewIdentity={scope,profile,model,authorSha256,directorySha256:snapshotDigest(resolve(directory))}
  const base=join(root,'repairs','check-preparation',snapshotDigest(identity))
  const file=base+'.json'
  await assertIntakePath(file)
  await mkdir(dirname(file),{recursive:true,mode:0o700})
  return withManagedProcessLock(file+'.lock',async owned=>{
    let retained:PendingCheckReview|undefined
    const write=async (open:boolean,value:PendingCheckReview)=>{
      const record={schemaVersion:1,identity,open,review:value}
      await atomicWrite(file,JSON.stringify({...record,sha256:snapshotDigest(record)})+'\n',owned)
    }
    const raw=await readIntakeFile(file,true,maxCheckCheckpointBytes)
    if(raw){
      const {sha256,...record}=object(parseUnambiguousJson(raw.toString('utf8')),['schemaVersion','identity','open','review','sha256'])
      assert(record.schemaVersion===1&&snapshotDigest(record)===sha256&&
        snapshotDigest(record.identity)===snapshotDigest(identity)&&typeof record.open==='boolean','check review checkpoint changed')
      if(record.open)retained=await checkedPending(record.review,profile,model,directory)
    }else{
      retained=await previousReviewedScript(dirname(file),identity,directory,root)
      if(retained)await write(true,retained)
    }
    return operation({
      ...(retained?{pending:retained}:{}),
      save:async (value,sessions,usage)=>{
        assert(Number.isSafeInteger(value.attempt)&&value.attempt>=1&&value.attempt<=3&&
          value.code.trim()&&Buffer.byteLength(value.code)<=maxCheckSourceBytes,'invalid pending check script')
        const evidence=await checkAuthorEvidence(sessions,usage,profile,model,directory)
        retained={...value,sessions:[...evidence.sessions],usage:evidence.usage}
        await write(true,retained)
      },
      // The approved source has no pending replacement yet. Its readers
      // have a separate transaction and must never vote on the replacement.
      original:async (code,read,resumed)=>{
        assert(!retained&&scope.previousSha256===intakeHash(code),'original check changed or a replacement is pending')
        const {result}=await recordDshAuthors(read,{directory:join(base,'original'),scope:snapshotDigest(identity),
          evidenceDirectory:directory},resumed)
        return result
      },
      review:async (read,resumed)=>{
        assert(retained,'independent review requires the saved script')
        // Resume only the interrupted reading of these exact bytes. The
        // author checkpoint also binds phase, prompt, effort and occurrence,
        // verifies batch evidence and closes on a completed judgement.
        const scope=snapshotDigest({identity,attempt:retained.attempt,script:intakeHash(retained.code),
          firstSession:retained.sessions[0]!.sessionId})
        const {result}=await recordDshAuthors(read,{directory:base,scope,evidenceDirectory:directory},resumed)
        return result
      },
      close:async ()=>{
        if(retained){await write(false,retained);retained=undefined}
      }
    })
  },10000)
}
