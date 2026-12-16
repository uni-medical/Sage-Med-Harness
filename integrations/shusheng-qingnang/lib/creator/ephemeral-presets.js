import {randomUUID} from 'node:crypto'
import path from 'node:path'
import {readdir} from 'node:fs/promises'
import {connectConfiguredMcp} from './mcp-credentials-runtime.js'
import {scopedStdioReady} from './mcp-imports.js'
import {createLazyMcpRuntime} from './mcp-lazy-runtime.js'
import {connectSelectedMcp} from './mcp-selection-runtime.js'
import {componentHome} from './skill-imports.js'
import {createBundle} from './bundles.js'
import {registerBoundClis} from './cli-runtime.js'
import {registerBaseTools} from './base-tools-runtime.js'
import {taskContext} from './context-template.js'
import {clone,digest,ensure} from './contracts.js'

// Do not infer eligibility from the absence of a tool list: omitted tools
// select the normal build defaults. New spec fields require explicit review.
const lists = new Set(['tools','entries','bindings','skills','mcps','clis','artifactChecks','customPlugins','externalServices'])
const maps = new Set(['toolConfigs','files','dependencies'])
const FS='@deepseek-ai/dsh-tool-fs', SEARCH=FS+'-search', WEB='@deepseek-ai/dsh-tool-web'
const TODO='@deepseek-ai/dsh-tool-todo'
const builtinPlugins=new Set([FS,SEARCH,WEB,TODO])
// DSH versions and provider settings control attachment, patch and search tools.
// Pin the exact set and schemas observed during the first child startup.
function builtinLock(v) {
  const names=v.bundle.spec.tools
  const files=names.includes(FS), web=names.includes(WEB)
  const clis=v.promptPlan.clis??[]
  const required=[...clis.map(c=>c.publicTool),...(names.length?['med_calc']:[]),...(names.includes(TODO)?['todo_write']:[]),
    ...(files?['read','write','edit','present']:[]),
    ...(names.includes(SEARCH)?['glob','grep']:[]),...(web?['web_fetch','med_http_query']:[])]
  const optional=[...(files?['read_image','apply_patch']:[]),...(web?['web_search']:[])]
  const schemas=v.promptPlan.builtinSchemas
  const supported=[...required,...optional]
  const allowed=schemas ? Object.keys(schemas) : supported
  ensure(allowed.every(name=>supported.includes(name)) && required.every(name=>allowed.includes(name)),
    'Frozen built-in tool selection changed')
  return {required,allowed,schemas,...(v.ephemeral ? {
    mount:ctx=>{
      const removeBase=names.length ? registerBaseTools(ctx,{enableCalc:true,enableCalcFiles:files,enableHttp:web},{taskContext}) : null
      let removeClis
      try { if (clis.length) removeClis=registerBoundClis(ctx,clis) }
      catch (error) { removeBase?.(); throw error }
      return ()=>{try { removeClis?.() } finally { removeBase?.() }}
    }
  }:{})}
}

export function isEphemeralCandidateEligible(spec,allowBuiltins=false) {
  if (allowBuiltins && Array.isArray(spec?.tools) && spec.tools.every(name=>builtinPlugins.has(name))) {
    spec={...spec,tools:[]}
  }
  if (spec && (spec.skills?.length || spec.mcps?.length || spec.clis?.length)) {
    const {entries,skills=[],mcps=[],clis=[]}=spec
    if (![entries,skills,mcps,clis].every(Array.isArray) || skills.length>10 || mcps.length>10 || clis.length>10 ||
        entries.length!==skills.length+mcps.length+clis.length) return false
    const ids=new Set(entries.map(e=>e?.id??e?.entryId))
    const take=(s,pattern)=>typeof s?.entryId==='string' && pattern.test(s.entryId) &&
      typeof s.operationId==='string' && /^[a-f0-9]{64}$/.test(s.operationId) &&
      Object.keys(s).every(k=>k==='entryId'||k==='operationId') && ids.delete(s.entryId)
    if (!skills.every(s=>take(s,/^skill:[^\s]+$/)) || !mcps.every(s=>take(s,/^mcp:[^\s]+$/)) || !clis.every(s=>take(s,/^cli:[^\s]+$/)) || ids.size) return false
    spec={...spec,entries:[],skills:[],mcps:[],clis:[]}
  }
  return !!spec && typeof spec.name==='string' && !!spec.name.trim() &&
    typeof spec.instructions==='string' && !!spec.instructions.trim() && Array.isArray(spec.tools) &&
    Object.entries(spec).every(([k,v])=>k==='name' || k==='instructions' ||
      (lists.has(k) && Array.isArray(v) && !v.length) ||
      (maps.has(k) && v && Object.getPrototypeOf(v)===Object.prototype && !Object.keys(v).length))
}

