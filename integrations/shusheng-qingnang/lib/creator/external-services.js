import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'

export function normalizeExternalServices(input) {
  assert(Array.isArray(input)&&input.length<=30,'externalServices must be an array of at most 30 services')
  const labels=new Set(),names=new Set()
  return input.map(row=>{
    assert(row&&typeof row==='object'&&!Array.isArray(row)&&Object.keys(row).every(k=>['label','tools'].includes(k)),'Invalid external service binding')
    assert(typeof row.label==='string'&&row.label.trim()===row.label&&row.label.length>0&&row.label.length<=200&&!/[\x00-\x1f]/.test(row.label)&&!labels.has(row.label),'Invalid or duplicate external service label');labels.add(row.label)
    assert(Array.isArray(row.tools)&&row.tools.length>0&&row.tools.length<=100,'External service requires exact tool names')
    for(const name of row.tools){assert(typeof name==='string'&&/^[a-zA-Z_][a-zA-Z0-9_-]{0,199}$/.test(name)&&!['__proto__','constructor','prototype'].includes(name)&&!names.has(name),'Invalid or ambiguous external service tool');names.add(name)}
    return {label:row.label,tools:[...row.tools]}
  })
}

// The catalog reviews component behavior, not prices. An optional field
// without a saved value does not make a connection credentialed.
export function mcpAccess(mcp, configuredKeys, audit = mcp.catalogAudit) {
  const creds = mcp.credentials
  if (creds?.fields?.some(field => field?.required !== false) ||
      (creds?.recordKey && configuredKeys.has(creds.recordKey))) return 'confirm'
  if (audit?.verified !== true || !(audit.catalogReviewed === true || mcp.catalogReviewed === true)) return 'confirm'
  if (audit.risk === 'green') return 'native'
  return audit.risk === 'amber' ? 'full-access' : 'confirm'
}

// Keep the live execution policy out of the durable billing/grant records.
// Service IDs and aliases still cover every selected connection and call.
export function externalServiceBindings(spec, evidence = {}, paidServices = [], options = {}) {
  const services = [], aliases = {}, connections = {}, access = {}
  const configuredKeys = options?.configuredCredentialKeys instanceof Set ? options.configuredCredentialKeys : new Set()
  const paidSet = new Set(paidServices ?? [])
  const add=(service,mapping)=>{
    const names=Object.keys(mapping).filter(name=>!Object.hasOwn(aliases,name))
    if(!names.length)return
    services.push({...service,toolNames:names.map(name=>mapping[name])})
    for(const name of names)aliases[name]=mapping[name]
  }
  const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
  if((spec.tools??[]).includes('@deepseek-ai/dsh-tool-web')){
    const webLabel='网页搜索与读取'
    const id='native-web:'+hash(spec.toolConfigs?.['@deepseek-ai/dsh-tool-web']??{}).slice(0,24)
    access[id]='native'
    add({id,label:webLabel,billing:paidSet.has(webLabel)?'paid':'unknown'},{web_search:'web_search',web_fetch:'web_fetch',med_http_query:'med_http_query'})
  }
  for(const mcp of evidence.mcps??[]){
    const {serverName,failOnStartupError,...configuration}=mcp.config??{}
    const stable=hash({entryId:mcp.entryId,source:mcp.resolvedSource,configuration,credentials:mcp.credentials?.digest??null,artifacts:mcp.artifacts??[]}).slice(0,32)
    const mapping=Object.fromEntries((mcp.publicTools??[]).map((name,index)=>[name,`mcp-call:${stable}:${mcp.tools?.[index]??index}`]))
    const connection=`mcp-connect:${stable}`
    const id='mcp-service:'+stable
    const label=mcp.entryId.slice(0,180)+'（连接与工具调用）'
    const paid = paidSet.has(mcp.entryId) || paidSet.has(label)
    access[id] = mcpAccess(mcp, configuredKeys)
    add({id,label,billing:paid?'paid':'unknown'},mapping)
    const service=services.find(row=>row.id===id)
    if(service){service.toolNames.push(connection);connections[mcp.entryId]=connection}
  }
  for (const cli of evidence.clis ?? []) {
    if (!cli.publicTool) continue; // Older bundles exposed only a generic shell.
    const identity = hash({entryId:cli.entryId, source:cli.resolvedSource, artifacts:cli.artifacts, invocation:cli.invocation}).slice(0,32);
    add({id:'cli-service:'+identity, label:cli.entryId.slice(0,180)+'（CLI 调用）', billing:'unknown'},
      {[cli.publicTool]:'cli-call:'+identity});
  }
  const explicit=normalizeExternalServices(spec.externalServices??[])
  const source={files:spec.files??{},dependencies:spec.dependencies??{},customPlugins:spec.customPlugins??[],composition:spec.composition??null}
  for(const binding of explicit){
    assert(binding.tools.every(name=>!Object.hasOwn(aliases,name)),'External service tool conflicts with a managed component or native web binding')
    const stable=hash({binding,source}).slice(0,32)
    add({id:'custom-service:'+stable,label:binding.label,billing:'unknown'},Object.fromEntries(binding.tools.map(name=>[name,`custom-call:${stable}:${name}`])))
  }
  // Legacy paid custom bundles have no trustworthy per-tool declaration. Keep
  // them runnable after one human service confirmation, but expose the broad
  // dispatch scope instead of silently treating their tools as free. New
  // bundles bind exact names so local tools do not trigger this fallback.
  const unresolved=paidServices.filter(label=>!explicit.some(row=>row.label===label)&&!services.some(row=>row.label===label))
  const custom=(spec.customPlugins??[]).length>0||(spec.clis??[]).length>0||!!spec.composition||(spec.tools??[]).some(name=>['@deepseek-ai/dsh-tool-pwsh','@deepseek-ai/dsh-tool-bash'].includes(name))
  let fallback=null
  if(unresolved.length&&custom){
    const stable=hash({unresolved,source}).slice(0,32),name='declared-dispatch:'+stable
    const service={id:'declared-service:'+stable,label:('未绑定工具的服务：'+unresolved.join('；')).slice(0,200),billing:'unknown',toolNames:[name]}
    services.push(service);fallback={name,serviceId:service.id}
  }
  return {services,aliases,connections,access,fallback,coverage:'Authorizes native tool dispatches, not inner HTTP requests or money. Legacy unbound paid declarations cover every tool dispatch until exact externalServices bindings are supplied. Arbitrary undeclared JS/Shell traffic and model billing remain outside this ledger.'}
}

export function externalServiceCall(bindings,call) {
  // A custom tool may legitimately use this name. Only evidence-backed native
  // connectors get the local status exception; explicit bindings take priority.
  let name=Object.hasOwn(bindings.aliases,call.name)?bindings.aliases[call.name]:undefined
  if(!name&&call.name==='medical_mcp_connect'&&Object.keys(bindings.connections).length){
    if(call.arguments?.action==='status'&&!bindings.fallback)return null
    if(['connect','reconnect'].includes(call.arguments?.action))name=bindings.connections[call.arguments.entryId]
  }
  const actual=name??bindings.fallback?.name
  const service=actual&&bindings.services.find(row=>row.toolNames.includes(actual))
  return service?{name:actual,service}:null
}
