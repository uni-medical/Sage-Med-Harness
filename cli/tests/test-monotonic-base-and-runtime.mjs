import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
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
import { createNativeRuntime } from '../../integrations/shusheng-qingnang/lib/creator/native-runtime.js'

const CREATOR_DIR = fileURLToPath(new URL('../../integrations/shusheng-qingnang/lib/creator', import.meta.url))

function createMockRuntimeHarness({
  globalToolNames = ['bash', 'medical_creator', 'plugin_manager'],
  presetToolNames = ['read', 'write', 'med_calc', 'medical_mcp_connect'],
  extraUnscopedRegistryTools = [],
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
            emitSync('agent/created', { agent: childAgent })

            const runGuard = (name, callId = 'call-1') => {
              const exec = { agent: childAgent, name, callId, signal: spec.signal }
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

  return { runtime: createNativeRuntime(ctx, { streamLiveness }), parentAgent }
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
