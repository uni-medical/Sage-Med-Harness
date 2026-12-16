import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import {createHash} from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {toolProgress} from '../../integrations/shusheng-qingnang/lib/creator/observations.js'
import { fileURLToPath } from 'node:url'
import {
  assertPublicHttpUrl,
  executeMedHttpQuery,
  registerBaseTools,
  runIsolatedCalc,
} from '../../integrations/shusheng-qingnang/lib/creator/base-tools-runtime.js'
import { createBundle } from '../../integrations/shusheng-qingnang/lib/creator/bundles.js'
import { isEndogenousTargetTimeout } from '../../integrations/shusheng-qingnang/lib/creator/evaluation.js'
import { criticPrompt } from '../../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js'
import {mountCreatorHost} from '../../integrations/shusheng-qingnang/lib/creator/host.js'
import {REVIEWER_ID} from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'
import { createNativeRuntime } from '../../integrations/shusheng-qingnang/lib/creator/native-runtime.js'

const CREATOR_DIR = fileURLToPath(new URL('../../integrations/shusheng-qingnang/lib/creator', import.meta.url))

function createMockRuntimeHarness({
  globalToolNames = ['bash', 'medical_creator', 'plugin_manager'],
  presetToolNames = ['read', 'write', 'med_calc', 'medical_mcp_connect'],
  extraUnscopedRegistryTools = [],
  beforeCreated,
  profileContext,
  skills,
  streamLiveness = { rateLimitBackoffBaseMs: 15, maxRateLimitStreamRetries: 3 },
  runScenario,
}) {
  const listeners = new Map()
  const on = (event, handler) => {
    if (!listeners.has(event)) listeners.set(event, [])
    listeners.get(event).push(handler)
    return () => {
      const list = listeners.get(event)
      if (!list) return
      const idx = list.indexOf(handler)
      if (idx >= 0) list.splice(idx, 1)
    }
  }
  const emitSync = (event, ...args) => {
    for (const h of [...(listeners.get(event) ?? [])]) h(...args)
  }

  const makeDef = name => ({
    name,
    description: `Mock tool ${name}`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' } },
    execute: async () => ({ ok: true }),
  })

  const globalDefs = new Map(globalToolNames.map(n => [n, makeDef(n)]))
  const presetDefs = new Map(presetToolNames.map(n => [n, makeDef(n)]))
  const extraDefs = new Map(extraUnscopedRegistryTools.map(n => [n, makeDef(n)]))
  const deniedByScope = new WeakMap()
  const guards = []

  const toolsService = {
    definitions(scope) {
      if (!scope) return [...globalDefs.values(), ...extraDefs.values()]
      const denied = deniedByScope.get(scope) ?? new Set()
      const merged = new Map()
      for (const [k, v] of globalDefs) if (!denied.has(k)) merged.set(k, v)
      for (const [k, v] of presetDefs) if (!denied.has(k)) merged.set(k, v)
      return [...merged.values()]
    },
    get(name, scope) {
      if (!scope) return globalDefs.get(name) ?? extraDefs.get(name)
      const denied = deniedByScope.get(scope) ?? new Set()
      if (denied.has(name)) return undefined
      return presetDefs.get(name) ?? globalDefs.get(name)
    },
    restrict() { return () => {} },
    guard(fn) {
      guards.push(fn)
      return () => {
        const i = guards.indexOf(fn)
        if (i >= 0) guards.splice(i, 1)
      }
    },
  }

  const agentsMap = new Map()
  const parentAgent = {
    id: 'parent-1',
    session: { id: 'sess-parent-1', requestHeader: () => ({ config: { provider: 'mock', model: 'mock-m1' } }) },
    model: { current: () => ({ provider: 'mock', model: 'mock-m1' }) },
    options: {},
  }
  agentsMap.set(parentAgent.id, parentAgent)

  let llmStreamHandler = async function* () {
    yield { type: 'text-delta', delta: 'ok' }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  const invokeLlmStream = options => {
    const middlewares = [...(listeners.get('llm/stream') ?? [])]
    const runIdx = idx => (idx >= middlewares.length ? llmStreamHandler(options) : middlewares[idx](options, () => runIdx(idx + 1)))
    return runIdx(0)
  }

  const llmService = {
    resolveCallConfig: async cfg => ({ provider: cfg.provider, model: cfg.model }),
    stream: options => invokeLlmStream(options),
  }

  const spawnProvider = {
    inheritsParentContext: false,
    capabilities: { agentPreset: true, agentOptions: true, depthLimit: true },
    prepareContinuable: () => {},
  }

  const ctx = {
    on,
    get(name) {
      if (name === 'agents') return { get: id => agentsMap.get(id), currentInitiator: () => undefined }
      if (name === 'tools') return toolsService
      if (name === 'llm') return llmService
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write', workspaceRoot: os.tmpdir() }) }
      if (name === 'agentPresets') return { list: async () => [{ id: 'preset-1', broken: false }] }
      if (name === 'subagents') {
        return {
          getProvider: p => (p === 'spawn' ? spawnProvider : undefined),
          resolveMaxDepth: () => 2,
          rootOf: () => null,
          namesOf: () => [],
          startActivation: async spec => {
            const childId = spec.childId
            const childDenied = new Set()
            const childAgent = {
              id: childId,
              session: { id: childId },
              ctx: {
                fiber: { state: 1 },
                skills,profileContext,
                on,
                tools: {
                  restrict: ({ deny = [] }) => {
                    for (const n of deny) childDenied.add(n)
                    return () => {}
                  },
                  guard: fn => toolsService.guard(fn),
                },
              },
            }
            deniedByScope.set(childAgent, childDenied)
            agentsMap.set(childId, childAgent)
            beforeCreated?.(childAgent)
            emitSync('agent/created', { agent: childAgent })

            const runGuard = (name, callId = 'call-1', args) => {
              const exec = { agent: childAgent, name, arguments:args, callId, signal: spec.signal }
              for (const g of guards) {
                const res = g(exec)
                if (res !== undefined) return res
              }
              return undefined
            }
            const emitSessionEvent = event => emitSync('session/event', { id: childId }, event)
            const resultPromise = Promise.resolve().then(() => runScenario({
              childId,
              childAgent,
              registerTool:name=>{presetDefs.set(name,makeDef(name));emitSync('tools/change')},
              signal: spec.signal,
              runGuard,
              emitSessionEvent,
              callStream: streamImpl => {
                llmStreamHandler = streamImpl
                return invokeLlmStream({ sessionId: childId, provider: 'mock', model: 'mock-m1' })
              },
            }))

            return {
              childId,
              result: resultPromise,
              dispose: async () => {
                childAgent.ctx.fiber.state = 3
                emitSync('tools/change')
              },
            }
          },
        }
      }
      return undefined
    },
  }

  return { runtime: createNativeRuntime(ctx, { streamLiveness }), parentAgent, ctx, guards, listeners }
}

test('med_calc evaluates single expressions with trailing semicolons and emits undefined return hints', async () => {
  const r1 = await runIsolatedCalc('stats.mean([1, 2, 3]);', '{"data":null,"files":[]}')
  assert.equal(r1.ok, true)
  assert.equal(r1.result, 2)
  assert.deepEqual(r1.logs, [])

  const r2 = await runIsolatedCalc('2 + 2; ; ', '{"data":null,"files":[]}')
  assert.equal(r2.ok, true)
  assert.equal(r2.result, 4)

  const r3 = await runIsolatedCalc('const x = 10;\nx * 2;', '{"data":null,"files":[]}')
  assert.equal(r3.ok, true)
  assert.equal(r3.result, null)
  assert.ok(r3.logs.some(l => /returned undefined/i.test(l)))
})

test('med_calc parseDelimited preserves clinical IDs/barcodes and stats rejects NaN/null/singular matrices', async () => {
  const csv = 'id,barcode,icd,pval,zero,neg,empty\n00142,9007199254740993,001.0,1e-5,0,-0.0795,\n00007,9007199254740991,-001,2.5,0.0,3.14,ok'
  const r1 = await runIsolatedCalc('stats.parseCsv(data.csv)', JSON.stringify({ data: { csv }, files: [] }))
  assert.equal(r1.ok, true)
  assert.equal(r1.result[0].id, '00142')
  assert.equal(r1.result[0].barcode, '9007199254740993')
  assert.equal(r1.result[0].icd, '001.0')
  assert.equal(r1.result[0].pval, 1e-5)
  assert.equal(r1.result[0].zero, 0)
  assert.equal(r1.result[0].neg, -0.0795)
  assert.equal(r1.result[0].empty, null)
  assert.equal(r1.result[1].barcode, 9007199254740991)

  const dupCsv = 'col,col,col_2\n1,2,3'
  const rDup = await runIsolatedCalc('stats.parseCsv(data.csv)', JSON.stringify({ data: { csv: dupCsv }, files: [] }))
  assert.equal(rDup.ok, true)
  assert.deepEqual(Object.values(rDup.result[0]), [1, 2, 3])

  const rQ = await runIsolatedCalc('stats.quantile([100, 1, NaN, 2, 3], 0.25)', '{"data":null,"files":[]}')
  assert.equal(rQ.ok, true)
  assert.equal(rQ.result, null)
  assert.ok(rQ.logs.some(l => /non-finite/i.test(l)))

  const rNull = await runIsolatedCalc('stats.mean([1, null, 3])', '{"data":null,"files":[]}')
  assert.equal(rNull.ok, true)
  assert.equal(rNull.result, null)

  const rNanLin = await runIsolatedCalc('stats.solveLinear([[NaN, 1], [1, 1]], [1, 2])', '{"data":null,"files":[]}')
  assert.equal(rNanLin.ok, false)

  const rSing = await runIsolatedCalc('stats.solveLinear([[1, 2], [2, 4]], [3, 6])', '{"data":null,"files":[]}')
  assert.equal(rSing.ok, false)

  const rOkLin = await runIsolatedCalc('stats.solveLinear([[2, 1], [1, 3]], [1, 2])', '{"data":null,"files":[]}')
  assert.equal(rOkLin.ok, true)
  assert.ok(Math.abs(rOkLin.result[0] - 0.2) < 1e-12 && Math.abs(rOkLin.result[1] - 0.6) < 1e-12)
})

test('med_http_query blocks ALL_PROXY/socks5 fallback, split-horizon POST SSRF, and formats non-Error aborts cleanly', async () => {
  const saved = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    https_proxy: process.env.https_proxy,
    ALL_PROXY: process.env.ALL_PROXY,
    all_proxy: process.env.all_proxy,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  }
  const clearProxyEnv = () => { for (const k of Object.keys(saved)) delete process.env[k] }
  const failingLookup = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) }

  try {
    clearProxyEnv()
    process.env.ALL_PROXY = 'socks5://127.0.0.1:7890'
    await assert.rejects(
      () => assertPublicHttpUrl('https://internal.corp.example/api', failingLookup, { allowProxyUnresolvedDns: true }),
      err => err.code === 'ENOTFOUND',
    )

    clearProxyEnv()
    process.env.HTTPS_PROXY = 'http://proxy.corp.local:8080'
    await assert.rejects(
      () => executeMedHttpQuery(
        { url: 'https://ehr-api.corp.hospital.org/v1/patients', method: 'POST', body: { x: 1 } },
        {},
        { lookup: failingLookup, fetch: async () => { throw new Error('Should not dispatch') } },
      ),
      err => err.code === 'ENOTFOUND',
    )

    const getRes = await executeMedHttpQuery(
      { url: 'https://api.public-via-proxy.org/v1', method: 'GET' },
      {},
      {
        lookup: failingLookup,
        fetch: async () => new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } }),
      },
    )
    assert.equal(getRes.ok, true)
    assert.deepEqual(getRes.json, { ok: 1 })
  } finally {
    clearProxyEnv()
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v
  }

  const ac = new AbortController()
  ac.abort({ kind: 'parent' })
  await assert.rejects(
    () => executeMedHttpQuery({ url: 'https://example.com' }, { signal: ac.signal }),
    err => err instanceof Error && err.code === 'ABORT_ERR' && !err.message.includes('[object Object]') && err.message.includes('parent'),
  )
})

