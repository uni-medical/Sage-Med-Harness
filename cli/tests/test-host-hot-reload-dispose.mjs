import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {CREATOR_ID} from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'
import {mountCreatorHost, restrictCreatorDiscovery} from '../../integrations/shusheng-qingnang/lib/creator/host.js'

test('restrictCreatorDiscovery cleans up agent tools/change listener and guards inactive ctx', async () => {
  const agentListeners = new Map()
  let active = true
  let agentPresetChecks = 0

  const agent = {
    id: 'agent-1',
    session: {id: 'session-1'},
    ctx: {
      tools: {
        restrict: () => () => {},
        guard: () => () => {},
      },
      on(event, fn) {
        const list = agentListeners.get(event) ?? []
        list.push(fn)
        agentListeners.set(event, list)
        return () => {
          const idx = list.indexOf(fn)
          if (idx >= 0) list.splice(idx, 1)
        }
      },
    },
  }

  const ctx = {
    get scope() { throw new Error('cannot get property "scope" without inject') },
    get(name) {
      if (!active) throw new Error(`cannot get required service "${name}" in inactive context`)
      if (name === 'agentPresets') return {presetForSession: () => { agentPresetChecks++; return CREATOR_ID }}
      if (name === 'tools') return {definitions: () => [{name: 'qingnang_search'}]}
      return undefined
    },
  }

  const ac = new AbortController()
  const disposers = []
  restrictCreatorDiscovery(ctx, {agent}, disposers, ac.signal)
  assert.equal(agentPresetChecks, 1)
  assert.equal((agentListeners.get('tools/change') ?? []).length, 1)

  // Firing tools/change while active works normally
  for (const fn of [...(agentListeners.get('tools/change') ?? [])]) fn()
  assert.equal(agentPresetChecks, 2)

  // Simulate plugin hot-reload/dispose: abort signal, run disposers and mark ctx inactive
  ac.abort()
  for (const off of disposers.splice(0).reverse()) off()
  active = false
  assert.equal((agentListeners.get('tools/change') ?? []).length, 0)

  // Even if a stale listener reference were invoked directly on inactive ctx, it must not throw
  assert.doesNotThrow(() => restrictCreatorDiscovery(ctx, {agent}, disposers, ac.signal))
  assert.doesNotThrow(() => restrictCreatorDiscovery(ctx, {agent}, disposers))

  // Also verify ctx without scope.isActive but returning null/throwing on inactive ctx.get
  const ctxInactiveThrow = {
    get(name) { throw new Error(`cannot get required service "${name}" in inactive context`) },
  }
  assert.throws(() => ctxInactiveThrow.get('agentPresets'))
})

test('mountCreatorHost disposes agent tools/change listeners on unmount', async t => {
  const storeRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-host-dispose-'))
  t.after(async () => { await fs.rm(storeRoot, {recursive: true, force: true}) })

  const hostListeners = new Map()
  const agentListeners = new Map()
  let active = true

  const agent = {
    id: 'agent-2',
    session: {id: 'session-2'},
    steer() {},
    ctx: {
      tools: {restrict: () => () => {}, guard: () => () => {}},
      on(event, fn) {
        const list = agentListeners.get(event) ?? []
        list.push(fn)
        agentListeners.set(event, list)
        return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1) }
      },
    },
  }

  const ctx = {
    get scope() { throw new Error('cannot get property "scope" without inject') },
    get(name) {
      if (!active) throw new Error(`cannot get required service "${name}" in inactive context`)
      if (name === 'agentPresets') return {presetForSession: () => CREATOR_ID, register: async () => () => {}}
      if (name === 'tools') return {definitions: () => [{name: 'qingnang_detail'}]}
      return undefined
    },
    agentPresets: {presetForSession: () => CREATOR_ID, register: async () => () => {}},
    on(event, fn) {
      const list = hostListeners.get(event) ?? []
      list.push(fn)
      hostListeners.set(event, list)
      return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1) }
    },
  }

  const host = await mountCreatorHost(ctx, {}, 'sagemed-harness', storeRoot)
  for (const fn of hostListeners.get('agent/created') ?? []) fn({agent})
  assert.equal((agentListeners.get('tools/change') ?? []).length, 1)
  assert.equal(agentListeners.get('agent/turn-stopping')?.length, 1)

  await host.dispose()
  active = false

  assert.equal(agentListeners.get('agent/turn-stopping')?.length, 0)
  assert.equal((agentListeners.get('tools/change') ?? []).length, 0)
  for (const fn of [...(agentListeners.get('tools/change') ?? [])]) fn()
})

test('managed presets register both gated tools on an include-only agent and release them on dispose', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-host-scoped-'))
  t.after(() => fs.rm(root, {recursive:true, force:true}))
  const sources = new Set(), listeners = new Map()
  const tools = {
    include(source) { sources.add(source); return () => sources.delete(source) },
    getAll(agent) { return [...sources].flatMap(source => source.getAll(agent)) },
    get(name, agent) { return [...sources].map(source => source.get(name, agent)).find(Boolean) },
  }
  const preset = 'qn-med:exp-test:v1'
  const ctx = {
    agentPresets: {presetForSession: () => preset, register: async () => () => {}},
    tools: {getAll: () => []},
    get(name) { return this[name] },
    on(event, fn) { listeners.set(event,fn); return () => listeners.delete(event) },
  }
  const host = await mountCreatorHost(ctx, {}, 'sagemed-harness', root)
  t.after(() => host.dispose())
  const agent = {session:{id:'owner'}, ctx:{tools}}
  // Isolate tool registration from disk-backed bundle attestation and session observers.
  for (const method of ['attachNativePolicy','attachCreatorOptimizationContext','attachWorkbenchCreatorGuidance','attachStandardObserver']) {
    host.service[method] = () => {}
  }
  host.service.versionForPreset = id => id === preset ?
    {v:{application:'applied',status:'accepted',bundle:{spec:{tools:[]}}}} : null
  host.service.isOptimizationEnabled = session => session?.enabled === true
  listeners.get('agent/created')({agent})
  const names = ['med_task_refine','medical_creator']
  assert.deepEqual(tools.getAll().map(d => d.name).sort(), names)
  assert.deepEqual(tools.getAll(agent), [])
  for (const name of names) assert.equal(tools.get(name,agent), undefined)
  agent.session.enabled = true
  assert.deepEqual(tools.getAll(agent).map(d => d.name).sort(), names)
  for (const name of names) assert.equal(tools.get(name,agent)?.name, name)
  assert.equal(tools.get('med_task_refine',{session:agent.session}), undefined)
  await host.dispose()
  assert.equal(sources.size,0)
})
