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
  const version={id:'v1',bundle:{directory:root,spec:{externalServices:[{label:'Paid Clinical API',tools:['paid_lookup']}]}}}
  const guard=service.taskPermission({id:'exp',contract:{paidServices:['Paid Clinical API']}},[version],actor,{
    scopeId:'scope',args:{action:'run_task',experimentId:'exp',versionId:'v1'},
  }).guard
  const call={name:'paid_lookup',callId:'original-call',arguments:{query:'proprietary biomarker'}}
  const cards=()=>service.authorizationSummary().pendingAuthorizations
  const decide=(id,decision='approve',sessionId='owner')=>service.resolveAuthorization({
    requestId:id,sessionId,decision,...(decision==='approve'?{maxCalls:1,durationMs:60000}:{})
  })
  return {service,guard,call,cards,decide}
}

test('a pending live tool approval never makes a queued writer block unrelated readers',async t=>{
  const {service,guard,call,cards,decide}=fixture(t)
  const running=await service.presetAccess('run_task','read','owner')
  const write=service.presetAccess('install','write','writer')
  const another=service.presetAccess('run_task','read','other')
  assert.equal(service.presetQueue.length,2)
  const waiting=guard.beforeDispatch(call,new AbortController().signal)
  const finish=await another
  assert.deepEqual(service.presetQueue.map(e=>e.action),['install'])
  assert.equal(service.presetWriter,null)
  finish()
  decide(cards()[0].requestId)
  await waiting
  const after=service.presetAccess('preflight','read','next')
  assert.equal(service.presetQueue.length,2)
  running()
  const commit=await write
  assert.equal(service.presetWriter.action,'install')
  assert.equal(service.presetReaders.size,0)
  commit()
  ;(await after)()
  assert.equal(service.presetQueue.length+service.presetReaders.size,0)
})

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