test('registerBaseTools marks concurrency safety, normalizes leading ./ preloads, and createBundle gates base tools', async () => {
  const registered = []
  const readPaths = []
  const dispose = registerBaseTools(
    { tools: { register: def => { registered.push(def); return () => {} } } },
    { enableCalc: true, enableCalcFiles: true, enableHttp: true },
    { taskContext: async () => ({ readArtifact: async rel => { readPaths.push(rel); return { bytes: Buffer.from('a,b\n1,2\n', 'utf8') } } }) },
  )
  const calc = registered.find(d => d.name === 'med_calc')
  const httpTool = registered.find(d => d.name === 'med_http_query')
  assert.equal(calc.isConcurrencySafe(), true)
  assert.equal(httpTool.isConcurrencySafe(), true)
  assert.match(calc.parameters.properties.code.description, /do not redeclare pre-injected parameter names/i)

  const res = await calc.execute({ code: 'files["cohort.csv"][0].b', files: ['./cohort.csv'] }, {})
  assert.equal(res.ok, true)
  assert.equal(res.result, 2)
  assert.deepEqual(readPaths, ['cohort.csv'])
  dispose()

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-bundle-base-'))
  try {
    const withTools = await createBundle(tmpRoot, {
      experimentId: 'exp-base',
      versionId: 'v1',
      spec: { name: 'With Base', instructions: 'Use tools.', tools: ['files', 'web'] },
    })
    const withPatch = JSON.parse(await fs.readFile(path.join(withTools.directory, 'cordis.patch.yml'), 'utf8'))
    assert.ok(withPatch[0].insert[0].config.plugins.some(p => p.id === 'qn-med-base-tools'))

    const textOnly = await createBundle(tmpRoot, {
      experimentId: 'exp-text',
      versionId: 'v1',
      spec: { name: 'Pure Text', instructions: 'No tools.', tools: [] },
    })
    const textPatch = JSON.parse(await fs.readFile(path.join(textOnly.directory, 'cordis.patch.yml'), 'utf8'))
    assert.equal(textPatch[0].insert[0].config.plugins.some(p => p.id === 'qn-med-base-tools'), false)
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('child sees only local repeat signals, without result injection, blocking a new lookup or replaying it',async()=>{
  let context,disposed=false
  const hints=[]
  const {runtime,parentAgent}=createMockRuntimeHarness({
    presetToolNames:['med_http_query','med_calc'],
    beforeCreated:agent=>{agent.ctx.systemPrompt={context:spec=>{context=spec;return()=>{disposed=true}}}},
    runScenario:async({emitSessionEvent,callStream})=>{
      for await (const _ of callStream(async function*(){
        yield {type:'usage',usage:{inputTokens:1,outputTokens:1,totalTokens:2}}
        yield {type:'finish',reason:{kind:'stop'}}
      })) {}
      let seq=0
      const invoke=(name,args,text,isError=false)=>{
        emitSessionEvent({seq:++seq,type:'assistant/message',data:{}})
        const callId='id-'+seq
        emitSessionEvent({seq:++seq,type:'tool/call',data:{callId,name,arguments:args}})
        emitSessionEvent({seq:++seq,type:'tool/result',data:{message:{toolCallId:callId,isError,content:[{type:'text',text}]}}})
        hints.push(context?.text()??'')
      }
      invoke('med_calc',{a:1},'private')
      invoke('med_calc',{a:2},'private')
      invoke('med_calc',{a:2},'changed')
      invoke('med_calc',{a:2},'private')
      invoke('med_http_query',{url:'https://a.example.test/?id=1'},'private failure',true)
      invoke('med_http_query',{url:'https://b.example.test/?id=2'},'private failure',true)
      invoke('med_http_query',{url:'https://a.example.test/?id=3'},'private failure',true)
      invoke('med_http_query',{url:'https://a.example.test/?id=4'},'success')
      emitSessionEvent({seq:++seq,type:'turn/end',data:{}})
      return {stopReason:'completed',output:[{type:'text',text:'done'}]}
    }
  })
  const run=await runtime.run({parentAgent,presetId:'preset-1',executionMode:'task',prompt:'test',cwd:os.tmpdir(),modelSnapshot:await runtime.freezeModel(parentAgent)})
  assert.equal(run.status,'completed')
  assert.equal(context.required,true)
  assert.equal(disposed,true)
  assert.deepEqual(hints.map(Boolean),[false,false,false,true,false,false,true,false])
  assert.doesNotMatch(hints.join(' '),/private|https:|example/)
  assert.deepEqual(run.toolCalls.map(c=>c.observation?.repeatKind??null),[null,null,null,'unchanged',null,null,'failure',null])
  assert.equal(run.toolCalls[3].observation.repeatOf,run.toolCalls[1].callId)
  assert.equal(run.toolCalls[6].observation.repeatOf,run.toolCalls[4].callId)
})

test('native-runtime tools.guard recovers on unknown tool typos while failing closed on forbidden tools, and preserves RATE_LIMIT providerFailure', async () => {
  // Recoverable typo + cap 64 + accurate not-dispatched
  {
    const { runtime, parentAgent } = createMockRuntimeHarness({
      runScenario: async ({ runGuard, callStream, emitSessionEvent }) => {
        for await (const _ of callStream(async function* () {
          yield { type: 'text-delta', delta: 'ok' }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })) {}
        for (let i = 0; i < 70; i++) {
          const callId = `typo-${i}`
          emitSessionEvent({ seq: i * 2 + 1, type: 'tool/call', data: { callId, name: `medicine_mcp_${i}`, arguments: '{}' } })
          const denial = runGuard(`medicine_mcp_${i}`, callId)
          assert.match(denial, /Unknown tool/)
          emitSessionEvent({ seq: i * 2 + 2, type: 'tool/result', data: { message: { toolCallId: callId, isError: true, content: [{ type: 'text', text: denial }] } } })
        }
        emitSessionEvent({ seq: 200, type: 'turn/end', data: {} })
        return { stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }
      },
    })
    const snap = await runtime.freezeModel(parentAgent)
    const run = await runtime.run({ parentAgent, presetId: 'preset-1', prompt: 'test', cwd: os.tmpdir(), modelSnapshot: snap })
    assert.equal(run.status, 'completed')
    assert.equal(run.evidence.toolPolicyViolation, null)
    assert.equal(run.evidence.toolDenials.length, 64)
    assert.equal(run.toolCalls[69].dispatchDisposition, 'not-dispatched')
  }

  // Real blocked global / management / out-of-preset tools strictly abort
  for (const forbidden of ['bash', 'medical_creator', 'secret_host_tool']) {
    const { runtime, parentAgent } = createMockRuntimeHarness({
      extraUnscopedRegistryTools: ['secret_host_tool'],
      runScenario: async ({ runGuard, signal }) => {
        const denial = runGuard(forbidden, 'c-bad')
        assert.ok(denial)
        assert.equal(signal.aborted, true)
        return { stopReason: 'aborted', output: [] }
      },
    })
    const snap = await runtime.freezeModel(parentAgent)
    const run = await runtime.run({ parentAgent, presetId: 'preset-1', prompt: 'test', cwd: os.tmpdir(), modelSnapshot: snap })
    assert.equal(run.status, 'invalid')
    assert.ok(run.evidence.toolPolicyViolation)
  }

  // 429 RATE_LIMIT preserved across outer llm/retry + error assistant/message -> exogenous timeout
  {
    const { runtime, parentAgent } = createMockRuntimeHarness({
      streamLiveness: { rateLimitBackoffBaseMs: 5, maxRateLimitStreamRetries: 0 },
      runScenario: async ({ callStream, emitSessionEvent, signal }) => {
        for await (const _ of callStream(async function* () {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT' } } }
        })) {}
        emitSessionEvent({ seq: 1, type: 'llm/retry', data: { failure: { code: 'RATE_LIMIT' } } })
        emitSessionEvent({ seq: 2, type: 'assistant/message', data: { stopReason: 'error', error: { code: 'RATE_LIMIT' } } })
        try {
          for await (const _ of callStream(async function* () {
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ABORTED' } } }
          })) {}
        } catch {}
        return { stopReason: 'aborted', output: [] }
      },
    })
    const snap = await runtime.freezeModel(parentAgent)
    const run = await runtime.run({ parentAgent, presetId: 'preset-1', prompt: 'test', cwd: os.tmpdir(), modelSnapshot: snap, timeoutMs: 80 })
    assert.equal(run.status, 'timed-out')
    assert.deepEqual(run.evidence.providerFailure, { source: 'native-llm-stream', code: 'RATE_LIMIT' })
    assert.equal(isEndogenousTargetTimeout(run), false)
  }
})

test('criticPrompt includes anti-echo guidance and service.js guards output-repair timeout rescue', async () => {
  const e = {
    contract: {
      tasks: [{ id: 't1', input: 'test', checks: [{ type: 'json-field-equals', path: '/a', value: 'x' }], outputFile: 'result.json' }],
      evaluation: { protocol: 'rsi-v3', mode: 'checks' },
      allowedChanges: ['prompts'],
    },
  }
  const parent = { bundle: { spec: { name: 'A', instructions: 'old', tools: [] } } }
  const candidate = {
    bundle: { spec: { name: 'A', instructions: 'new', tools: [] } },
    change: { kind: 'instructions', changed: ['instructions'] },
    proposal: { hypothesis: 'h', changeSummary: 'c', expectedEffect: 'e' },
    repair: null,
  }
  const prompt = criticPrompt(e, parent, candidate)
  assert.match(prompt, /verbatim evaluation-task option strings.*neutral textbook examples \(e\.g\., TP53, R175H\)/)

  const svcSrc = await fs.readFile(path.join(CREATOR_DIR, 'service.js'), 'utf8')
  assert.match(svcSrc, /changedFromRepairInput\s*=\s*!repairInput\s*\|\|\s*found\.artifact\.source\?\.sha256\s*!==\s*repairInput\.sha256/)
})

test('native stream meters each request once and keeps omitted counters and conflicting currencies unknown',async()=>{
  const {runtime,parentAgent}=createMockRuntimeHarness({
    runScenario:async({callStream,emitSessionEvent})=>{
      for (const usage of [
        {inputTokens:10,outputTokens:5,totalTokens:18,cacheReadTokens:3,cost:0.1,currency:'USD'},
        {inputTokens:12,outputTokens:4,totalTokens:16,cost:0.2,currency:'CNY'}
      ]) {
        for await (const _ of callStream(async function* () {
          yield {type:'text-delta',delta:'ok'}
          yield {type:'usage',usage}
          yield {type:'finish',reason:{kind:'stop'}}
        })) {}
      }
      emitSessionEvent({seq:1,type:'turn/end',data:{}})
      return {stopReason:'completed',output:[{type:'text',text:'ok'}]}
    }
  })
  const modelSnapshot=await runtime.freezeModel(parentAgent)
  const run=await runtime.run({parentAgent,presetId:'preset-1',prompt:'test',cwd:os.tmpdir(),modelSnapshot})
  assert.equal(run.usage.totalTokens,34)
  assert.equal(run.usage.cacheReadTokens,3)
  assert.equal(run.observedUsage.inputTokens,22)
  assert.equal(run.observedUsage.outputTokens,9)
  assert.equal(run.observedUsage.totalTokens,34)
  assert.equal(run.observedUsage.cacheReadTokens,null)
  assert.equal(run.observedUsage.cost,null)
})

test('native Skill lock verifies the selected provider, content and exact tool set before dispatch',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'qn-skill-'))
  t.after(()=>fs.rm(directory,{recursive:true,force:true}))
  const manifest=path.join(directory,'SKILL.md')
  await fs.writeFile(manifest,'original')
  const skill={name:'check-totals',provider:'selected',directory,manifestSha256:createHash('sha256').update('original').digest('hex')}
  const selected={...skill,path:manifest,invocation:{modelInvocable:true}}
  const trial=async({override={},tools=['skill'],name=skill.name,schema,packageName}={})=>{
    let dispatch=0,denial
    const {runtime,parentAgent}=createMockRuntimeHarness({
      presetToolNames:tools,profileContext:{dir:directory},skills:{get:async()=>({...selected,...override})},
      runScenario:async({callStream,runGuard,emitSessionEvent})=>{
        for await(const _ of callStream(async function*(){
          dispatch++
          yield {type:'text-delta',delta:'ok'}
          yield {type:'finish',reason:{kind:'stop'}}
        })){}
        denial=runGuard('skill','load',{name})
        emitSessionEvent({seq:1,type:'turn/end',data:{}})
        return {stopReason:'completed',output:[{type:'text',text:'ok'}]}
      }
    })
    const run=await runtime.run({parentAgent,presetId:'preset-1',prompt:'test',cwd:directory,
      modelSnapshot:await runtime.freezeModel(parentAgent),executionMode:'task',skillLock:{skills:[skill],skillSchema:schema,packageName}})
    return {run,dispatch,denial}
  }
  const ok=await trial()
  assert.equal(ok.run.status,'completed')
  assert.equal(ok.dispatch,1)
  assert.equal(ok.run.evidence.skillBindingsVerified,true)
  assert.equal(ok.denial,undefined)
  if(process.platform==='win32'){
    const letter=manifest[0]
    const drive=letter===letter.toUpperCase()?letter.toLowerCase():letter.toUpperCase()
    assert.equal((await trial({override:{path:drive+manifest.slice(1)}})).dispatch,1)
  }
  // A local pnpm link can lead to a bundle. Desktop instead projects an
  // installed package whose manifest is hard-linked to its source copy.
  skill.installationId='test'
  const packageName='@local/test'
  const active=path.join(directory,'node_modules',packageName)
  const generation=path.join(directory,'live','node_modules',packageName)
  const relative=path.join('creator-skills',skill.installationId,'SKILL.md')
  const link=process.platform==='win32'?'junction':'dir'
  const check=async file=>(await trial({packageName,override:{path:file}})).dispatch
  const local=path.join(directory,'bundles','draft','v1')
  await fs.mkdir(path.dirname(active),{recursive:true})
  for(const dir of [local,generation]){
    await fs.mkdir(path.dirname(path.join(dir,relative)),{recursive:true})
    await fs.writeFile(path.join(dir,relative),'original')
  }
  await fs.symlink(local,active,link)
  assert.equal(await check(path.join(local,relative)),1)
  assert.equal(await check(path.join(generation,relative)),0)
  await fs.unlink(active)
  await fs.symlink(generation,active,link)
  const installed=path.join(generation,relative)
  const copy=path.join(directory,'source-copy')
  await fs.link(installed,copy)
  assert.equal(await check(installed),1)
  assert.equal(await check(path.join(active,relative)),1)
  if(process.platform==='win32')assert.equal(await check(installed.toUpperCase()),1)
  assert.equal(await check(path.join(local,relative)),0)
  assert.equal(await check(manifest),0)
  assert.equal((await trial({packageName,override:{path:installed,provider:'shadow'}})).dispatch,0)
  await fs.writeFile(copy,'changed')
  assert.equal(await check(installed),0)
  await fs.writeFile(copy,'original')
  const alias=path.join(directory,'alias')
  await fs.symlink(path.dirname(installed),alias,link)
  skill.directory=alias
  assert.equal((await trial({override:{path:path.join(alias,'SKILL.md')}})).dispatch,0)
  skill.directory=directory
  const hard=path.join(directory,'temp-hardlink')
  await fs.link(manifest,hard)
  assert.equal((await trial()).dispatch,0)
  await fs.unlink(hard)
  const inside=path.dirname(installed)
  await fs.rename(inside,inside+'-moved')
  await fs.symlink(inside+'-moved',inside,link)
  assert.equal(await check(installed),0)
  const other=await trial({name:'unselected'})
  assert.match(other.denial,/selected prepared Skills/)
  assert.notEqual(other.run.status,'completed')
  for(const options of [{tools:['skill','web_fetch']},{tools:[]},{schema:'0'.repeat(64)},
    {override:{provider:'shadow'}},{override:{invocation:{modelInvocable:false}}},{override:{path:path.join(directory,'other.md')}}]){
    const blocked=await trial(options)
    assert.equal(blocked.dispatch,0)
    assert.notEqual(blocked.run.status,'completed')
  }
  await fs.writeFile(manifest,'changed')
  assert.equal((await trial()).dispatch,0)
})

