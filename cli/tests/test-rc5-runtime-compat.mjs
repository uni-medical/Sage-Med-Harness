import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createNativeRuntime} from '../../integrations/shusheng-qingnang/lib/creator/native-runtime.js'
import {createTaskAuthorizationGuard} from '../../integrations/shusheng-qingnang/lib/creator/task-authorization.js'

function makeFakeHost({rc5 = false, registry = false, continuable = false} = {}) {
  const listeners = new Map()
  const startedSpecs = []
  const parentAgent = {
    id: 'parent-session-1',
    model: {current: () => ({provider: 'lab', model: 'deepseek-v4.1-flash'})},
    session: {id: 'parent-session-1', requestHeader: () => ({config: {provider: 'lab', model: 'deepseek-v4.1-flash'}})},
    options: {},
  }
  const childTools = new Map()
  const agents = new Map([[parentAgent.id, parentAgent]])
  const spawnProvider = {
    inheritsParentContext: false,
    capabilities: {agentPreset: true, agentOptions: true, depthLimit: true},
    ...(continuable ? {continuable:true} : {prepareContinuable: () => {}}),
  }
  const subagents = {
    getProvider: name => name === 'spawn' ? spawnProvider : undefined,
    resolveMaxDepth: () => 2,
    ...(rc5 ? {rootOf: () => parentAgent, namesOf: () => ({self: 'lead'})} : {}),
    async startActivation(spec) {
      startedSpecs.push(spec)
      const childId = spec.childId
      const childToolSvc = {
        [registry ? 'getAll' : 'definitions']: () => [...childTools.values()],
        get: n => childTools.get(n),
        restrict: () => () => {},
        guard: () => () => {},
      }
      const childAgent = {
        id: childId,
        ctx: {
          tools: childToolSvc,
          fiber: {state: 1},
          get: name => name === 'tools' ? childToolSvc : undefined,
          on: () => () => {},
        },
      }
      agents.set(childId, childAgent)
      for (const fn of listeners.get('agent/created') ?? []) fn({agent: childAgent})
      // Emit a minimal llm/stream observation so modelVerified becomes true
      const streamFns = listeners.get('llm/stream') ?? []
      if (streamFns.length) {
        const gen = streamFns[0]({sessionId: childId, provider: 'lab', model: 'deepseek-v4.1-flash'}, async function* () {
          yield {type: 'usage', usage: {inputTokens: 10, outputTokens: 5, totalTokens: 15}}
        })
        for await (const _ of gen) {}
      }
      return {
        childId,
        result: Promise.resolve({stopReason: 'completed', output: [{type: 'text', text: 'ok'}]}),
        dispose: async () => { agents.delete(childId) },
      }
    },
  }
  const ctx = {
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    get(name) {
      const map = {
        agents: {get: id => agents.get(id)},
        sandboxPolicy: {resolve: () => ({mode: 'workspace-write', workspaceRoot: process.cwd()})},
        subagents,
        agentPresets: {list: async () => [{id: 'qn-med:exp-1:v1', broken: false}]},
        tools: {
          [registry ? 'getAll' : 'definitions']: () => [...childTools.values()],
          get: n => childTools.get(n),
          restrict: () => () => {},
          guard: () => () => {},
        },
        llm: {resolveCallConfig: async cfg => cfg},
      }
      return map[name]
    },
  }
  return {ctx, parentAgent, startedSpecs}
}

test('native activation on alpha.2, rc.5, 0.2.3-alpha.4 and 0.3.0-rc.2', async () => {
  for (const options of [{}, {rc5:true}, {rc5:true,registry:true}, {rc5:true,registry:true,continuable:true}]) {
    const {rc5} = options
    const {ctx, parentAgent, startedSpecs} = makeFakeHost(options)
    const runtime = createNativeRuntime(ctx)
    const snapshot = await runtime.freezeModel(parentAgent)
    const run = await runtime.run({
      parentAgent,
      presetId: 'qn-med:exp-1:v1',
      prompt: 'Run synthetic check',
      cwd: process.cwd(),
      modelSnapshot: snapshot,
      executionMode: 'task',
      label: 'rc5-compat-test',
    })
    assert.equal(run.status, 'completed', JSON.stringify({runtimeError: run.evidence?.runtimeError, drift: run.evidence?.drift, toolDrift: run.evidence?.toolDrift}))
    assert.equal(startedSpecs.length, 1)
    const spec = startedSpecs[0]
    assert.equal(spec.provider, 'spawn')
    assert.equal(spec.delivery, 'caller')
    if (rc5) {
      assert.equal('request' in spec, false, 'rc.5 must receive flattened SubagentActivationSpec')
      assert.equal(spec.parent, parentAgent)
      assert.equal(spec.agentPreset, 'qn-med:exp-1:v1')
      assert.equal(spec.agentOptions.model, 'deepseek-v4.1-flash')
      assert.equal(spec.maxDepth, 2)
    } else {
      assert.equal(typeof spec.request, 'object', 'alpha.2 must receive nested request')
      assert.equal(spec.request.parent, parentAgent)
      assert.equal(spec.request.agentPreset, 'qn-med:exp-1:v1')
      assert.equal(spec.request.agentOptions.model, 'deepseek-v4.1-flash')
      assert.equal(spec.request.maxDepth, 2)
    }
  }
})

test('task authorization guard string denial stays compatible with rc.5 ToolGuard contract', () => {
  const guard = createTaskAuthorizationGuard({
    authorization: {consume: () => { throw Object.assign(new Error('denied'), {code: 'TASK_AUTHORIZATION_REQUIRED'}) }},
    grantId: 'g1', ownerSessionId: 's1', experimentId: 'e1', scopeId: 'sc1',
    services: [{id: 'svc1', label: 'Paid API', billing: 'paid', toolNames: ['paid_lookup']}],
  })
  assert.equal(guard({name: 'read', callId: 'c1'}), undefined)
  const denial = guard({name: 'paid_lookup', callId: 'c2'})
  assert.equal(typeof denial, 'string')
  assert.match(denial, /TASK_AUTHORIZATION_REQUIRED/)
})