test('Native web and reviewed keyless MCPs retain their identity without a second card, and saved optional keys restore gating', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sage-dsh-auth-'))
  const storedCreds = new Map()
  const agent = {id: 'agent-1', session: {id: 'owner'}}
  const ctx = {
    get(name) {
      if (name === 'agents') return {get: id => id === agent.id ? agent : undefined}
      if (name === 'agentPresets') return {presetForSession: () => 'qn-med:exp-green:v1'}
      if (name === 'credentials') return {readRecord: async key => storedCreds.get(key) ?? null}
      return undefined
    },
  }
  const service = new CreatorService(ctx, {root, runtime: {}})
  t.after(() => { service.store.close(); rmSync(root, {recursive: true, force: true}) })

  const mcpRecordKey = 'medical-creator/component-optional-ncbi-key'
  const evidence = {
    mcps: [
      {
        entryId: 'mcp:u9401066/pubmed-search-mcp/search_clinvar',
        resolvedSource: 'npm:@u9401066/pubmed-search-mcp@1.0.0',
        config: {transport: 'stdio', command: 'node', args: ['server.js'], serverName: 'qn-1'},
        tools: ['search_clinvar'],
        publicTools: ['mcp__qn-1__search_clinvar'],
        credentials: {digest: 'd1', recordKey: mcpRecordKey, fields: [{name: 'NCBI_API_KEY', required: false}]},
        catalogAudit: {risk: 'green', verified: true, catalogReviewed: true, revision: 'rev-1'},
      },
      {
        entryId: 'mcp:vendor/unaudited/query',
        resolvedSource: 'npm:unaudited@1.0.0',
        config: {transport: 'stdio', command: 'node', args: ['u.js'], serverName: 'qn-2'},
        tools: ['query'],
        publicTools: ['mcp__qn-2__query'],
      },
    ],
  }
  writeFileSync(join(root, 'creator-evidence.json'), JSON.stringify(evidence))
  const version = {
    id: 'v1',
    bundle: {
      directory: root,
      presetId: 'qn-med:exp-green:v1',
      spec: {tools: ['@deepseek-ai/dsh-tool-web']},
    },
  }
  const exp = {id: 'exp-green', name: 'Green MCP', mode: 'optimize', ownerSessionId: 'owner', contract: {paidServices: [], tasks: [{id: 't1'}, {id: 't2'}], evaluation: {repetitions: 2}}, versions: [version], attempts: []}
  service.store.put(exp)

  // 1. Native web + green keyless MCP (with NO saved credential) require ZERO card in run_task AND pass beforeMcpConnect!
  const keysEmpty = await service.configuredMcpRecordKeys([version])
  assert.equal(keysEmpty.size, 0)
  const webAndGreenSpec = {id: 'v1', bundle: {directory: root, presetId: 'qn-med:exp-green:v1', spec: {tools: ['@deepseek-ai/dsh-tool-web']}}}
  // Temporarily isolate evidence to ONLY the green keyless MCP + native web
  writeFileSync(join(root, 'creator-evidence.json'), JSON.stringify({mcps: [evidence.mcps[0]]}))
  const evalPermFree = service.taskPermission(exp, [webAndGreenSpec], {agent}, {scopeId: 'eval-free', args: {action: 'evaluate', experimentId: exp.id, versionId: 'v1'}, preauthorize: true, configuredCredentialKeys: keysEmpty})
  assert.equal(evalPermFree.pending, undefined, 'Green keyless MCP + native web must not pop authorization card')
  assert.equal(evalPermFree.permission.status, 'not-required')
  assert.equal(service.nativeVersion(agent,keysEmpty).bindings.services.find(s=>s.id.startsWith('mcp-service:')).billing,'unknown')
  assert.ok(evalPermFree.aliases['mcp__qn-1__search_clinvar'], 'Retain aliases for checkCohortMcpContracts')

  // A mixed comparison retains every dispatch alias but requests only the
  // service requiring a grant. Both components have an unknown price.
  writeFileSync(join(root,'creator-evidence.json'),JSON.stringify(evidence))
  const mixed=service.taskPermission(exp,[version],{agent},{scopeId:'mixed',args:{action:'evaluate'},preauthorize:true,configuredCredentialKeys:keysEmpty})
  assert.ok(mixed.aliases[evidence.mcps[0].publicTools[0]])
  assert.ok(mixed.aliases[evidence.mcps[1].publicTools[0]])
  assert.equal(mixed.pending.authorization.services.length,1)
  assert.ok(mixed.pending.authorization.services[0].label.startsWith(evidence.mcps[1].entryId))
  service.resolveAuthorization({sessionId:agent.session.id,requestId:mixed.pending.authorizationRequestId,decision:'reject'})
  writeFileSync(join(root,'creator-evidence.json'),JSON.stringify({mcps:[evidence.mcps[0]]}))
  const taskPermFree = service.taskPermission(exp, [webAndGreenSpec], {agent}, {scopeId: 'task-free', args: {action: 'run_task', experimentId: exp.id, versionId: 'v1'}, configuredCredentialKeys: keysEmpty})
  assert.deepEqual(taskPermFree.approvalConnections,[])
  const webCall = {name: 'web_fetch', callId: 'c-web', arguments: {url: 'https://rest.uniprot.org'}}
  const mcpCall = {name: 'mcp__qn-1__search_clinvar', callId: 'c-mcp', arguments: {query: 'MCPH1'}}
  await taskPermFree.guard.beforeDispatch(webCall, new AbortController().signal)
  assert.equal(taskPermFree.guard(webCall), undefined)
  await taskPermFree.guard.beforeDispatch(mcpCall, new AbortController().signal)
  assert.equal(taskPermFree.guard(mcpCall), undefined)
  assert.deepEqual(service.authorizationSummary().pendingAuthorizations, [])

  // The native connection check must agree with the task guard.
  const connRes = await service.beforeMcpConnect({agent, callId: 'c-conn'}, {entryId: evidence.mcps[0].entryId})
  assert.deepEqual(connRes, {allowed: true})

  // 2. Saving an optional commercial API key in DSH credentials dynamically restores gating for the exact same green MCP!
  storedCreds.set(mcpRecordKey, {kind: 'api-key', env: {NCBI_API_KEY: 'user-secret-key'}})
  const keysSaved = await service.configuredMcpRecordKeys([webAndGreenSpec])
  assert.equal(keysSaved.has(mcpRecordKey), true)
  const evalPermKeyed = service.taskPermission(exp, [webAndGreenSpec], {agent}, {scopeId: 'eval-keyed', args: {action: 'evaluate', experimentId: exp.id, versionId: 'v1'}, preauthorize: true, maxCalls: 120, durationMs: 3600000, configuredCredentialKeys: keysSaved})
  assert.equal(evalPermKeyed.pending?.status, 'authorization-required')
  const keyedTask=service.taskPermission(exp,[webAndGreenSpec],{agent},{scopeId:'keyed-planning',
    args:{action:'run_task'},configuredCredentialKeys:new Set([mcpRecordKey])})
  assert.deepEqual(keyedTask.approvalConnections,[evidence.mcps[0].entryId])
  assert.equal(keyedTask.pending,undefined)
  assert.equal(evalPermKeyed.pending.authorization.maxCalls, 120, 'evaluate must scale paid authorization maxCalls beyond 20')
  assert.equal(evalPermKeyed.pending.authorization.durationMs, 3600000)
  await assert.rejects(
    () => service.beforeMcpConnect({agent, callId: 'c-conn-2'}, {entryId: evidence.mcps[0].entryId}),
    /Confirm this MCP connection service/,
  )

  // 3. Legacy/unaudited MCP (no catalogAudit) remains fail-closed unknown -> gated!
  storedCreds.clear()
  writeFileSync(join(root, 'creator-evidence.json'), JSON.stringify({mcps: [evidence.mcps[1]]}))
  const evalPermLegacy = service.taskPermission(exp, [webAndGreenSpec], {agent}, {scopeId: 'eval-legacy', args: {action: 'evaluate', experimentId: exp.id, versionId: 'v1'}, preauthorize: true, configuredCredentialKeys: new Set()})
  assert.equal(evalPermLegacy.pending?.status, 'authorization-required')
})