test('managed MCP trials reserve a child before host registration and allow only selected lazy tools',async()=>{
  const entryId='mcp:fixture/lookup',selected='mcp__qn-test__lookup'
  for(const mode of ['task','comparison']){
    for(const scenario of ['valid','wrong-entry','extra-tool','early-tool','changed-schema']){
      let started,dispatch=0,closed=0,mounted=0
      const {runtime,parentAgent}=createMockRuntimeHarness({
        presetToolNames:['medical_mcp_connect',...(scenario==='early-tool'?[selected]:[])],
        beforeCreated(agent){
          started=agent
          assert.equal(runtime.isStartingChild(agent),true)
          assert.equal(runtime.ownsAgent(agent),false)
        },
        runScenario:async({runGuard,registerTool,callStream,emitSessionEvent})=>{
          assert.ok(runtime.ownsAgent(started))
          const reason=runGuard('medical_mcp_connect','a',{action:'connect',entryId:scenario==='wrong-entry'?'other':entryId})
          if(!reason)registerTool(scenario==='extra-tool'?'mcp__qn-test__other':selected)
          for await(const _ of callStream(async function*(){
            dispatch++
            yield {type:'text-delta',delta:'ok'}
            yield {type:'finish',reason:{kind:'stop'}}
          })){}
          emitSessionEvent({seq:1,type:'turn/end',data:{}})
          return {stopReason:'completed',output:[{type:'text',text:'ok'}]}
        }
      })
      const run=await runtime.run({parentAgent,presetId:'preset-1',prompt:'test',cwd:os.tmpdir(),
        modelSnapshot:await runtime.freezeModel(parentAgent),executionMode:mode,refreshableMcpTools:[selected],lazyMcpTools:[selected],
        mcpLock:{entries:[entryId],tools:[selected],connectionSchema:scenario==='changed-schema'?'0'.repeat(64):undefined,
          mount(){mounted++;return async()=>{closed++}}}})
      assert.equal(mounted,1)
      assert.equal(closed,1)
      assert.equal(runtime.isStartingChild(started),false)
      assert.equal(runtime.ownsAgent(started),false)
      assert.equal(dispatch,scenario==='valid'?1:0,scenario)
      assert.equal(run.status==='completed',scenario==='valid',scenario)
      if(scenario==='valid')assert.deepEqual(run.evidence.mcpLifecycle.refreshed,[selected])
    }
  }
})

