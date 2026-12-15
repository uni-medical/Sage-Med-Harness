import {deepResearchLoopbackUrl} from './deep-research-mcp.js'

/** Serialized into the generated bundle. Resolves only a native record reference;
 * the native MCP client still owns protocol, tool registration and lifecycle. */
export async function connectConfiguredMcp(ctx, config, binding, connect, lifecycle={}) {
  lifecycle.signal?.throwIfAborted()
  if(!binding)return connect(ctx,config)
  const configurationError=(message,fields=binding.fields.filter(field=>field.required).map(field=>field.name))=>Object.assign(new Error(message),{code:'MCP_CONFIGURATION_REQUIRED',missingFields:fields})
  const requiresConfiguration = binding.fields.some(field => field.required)
  const provider=ctx.get('credentials')
  const canRead=typeof provider?.readRecord==='function'
  if(!canRead && requiresConfiguration)throw configurationError('Native configuration storage is unavailable; configure this component in the plugin')
  let record
  // Native storage cannot cancel an individual read. Stop awaiting it when the
  // caller ends; late completion must never continue into transport creation.
  let onAbort
  try {
    const reading=Promise.resolve().then(()=>canRead?provider.readRecord(binding.recordKey):undefined)
    record=lifecycle.signal?await Promise.race([reading,new Promise((_,reject)=>{
      onAbort=()=>reject(Object.assign(new Error('MCP configuration read was cancelled'),{code:'MCP_CONNECTION_CANCELLED'}))
      if(lifecycle.signal.aborted)onAbort();else lifecycle.signal.addEventListener('abort',onAbort,{once:true})
    })]):await reading
  } catch(error) {
    if(lifecycle.signal?.aborted)throw Object.assign(new Error('MCP connection was cancelled'),{code:'MCP_CONNECTION_CANCELLED'})
    if(!requiresConfiguration)return connect(ctx,config)
    throw configurationError('Unable to read native component configuration')
  } finally {if(onAbort)lifecycle.signal.removeEventListener('abort',onAbort)}
  lifecycle.signal?.throwIfAborted()
  const env={}
  for(const field of binding.fields) {
    const value=record?.kind==='api-key'?record.env?.[field.name]:undefined
    if(typeof value==='string' && value.trim() && value.length<=4096 && !/[\x00-\x1f\x7f]/.test(value))env[field.name]=value
    else if(field.required)throw configurationError('Enter the required component setting '+field.name+' in the plugin',[field.name])
  }
  if(binding.endpointField!==undefined) {
    const field=binding.endpointField
    const url=deepResearchLoopbackUrl(env[field])
    if(field!=='DEEP_RESEARCH_MCP_URL' || config.transport!=='streamable-http' || !url) {
      throw configurationError('Enter the loopback /api/mcp address of your Deep Research service',[field])
    }
    return connect(ctx,{...config,url})
  }
  if(Object.keys(env).length===0)return connect(ctx,config)
  const publicFields=new Set(binding.publicEnvRefs??[])
  const secrets=[...new Set(Object.entries(env).filter(([name])=>!publicFields.has(name))
    .flatMap(([,value])=>[value,encodeURIComponent(value)]))].sort((a,b)=>b.length-a.length)
  const resolved={...config,env:{...config.env,...env}}
  if(secrets.length===0)return connect(ctx,resolved)
  const text=value=>secrets.reduce((s,secret)=>s.split(secret).join('[redacted]'),value)
  function redact(value,seen=new WeakMap()) {
    if(typeof value==='string')return text(value)
    if(value instanceof Error)return Object.assign(new Error(text(value.message)),typeof value.code==='string'&&/^MCP_[A-Z_]+$/.test(value.code)?{code:value.code}:{})
    if(!value || typeof value!=='object')return value
    if(seen.has(value))return seen.get(value)
    const result=Array.isArray(value)?[]:{};seen.set(value,result)
    for(const [key,item] of Object.entries(value))result[text(key)]=redact(item,seen)
    return result
  }
  function protect(inner) {
    const tools=new Proxy(inner.tools,{get(target,key){
      if(key==='register')return (definition,options)=>{
        const wrapped={...redact(definition),name:definition.name}
        const protectCall=(fn,receiver)=>function(...args){
          try {
            const value=fn.apply(receiver,args)
            return value&&typeof value.then==='function'?value.then(value=>redact(value),error=>{throw redact(error)}):redact(value)
          } catch(error){throw redact(error)}
        }
        for(const name of ['execute','projectContent','finalizeContent','presentCall','presentResult'])if(typeof definition[name]==='function')wrapped[name]=protectCall(definition[name],definition)
        for(const name of ['render','presentationMeta'])if(typeof definition.output?.[name]==='function')wrapped.output[name]=protectCall(definition.output[name],definition.output)
        return target.register(wrapped,options)
      }
      const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value
    }})
    const wrapRedactedLogger=orig=>!orig?orig:new Proxy(orig,{
      apply(target,thisArg,args){return wrapRedactedLogger(Reflect.apply(target,thisArg,args.map(v=>redact(v))))},
      get(target,key){const value=Reflect.get(target,key,target);return typeof value==='function'?(...args)=>value.apply(target,args.map(v=>redact(v))):value},
    })
    const logger=wrapRedactedLogger(inner.logger)
    const prompt=inner.get('systemPrompt')
    const systemPrompt=prompt&&new Proxy(prompt,{get(target,key){
      if(key==='section')return section=>target.section({...section,text:typeof section.text==='function'?(...args)=>redact(section.text(...args)):redact(section.text)})
      const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value
    }})
    const inertFiber=Object.assign(()=>{},{dispose:()=>{},uid:null})
    const hasMcpResources=deps=>Array.isArray(deps)?deps.includes('mcpResources'):Boolean(deps&&typeof deps==='object'&&Object.hasOwn(deps,'mcpResources'))
    return new Proxy(inner,{get(target,key){
      if(key==='tools')return tools
      if(key==='logger')return logger
      if(key==='mcpResources')return undefined
      if(key==='systemPrompt')return systemPrompt
      if(key==='get')return name=>name==='tools'?tools:name==='logger'?logger:name==='mcpResources'?undefined:name==='systemPrompt'?systemPrompt:target.get(name)
      // This adapter imports explicitly selected tools only, not resource APIs.
      if(key==='inject')return (names,callback)=>hasMcpResources(names)?inertFiber:target.inject(names,child=>callback(protect(child)))
      const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value
    }})
  }
  try {await connect(protect(ctx),resolved)}catch(error){throw redact(error)}
}
