import assert from 'node:assert/strict'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {CreatorService} from '../../integrations/shusheng-qingnang/lib/creator/service.js'

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'sage-authorization-'))
  const service=new CreatorService({}, {root, runtime:{}})
  t.after(()=>{service.store.close();rmSync(root,{recursive:true,force:true})})
  writeFileSync(join(root,'creator-evidence.json'),'{}')
  const actor={agent:{session:{id:'owner'}}}
  const version={id:'v1',bundle:{directory:root,spec:{tools:['@deepseek-ai/dsh-tool-web']}}}
  const guard=service.taskPermission({id:'exp',contract:{paidServices:[]}},[version],actor,{
    scopeId:'scope',args:{action:'run_task',experimentId:'exp',versionId:'v1'},
  }).guard
  const call={name:'web_search',callId:'original-call',arguments:{query:'public literature'}}
  const cards=()=>service.authorizationSummary().pendingAuthorizations
  const decide=(id,decision='approve',sessionId='owner')=>service.resolveAuthorization({
    requestId:id,sessionId,decision,...(decision==='approve'?{maxCalls:1,durationMs:60000}:{})
  })
  return {service,guard,call,cards,decide}
}

test('approval releases the original tool execution, across panel remount and duplicate confirmations',async t=>{
  const {service,guard,call,cards,decide}=fixture(t)
  const ctrl=new AbortController()
  let bodies=0
  const run=(async()=>{
    await guard.beforeDispatch(call,ctrl.signal)
    assert.equal(guard(call),undefined)
    bodies++
  })()
  const [card]=cards()
  assert.ok(card)
  assert.equal(bodies,0)
  assert.deepEqual(cards(),[card]) // a fresh panel GET sees the same decision
  assert.throws(()=>decide(card.requestId,'approve','another-session'))
  assert.equal(decide(card.requestId).continuation.delivery,'live')
  assert.equal(decide(card.requestId).authorization.reused,true)
  await run
  assert.equal(bodies,1)
  assert.deepEqual(cards(),[])
  assert.ok(guard(call),'duplicate dispatch must be refused even while a grant exists')
  const [grant]=Object.values(service.store.state.taskAuthorizations.grants)
  assert.deepEqual(Object.keys(grant.calls),['original-call'])
})

test('cancelled, rejected and unknown-outcome calls never gain permission to run',async t=>{
  const {service,guard,call,cards,decide}=fixture(t)
  const ctrl=new AbortController()
  const wait=guard.beforeDispatch(call,ctrl.signal)
  const [card]=cards()
  const state=structuredClone(service.store.state)
  state.authorizationActions[card.requestId].requiresReconciliation='previous-run'
  service.store.save(state)
  assert.throws(()=>decide(card.requestId),/reconcile/i)
  ctrl.abort()
  await assert.rejects(wait)
  assert.throws(()=>decide(card.requestId))
  assert.equal(Object.keys(service.store.state.taskAuthorizations.grants).length,0)
  assert.ok(guard(call))
})

test('reject does not dispatch or re-prompt for the same call',async t=>{
  const {guard,call,cards,decide}=fixture(t)
  const wait=guard.beforeDispatch(call,new AbortController().signal)
  const [card]=cards()
  decide(card.requestId,'reject')
  await assert.rejects(wait)
  assert.deepEqual(cards(),[])
  assert.ok(guard(call))
})

test('two pending calls share one card but only one dispatch can spend a one-call grant',async t=>{
  const {service,guard,call,cards,decide}=fixture(t)
  const signal=new AbortController().signal
  const second={...call,callId:'second-call'}
  const waiting=[guard.beforeDispatch(call,signal),guard.beforeDispatch(second,signal)]
  assert.equal(cards().length,1)
  decide(cards()[0].requestId)
  await Promise.all(waiting)
  assert.equal(guard(call),undefined)
  assert.match(guard(second),/EXHAUSTED/)
  const [grant]=Object.values(service.store.state.taskAuthorizations.grants)
  assert.equal(grant.usedCalls,1)
})

test('a cancelled or lost Host execution cannot gain a late grant or be reconstructed by the model',async t=>{
  const {service,guard,call,cards,decide}=fixture(t)
  const ctrl=new AbortController()
  const waiting=guard.beforeDispatch(call,ctrl.signal)
  const [card]=cards()
  const reopened=new CreatorService({}, {root:service.store.root,runtime:{}})
  try {
    assert.deepEqual(reopened.authorizationSummary().pendingAuthorizations,[])
    assert.throws(()=>reopened.resolveAuthorization({requestId:card.requestId,sessionId:'owner',decision:'approve'}),/no longer waiting/)
  } finally {reopened.store.close()}
  ctrl.abort()
  await assert.rejects(waiting)
  assert.deepEqual(cards(),[])
  assert.throws(()=>decide(card.requestId),/no longer waiting/)
  const replacement=new AbortController()
  const later=guard.beforeDispatch({...call,callId:'different-call'},replacement.signal)
  const [laterCard]=cards()
  assert.notEqual(laterCard.requestId,card.requestId,'A stale browser tab must not be able to approve a new execution')
  assert.throws(()=>decide(card.requestId),/no longer waiting/)
  replacement.abort()
  await assert.rejects(later)
  await assert.rejects(service.execute({action:'run_task',authorizationRequestId:card.requestId},{agent:{session:{id:'owner'}}}),/cannot start another task/)
  const local={name:'read',callId:'unrelated'}
  await guard.beforeDispatch(local,new AbortController().signal)
  assert.equal(guard(local),undefined)
  assert.deepEqual(cards(),[])
})