test('only a selected temporary connector may wait after batch preparation and it must reserve before dispatch',async()=>{
  const name='medical_mcp_connect',entryId='mcp:fixture/lookup',tool='mcp__qn-test__lookup'
  for(const decision of ['approve','reject','cancel','expired']){
    const events=[]
    const externalToolGuard=exec=>{
      events.push('reserve')
      return decision==='expired'?'Expired permission':undefined
    }
    const cancelling=new AbortController()
    externalToolGuard.beforeDispatch=async(exec,signal)=>{
      events.push('wait')
      if(decision==='reject')throw Error('Rejected')
      if(decision==='cancel')cancelling.abort()
    }
    const {runtime,parentAgent,listeners,guards}=createMockRuntimeHarness({
      presetToolNames:[name],
      runScenario:async({childAgent,callStream,emitSessionEvent})=>{
        const exec={agent:childAgent,name,arguments:{action:'connect',entryId},callId:'one',signal:cancelling.signal}
        const prepare=listeners.get('tools/pre-execute')[0], execute=listeners.get('tools/execute')[0]
        const body=async()=>{events.push('body')}
        await assert.rejects(execute({...exec},body),/Unverified/)
        assert.equal((await prepare(exec,async()=>({kind:'allow'}))).kind,'allow')
        for(const guard of guards)assert.equal(guard(exec),undefined)
        events.push('prepared')
        if (decision==='approve') {
          await execute(exec,body)
          await assert.rejects(execute(exec,body),/Unverified/)
          for await(const _ of callStream(async function*(){yield {type:'finish',reason:{kind:'stop'}}})){}
        } else await assert.rejects(execute(exec,body))
        emitSessionEvent({seq:1,type:'turn/end',data:{}})
        return {stopReason:'completed',output:[{type:'text',text:'ok'}]}
      }
    })
    const run=await runtime.run({parentAgent,presetId:'preset-1',prompt:'test',cwd:os.tmpdir(),
      modelSnapshot:await runtime.freezeModel(parentAgent),executionMode:'task',externalToolGuard,
      refreshableMcpTools:[tool],lazyMcpTools:[tool],mcpLock:{entries:[entryId],tools:[tool],mount:()=>async()=>{}}})
    assert.deepEqual(events,['prepared','wait',...(['approve','expired'].includes(decision)?['reserve']:[]),
      ...(decision==='approve'?['body']:[])],decision)
    assert.equal(run.status==='completed',decision==='approve',decision)
  }
})

