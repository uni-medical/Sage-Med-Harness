import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { CreatorService } from './service.js'
import { createNativeRuntime } from './native-runtime.js'
import { creatorPresets } from './preset.js'
import { registerCreatorTools } from './tools.js'
import { createEcosystem } from './ecosystem.js'
import { CREATOR_ID } from './contracts.js'
import { isLegacyTool } from './compatibility.js'

// Preset mounts resolve only the exact Host-owned instance that registered
// their declaration. Never create another coordinator/store in an Agent scope.
const instances = new Map()
const guarded = new WeakSet()
const ownersSymbol=Symbol.for('shusheng.qingnang.medical-creator.host-owners.v1')
function hostOwners(){
  if(!Object.hasOwn(globalThis,ownersSymbol))Object.defineProperty(globalThis,ownersSymbol,{value:new Map()})
  const owners=globalThis[ownersSymbol]
  if(!(owners instanceof Map))throw Object.assign(new Error('Creator Host ownership registry is unavailable'),{code:'CREATOR_HOST_OWNERSHIP_UNAVAILABLE',status:503})
  return owners
}
const rootKey=root=>process.platform==='win32'?path.resolve(root).toLowerCase():path.resolve(root)
const closedHost=()=>Object.assign(new Error('This Medical Creator Host is closing or has closed. Use the current Host instead of retrying an old tool callback.'),{code:'CREATOR_HOST_CLOSED',status:409})
export function restrictCreatorDiscovery(ctx, {agent}, disposers, signal) {
  if (signal?.aborted) return
  let agentPresets, tools
  try {
    agentPresets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx.agentPresets
    tools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools
  } catch {
    return
  }
  if (!agentPresets || !tools) return
  if (agentPresets.presetForSession(agent.session) !== CREATOR_ID) return
  const names = tools.definitions(agent).filter(d => isLegacyTool(d.name)).map(d => d.name)
  if (names.length && typeof agent.ctx?.tools?.restrict === 'function') {
    const offRestrict = agent.ctx.tools.restrict({deny: names})
    if (typeof offRestrict === 'function' && Array.isArray(disposers)) disposers.push(offRestrict)
  }
  if (agent.ctx?.tools?.guard && !guarded.has(agent)) {
    guarded.add(agent)
    if (Array.isArray(disposers)) disposers.push(() => guarded.delete(agent))
    const offGuard = agent.ctx.tools.guard(call => isLegacyTool(call.name) ? 'Legacy directory tools are disabled; use med_cli.' : undefined)
    if (typeof offGuard === 'function' && Array.isArray(disposers)) disposers.push(offGuard)
    if (typeof agent.ctx.on === 'function') {
      const offChange = agent.ctx.on('tools/change', () => restrictCreatorDiscovery(ctx, {agent}, disposers, signal))
      if (typeof offChange === 'function' && Array.isArray(disposers)) disposers.push(offChange)
    }
  }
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
    service?.store.close()
    return disposal=(async () => {
    const errors = []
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
    service=new CreatorService(ctx,{root:ownedRoot,selfName,runtime:createNativeRuntime(ctx),market})
    service.store.recoverInterrupted()
    ecosystem=createEcosystem(cfg,{root:service.store.root,signal:lifecycle.signal,market,credentials:()=>ctx.get('credentials'),approve:(exec,reason)=>service.approval(exec,reason),configurationAccess:(job,sessionId)=>service.configurationAccess(job,sessionId),configurationResolved:(job,sessionId,access)=>service.configurationResolved(job,sessionId,access)})
    service.ecosystem=ecosystem
    instance={service,ecosystem,rootKey:ownedKey,claim,signal:lifecycle.signal,closing:false};instances.set(key,instance);claim.status='ready'
    if(typeof ctx.provide==='function'){
      const offCli=ctx.provide('medicalCliPolicy',{beforeDispatch:(exec,binding)=>service.beforeCliDispatch(exec,binding)})
      if(typeof offCli==='function')disposers.push(offCli)
      const off=ctx.provide('medicalMcpPolicy',{beforeConnect:(exec,component)=>service.beforeMcpConnect(exec,component),configurationRequired:(exec,component,result)=>service.recordConfigurationRequired(exec,component,result)})
      if(typeof off==='function')disposers.push(off)
    }
    disposers.push(ctx.on('agent/created', event => {restrictCreatorDiscovery(ctx, event, disposers, lifecycle.signal); service.attachNativePolicy(event.agent)}))
    for (const preset of creatorPresets(selfName, key, {editableProfile:!!ctx.get('profileContext'), hasNativeJobs:typeof ctx.get('jobs')?.start==='function'})) disposers.push(await ctx.agentPresets.register(preset))
  } catch (error) {
    try { await dispose() }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Medical Creator Host registration and cleanup failed') }
    throw error
  }
  return { service, dispose }
}
