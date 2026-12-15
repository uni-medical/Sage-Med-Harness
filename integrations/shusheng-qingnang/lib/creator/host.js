import {registerTool, visibleTools} from './tool-registry.js'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { CreatorService } from './service.js'
import { createNativeRuntime } from './native-runtime.js'
import { creatorPresets } from './preset.js'
import { registerCreatorTools, buildCreatorToolDefinition, scopedExecution } from './tools.js'
import { attachRefinementReview, registerTaskRefinement } from './task-refinement.js'
import { registerStandardTools, createTaskContext } from './standard-runtime.js'
import { createEcosystem } from './ecosystem.js'
import { CREATOR_ID, STANDARD_ID, REVIEWER_ID } from './contracts.js'
import { disabledCreatorToolReason } from './compatibility.js'

// Preset mounts resolve only the exact Host-owned instance that registered
// their declaration. Never create another coordinator/store in an Agent scope.
const instances = new Map()
const guarded = new WeakSet()
const restrictStates = new WeakMap()
const ALLOWED_GLOBAL_TOOLS = new Set([
  'working_directory',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'propose_action',
])
const ownersSymbol=Symbol.for('shusheng.qingnang.medical-creator.host-owners.v1')
function hostOwners(){
  if(!Object.hasOwn(globalThis,ownersSymbol))Object.defineProperty(globalThis,ownersSymbol,{value:new Map()})
  const owners=globalThis[ownersSymbol]
  if(!(owners instanceof Map))throw Object.assign(new Error('Creator Host ownership registry is unavailable'),{code:'CREATOR_HOST_OWNERSHIP_UNAVAILABLE',status:503})
  return owners
}
const rootKey=root=>process.platform==='win32'?path.resolve(root).toLowerCase():path.resolve(root)
const closedHost=()=>Object.assign(new Error('This Medical Creator Host is closing or has closed. Use the current Host instead of retrying an old tool callback.'),{code:'CREATOR_HOST_CLOSED',status:409})
const safeSchema = validate => ({ parse(value) { return validate(value) } })
const capabilityProjectionDef = {
  key: 'qnSessionCapabilities',
  stateVersion: 1,
  stateSchema: safeSchema(v => (v && typeof v === 'object' ? v : { tools: [], calls: {} })),
  init: () => ({ tools: [], calls: {} }),
  apply(state, event) {
    if (!event?.type) return state
    if (event.type === 'tool/call' && event.data?.callId && event.data?.name) {
      const calls = { ...(state.calls ?? {}), [event.data.callId]: event.data.name }
      return { ...state, calls }
    }
    if (event.type === 'tool/result' && event.data?.message) {
      const msg = event.data.message
      const callId = msg.toolCallId ?? msg.source?.callId
      const name = callId ? state.calls?.[callId] : undefined
      if (!name || msg.isError) return state
      const capMap = {
        web_search: 'web', web_fetch: 'web', med_http_query: 'web',
        read: 'files', write: 'files', edit: 'files', read_image: 'files',
        glob: 'file-search', grep: 'file-search',
        med_calc: 'calc',
        present: 'present',
        todo: 'todo', todo_read: 'todo', todo_write: 'todo',
      }
      const tag = capMap[name]
      if (!tag || (state.tools ?? []).includes(tag)) return state
      return { ...state, tools: [...(state.tools ?? []), tag] }
    }
    return state
  },
}
const workbenchStateProjectionDef = {
  key: 'qnWorkbenchState',
  stateVersion: 1,
  stateSchema: safeSchema(v => ({ creatorLatched: Boolean(v?.creatorLatched) })),
  init: () => ({ creatorLatched: false }),
  apply(state, event) {
    if (event?.ignorable === true && event?.type === 'plugin:sagemed-harness/creator-latched') {
      return { creatorLatched: true }
    }
    return state
  },
}
export function restrictCreatorDiscovery(ctx, {agent}, disposers, signal, options = {}) {
  if (signal?.aborted || !agent) return
  if (options.isManagedChild) return
  let agentPresets, tools
  try {
    agentPresets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx.agentPresets
    tools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools
  } catch {
    return
  }
  if (!agentPresets || !tools) return
  const presetId = agentPresets.presetForSession(agent.session)
  const managed = presetId === CREATOR_ID || presetId === STANDARD_ID || presetId === REVIEWER_ID
    || Boolean(options.service?.versionForPreset?.(presetId))
    || (typeof presetId === 'string' && presetId.startsWith('qn-med:'))
  if (!managed) return
  const state = restrictStates.get(agent) ?? { blocked: new Set(), offs: [], updating: false }
  restrictStates.set(agent, state)
  if (!state.updating) {
    const globalMap = new Map(visibleTools(tools).map(d => [d.name, d]))
    const newlyFound = []
    for (const def of visibleTools(tools, agent)) {
      const name = def?.name
      if (!name || state.blocked.has(name) || globalMap.get(name) !== def) continue
      if (presetId === REVIEWER_ID || disabledCreatorToolReason(name) || (!ALLOWED_GLOBAL_TOOLS.has(name) && !name.startsWith('mcp__'))) {
        newlyFound.push(name)
      }
    }
    newlyFound.sort()
    if (newlyFound.length && typeof agent.ctx?.tools?.restrict === 'function') {
      state.updating = true
      try {
        const off = agent.ctx.tools.restrict({ deny: newlyFound })
        for (const n of newlyFound) state.blocked.add(n)
        if (typeof off === 'function') state.offs.push(off)
      } finally {
        state.updating = false
      }
    }
  }
  if (agent.ctx?.tools?.guard && !guarded.has(agent)) {
    guarded.add(agent)
    if (Array.isArray(disposers)) {
      disposers.push(() => {
        guarded.delete(agent)
        const st = restrictStates.get(agent)
        if (st) {
          st.updating = true
          for (const off of st.offs.splice(0).reverse()) {
            try { off() } catch {}
          }
          st.blocked.clear()
          st.updating = false
          restrictStates.delete(agent)
        }
      })
    }
    const offGuard = agent.ctx.tools.guard(call => {
      if (presetId === REVIEWER_ID) return 'Evaluation and distillation workers must not invoke tools.'
      return disabledCreatorToolReason(call.name)
    })
    if (typeof offGuard === 'function' && Array.isArray(disposers)) disposers.push(offGuard)
    if (typeof agent.ctx.on === 'function') {
      const offChange = agent.ctx.on('tools/change', () => restrictCreatorDiscovery(ctx, {agent}, disposers, signal, options))
      if (typeof offChange === 'function' && Array.isArray(disposers)) disposers.push(offChange)
    }
  }
}
export function mountStandardTools(ctx, key, options) {
  const instance = instances.get(key)
  if (!instance) throw new Error('Medical Creator Host instance is unavailable; restart this session after the Host is ready')
  return registerStandardTools(ctx, instance.service, instance.ecosystem,{...options,signal:instance.signal,assertLive:()=>{
    if(instance.closing||instances.get(key)!==instance||hostOwners().get(instance.rootKey)!==instance.claim||instance.claim.status!=='ready')throw closedHost()
  }})
}
export function mountCreatorTools(ctx, key) {
  const instance = instances.get(key)
  if (!instance) throw new Error('Medical Creator Host instance is unavailable; restart this session after the Host is ready')
  return registerCreatorTools(ctx, instance.service, instance.ecosystem,{signal:instance.signal,assertLive:()=>{
    if(instance.closing||instances.get(key)!==instance||hostOwners().get(instance.rootKey)!==instance.claim||instance.claim.status!=='ready')throw closedHost()
  }})
}
export async function mountCreatorHost(ctx, cfg, selfName, storeRoot, {market} = {}) {
  const key = randomUUID()
  const lifecycle = new AbortController()
  const ownedRoot=path.join(storeRoot,'medical-creator'),ownedKey=rootKey(ownedRoot),owners=hostOwners(),claim={key,status:'initializing'}
  if(owners.has(ownedKey))throw Object.assign(new Error('A Medical Creator Host already owns this storage root. Wait for its cleanup or restart the Host before mounting another instance.'),{code:'CREATOR_HOST_ROOT_IN_USE',status:409})
  // Shared across package generations; claim before reading/recovering state.
  owners.set(ownedKey,claim)
  let service,ecosystem,instance
  const disposers = []
  let disposal
  const dispose = () => {
    if(disposal)return disposal
    claim.status='closing';if(instance)instance.closing=true
    lifecycle.abort(closedHost())
    for (const timer of service?.refinementTimers?.values() ?? []) timer.dispose()
    service?.cancelAllDistillJobs?.()
    service?.store.close()
    return disposal=(async () => {
    const errors = []
    try { await service?.temporary?.dispose() } catch (error) { errors.push(error) }
    try { await ecosystem?.dispose() } catch (error) { errors.push(error) }
    finally {
      instances.delete(key)
      for(const policy of service?.nativePolicies.values()??[]){
        try { policy.dispose() } catch(error) { errors.push(error) }
      }
      service?.nativePolicies.clear()
      // Registration order matters, but one failed disposer must not leave
      // the remaining presets/listeners or this instance registered.
      for (const off of disposers.splice(0).reverse()) {
        try { await off() } catch (error) { errors.push(error) }
      }
      if(owners.get(ownedKey)===claim)owners.delete(ownedKey)
    }
    if (errors.length) throw new AggregateError(errors, 'Medical Creator Host cleanup failed')
    })()
  }
  // Other installed plugins may still contribute legacy directory tools.
  // Hide those only in this Creator's sessions; never change their Host state.
  try {
    service=new CreatorService(ctx,{root:ownedRoot,selfName,hostSignal:lifecycle.signal,runtime:createNativeRuntime(ctx),market,sharedValidationPoolDir:cfg?.sharedValidationPoolDir??null})
    service.store.recoverInterrupted()
    ecosystem=createEcosystem(cfg,{root:service.store.root,signal:lifecycle.signal,market,credentials:()=>ctx.get('credentials'),approve:(exec,reason)=>service.approval(exec,reason),configurationAccess:(job,sessionId)=>service.configurationAccess(job,sessionId),configurationResolved:(job,sessionId,access)=>service.configurationResolved(job,sessionId,access)})
    service.ecosystem=ecosystem
    instance={service,ecosystem,rootKey:ownedKey,claim,signal:lifecycle.signal,closing:false};instances.set(key,instance);claim.status='ready'
    const assertHostLive=()=>{if(instance.closing||instances.get(key)!==instance||hostOwners().get(instance.rootKey)!==instance.claim||instance.claim.status!=='ready')throw closedHost()}
    const envWarnings = []
    // agentTeams is built into newer DSH releases. Tool isolation applies
    // independently of which host plugin provides that service.
    try {
      const hostTools = visibleTools(typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools)
      if (hostTools.some(d => d.name === 'qn_evaluator_run')) {
        envWarnings.push('检测到宿主挂载了历史测试包工具 qn_evaluator_run（已自动隔离拦截，建议在插件列表中卸载 @local/qingnang-runtime-evaluator-20261203）。')
      }
    } catch {}
    service.setEnvironmentWarnings?.(envWarnings)
    if (envWarnings.length) console.warn(`[qingnang] ${envWarnings.join(' ')}`)
    try {
      const sp = typeof ctx.get === 'function' ? ctx.get('sessionProjections') : ctx.sessionProjections
      if (typeof sp?.register === 'function') {
        const capHandle = sp.register(capabilityProjectionDef)
        const wbHandle = sp.register(workbenchStateProjectionDef)
        Promise.resolve(capHandle).catch(() => {})
        Promise.resolve(wbHandle).catch(() => {})
        if (typeof capHandle === 'function') disposers.push(capHandle)
        if (typeof wbHandle === 'function') disposers.push(wbHandle)
        service.setProjectionHandles?.({ capability: capHandle, workbench: wbHandle })
      }
    } catch {}
    if(typeof ctx.provide==='function'){
      const offCli=ctx.provide('medicalCliPolicy',{beforeDispatch:(exec,binding)=>service.beforeCliDispatch(exec,binding)})
      if(typeof offCli==='function')disposers.push(offCli)
      const off=ctx.provide('medicalMcpPolicy',{beforeConnect:(exec,component)=>service.beforeMcpConnect(exec,component),configurationRequired:(exec,component,result)=>service.recordConfigurationRequired(exec,component,result)})
      if(typeof off==='function')disposers.push(off)
    }
    disposers.push(ctx.on('agent/created', event => {
      // Guards short-circuit in registration order. The trial must both
      // enforce its own policy and record denials before any host hook runs.
      if (service.skipWorkbenchHooks(event.agent)) return
      restrictCreatorDiscovery(ctx, event, disposers, lifecycle.signal, { service })
      let presetId = null
      try { presetId = (typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx.agentPresets)?.presetForSession?.(event.agent?.session) } catch {}
      if (presetId && service.versionForPreset(presetId)) {
        const execution = exec => {
          assertHostLive()
          const signals = [lifecycle.signal, exec?.signal].filter(Boolean)
          const fused = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
          fused?.throwIfAborted()
          return scopedExecution(ctx, { ...exec, signal: fused })
        }
        const offManagedCreator = registerTool(event.agent.ctx.tools,
          buildCreatorToolDefinition(service, ecosystem, execution),
          { when: ({ agent }) => service.isOptimizationEnabled(agent?.session) },
        )
        if (typeof offManagedCreator === 'function') disposers.push(offManagedCreator)
        const offRefine = registerTaskRefinement(event.agent.ctx.tools,service,execution,createTaskContext,event.agent)
        if (typeof offRefine === 'function') disposers.push(offRefine)
      }
      service.attachNativePolicy(event.agent)
      service.attachCreatorOptimizationContext(event.agent)
      const offReview = attachRefinementReview(service,event.agent)
      if (offReview) disposers.push(offReview)
      service.attachWorkbenchCreatorGuidance?.(event.agent)
      service.attachStandardObserver(event.agent)
    }))
    for (const preset of creatorPresets(selfName, key, {editableProfile:!!ctx.get('profileContext'), hasNativeJobs:typeof ctx.get('jobs')?.start==='function'})) disposers.push(await ctx.agentPresets.register(preset))
  } catch (error) {
    try { await dispose() }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Medical Creator Host registration and cleanup failed') }
    throw error
  }
  return { service, dispose }
}