test('host-first child creation leaves denials, evidence and cleanup to the native trial',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'qn-host-order-'))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const globals=['bash','medical_creator','plugin_manager']
  let presetId,tool,denial,active,contexts=0
  const {ctx,parentAgent,guards,listeners}=createMockRuntimeHarness({
    globalToolNames:globals,presetToolNames:['read'],
    beforeCreated(agent){
      active=agent
      agent.ctx.systemPrompt={context(){contexts++;return ()=>{}}}
    },
    async runScenario({runGuard,callStream,emitSessionEvent}){
      for await(const _ of callStream(async function*(){
        yield {type:'text-delta',delta:'ok'}
        yield {type:'finish',reason:{kind:'stop'}}
      })){}
      denial=runGuard(tool)
      emitSessionEvent({seq:1,type:'turn/end',data:{}})
      return {stopReason:'completed',output:[{type:'text',text:'ok'}]}
    }
  })
  ctx.agentPresets={register:async()=>()=>{},presetForSession:()=>presetId,list:async()=>[{id:presetId}]}
  const get=ctx.get
  ctx.get=name=>name==='agentPresets'?ctx.agentPresets:get(name)
  const host=await mountCreatorHost(ctx,{},'sagemed-harness',root)
  t.after(()=>host.dispose())
  const {service}=host,{runtime}=service
  const hooks=[]
  for(const name of ['attachCreatorOptimizationContext','attachWorkbenchCreatorGuidance','attachStandardObserver','attachNativePolicy']){
    const original=service[name].bind(service)
    service[name]=agent=>{hooks.push(name);return original(agent)}
  }
  const initial=(listeners.get('tools/change')??[]).length
  const results=[]
  for(const [id,name] of [[REVIEWER_ID,'read'],['qn-med:ephemeral:test','qn_evaluator_run'],
    ['qn-med:ephemeral:test','qingnang_search'],['qn-med:installed','spawn_teammate'],['qn-med:installed','read']]){
    presetId=id
    tool=name
    const run=await runtime.run({parentAgent,presetId,prompt:'Test',cwd:root,
      readOnlyReview:id===REVIEWER_ID,executionMode:id==='qn-med:installed'?'task':'comparison',
      modelSnapshot:await runtime.freezeModel(parentAgent)})
    results.push({run,denial})
    assert.equal(runtime.ownsAgent(active),false)
  }
  assert.deepEqual(results.map(r=>r.run.status),['invalid','invalid','invalid','invalid','completed'])
  for(const {run,denial} of results.slice(0,-1)){
    assert.ok(denial)
    assert.equal(run.evidence.toolPolicyViolation,denial)
    assert.equal(run.evidence.toolDenials.length,1)
    assert.equal(run.evidence.toolDenials[0].reason,denial)
  }
  for(const {run} of results)assert.deepEqual(run.evidence.blockedInheritedGlobalTools,globals)
  assert.deepEqual(hooks,[])
  assert.equal(contexts,0)
  assert.equal(guards.length,0)
  assert.equal(listeners.get('tools/change').length,initial)
  assert.equal(service.nativePolicies.size,0)
})

