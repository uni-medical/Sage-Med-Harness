/** Serialized into generated bundles. This local control tool has its own real
 * schema. An offline receipt contains tool names, not upstream input schemas:
 * only an explicit connect discovers and admits the native MCP definitions.
 * Native Cordis fibers and dsh-mcp-client own transport/protocol/cleanup. */
export function createLazyMcpRuntime(ctx, clients, options) {
  const name='medical_mcp_connect'
  const states=new Map()
  let disposed=false,disposal
  const defaultStartupTimeoutMs=options.startupTimeoutMs??30000
  const cleanupTimeoutMs=options.cleanupTimeoutMs??7000
  const startupGraceMs=1_000
  const toolOverheadMs=cleanupTimeoutMs+2_000
  if(!Array.isArray(clients)||!clients.length||!Number.isFinite(defaultStartupTimeoutMs)||defaultStartupTimeoutMs<1||!Number.isFinite(cleanupTimeoutMs)||cleanupTimeoutMs<1)throw new Error('Invalid lazy MCP lifecycle configuration')
  for(const client of clients) {
    if(!client.entryId||states.has(client.entryId)||!Array.isArray(client.allowed)||!client.allowed.length)throw new Error('Invalid or duplicate MCP component identity')
    const startupTimeoutMs=client.config?.startupTimeoutMs??defaultStartupTimeoutMs
    if(!Number.isFinite(startupTimeoutMs)||startupTimeoutMs<1||startupTimeoutMs+toolOverheadMs>2**31-1)throw new Error('Invalid MCP startup timeout')
    states.set(client.entryId,{client,startupTimeoutMs,status:'not-connected',fiber:null,bridge:null,pending:null,cleanup:null,quarantined:false})
  }
  const failure=(code,message)=>Object.assign(new Error(message),{code})
  const summary=state=>({entryId:state.client.entryId,operationId:state.client.operationId,
    status:disposed?'disposed':state.quarantined?'cleanup-incomplete':state.pending?'connecting':state.status==='ready'&&!state.bridge?.isReady()?'disconnected':state.status,
    connectionTool:name,selectedTools:[...state.client.allowed],availableTools:state.bridge?.available()??[],
    ...(state.lastError?{error:state.lastError}:{}),businessVerified:false})
  // DSH can report an unclosed generation on the child logger even when
  // dispose resolves. Treat it like a rejected close, scoped to this entry.
  function incomplete(value) {
    for(let e=value,depth=0;e&&depth<5;e=e.cause,depth++) {
      const message=typeof e==='string'?e:e.message??''
      if(e.code==='MCP_CLEANUP_UNCONFIRMED')return true
      if(typeof message!=='string')continue
      if(/could not confirm transport closure|transport closure could not be confirmed|server shutdown may be incomplete/i.test(message))return true
      // Match the native lifecycle diagnostic, not arbitrary provider stderr.
      if(/^(?:mcp-client(?:\([^\r\n)]*\))?:\s*)?(?:previous connection |MCP credential refresh )?cleanup (?:is )?incomplete\b/i.test(message))return true
    }
    return false
  }
  function quarantine(state) {
    state.quarantined=true
    state.lastError={code:'MCP_CLEANUP_UNCONFIRMED',message:'Transport cleanup could not be confirmed. Restart this agent before reconnecting this component.'}
  }
  const errorResult=(state,error)=>{
    if(state.quarantined)return summary(state)
    // Follow wrapped native transport errors without exposing stderr,
    // executable paths, endpoint query strings or user environment values.
    let code='MCP_CONNECTION_FAILED'
    for (let err=error, depth=0; err && depth<5; err=err.cause,depth++) {
      const kind=err.code
      const message=String(err.message??'')
      if (['MCP_CONFIGURATION_REQUIRED','MCP_APPROVAL_REQUIRED','MCP_SOURCE_CHANGED','MCP_SELECTION_MISSING',
           'MCP_CONNECTION_CANCELLED','MCP_CONNECTION_TIMEOUT'].includes(kind)) code=kind
      else if (['CONNECTION_CLOSED','MCP_CONNECTION_CLOSED'].includes(kind)) code='MCP_TRANSPORT_CLOSED'
      else if (['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','MCP_TIMEOUT'].includes(kind)||/\btimed?\s*out\b/i.test(message)) code='MCP_CONNECTION_TIMEOUT'
      else if (['ENOENT','MODULE_NOT_FOUND','ERR_MODULE_NOT_FOUND'].includes(kind)||/cannot find (module|package)|spawn .+ ENOENT/i.test(message)) code='MCP_RUNTIME_MISSING'
      else if (['EACCES','EPERM'].includes(kind)) code='MCP_ACCESS_DENIED'
      else if (['ECONNREFUSED','ECONNRESET','ENOTFOUND','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH'].includes(kind)) code='MCP_NETWORK_ERROR'
      else if (/process (?:exited|terminated)|child exited/i.test(message)) code='MCP_PROCESS_EXITED'
      else if (/\bconnection closed\b/i.test(message)) code='MCP_TRANSPORT_CLOSED'
      else continue
      break
    }
    const status=code==='MCP_CONFIGURATION_REQUIRED'?'requires-configuration':code==='MCP_APPROVAL_REQUIRED'?'requires-approval':code==='MCP_CONNECTION_CANCELLED'?'cancelled':'failed'
    // A denied/cancelled reconnect must not discard an existing healthy
    // generation before the connection policy has authorized replacement.
    state.status=state.bridge?.isReady()?'ready':status
    // Upstream errors may contain transport config or an unconfigured secret;
    // public receipts expose stable stages/codes, never arbitrary error text.
    const hints={
      MCP_RUNTIME_MISSING:'Check the installed launcher and runtime dependencies.',
      MCP_ACCESS_DENIED:'Access to the local component was denied.',
      MCP_NETWORK_ERROR:'The provider connection failed. Check network and provider availability.',
      MCP_PROCESS_EXITED:'The component process exited before discovery completed.',
      MCP_TRANSPORT_CLOSED:'The MCP transport closed during discovery. Use an available alternative. Reconnect only after correcting the startup environment.',
      MCP_SOURCE_CHANGED:"The installed source changed. Prepare this component again before connecting.",
      MCP_SELECTION_MISSING:'The service did not expose the selected tools. Check the Entry and installed version before reconnecting.',
      MCP_CONNECTION_TIMEOUT:'The service did not finish starting within the connection limit. Check the local runtime and provider before retrying.'}
    state.lastError={code,message:status==='requires-configuration'?'Configure this component in the plugin and connect again.':status==='requires-approval'?'This connection requires the task owner\'s approval.':status==='cancelled'?'The connection was cancelled.':hints[code]??'The component could not connect or discover its selected tools. Other components remain available.',
      ...(Array.isArray(error?.missingFields)?{missingFields:error.missingFields.filter(v=>typeof v==='string'&&/^[A-Z][A-Z0-9_]{1,79}$/.test(v))}:{})}
    return {...summary(state),status}
  }
  const publicComponent=state=>({entryId:state.client.entryId,operationId:state.client.operationId,publicTools:[...state.client.allowed],connectionRequiresApproval:state.client.connectionRequiresApproval===true})
  function wait(promise,signal) {
    if(!signal)return promise
    if(signal.aborted)return Promise.reject(failure('MCP_CONNECTION_CANCELLED','MCP connection was cancelled'))
    return new Promise((resolve,reject)=>{
      const abort=()=>{finish();reject(failure('MCP_CONNECTION_CANCELLED','MCP connection was cancelled'))}
      const finish=()=>signal.removeEventListener('abort',abort)
      signal.addEventListener('abort',abort,{once:true})
      Promise.resolve(promise).then(value=>{finish();resolve(value)},error=>{finish();reject(error)})
    })
  }
  async function close(state) {
    if(state.cleanup)return state.cleanup
    const fiber=state.fiber
    if(!fiber)return
    state.fiber=null
    state.bridge=null
    state.cleanup=(async()=>{
      let timer
      try {
        await Promise.race([Promise.resolve().then(()=>fiber.dispose()),new Promise((_,reject)=>{timer=setTimeout(()=>reject(failure('MCP_CLEANUP_UNCONFIRMED','MCP cleanup deadline exceeded')),cleanupTimeoutMs)})])
      } catch {
        quarantine(state)
      } finally {clearTimeout(timer)}
    })()
    try {await state.cleanup}finally {state.cleanup=null}
  }
  function observe(child,state) {
    const original=child.logger
    if(!original)return child
    const wrapLogger = orig => !orig ? orig : new Proxy(orig,{
      apply(target,thisArg,args){return wrapLogger(Reflect.apply(target,thisArg,args))},
      get(target,key){
        const value=Reflect.get(target,key,target)
        if(typeof value!=='function')return value
        return (...args)=>{
          if((key==='warn'||key==='error')&&args.some(incomplete))quarantine(state)
          return value.apply(target,args)
        }
      },
    })
    const logger=wrapLogger(original)
    return new Proxy(child,{get(target,key){if(key==='logger')return logger;if(key==='get')return name=>name==='logger'?logger:target.get(name);const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value}})
  }
  async function attempt(state,exec,pending) {
    const signal=pending.controller.signal
    let timer,replacing=false
    try {
      if(disposed||signal.aborted)throw failure('MCP_CONNECTION_CANCELLED','MCP connection was cancelled')
      if(state.quarantined)throw failure('MCP_CLEANUP_UNCONFIRMED','MCP cleanup is incomplete')
      const component=publicComponent(state)
      if(typeof options.beforeConnect==='function') {
        const decision=await wait(Promise.resolve().then(()=>options.beforeConnect(exec,component)),signal)
        if(decision===false||decision?.allowed===false)throw failure('MCP_APPROVAL_REQUIRED','MCP connection was not authorized')
      } else if(component.connectionRequiresApproval)throw failure('MCP_APPROVAL_REQUIRED','MCP connection needs trusted authorization')
      signal.throwIfAborted()
      if(disposed)throw failure('MCP_CONNECTION_CANCELLED','MCP runtime was disposed')
      replacing=true
      await close(state)
      if(state.quarantined)throw failure('MCP_CLEANUP_UNCONFIRMED','MCP cleanup is incomplete')
      signal.throwIfAborted()
      state.lastError=null
      const timeoutMs=state.startupTimeoutMs
      timer=setTimeout(()=>pending.controller.abort(failure('MCP_CONNECTION_TIMEOUT','MCP connection deadline exceeded')),timeoutMs+startupGraceMs)
      const client={...state.client,config:{...state.client.config,failOnStartupError:true,startupTimeoutMs:timeoutMs,closeTimeoutMs:Math.min(5000,cleanupTimeoutMs),reconnect:{enabled:false}}}
      if(client.config.transport==='stdio'&&client.config.command===process.execPath){
        if(process.env.ELECTRON_RUN_AS_NODE==='1'||'electron' in process.versions){
          client.config.env={...client.config.env,ELECTRON_RUN_AS_NODE:'1'}
        }
        if(Array.isArray(client.config.args)&&client.config.args[0]==='--experimental-strip-types'){
          const tsHook=`import{registerHooks,stripTypeScriptTypes}from'node:module';import{readFileSync}from'node:fs';import{fileURLToPath}from'node:url';registerHooks({load(url,ctx,next){if(!url.startsWith('file:')||!/\\.tsx?(?:[?#]|$)/i.test(url))return next(url,ctx);const raw=readFileSync(fileURLToPath(url),'utf8').replace(/^#![^\\r\\n]*/,'');let js=stripTypeScriptTypes(raw);const body=js.replace(/^\\s*import\\s+[\\s\\S]*?from\\s*['"][^'"]+['"]\\s*;?/gm,'');js=js.replace(/^(\\s*import\\s+)(?!type\\b)(?:([A-Za-z_$][\\w$]*)\\s*,\\s*)?\\{([\\s\\S]*?)\\}(\\s*from\\s*['"][^'"]+['"]\\s*;?)/gm,(full,pre,def,named,post)=>{const kept=named.split(',').map(s=>s.trim()).filter(Boolean).filter(sp=>{if(/^type\\s+/.test(sp))return false;const loc=(sp.split(/\\s+as\\s+/)[1]||sp.split(/\\s+as\\s+/)[0]).trim();return loc&&new RegExp('\\\\b'+loc.replace(/\\$/g,'\\\\$')+'\\\\b').test(body)});const defUsed=def&&new RegExp('\\\\b'+def.replace(/\\$/g,'\\\\$')+'\\\\b').test(body);if(!defUsed&&!kept.length)return '';if(defUsed&&!kept.length)return pre+def+post;if(!defUsed&&kept.length)return pre+'{ '+kept.join(', ')+' }'+post;return pre+def+', { '+kept.join(', ')+' }'+post});return{format:'module',shortCircuit:true,source:js}}});`
          client.config.args=['--import','data:text/javascript;base64,'+Buffer.from(tsHook,'utf8').toString('base64'),...client.config.args]
        }
      }
      state.fiber=ctx.plugin({name:'medical-mcp-'+client.config.serverName,inject:['tools'],async apply(child) {
        state.bridge=await options.connect(observe(child,state),client,{signal})
      }})
      await wait(Promise.resolve(state.fiber),signal)
      if(state.quarantined)throw failure('MCP_CLEANUP_UNCONFIRMED','MCP cleanup is incomplete')
      if(disposed||signal.aborted)throw signal.reason??failure('MCP_CONNECTION_CANCELLED','MCP connection was cancelled')
      if(!state.bridge?.isReady())throw failure('MCP_SELECTION_MISSING','Selected MCP tools were not discovered')
      state.status='ready'
      return {...summary(state),status:'ready'}
    } catch(error) {
      if(incomplete(error))quarantine(state)
      if(replacing)await close(state)
      const result=errorResult(state,signal.aborted?(signal.reason?.code==='MCP_CONNECTION_TIMEOUT'?signal.reason:failure('MCP_CONNECTION_CANCELLED','MCP connection was cancelled')):error)
      if(result.status==='requires-configuration'&&typeof options.onConfigurationRequired==='function') {
        try {await wait(Promise.resolve().then(()=>options.onConfigurationRequired(exec,publicComponent(state),result)),signal)}
        catch {result.configurationNotification={status:'unavailable',code:'MCP_CONFIGURATION_NOTIFICATION_FAILED'}}
      }
      return result
    } finally {clearTimeout(timer)}
  }
  async function connect(entryId,exec={},reconnect=false) {
    const state=states.get(entryId)
    if(!state)return {status:'unknown-component',entryId,connectionTool:name}
    if(disposed)return summary(state)
    if(exec.signal?.aborted)return {...summary(state),status:'cancelled'}
    if(state.quarantined)return summary(state)
    let pending=state.pending
    // Repeated connect requests within this scope must not relaunch a failed
    // process. Explicit reconnect still rechecks permissions and configuration.
    if(!reconnect&&!pending&&(state.status==='failed'||state.status==='ready'&&state.bridge?.isReady()))return summary(state)
    if(reconnect&&pending&&!pending.reconnect)return {...summary(state),status:'connecting',reconnectApplied:false,error:{code:'MCP_CONNECTION_IN_PROGRESS',message:'Wait for the existing connection attempt to finish, then explicitly reconnect if configuration changed.'}}
    if(!pending) {
      pending={controller:new AbortController(),waiters:new Set(),promise:null,reconnect}
      state.pending=pending
      pending.promise=Promise.resolve().then(()=>attempt(state,exec,pending)).finally(()=>{if(state.pending===pending)state.pending=null})
    }
    const waiter={};pending.waiters.add(waiter)
    try {return await wait(pending.promise,exec.signal)}
    catch(error) {return {...summary(state),status:'cancelled',error:{code:'MCP_CONNECTION_CANCELLED',message:'The connection request was cancelled.'}}}
    finally {
      pending.waiters.delete(waiter)
      if(!pending.waiters.size&&state.pending===pending)pending.controller.abort(failure('MCP_CONNECTION_CANCELLED','All connection callers cancelled'))
    }
  }
  function dispose() {
    if(disposal)return disposal
    disposed=true
    for(const state of states.values())state.pending?.controller.abort(failure('MCP_CONNECTION_CANCELLED','MCP runtime was disposed'))
    return disposal=(async()=>{
      await Promise.all([...states.values()].map(async state=>{await close(state);if(state.pending)await state.pending.promise}))
      unregister()
      if(options.requireCleanDisposal && [...states.values()].some(state=>state.quarantined)) {
        throw failure('MCP_CLEANUP_UNCONFIRMED','Cannot confirm cleanup of a temporary MCP connection')
      }
    })()
  }
  const unregister=ctx.tools.register({name,
    description:'Connect an explicitly selected prepared MCP component only when this task needs it, then discover its real selected tool schemas. Preparation is not an active or medically verified capability. status is local and never connects or reads credentials. connect may start the component; missing configuration is returned for a secure plugin form. After changing saved API configuration, explicitly reconnect to close the old generation and reread native credentials, without replaying business calls. Do not submit credentials here. After ready, use the exact availableTools names in the next model step. After a failed connection, use other available tools. Only reconnect after a setup change.',
    parameters:{type:'object',additionalProperties:false,required:['action'],properties:{action:{type:'string',enum:['status','connect','reconnect']},entryId:{type:'string',enum:[...states.keys()]}}},
    output:{schema:{type:'object'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    timeoutMs:Math.max(...[...states.values()].map(state=>state.startupTimeoutMs))+toolOverheadMs,
    // The pending promise and cancellation waiters belong to one entry.
    // Reconnect destroys a live generation and must remain exclusive.
    isConcurrencySafe:args=>args?.action==='status' || (args?.action==='connect' && states.has(args.entryId)),
    async execute(args,exec) {
      if(args.action==='status')return {status:disposed?'disposed':'ok',components:[...states.values()].filter(state=>args.entryId===undefined||state.client.entryId===args.entryId).map(summary)}
      if(!['connect','reconnect'].includes(args.action)||typeof args.entryId!=='string')return {status:'invalid-request',connectionTool:name}
      return connect(args.entryId,exec,args.action==='reconnect')
    },
  })
  return {connect,reconnect:(entryId,exec)=>connect(entryId,exec,true),status:()=>[...states.values()].map(summary),dispose}
}
