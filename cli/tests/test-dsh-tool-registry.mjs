import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {registerTool, visibleTools} from '../../integrations/shusheng-qingnang/lib/creator/tool-registry.js'
import {registerStandardTools} from '../../integrations/shusheng-qingnang/lib/creator/standard-runtime.js'
import {COMPATIBILITY_RANGE} from '../../integrations/shusheng-qingnang/lib/creator/compatibility.js'

test('workbench, peers and generated presets declare the same host versions', async () => {
  const pkg = JSON.parse(await readFile(new URL('../../integrations/shusheng-qingnang/package.json', import.meta.url)))
  assert.equal(pkg.engines.dsh, COMPATIBILITY_RANGE)
  for (const range of Object.values(pkg.peerDependencies)) assert.equal(range, COMPATIBILITY_RANGE)
})

test('native root lists and dispatches the same gated definitions per session', async () => {
  const sources = new Set()
  const tools = {
    include(source) { sources.add(source); return () => sources.delete(source) },
    register() { assert.fail('A gated tool was registered unconditionally') },
    getAll(agent) { return [...sources].flatMap(s => s.getAll(agent)) },
    get(name, agent) { return [...sources].map(s => s.get(name, agent)).find(Boolean) },
  }
  const a = {session:{id:'a'}}, b = {session:{id:'b'}}
  const service = {
    isPromptOnlyBenchmark: session => session.promptOnly === true,
    isCreatorGatedIn: session => session.enabled === true,
    benchmarkRuns: {has: () => true},
  }
  const dispose = registerStandardTools({tools},service,{})
  const check = (agent, wanted) => {
    const entries = visibleTools(tools,agent)
    assert.deepEqual(entries.map(d => d.name).sort(), [...wanted].sort())
    for (const def of tools.getAll()) assert.equal(tools.get(def.name,agent), entries.find(d => d.name === def.name))
  }
  const ordinary = ['med_calc','med_http_query','med_cli','med_activate_component']
  try {
    check(a,ordinary)
    a.session.enabled = true
    check(a,[...ordinary,'medical_creator'])
    check(b,ordinary)
    a.session.promptOnly = true
    check(a,['medical_creator_rsi'])
    check(b,ordinary)
    a.session.promptOnly = a.session.enabled = false
    check(a,ordinary)
  } finally { await dispose() }
  assert.equal(sources.size,0)
})

test('legacy tool registration retains its predicate and cannot substitute for missing scoped inclusion', () => {
  const def = {name:'private'}, options = {when:({agent}) => agent.enabled}
  const legacy = {register: (definition, gate) => ({definition, gate})}
  const result = registerTool(legacy,def,options)
  assert.equal(result.definition,def)
  assert.equal(result.gate,options)
  assert.throws(() => registerTool({...legacy,getAll:()=>[]},def,options), /scoped tool inclusion is unavailable/)
  assert.throws(() => registerTool({},def,options), /registration is unavailable/)
})

test('missing or opaque registries cannot stand in for an empty frozen tool set', () => {
  const legacy = {definitions: () => []}
  assert.throws(() => visibleTools({}), /unavailable/)
  for (const entries of [null, [null], [{}], [{name:' '}]]) {
    assert.throws(() => visibleTools({...legacy,getAll:()=>entries}), /Invalid/)
  }
  assert.throws(() => visibleTools({...legacy,getAll:()=>[{name:'run_code'}]}), /PTC/)
  assert.throws(() => visibleTools({...legacy,getAll(){throw Error('unloaded')}}), /unloaded/)
  assert.throws(() => registerTool({getAll(){}},{name:'private'},{when:()=>false}), /unavailable/)
})
