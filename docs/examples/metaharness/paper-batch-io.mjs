// LOCKED: false
import assert from 'node:assert/strict'
import {join, resolve} from 'node:path'
import {mkdir} from 'node:fs/promises'
import {assertIntakePath, intakeHash, readIntakeFile} from '../../../dist/core/shared/fs-lock.js'
import {atomicWrite} from '../../../dist/commands/metaharness/store.js'
import {object, parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {componentSummary, creationEndpoint} from '../../../dist/commands/create/component-status.js'

export const hash = intakeHash
export const digest = value => hash(JSON.stringify(value))
export const folder = (root,number) => join(root,String(number).padStart(2,'0'))
export const validHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
export const validTarget = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)
export const validDraft = value => typeof value === 'string' && /^a-[0-9a-f]{20}$/.test(value)
export const save = (path,value) => atomicWrite(path,JSON.stringify(value,null,2)+'\n')
export async function directory(path) {
  await assertIntakePath(path)
  await mkdir(path,{recursive:true,mode:0o700})
  await assertIntakePath(path)
}
export async function read(path,optional=false) {
  const raw = await readIntakeFile(path,optional,64*1024*1024)
  return raw ? parseUnambiguousJson(raw.toString('utf8')) : undefined
}

export async function manifest(path) {
  const bytes = await readIntakeFile(path,false,32*1024*1024)
  const {items} = object(parseUnambiguousJson(bytes.toString('utf8')))
  assert(Array.isArray(items) && items.length,'empty paper manifest')
  const numbers = new Set()
  for (const item of items) {
    assert(Number.isSafeInteger(item?.number) && item.number>=0,'invalid paper number')
    assert(!numbers.has(item.number),'duplicate paper number '+item.number)
    numbers.add(item.number)
  }
  return {items,sha256:hash(bytes)}
}

export function approvals(rows,items) {
  const numbers = new Set(items.map(r=>r.number)), byNumber = new Map()
  assert(Array.isArray(rows),'approval file must contain a reviewed array')
  for (const row of rows) {
    object(row,['number','draftId','digest','checksSha256'])
    assert(numbers.has(row.number) && validDraft(row.draftId) && validHash(row.digest) && validHash(row.checksSha256),'invalid approval')
    assert(!byNumber.has(row.number),'duplicate approval '+row.number)
    byNumber.set(row.number,row)
  }
  return byNumber
}

export function approval(number,view,checks) {
  return {number,draftId:view.draft.draftId,digest:view.review.digest,checksSha256:digest(checks)}
}

// Count functions by reviewed primary ID, never by the number of component
// references or by a supporting tool's admission.
export function projection(view,stopped=false) {
  const {components=[],routingPlan,ready=false} = view
  const byId=new Map(components.map(c=>[c.id,c]))
  assert(byId.size===components.length && components.every(c=>validTarget(c.id) &&
    ['candidate','formal'].includes(c.status) && c.entryId),'invalid auto components')
  const progress=componentSummary(components)
  const assessed=new Map(routingPlan?.typeAssessments?.map(a=>[a.functionId,a]))
  const functions=(routingPlan?.needs ?? []).map(n=>{
    const a=assessed.get(n.id)
    const primary=a?.primaryId ? byId.get(a.primaryId) : undefined
    return {id:n.id,primaryId:a?.primaryId ?? null,primaryStatus:primary?.status ?? null,
      pending:routingPlan.pending.includes(n.id)}
  })
  const coverage={total:functions.length,withPrimary:functions.filter(f=>f.primaryStatus).length,
    formalPrimary:functions.filter(f=>f.primaryStatus==='formal').length,pending:functions.filter(f=>f.pending).length}
  const endpoint=creationEndpoint({...progress,ready,admissionStopped:stopped || Boolean(view.endpoint)})
  return {...progress,ready,endpoint,coverage,functions}
}

export function diagnostic(error) {
  let message=String(error?.message ?? error)
  for (const [key,value] of Object.entries(process.env)) {
    if (value?.length >= 8 && /KEY|SECRET|TOKEN|PASSWORD/i.test(key)) message=message.replaceAll(value,'[redacted]')
  }
  return message.replace(/sk-[a-zA-Z0-9_-]+/g,'[redacted]').slice(0,900)
}

export async function verifyFile(path,expected) {
  assert(validHash(expected) && hash(await readIntakeFile(resolve(path),false,2*1024*1024))===expected,'reviewed file changed '+path)
}