// Only the closed native preset has a known output surface before startup.
// A CLI or custom producer may have its own artifact contract.
export function messageOnlyPreset(spec) {
  return isEphemeralCandidateEligible(spec,true) && !spec.tools.includes(FS) && !spec.clis?.length
}

// Older plain prompts keep their existing identity. Skill files and MCP bindings
// are separate package files, so the plugin list alone cannot identify them.
export function presetDocumentDigest(plugins,bundle) {
  return bundle.spec.skills?.length || bundle.spec.mcps?.length || bundle.spec.clis?.length || bundle.spec.tools?.length ? digest({plugins,bundleDigest:bundle.digest}) : digest(plugins)
}

// materializePrompt clears the temporary preflight and sets the formal
// version to checking. Only an installed build or accepted RSI version may
// retain tools from an earlier connection during a later manual preflight.
export function canRecheckConnectedMcps(v) {
  return !!v.promptPlan?.mcps && !v.ephemeral && !v.quarantine && v.application==='applied' &&
    (v.status==='accepted' || (v.promptPlan.build===true && v.status==='ready')) &&
    v.activation?.status==='passed' && !!v.documentDigest &&
    v.documentDigest===v.promptPlan.documentDigest
}

export function presetConstraints(v,temporary) {
  if (!v.promptPlan) return {}
  const {skills,skillSchema,mcps,connectionSchema}=v.promptPlan
  const isolated=temporary.isolated(v)
  const builtins=v.promptPlan.builtins || v.promptPlan.clis
  if (!skills && !mcps && !builtins) return {requireEmptyTools:true}
  return {
    ...(builtins?{builtinLock:builtinLock(v)}:{}),
    ...(skills?{skillLock:{skills,skillSchema,...(!v.ephemeral?{packageName:v.bundle.packageName}:{})}}:{}),
    ...(mcps?{mcpLock:{entries:mcps.map(m=>m.entryId),tools:mcps.flatMap(m=>m.publicTools),connectionSchema,recheck:!isolated && canRecheckConnectedMcps(v),
      ...(isolated?{mount:ctx=>temporary.mountMcps(ctx,v)}:{})}}:{})
  }
}

export function matchesPresetTools(v,evidence,calls) {
  const {skills,skillSchema,mcps,connectionSchema}=v.promptPlan
  const tools=evidence?.toolSet
  if (!Array.isArray(tools) || new Set(tools.map(t=>t.name)).size!==tools.length) return false
  const selected=mcps?.flatMap(m=>m.publicTools)??[]
  const lifecycle=evidence.mcpLifecycle
  if (evidence.toolSetFrozen!==true && !(mcps && evidence.toolContractVerified===true &&
      lifecycle?.mode==='selected-task-tools' && Array.isArray(lifecycle.selected) && digest(lifecycle.selected)===digest(selected))) return false
  const valid=(name,schema)=>{
    const tool=tools.find(t=>t.name===name)
    return !!tool && /^[a-f0-9]{64}$/.test(tool.schemaFingerprint) && (!schema || schema===tool.schemaFingerprint)
  }
  const native=v.promptPlan.builtins || v.promptPlan.clis ? builtinLock(v) : null
  if (native && (!native.required.every(name=>valid(name,native.schemas?.[name])) ||
      (native.schemas && !native.allowed.every(name=>valid(name,native.schemas[name]))))) return false
  if (skills && (evidence.skillBindingsVerified!==true || !valid('skill',skillSchema))) return false
  if (mcps && !valid('medical_mcp_connect',connectionSchema)) return false
  if (!tools.every(t=>t.name==='skill' && skills || t.name==='medical_mcp_connect' && mcps ||
      (selected.includes(t.name) || native?.allowed.includes(t.name)) && /^[a-f0-9]{64}$/.test(t.schemaFingerprint))) return false
  return (calls??[]).every(call=>{
    const obs=call.observation
    if (call.name==='skill') return skills?.some(s=>s.name===obs?.requestedSkill) &&
      (obs.loadResult!=='content-returned' || obs.loadedSkill===obs.requestedSkill)
    if (call.name==='medical_mcp_connect') return mcps && (!obs?.mcpEntryId || mcps.some(m=>m.entryId===obs.mcpEntryId))
    return selected.includes(call.name) || !!native?.allowed.includes(call.name)
  })
}