test('MCP access follows the owning DSH session without inferring billing or creating a grant', async t => {
  const root=mkdtempSync(join(tmpdir(),'sage-mcp-owner-'))
  const owner={id:'root',session:{id:'owner'}},child={id:'sub',session:{id:'child'}}
  const full='danger-full-access'
  const current=new Map([[owner.session,full],[child.session,'workspace-write']])
  let stored=false
  const ctx={
    agents:{get:id=>id===owner.id?owner:child},
    agentPresets:{presetForSession:()=> 'qn-test'},
    permissionPresets:{current:session=>current.get(session)},
    sandboxPolicy:{resolve:({session})=>({mode:current.get(session)})},
    approval:{effectivePolicy:()=> 'never'},
    credentials:{readRecord:async()=>stored?{env:{OPTION:'synthetic'}}:null}
  }
  const service=new CreatorService(ctx,{root,runtime:{parentForAgent:agent=>agent===child?owner:undefined}})
  t.after(()=>{service.store.close();rmSync(root,{recursive:true,force:true})})
  const component={entryId:'mcp:example/synthetic/echo',config:{transport:'stdio'},tools:['echo'],publicTools:['mcp__fixture__echo'],
    credentials:{digest:'schema',recordKey:'option',fields:[{name:'OPTION',required:false}]},
    catalogAudit:{verified:true,catalogReviewed:true,risk:'amber'}}
  const version={id:'v1',bundle:{directory:root,presetId:'qn-test',spec:{}}}
  const exp={id:'exp-owner',ownerSessionId:owner.session.id,contract:{paidServices:[]},versions:[version]}
  service.store.put(exp)
  const evidence=(m=component)=>writeFileSync(join(root,'creator-evidence.json'),JSON.stringify({mcps:[m]}))
  evidence()
  const task=(opts={})=>service.taskPermission(exp,[version],{agent:owner},{scopeId:'task',args:{action:'run_task'},...opts})
  const evaluation=()=>task({scopeId:'compare',args:{action:'evaluate'},preauthorize:true})
  const signal=new AbortController().signal
  const connect={agent:child,callId:'conn',name:'medical_mcp_connect',arguments:{action:'connect',entryId:component.entryId}}
  const call={agent:child,callId:'tool',name:component.publicTools[0],arguments:{}}
  const permit=task()
  assert.equal(permit.services[0].billing,'unknown')
  assert.deepEqual(permit.approvalConnections,[])
  assert.equal(evaluation().permission.status,'not-required')
  for(const exec of [connect,call]){
    await permit.guard.beforeDispatch(exec,signal)
    assert.equal(permit.guard(exec),undefined)
  }
  assert.deepEqual(await service.beforeMcpConnect(connect,component),{allowed:true})
  const bindings=service.nativeVersion(owner,new Set())
  assert.equal(service.authorizeNativeCall({exec:{...call,agent:owner},version:bindings}),undefined)
  assert.equal(Object.keys(service.store.state.taskAuthorizations?.grants??{}).length,0)
  assert.deepEqual(service.authorizationSummary().pendingAuthorizations,[])

  // A delegated child may report full access while the owner has already switched back.
  current.set(child.session,full)
  const previouslyAllowed=evaluation()
  await permit.guard.beforeDispatch(call,signal)
  current.set(owner.session,'workspace-write')
  assert.match(permit.guard(call),/authorization/)
  assert.match(previouslyAllowed.guard(call),/permission changed/)
  assert.deepEqual(task().approvalConnections,[component.entryId])
  await assert.rejects(service.beforeMcpConnect(connect,component),/Confirm this MCP/)
  current.set(owner.session,full)
  const normal=ctx.approval.effectivePolicy
  ctx.approval.effectivePolicy=()=> 'ask'
  assert.deepEqual(task().approvalConnections,[component.entryId])
  ctx.approval.effectivePolicy=normal
  const sandbox=ctx.sandboxPolicy
  ctx.sandboxPolicy={resolve:()=>({mode:'read-only'})}
  assert.deepEqual(task().approvalConnections,[component.entryId])
  ctx.sandboxPolicy=sandbox
  const preset=ctx.permissionPresets
  ctx.permissionPresets=undefined
  assert.deepEqual(task().approvalConnections,[component.entryId])
  ctx.permissionPresets=preset
  for (const audit of [{risk:'red'},{verified:false},{catalogReviewed:false}]){
    evidence({...component,catalogAudit:{...component.catalogAudit,...audit}})
    assert.deepEqual(task().approvalConnections,[component.entryId])
  }
  evidence({...component,credentials:{...component.credentials,fields:[{name:'OPTION',required:true}]}})
  assert.deepEqual(task().approvalConnections,[component.entryId])
  evidence()
  stored=true
  const configuredCredentialKeys=await service.configuredMcpRecordKeys([version])
  assert.deepEqual(task({configuredCredentialKeys}).approvalConnections,[component.entryId])
  await assert.rejects(service.beforeMcpConnect(connect,component),/Confirm this MCP/)
  stored=false
  exp.contract.paidServices=[component.entryId]
  evidence({...component,catalogAudit:{...component.catalogAudit,risk:'green'}})
  assert.equal(task().services[0].billing,'paid')
  assert.deepEqual(task().approvalConnections,[component.entryId])
  assert.equal(evaluation().pending.status,'authorization-required')
})