test('a warm saved MCP tool is reusable in tasks but fails comparison before dispatch',async()=>{
  const selected='mcp__qn-test__lookup'
  for (const mode of ['task','comparison']) {
    let dispatch=0
    const {runtime,parentAgent}=createMockRuntimeHarness({
      presetToolNames:['medical_mcp_connect',selected],
      async runScenario({callStream,emitSessionEvent}) {
        for await (const _ of callStream(async function*(){
          dispatch++
          yield {type:'text-delta',delta:'ok'}
          yield {type:'finish',reason:{kind:'stop'}}
        })) {}
        emitSessionEvent({seq:1,type:'turn/end',data:{}})
        return {stopReason:'completed',output:[{type:'text',text:'ok'}]}
      }
    })
    const run=await runtime.run({parentAgent,presetId:'preset-1',cwd:os.tmpdir(),prompt:'test',
      modelSnapshot:await runtime.freezeModel(parentAgent),executionMode:mode,
      refreshableMcpTools:[selected],lazyMcpTools:[selected],
      mcpLock:{entries:['mcp:fixture/lookup'],tools:[selected],recheck:true}})
    assert.equal(dispatch,mode==='task'?1:0)
    assert.equal(run.status==='completed',mode==='task')
    if (mode==='comparison') assert.equal(run.evidence.runtimeError.code,'TOOL_SET_DRIFT')
  }
})

