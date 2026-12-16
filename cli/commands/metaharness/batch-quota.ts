// LOCKED: false
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {readIntakeFile, withManagedProcessLock} from '../../core/shared/fs-lock.js'
import {atomicWrite} from './store.js'

interface Ticket {id:string; pid:number; expires:number}
interface Quota {
  maximum:number; limit:number; until:number; successes:number; limited:number
  budget:number; requests:number; inputTokens:number; outputTokens:number; tickets:Ticket[]
}
function valid(n:number) {return Number.isSafeInteger(n) && n >= 0}

export async function readBatchQuota(root:string) {
  const raw = await readIntakeFile(join(root,'quota.json'),true,16384)
  if (!raw) return
  const q:Quota = JSON.parse(raw.toString('utf8'))
  assert([q.maximum,q.limit,q.until,q.successes,q.limited,q.budget,q.requests,q.inputTokens,q.outputTokens].every(valid)
    && q.maximum <= 32 && q.limit > 0 && q.limit <= q.maximum && Array.isArray(q.tickets) && q.tickets.length <= 32 &&
    q.tickets.every(t=>typeof t.id === 'string' && valid(t.pid) && t.pid > 0 && valid(t.expires)), 'invalid batch quota')
  return q
}

function alive(t:Ticket) {
  if (Date.now() >= t.expires) return false
  try {process.kill(t.pid,0); return true} catch (e) {return (e as NodeJS.ErrnoException).code !== 'ESRCH'}
}

// The lock covers only a read/modify/write, never a network request or a cooldown.
async function update<T>(root:string, change:(q:Quota|undefined)=>{value:T; save?:Quota}) {
  return withManagedProcessLock(join(root,'quota.lock'), async owned=>{
    const q = await readBatchQuota(root)
    if (q) q.tickets = q.tickets.filter(alive)
    const {value,save} = change(q)
    if (save) await atomicWrite(join(root,'quota.json'),JSON.stringify(save)+'\n',owned)
    return value
  },10000)
}

export async function initBatchQuota(root:string, maximum:number, budget:number) {
  assert(valid(maximum) && maximum > 0 && maximum <= 32 && valid(budget))
  await update(root, old=>{
    const q = old ?? {maximum,limit:maximum,until:0,successes:0,limited:0,requests:0,inputTokens:0,outputTokens:0,budget,tickets:[]}
    assert(!q.tickets.length, 'a previous batch still has model requests in progress')
    if (q.maximum !== maximum) q.limit = Math.min(maximum, q.limit)
    q.maximum=maximum
    q.budget=budget
    return {value:undefined,save:q}
  })
}

export async function reserveBatchCall(root:string, deadline:number|null, leaseMs=330000) {
  const id=randomUUID()
  for (;;) {
    const ms=await update(root, q=>{
      assert(q, 'batch quota was not initialized')
      if (q.budget && q.inputTokens+q.outputTokens >= q.budget) throw Error('batch token budget reached')
      const now=Date.now()
      if (q.until>now) return {value:q.until-now}
      if (q.tickets.length>=q.limit) return {value:150+Math.floor(Math.random()*150)}
      q.tickets.push({id,pid:process.pid,expires:now+leaseMs})
      q.requests++
      return {value:0,save:q}
    })
    if (!ms) break
    if (deadline !== null && Date.now()+ms>=deadline) throw Error('batch quota wait exceeds model request deadline')
    await delay(ms)
  }
  return async (until:number, usage?:{prompt_tokens?:number; completion_tokens?:number})=>{
    await update(root,q=>{
      assert(q && q.tickets.some(t=>t.id===id),'lost model quota reservation')
      q.tickets=q.tickets.filter(t=>t.id!==id)
      if (until) {
        if (q.until<=Date.now()) q.limit=Math.max(1,Math.floor(q.limit/2))
        q.until=Math.max(q.until,Math.ceil(until))
        q.limited++
        q.successes=0
      } else if (usage && valid(usage.prompt_tokens!) && valid(usage.completion_tokens!)) {
        q.inputTokens+=usage.prompt_tokens!
        q.outputTokens+=usage.completion_tokens!
        if (q.until<=Date.now() && ++q.successes>=Math.max(4,2*q.limit)) {
          q.limit=Math.min(q.limit+1,q.maximum)
          q.successes=0
        }
      }
      return {value:undefined,save:q}
    })
  }
}
