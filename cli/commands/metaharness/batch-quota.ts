// LOCKED: false
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {isAbsolute,join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {assertIntakePath, currentRunProcess, FileLockBusy, readIntakeFile, runProcessExited, withManagedProcessLock} from '../../core/shared/fs-lock.js'
import {atomicWrite} from './store.js'

interface Ticket {id:string; pid:number}
interface Waiting extends Ticket {expires:number}
interface Active extends Ticket {owner?:NonNullable<Awaited<ReturnType<typeof currentRunProcess>>>}
interface Quota {
  maximum:number; limit:number; until:number; successes:number; limited:number
  rpm?:number
  maxRequests?:number
  providerPaused?:true
  authenticationRequired?:true
  rateDelayMs?:number
  budget:number; requests:number; inputTokens:number; outputTokens:number; tickets:Active[]; waiting?:Waiting[]
}
const maxSharedRateDelayMs=120_000
function valid(n:number) {return Number.isSafeInteger(n) && n >= 0}

export async function readBatchQuota(root:string) {
  const raw = await readIntakeFile(join(root,'quota.json'),true,32768)
  if (!raw) return
  const q:Quota = JSON.parse(raw.toString('utf8'))
  const queue=q.waiting===undefined ? [] : q.waiting
  assert([q.maximum,q.limit,q.until,q.successes,q.limited,q.budget,q.requests,q.inputTokens,q.outputTokens].every(valid)
    && (q.maxRequests===undefined || valid(q.maxRequests) && q.rpm===undefined)
    && (q.rpm===undefined || Number.isSafeInteger(q.rpm) && q.rpm>=1 && q.rpm<=60000)
    && (q.providerPaused===undefined || q.providerPaused===true)
    && (q.authenticationRequired===undefined || q.authenticationRequired===true && q.providerPaused===true)
    && (q.rateDelayMs===undefined || valid(q.rateDelayMs) && q.rateDelayMs<=maxSharedRateDelayMs)
    && q.maximum <= 32 && q.limit > 0 && q.limit <= q.maximum && Array.isArray(q.tickets) && q.tickets.length <= 32 &&
    Array.isArray(queue) && queue.length<=128 && [...q.tickets,...queue].every(t=>
      t && typeof t.id==='string' && /^[a-f0-9-]{36}$/.test(t.id) && valid(t.pid) && t.pid>0 && t.pid<=0x7fffffff) &&
    queue.every(t=>valid(t.expires)) && q.tickets.every(({owner,pid})=>owner===undefined ||
      owner && owner.pid===pid && typeof owner.boot==='string' && typeof owner.namespace==='string' &&
      valid(owner.uid) && typeof owner.started==='string' && /^\d+$/.test(owner.started)) &&
    new Set([...q.tickets,...queue].map(t=>t.id)).size===q.tickets.length+queue.length, 'invalid batch quota')
  return q
}

// Start independent task sessions according to the same local and shared
// capacity that their requests will use. Queuing here avoids starting their
// individual task deadlines while a preceding task is still running.
export async function readBatchConcurrency(root:string) {
  const local=await readBatchQuota(root), pace=configuredPace()
  if (pace?.concurrency===undefined) return local?.limit ?? 32
  const shared=await readBatchQuota(join(pace.directory,'provider-quota'))
  return Math.min(local?.limit ?? 32,shared?.rpm===undefined?pace.concurrency:shared.maximum,shared?.limit ?? pace.concurrency)
}

function alive(t:Ticket) {
  try {process.kill(t.pid,0); return true} catch (e) {return (e as NodeJS.ErrnoException).code !== 'ESRCH'}
}

// The lock covers only a read/modify/write. Contention before a dispatch
// shares its deadline. Once a slot is acquired, accounting and cleanup can
// wait for the lock without retrying a completed provider request.
async function withQuotaLock<T>(path:string,operation:(owned:()=>Promise<void>)=>Promise<T>,
    deadline:number|null,expired:string):Promise<T> {
  for(;;) {
    const remaining=deadline===null?10000:deadline-Date.now()
    if(remaining<=0)throw new BatchQuotaPause(expired)
    try {return await withManagedProcessLock(path,operation,Math.min(10000,remaining))}
    catch(error) {
      if(!(error instanceof FileLockBusy))throw error
      const pause=50+Math.floor(Math.random()*150)
      await delay(deadline===null?pause:Math.max(0,Math.min(pause,deadline-Date.now())))
    }
  }
}

async function update<T>(root:string, change:(q:Quota|undefined)=>{value:T; save?:Quota},deadline:number|null=null) {
  return withQuotaLock(join(root,'quota.lock'), async owned=>{
    const q = await readBatchQuota(root)
    if (q) {
      // A deadline stops new work. The SDK may still be delivering a result
      // or closing a session. Only release that slot on settlement or exit.
      const runner=await currentRunProcess()
      const exited=await Promise.all(q.tickets.map(t=>runProcessExited(t.owner,runner)))
      q.tickets=q.tickets.filter((t,i)=>!exited[i] && alive(t))
      if (q.waiting) q.waiting=q.waiting.filter(t=>Date.now()<t.expires && alive(t))
    }
    const {value,save} = change(q)
    if (save) await atomicWrite(join(root,'quota.json'),JSON.stringify(save)+'\n',owned)
    return value
  },deadline,'batch quota wait exceeds model request deadline')
}

function emptyQuota(maximum:number,budget:number):Quota {
  return {maximum,limit:maximum,until:0,successes:0,limited:0,requests:0,inputTokens:0,outputTokens:0,budget,tickets:[]}
}

// requests counts local dispatches, including outstanding reservations.
// SDK-internal retries and token usage are separate measurements.
export function batchBudgetLimit(q:Quota|undefined) {
  if(q?.maxRequests!==undefined && q.requests>=q.maxRequests)return 'request'
  if(q?.budget && q.inputTokens+q.outputTokens>=q.budget)return 'token'
  return undefined
}

export async function initBatchQuota(root:string, maximum:number, budget:number, maxRequests?:number) {
  assert(valid(maximum) && maximum > 0 && maximum <= 32 && valid(budget))
  assert(maxRequests===undefined||valid(maxRequests),'invalid batch request limit')
  await update(root, old=>{
    const q = old ?? emptyQuota(maximum,budget)
    assert(!q.tickets.length && !q.waiting?.length, 'a previous batch still has model requests in progress')
    assert(q.rpm===undefined || !budget && maxRequests===undefined && maximum===q.maximum,
      'configure the shared provider pace before restarting it')
    // An explicit restart can try the configured account again. Keep the
    // cumulative requests, usage and shared token budget across restarts.
    delete q.providerPaused
    delete q.authenticationRequired
    if (q.maximum !== maximum) q.limit = Math.min(maximum, q.limit)
    q.maximum=maximum
    q.budget=budget
    // Omission on restart retains the prior cap. Zero permits local work only.
    if(maxRequests!==undefined)q.maxRequests=maxRequests
    return {value:undefined,save:q}
  })
}

// Raised before dispatch only. The caller may safely resume after the
// batch deadline or budget has been addressed.
export class BatchQuotaPause extends Error {}
function checkBatchBudget(q:Quota|undefined) {
  const limit=batchBudgetLimit(q)
  if(limit)throw new BatchQuotaPause('batch '+limit+' budget reached')
}
export class ProviderQuotaPause extends BatchQuotaPause {
  constructor(){super('DSH provider quota exhausted (QUOTA)')}
}

export class ProviderAuthPause extends BatchQuotaPause {
  constructor(keyEnv?:string){super(keyEnv?'missing model credential environment variable: '+keyEnv:'DSH provider authentication failed (AUTH)')}
}

export function providerAction(kind:unknown,ending='。') {
  if(kind==='provider-auth')return 'DSH 身份验证未通过，请核对具名 Profile 的服务地址、密钥环境变量和密钥状态'+ending
  if(kind==='provider-quota')return 'DSH 服务额度不足，请核对当前 API Key 的单独上限和账户余额'+ending
  return ''
}

export async function requireModelKey(keyEnv:string) {
  assert(/^[A-Z][A-Z0-9_]{0,99}$/.test(keyEnv),'invalid model credential reference')
  const key=process.env[keyEnv]
  const root=process.env.DSH_MED_BATCH_QUOTA_DIR
  // A local stop is independent of account health. Do this cheap preflight
  // before authoring or credential diagnostics, and reserve under lock later.
  if(key?.trim()){
    if(root)checkBatchBudget(await readBatchQuota(root))
    return key
  }
  if(root)await update(root,q=>{
    assert(q,'batch quota was not initialized')
    checkBatchBudget(q)
    q.providerPaused=true
    q.authenticationRequired=true
    return {value:undefined,save:q}
  })
  throw new ProviderAuthPause(keyEnv)
}

// Do not persist credentials, fingerprints or untrusted provider text.
// A key rejected in one batch need not affect other keys on the account.
export type ProviderStop=boolean|'auth'
function throwIfPaused(q:Quota|undefined) {
  if(q?.authenticationRequired)throw new ProviderAuthPause()
  if(q?.providerPaused)throw new ProviderQuotaPause()
}

// Several approved batches may share one provider quota. Reserve only a
// start time; drafts, credentials, token budgets and inventories stay separate.
export interface BatchPace {directory:string; rpm:number; concurrency?:number; sharedAccount?:true}

/** Change the shared ceilings without discarding active calls or cooldowns. */
export async function configureSharedProviderPace(pace:BatchPace & {concurrency:number}) {
  const {directory,rpm,concurrency}=pace
  assert(isAbsolute(directory) && Number.isSafeInteger(rpm) && rpm>=1 && rpm<=60000 &&
    Number.isSafeInteger(concurrency) && concurrency>=1 && concurrency<=32,'invalid shared provider pace')
  return update(join(directory,'provider-quota'),old=>{
    const q=old??emptyQuota(concurrency,0)
    assert(!q.budget && q.maxRequests===undefined,'invalid shared provider quota')
    q.maximum=concurrency
    q.limit=Math.min(q.limit,concurrency)
    q.rpm=rpm
    return {value:q,save:q}
  })
}
function configuredPace(): BatchPace|undefined {
  const directory=process.env.DSH_MED_BATCH_PACE_DIR, value=process.env.DSH_MED_BATCH_RPM
  const limit=process.env.DSH_MED_BATCH_PROVIDER_CONCURRENCY
  const account=process.env.DSH_MED_BATCH_SHARED_ACCOUNT
  assert(account===undefined||account==='1'&&limit!==undefined,'shared account requires a shared provider concurrency')
  if (directory===undefined && value===undefined && limit===undefined) return
  assert(directory && value && /^[1-9]\d*$/.test(value),'missing or invalid batch pacing settings')
  assert(limit===undefined || /^[1-9]\d*$/.test(limit) && Number(limit)<=32,'invalid shared provider concurrency')
  return {directory,rpm:Number(value),...(limit===undefined?{}:{concurrency:Number(limit)}),
    ...(account===undefined?{}:{sharedAccount:true})}
}
// A new request must not overtake a worker that has waited through a
// cooldown in another batch. No request data or inventory path is shared.
async function paceQueue(path:string):Promise<Waiting[]> {
  const raw=await readIntakeFile(path,true,32768)
  if(!raw)return []
  const queue=JSON.parse(raw.toString('utf8'))
  assert(Array.isArray(queue) && queue.length<=128 && queue.every(t=>t && typeof t==='object' &&
    Object.keys(t).length===3 && typeof t.id==='string' && /^[a-f0-9-]{36}$/.test(t.id) &&
    valid(t.pid) && t.pid>0 && t.pid<=0x7fffffff && valid(t.expires)) &&
    new Set(queue.map(t=>t.id)).size===queue.length,'invalid batch pacing queue')
  return queue
}

// Claim a start only when it is due. A reservation made in advance would
// let a sleeping worker run through a newer 429 received by another batch.
async function paceStart({directory,rpm,concurrency}:BatchPace,deadline:number|null,cooldown=0) {
  assert(isAbsolute(directory) && Number.isSafeInteger(rpm) && rpm>=1 && rpm<=60000,'invalid batch pace')
  await assertIntakePath(directory)
  const file=join(directory,'next-request.json')
  const waiting=join(directory,'pace-queue.json'),id=randomUUID()
  let queued=false
  try {
    for(;;) {
      const start=await withQuotaLock(join(directory,'pace.lock'),async owned=>{
        const raw=await readIntakeFile(file,true,64)
        const now=Date.now(), scheduled=raw?JSON.parse(raw.toString('utf8')):0
        assert(valid(scheduled) && scheduled<=now+3_600_000,'invalid batch start time')
        // In-flight concurrency and request starts respond to the same
        // provider observations, even when the caller acquired its slot
        // before a different batch received a rate limit.
        const shared=concurrency===undefined?undefined:await readBatchQuota(join(directory,'provider-quota'))
        const next=Math.max(scheduled,shared?.until??0)
        assert(next<=now+3_600_000,'invalid shared batch cooldown')
        if(cooldown) {
          assert(valid(cooldown) && cooldown<=now+3_600_000,'invalid batch cooldown')
          const until=Math.max(next,cooldown)
          if(until>scheduled)await atomicWrite(file,JSON.stringify(until)+'\n',owned)
          return
        }
        throwIfPaused(shared)
        const pending=await paceQueue(waiting)
        const queue=pending.filter(t=>t.expires>now && alive(t))
        const expired=deadline!==null && Math.max(next,now)>=deadline
        if(!expired && !queued && (queue.length || next>now)) {
          assert(queue.length<128,'batch pacing queue full')
          queue.push({id,pid:process.pid,expires:deadline??Number.MAX_SAFE_INTEGER})
          queued=true
        }
        if(queued && !expired)assert(queue.some(t=>t.id===id),'lost batch pacing ticket')
        const ready=!expired && next<=now && (!queue.length || queue[0]!.id===id)
        const rest=expired||ready?queue.filter(t=>t.id!==id):queue
        if(rest.length!==pending.length || rest.some((t,i)=>pending[i]?.id!==t.id))
          await atomicWrite(waiting,JSON.stringify(rest)+'\n',owned)
        if(ready || expired)queued=false
        if(expired)throw new BatchQuotaPause('batch pacing wait exceeds model request deadline')
        // Recheck a quiet head promptly without polling the provider. A
        // later cooldown always supersedes the time computed here.
        if(!ready)return next>now ? next : Math.min(now+150,deadline??Infinity)
        const currentRpm=shared?Math.max(1,Math.floor((shared.rpm??rpm)*shared.limit/shared.maximum)):rpm
        await atomicWrite(file,JSON.stringify(Date.now()+Math.ceil(60000/currentRpm))+'\n',owned)
      },deadline,'batch pacing wait exceeds model request deadline')
      if(start===undefined)return
      await delay(Math.max(0,start-Date.now()))
      // Only the head of the queue needs to contend for a new start time.
      // Read the atomic queue snapshot while other requests are ahead, then
      // revalidate its position and the current cooldown under the lock.
      while(queued && (deadline===null || Date.now()<deadline)) {
        const pending=await paceQueue(waiting)
        const head=pending.find(t=>t.expires>Date.now() && alive(t))
        if(!head || head.id===id || !pending.some(t=>t.id===id))break
        await delay(100+Math.floor(Math.random()*100))
      }
    }
  } finally {
    // Even a waiter with no deadline must release its position on a
    // local read failure. Do not depend on next-request.json to do so.
    if(queued)await withQuotaLock(join(directory,'pace.lock'),async owned=>{
      const queue=await paceQueue(waiting)
      const rest=queue.filter(t=>t.id!==id)
      if(rest.length!==queue.length)await atomicWrite(waiting,JSON.stringify(rest)+'\n',owned)
    },null,'batch pacing cleanup')
  }
}

type RequestUsage={prompt_tokens?:number;completion_tokens?:number}

// Queued callers can observe capacity without taking a write lock. Let the
// head periodically reclaim exited slots; also return when a predecessor
// expires so abandoned positions cannot strand the other waiters.
async function waitForQuotaTurn(root:string,id:string,deadline:number|null,ms:number) {
  const refresh=Date.now()+1000+Math.floor(Math.random()*1000)
  for(;;) {
    await delay(Math.min(ms,Math.max(0,(deadline??Infinity)-Date.now())))
    const q=await readBatchQuota(root), now=Date.now()
    if(!q || q.providerPaused || batchBudgetLimit(q) ||
      deadline!==null && now>=deadline)return
    const waiting=q.waiting??[], rank=waiting.findIndex(t=>t.id===id)
    if(rank<0 || deadline!==null && q.until>=deadline)return
    if(q.until<=now && (q.tickets.length+rank<q.limit || rank===0 && now>=refresh ||
      waiting.slice(0,rank).some(t=>t.expires<=now || !alive(t))))return
    ms=q.until>now?q.until-now:150+Math.floor(Math.random()*150)
  }
}

async function reserveSlot(root:string,deadline:number|null,sharedBackoff=false) {
  const id=randomUUID(), owner=await currentRunProcess()
  const expired='batch quota wait exceeds model request deadline'
  // Reserve the next available slots for the oldest live waiters. A newly
  // spawned child must not overtake a sleeper after a rate-limit cooldown.
  let queued=false
  try {
    for (;;) {
      const ms=await update(root,q=>{
        assert(q,'batch quota was not initialized')
        throwIfPaused(q)
        checkBatchBudget(q)
        const now=Date.now()
        if (deadline!==null && now>=deadline) throw new BatchQuotaPause(expired)
        const waiting=q.waiting ?? []
        const pos=waiting.findIndex(t=>t.id===id)
        const rank=pos<0 ? waiting.length : pos
        if (q.until>now || q.tickets.length+rank>=q.limit) {
          const wait=q.until>now ? q.until-now : 150+Math.floor(Math.random()*150)
          if (deadline!==null && now+wait>=deadline) throw new BatchQuotaPause(expired)
          if (pos>=0) return {value:wait}
          assert(waiting.length<128,'model request queue full')
          q.waiting=[...waiting,{id,pid:process.pid,expires:deadline ?? Number.MAX_SAFE_INTEGER}]
          return {value:wait,save:q}
        }
        if (pos>=0) waiting.splice(pos,1)
        q.tickets.push({id,pid:process.pid,...(owner?{owner}:{})})
        assert(valid(q.requests+1),'batch request count overflow')
        q.requests++
        return {value:0,save:q}
      },deadline)
      if (!ms) break
      queued=true
      await waitForQuotaTurn(root,id,deadline,ms)
    }
  } catch (error) {
    if (queued) await update(root,q=>{
      if (!q?.waiting) return {value:undefined}
      q.waiting=q.waiting.filter(t=>t.id!==id)
      return {value:undefined,save:q}
    })
    throw error
  }
  const cancel=(paused=false)=>update(root,q=>{
    assert(q && q.tickets.some(t=>t.id===id),'lost model quota reservation')
    q.tickets=q.tickets.filter(t=>t.id!==id)
    q.requests--
    if(paused)q.providerPaused=true
    return {value:undefined,save:q}
  })
  const complete=(until:number,usage?:RequestUsage,providerPaused:ProviderStop=false,internalRateLimits=0)=>update(root,q=>{
    assert(q && q.tickets.some(t=>t.id===id),'lost model quota reservation')
    q.tickets=q.tickets.filter(t=>t.id!==id)
    if(providerPaused)q.providerPaused=true
    if(providerPaused==='auth')q.authenticationRequired=true
    assert(valid(internalRateLimits) && valid(q.limited+internalRateLimits),'invalid observed provider retries')
    if(internalRateLimits){
      q.limited+=internalRateLimits
      q.successes=0
    }
    if (until) {
      const now=Date.now()
      if (q.until<=now) q.limit=Math.max(1,Math.floor(q.limit/2))
      if(sharedBackoff) {
        // Independent tasks must keep the provider's consecutive backoff,
        // even when each task starts with its own initial retry delay.
        q.rateDelayMs=Math.min(maxSharedRateDelayMs,Math.max(Math.ceil(until-now),0,(q.rateDelayMs??0)*2))
        until=Math.max(until,now+q.rateDelayMs)
      }
      q.until=Math.max(q.until,Math.ceil(until))
      q.limited++
      q.successes=0
    }
    // A read-only Skill load may have consumed tokens before a 429.
    if (usage && valid(usage.prompt_tokens!) && valid(usage.completion_tokens!)) {
      q.inputTokens+=usage.prompt_tokens!
      q.outputTokens+=usage.completion_tokens!
      if (!q.providerPaused && !until && q.until<=Date.now()) {
        if(sharedBackoff)delete q.rateDelayMs
        if(++q.successes>=Math.max(4,2*q.limit)) {
          q.limit=Math.min(q.limit+1,q.maximum)
          q.successes=0
        }
      }
    }
    return {value:q.until,save:q}
  })
  return {cancel,complete}
}

async function sharedProviderSlot(pace:BatchPace,deadline:number|null) {
  const maximum=pace.concurrency
  if(maximum===undefined)return
  assert(Number.isSafeInteger(maximum) && maximum>=1 && maximum<=32 && isAbsolute(pace.directory),
    'invalid shared provider concurrency')
  const root=join(pace.directory,'provider-quota')
  const existing=await readBatchQuota(root)
  if(!existing || existing.rpm===undefined && existing.maximum!==maximum)await update(root,old=>{
    const q=old??emptyQuota(maximum,0)
    assert(!q.budget && q.maxRequests===undefined,'invalid shared provider quota')
    if(q.rpm===undefined && q.maximum!==maximum) {
      assert(!q.tickets.length && !q.waiting?.length,'shared provider concurrency changed while requests are active')
      q.maximum=maximum
      q.limit=Math.min(maximum,q.limit)
    }
    return {value:undefined,save:q}
  },deadline)
  else assert(!existing.budget && existing.maxRequests===undefined,'invalid shared provider quota')
  return reserveSlot(root,deadline,true)
}

export async function reserveBatchCall(root:string,deadline:number|null,pace=configuredPace()) {
  assert(pace?.sharedAccount===undefined||pace.sharedAccount===true&&pace.concurrency!==undefined,
    'shared account requires a shared provider concurrency')
  if(pace?.concurrency!==undefined)
    assert(resolve(pace.directory,'provider-quota')!==resolve(root),'shared provider quota must have its own directory')
  const local=await reserveSlot(root,deadline)
  let shared:Awaited<ReturnType<typeof sharedProviderSlot>>
  let exclusiveProvider=false
  try {
    if(pace) {
      shared=await sharedProviderSlot(pace,deadline)
      await paceStart(pace,deadline)
      throwIfPaused(await readBatchQuota(root))
      if(shared){
        const provider=await readBatchQuota(join(pace.directory,'provider-quota'))
        throwIfPaused(provider)
        exclusiveProvider=provider?.limit===1 && provider.tickets.length===1
      }
    }
  }catch(error) {
    // Neither reservation counts as an API request until both have been
    // acquired and the shared start time is reached.
    try {await local.cancel(error instanceof ProviderQuotaPause)}finally{await shared?.cancel()}
    throw error
  }
  const complete=async (until:number,usage?:RequestUsage,providerPaused:ProviderStop=false,internalRateLimits=0)=>{
    let sharedUntil:number|undefined
    try {await local.complete(until,usage,providerPaused,internalRateLimits)}
    // Only an explicitly shared account links balances. Independent
    // accounts may use the same provider rate limit and staggered starts.
    finally {sharedUntil=await shared?.complete(until,usage,pace?.sharedAccount===true&&providerPaused===true,internalRateLimits)}
    if(pace && until)await paceStart(pace,null,Math.max(Math.ceil(until),sharedUntil??0))
  }
  // A sole slot at a limit of one stays exclusive until it settles. The
  // host can use its own step retry within that same provider reservation.
  return Object.assign(complete,{exclusiveProvider})
}