test('native MCP recheck admits selected live tools only for a verified installed preset',async()=>{
  const selected='mcp__qn-test__lookup'
  for(const [name,recheck,expected] of [[selected,true,true],[selected,false,false],['mcp__qn-test__other',true,false]]){
    const {runtime,parentAgent}=createMockRuntimeHarness({
      presetToolNames:['medical_mcp_connect',name],
      runScenario:async({callStream})=>{
        for await(const _ of callStream(async function*(){assert.fail('preflight dispatched')})){}
        return {stopReason:'completed'}
      }
    })
    const run=await runtime.preflight({parentAgent,presetId:'preset-1',cwd:os.tmpdir(),
      modelSnapshot:await runtime.freezeModel(parentAgent),executionMode:'task',
      mcpLock:{entries:['mcp:fixture/lookup'],tools:[selected],recheck}})
    assert.equal(run.status==='preflight-completed',expected,JSON.stringify(run.evidence.runtimeError))
    assert.equal(run.evidence.preflight.modelDispatched,false)
  }
})

test('a tool-free trial never treats an attempted call as a recoverable spelling error',async()=>{
  for(const tool of ['missing_tool','run_code']){
    const {runtime,parentAgent}=createMockRuntimeHarness({
      presetToolNames:[],
      async runScenario({runGuard,callStream,emitSessionEvent}){
        for await(const _ of callStream(async function*(){
          yield {type:'text-delta',delta:'ok'}
          yield {type:'finish',reason:{kind:'stop'}}
        })){}
        runGuard(tool)
        emitSessionEvent({seq:1,type:'turn/end',data:{}})
        return {stopReason:'completed',output:[]}
      }
    })
    const result=await runtime.run({parentAgent,presetId:'preset-1',prompt:'Test',cwd:os.tmpdir(),
      requireEmptyTools:true,modelSnapshot:await runtime.freezeModel(parentAgent)})
    assert.equal(result.status,'invalid')
    assert.equal(result.evidence.toolDenials[0].name,tool)
    assert.ok(result.evidence.toolPolicyViolation)
  }
})

test('invalid response envelopes neither stop execution nor seed repeat advice',()=>{
  const progress=toolProgress()
  for (const content of [undefined,null,{},'text',[],[null],[{type:'image'}],[{type:'text',text:'ok'}]]) {
    const call={name:'test',callId:'first'}
    progress.input(call,'{}')
    progress.output(call,{content},'ok')
    assert.equal(call.observation,undefined)
    assert.equal(progress.text(),'')
  }
})