// Eligibility authorizes a child-local connector, never a connection or
// a business call. The execution guard classifies the actual service and
// obtains the same owner-scoped grant used by an installed version.
async function eligibleMcps(service,mcps) {
  for (const m of mcps) {
    const audit=m.catalogAudit
    if (!audit?.verified || !audit.catalogReviewed || !['green','amber'].includes(audit.risk) ||
        m.activation!=='lazy-native-discovery' || !m.publicTools.length) return false
    if (m.config.transport==='stdio') {
      if (!await scopedStdioReady(service.store.root,m)) return false
    } else if (m.config.transport!=='streamable-http' || m.credentials || audit.risk!=='green' ||
      Object.keys(m.config.env??{}).length ||
      !Object.keys(m.config).every(k=>['serverName','transport','url','failOnStartupError','env'].includes(k))) return false
  }
  return true
}

export function temporaryReady(v) {
  return v?.ephemeral===true && v.application==='temporary' && v.activation?.status==='passed' &&
    v.preflight?.status==='passed' && v.preflight.documentDigest===v.documentDigest &&
    !v.quarantine && (!v.critic || v.critic.status==='passed') && ['ready','accepted'].includes(v.status)
}

// The ephemeral id is never a durable identity. Only the planned portable
// package, its prompt and the exact measured composition are durable.
export class EphemeralPresets {
  #active = new Map()
  #closed = false
  constructor(service) { this.service=service }
  registry() {
    const {ctx}=this.service
    return typeof ctx.get==='function' ? ctx.get('agentPresets') : ctx.agentPresets
  }
  available() {
    const registry=this.registry()
    return !this.#closed && ['register','list','readDocument'].every(k=>typeof registry?.[k]==='function') &&
      typeof this.service.runtime.preflight==='function'
  }
  async plan(experimentId,versionId,spec,frozenBundle) {
    ensure(isEphemeralCandidateEligible(spec,true),'Unsupported temporary preset composition')
    const {selfName,store}=this.service
    const {bundle,plugins,skills,mcps,clis}=await createBundle(store.root,{experimentId,versionId,spec,selfName,preview:true,frozenBundle,
      resolveMcpAudit:id=>this.service.resolveMcpCatalogAudit(id)})
    if (mcps && !await eligibleMcps(this.service,mcps)) return null
    const builtins=spec.tools.length>0
    const isolationIndex=3+spec.tools.length+Number(spec.tools.includes(FS))
    const isolation=plugins[isolationIndex]
    const skillIndex=isolationIndex+1+Number(builtins)
    ensure(plugins.length===skillIndex+(skills?2:0)+(mcps?1:0)+(clis?1:0) &&
      (skills||mcps||clis||builtins ? plugins[0].config.prefix.startsWith(spec.instructions+'\n') : plugins[0].config.prefix===spec.instructions) &&
      spec.tools.every((name,i)=>plugins[2+i].name===name) &&
      (!builtins || plugins[isolationIndex+1].name===bundle.packageName+'/creator-base-tools') &&
      (!skills || plugins[skillIndex].name===bundle.packageName+'/creator-skills' && plugins[skillIndex+1].name==='@deepseek-ai/dsh-tool-skill') &&
      (!clis || plugins.at(-1).name===bundle.packageName+'/creator-clis') &&
      (!mcps || plugins.at(clis?-2:-1).name===bundle.packageName+'/creator-mcps') &&
      isolation.id==='qn-med-isolation' && isolation.name===bundle.packageName+'/creator-isolation',
      'Unexpected temporary preset composition')
    const documentDigest=presetDocumentDigest(plugins,bundle)
    // The Host already provides exactly this context suppression. No
    // generated package module is resolved while measuring a draft.
    isolation.name=selfName
    isolation.config={silenceHostContext:true}
    // DSH shares preset plugins across children. Bind temporary connections
    // to one managed child so every repetition starts disconnected.
    if (clis) plugins.pop()
    if (mcps) plugins.pop()
    if (skills) {
      // A provider scans a root, not a single manifest. Never mount a shared
      // or ambiguous root. The bundle compiler just verified the owned child,
      // its immutable installation receipt and the complete byte inventory.
      const dirs=[]
      for (const skill of skills) {
        const dir=path.join(componentHome(store.root,skill.entryId),'skills')
        const entries=await readdir(dir,{withFileTypes:true})
        if (entries.length!==1 || !entries[0].isDirectory() || entries[0].isSymbolicLink() ||
            !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name)) return null
        dirs.push(dir)
        skill.directory=path.join(dir,entries[0].name)
      }
      if (new Set(skills.map(s=>s.name)).size!==skills.length) return null
      plugins[skillIndex]={id:'qn-med-skill-files',name:'@deepseek-ai/dsh-skill-filesystem',
        config:{providerName:skills[0].provider,includeDefaultRoots:false,customSkillDirs:dirs,watch:false}}
    }
    if (builtins) plugins.splice(isolationIndex+1,1) // mount the host implementation on the child
    return {bundle,plugins,documentDigest,...(builtins?{builtins:true}:{}),...(skills?{skills}:{}),...(mcps?{mcps}:{}),...(clis?{clis}:{})}
  }
  // A saved MCP version keeps its installed prompt and Skill provider.
  // Only the shared MCP plugin is replaced by a child-scoped connection.
  async comparisonPlan(v) {
    const {plugins,documentDigest,mcps}=await this.service.installedDocument(v)
    const connectorIndex=plugins.length-(v.promptPlan.clis?2:1)
    const connector=plugins[connectorIndex]
    ensure(isEphemeralCandidateEligible(v.bundle.spec,v.promptPlan.builtins) && documentDigest===v.documentDigest &&
      connector?.id==='qn-med-prepared-mcps' && connector.name===v.bundle.packageName+'/creator-mcps' &&
      mcps?.length && digest(mcps)===digest(v.promptPlan.mcps) && await eligibleMcps(this.service,mcps),
      'Saved MCP comparison differs from the frozen preset')
    for (const mcp of mcps) {
      const audit=await this.service.resolveMcpCatalogAudit(mcp.entryId)
      ensure(audit?.verified===true && audit.risk===mcp.catalogAudit.risk && (audit.revision??null)===mcp.catalogAudit?.revision,
        'Saved MCP catalog audit changed')
    }
    return {plugins:plugins.filter((_,i)=>i!==connectorIndex),documentDigest}
  }
  async verify(v) {
    if (!v.ephemeral) return this.comparisonPlan(v)
    const {experimentId}=v.promptPlan
    const plan=await this.plan(experimentId,v.id,v.bundle.spec,v.bundle)
    ensure(plan && plan.builtins===v.promptPlan.builtins && digest(plan.clis??[])===digest(v.promptPlan.clis??[]) &&
      digest(plan.mcps??[])===digest(v.promptPlan.mcps??[]) && digest(plan.skills??[])===digest(v.promptPlan.skills??[]) &&
      digest(v.bundle)===digest(plan.bundle) && plan.documentDigest===v.promptPlan.documentDigest &&
      digest(plan.plugins)===v.promptPlan.temporaryDigest,'Frozen temporary prompt or bundle changed')
    return plan
  }
  isolated(v) {
    return !!v?.ephemeral || this.#active.has(v)
  }
  id(v) {
    if (!this.isolated(v)) return v.bundle.presetId
    const entry=this.#active.get(v)
    ensure(entry && !entry.closing && !this.#closed,'Temporary preset outside its execution scope')
    return entry.id
  }
  async document(v) {
    const {plugins,documentDigest}=await this.verify(v)
    const id=this.id(v), registry=this.registry()
    const row=(await registry.list()).find(p=>p.id===id)
    ensure(row && !row.broken,'Temporary preset missing or broken: '+(row?.broken??id))
    const doc=await registry.readDocument(id)
    ensure((doc.agentPreset===undefined || doc.agentPreset===id) &&
      digest(await this.service.parseYaml(doc.content))===digest(plugins),'Temporary preset composition changed')
    ensure(this.id(v)===id,'Temporary preset changed during inspection')
    return documentDigest
  }
  activeVersion(presetId) {
    if (this.#closed) return
    for (const [v,entry] of this.#active) {
      if (entry.id===presetId && !entry.closing) return v
    }
  }
  mountMcps(ctx,v,connect=async (child,config)=>{
    const native=await import('@deepseek-ai/dsh-mcp-client')
    return native.apply(child,native.Config(config))
  }) {
    const entry=this.#active.get(v)
    ensure(entry && this.activeVersion(entry.id)===v,'Temporary MCP plan is not active')
    const clients=v.promptPlan.mcps.map(({entryId,operationId,config,publicTools,pythonNoProxy,credentials})=>({
      entryId,operationId,config:clone(config),allowed:[...publicTools],pythonNoProxy,credentials
    }))
    // Never consult optional credentials on a call admitted as keyless, even
    // if the user configures the component between admission and transport.
    const authorized=new Set()
    const runtime=createLazyMcpRuntime(ctx,clients,{
      requireCleanDisposal:true,
      beforeConnect:async (exec,component)=>{
        const live=()=>this.service.runtime.ownsAgent?.(exec.agent)===true &&
          this.registry().presetForSession?.(exec.agent.session)===entry.id && this.activeVersion(entry.id)===v
        if (!live()) return false
        await this.verify(v)
        const decision=await this.service.beforeMcpConnect(exec,component)
        if (decision?.authorized) authorized.add(component.entryId)
        else authorized.delete(component.entryId)
        return live() && decision?.allowed===true
      },
      onConfigurationRequired:(exec,component,result)=>this.service.recordConfigurationRequired(exec,component,result),
      connect:(child,{entryId,config,allowed,pythonNoProxy,credentials},lifecycle)=>
        connectSelectedMcp(child,config,allowed,(scope,resolved)=>
          connectConfiguredMcp(scope,resolved,authorized.has(entryId)?credentials:undefined,connect,lifecycle),{pythonNoProxy})
    })
    return ()=>runtime.dispose()
  }
  async use(versions,exec,fn,{comparison=false}={}) {
    const candidates=[...new Set(versions.filter(v=>v?.ephemeral || comparison && v?.promptPlan?.mcps))]
    if (!candidates.length) return fn()
    const registry=this.registry(), release=[]
    const check=()=>{
      exec.signal?.throwIfAborted()
      ensure(!this.#closed,'Temporary preset host closed')
    }
    // Close even if a cancelled model call takes time to unwind. The finally
    // path joins the same promises and reports any cleanup errors.
    const abort=()=>{for (const close of release) close().catch(()=>{})}
    exec.signal?.addEventListener('abort',abort,{once:true})
    try {
      for (const v of candidates) {
        check()
        const {plugins}=await this.verify(v)
        check()
        ensure(!this.#active.has(v),'Temporary preset already in use')
        const id='qn-med:ephemeral:'+randomUUID()
        const entry={id}
        this.#active.set(v,entry)
        entry.ready=Promise.resolve().then(()=>{check();return registry.register({id,name:'青囊 · 临时评测',plugins:clone(plugins)})})
        const close=()=>entry.closing??=(async()=>{
          try {
            // use() owns a registration rejection. Only a successful
            // registration has a disposer whose failure belongs to cleanup.
            let off
            try { off=await entry.ready } catch { return }
            ensure(typeof off==='function','Native preset registration has no disposer')
            await off()
            ensure(!(await registry.list()).some(p=>p.id===id),'Temporary preset was not removed')
          } finally { this.#active.delete(v) }
        })()
        entry.close=close
        release.push(close)
        await entry.ready
        check()
        await this.document(v)
      }
      check()
      const result=await fn()
      check()
      return result
    } finally {
      exec.signal?.removeEventListener('abort',abort)
      await this.#release(release.reverse())
    }
  }
  async #release(actions) {
    const results=await Promise.allSettled(actions.map(close=>close()))
    const errors=results.filter(r=>r.status==='rejected').map(r=>r.reason)
    if (errors.length===1) throw errors[0]
    if (errors.length) throw new AggregateError(errors,'Temporary preset cleanup failed')
  }
  async dispose() {
    this.#closed=true
    await this.#release([...this.#active.values()].map(e=>e.close))
  }
}
