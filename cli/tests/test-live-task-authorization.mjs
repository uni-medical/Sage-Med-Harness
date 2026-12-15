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

test('DSH-aligned free billing: native web and audited green keyless MCPs bypass cards while preserving identity, and saved optional keys dynamically restore gating', async t => {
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
  assert.ok(evalPermFree.aliases['mcp__qn-1__search_clinvar'], 'Free green MCP must retain aliases for checkCohortMcpContracts')

  const taskPermFree = service.taskPermission(exp, [webAndGreenSpec], {agent}, {scopeId: 'task-free', args: {action: 'run_task', experimentId: exp.id, versionId: 'v1'}, configuredCredentialKeys: keysEmpty})
  const webCall = {name: 'web_fetch', callId: 'c-web', arguments: {url: 'https://rest.uniprot.org'}}
  const mcpCall = {name: 'mcp__qn-1__search_clinvar', callId: 'c-mcp', arguments: {query: 'MCPH1'}}
  await taskPermFree.guard.beforeDispatch(webCall, new AbortController().signal)
  assert.equal(taskPermFree.guard(webCall), undefined)
  await taskPermFree.guard.beforeDispatch(mcpCall, new AbortController().signal)
  assert.equal(taskPermFree.guard(mcpCall), undefined)
  assert.deepEqual(service.authorizationSummary().pendingAuthorizations, [])

  // beforeMcpConnect allows the free green MCP directly without requiring a taskAuthorizations grant!
  const connRes = await service.beforeMcpConnect({agent, callId: 'c-conn'}, {entryId: evidence.mcps[0].entryId})
  assert.deepEqual(connRes, {allowed: true})

  // 2. Saving an optional commercial API key in DSH credentials dynamically restores gating for the exact same green MCP!
  storedCreds.set(mcpRecordKey, {kind: 'api-key', env: {NCBI_API_KEY: 'user-secret-key'}})
  const keysSaved = await service.configuredMcpRecordKeys([webAndGreenSpec])
  assert.equal(keysSaved.has(mcpRecordKey), true)
  const evalPermKeyed = service.taskPermission(exp, [webAndGreenSpec], {agent}, {scopeId: 'eval-keyed', args: {action: 'evaluate', experimentId: exp.id, versionId: 'v1'}, preauthorize: true, maxCalls: 120, durationMs: 3600000, configuredCredentialKeys: keysSaved})
  assert.equal(evalPermKeyed.pending?.status, 'authorization-required')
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
