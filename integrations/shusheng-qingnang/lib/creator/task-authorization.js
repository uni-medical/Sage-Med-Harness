import {randomUUID,createHash} from 'node:crypto'

// This ledger covers the selected external tool dispatches, not arbitrary HTTP
// inside JS/Shell, provider/model billing, or an external monetary account cap.
// Only the same-origin human HTTP route may call decide(). Model tools may ask
// for a card, but may never approve it or supply authoritative service bindings.
const DEFAULT_CALLS=20,DEFAULT_DURATION=600000
const clone=value=>JSON.parse(JSON.stringify(value))
const fail=(code,message)=>Object.assign(new Error(message),{code})
const assert=(ok,message)=>{if(!ok)throw fail('INVALID_TASK_AUTHORIZATION',message)}
const object=value=>value&&typeof value==='object'&&!Array.isArray(value)
const keys=(value,allowed)=>assert(object(value)&&Object.keys(value).every(key=>allowed.includes(key)),'Unexpected authorization field')
const text=(value,label,max=200)=>{assert(typeof value==='string'&&value.trim()===value&&value.length>0&&value.length<=max&&!/[\x00-\x1f]/.test(value),`Invalid ${label}`);return value}
const integer=(value,min,max,label)=>{assert(Number.isSafeInteger(value)&&value>=min&&value<=max,`Invalid ${label}`);return value}
const stamp=now=>new Date(now).toISOString()
const time=value=>{assert(Number.isSafeInteger(value)&&value>=0&&value<=8640000000000000,'Invalid authorization clock');return value}
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function normalizeAuthorizationServices(input){
 assert(Array.isArray(input)&&input.length<=50,'Invalid authorization services')
 const ids=new Set(),tools=new Set()
 return input.map(service=>{
  keys(service,['id','label','toolNames','billing'])
  const id=text(service.id,'service id',300),label=text(service.label,'service label',200)
  assert(!ids.has(id),'Duplicate authorization service');ids.add(id)
  assert(['free','paid','unknown'].includes(service.billing),'Invalid service billing declaration')
  assert(Array.isArray(service.toolNames)&&service.toolNames.length>0&&service.toolNames.length<=200,'Invalid service tool names')
  const toolNames=service.toolNames.map(name=>{
   text(name,'tool name',300)
   assert(!tools.has(name),'Ambiguous or duplicate service tool binding');tools.add(name);return name
  }).sort()
  return{id,label,toolNames,billing:service.billing}
 }).sort((a,b)=>a.id.localeCompare(b.id))
}

const charged=services=>services.filter(service=>service.billing!=='free')
const signature=services=>hash(services.map(({id,toolNames,billing})=>({id,toolNames,billing})))
const sameScope=(row,scope)=>row.ownerSessionId===scope.ownerSessionId&&row.experimentId===scope.experimentId&&row.scopeId===scope.scopeId
const covered=(allowed,wanted)=>wanted.every(service=>allowed.some(granted=>granted.id===service.id&&granted.billing===service.billing&&service.toolNames.every(name=>granted.toolNames.includes(name))))
function validateState(input){
 if(input===undefined)return{schemaVersion:1,requests:{},grants:{}}
 assert(object(input)&&input.schemaVersion===1&&object(input.requests)&&object(input.grants),'Task authorization ledger cannot be read; refusing to reset it')
 for(const[id,request]of Object.entries(input.requests)){
  assert(object(request)&&request.id===id&&['pending','approved','rejected'].includes(request.status),'Invalid authorization request record')
  text(request.ownerSessionId,'owner');text(request.experimentId,'experiment');text(request.scopeId,'scope',512)
  text(request.versionId,'version');integer(request.maxCalls,1,10000,'maximum calls');integer(request.durationMs,1000,86400000,'duration')
  const services=normalizeAuthorizationServices(request.services)
  assert(signature(services)===request.signature,'Authorization service bindings changed')
  if(request.status==='approved'){
   const boundary=request.approvedBoundary
   keys(boundary,['maxCalls','durationMs','approvedAt','expiresAt'])
   integer(boundary.maxCalls,1,10000,'approved maximum calls');integer(boundary.durationMs,1000,86400000,'approved duration');time(boundary.approvedAt);time(boundary.expiresAt)
   assert(boundary.expiresAt===boundary.approvedAt+boundary.durationMs&&request.decidedAt===stamp(boundary.approvedAt),'Invalid approved authorization boundary')
  }
 }
 for(const[id,grant]of Object.entries(input.grants)){
  assert(object(grant)&&grant.id===id&&object(grant.calls)&&grant.source==='human-http','Invalid authorization grant record')
  text(grant.ownerSessionId,'owner');text(grant.experimentId,'experiment');text(grant.scopeId,'scope',512)
  normalizeAuthorizationServices(grant.services);integer(grant.maxCalls,1,10000,'maximum calls');time(grant.expiresAt)
  integer(grant.usedCalls,0,grant.maxCalls,'reserved call count')
  assert(Object.keys(grant.calls).length===grant.usedCalls,'Authorization usage ledger is incomplete')
  const request=input.requests[grant.requestId]
  assert(request?.status==='approved'&&request.grantId===id&&sameScope(request,grant)&&covered(request.services,grant.services)&&covered(grant.services,request.services),'Authorization grant has no matching human decision')
  assert(grant.maxCalls===request.approvedBoundary.maxCalls&&grant.expiresAt===request.approvedBoundary.expiresAt&&grant.createdAt===request.decidedAt,'Authorization grant differs from the human-approved boundary')
 }
 return clone(input)
}
function card(request){return{
 requestId:request.id,ownerSessionId:request.ownerSessionId,experimentId:request.experimentId,versionId:request.versionId,
 status:request.status,services:clone(request.services),maxCalls:request.maxCalls,durationMs:request.durationMs,
 unknownCost:request.services.some(service=>service.billing==='unknown'),monetaryLimitEnforced:false,
 scope:'selected-external-tool-dispatches',createdAt:request.createdAt,
 ...(request.grantId?{grantId:request.grantId}:{})
}}

/** read()/write(next) must use an owned atomic JSON store. write is synchronous:
 * a durable reservation must finish before any external tool body can run. */
export function createTaskAuthorization({read,write,now=Date.now,newId=()=>randomUUID()}={}){
 assert(typeof read==='function'&&typeof write==='function','Authorization persistence is required')
 const load=()=>validateState(read())
 const commit=state=>{const result=write(clone(state));assert(!result||typeof result.then!=='function','Authorization persistence must be synchronous')}
 const clock=()=>time(now())
 const scopeArgs=args=>{
  text(args.ownerSessionId,'owner');text(args.experimentId,'experiment');text(args.scopeId,'scope',512)
 }
 function request(args, canReusePending){
  keys(args,['ownerSessionId','experimentId','versionId','scopeId','services','maxCalls','durationMs'])
  scopeArgs(args);text(args.versionId,'version')
  const services=charged(normalizeAuthorizationServices(args.services))
  if(!services.length)return{status:'not-required',grantId:null,monetaryLimitEnforced:false}
  const maxCalls=integer(args.maxCalls??DEFAULT_CALLS,1,10000,'maximum calls'),durationMs=integer(args.durationMs??DEFAULT_DURATION,1000,86400000,'duration')
  const state=load(),at=clock()
  const grant=Object.values(state.grants).find(row=>sameScope(row,args)&&row.expiresAt>at&&Object.keys(row.calls).length<row.maxCalls&&covered(row.services,services))
  if(grant)return{status:'authorized',grantId:grant.id,remainingCalls:grant.maxCalls-Object.keys(grant.calls).length,expiresAt:stamp(grant.expiresAt),monetaryLimitEnforced:false}
  const prior=Object.values(state.requests).find(row=>sameScope(row,args)&&row.status==='pending'&&row.signature===signature(services)&&(!canReusePending||canReusePending(row.id)))
  if(prior)return{status:'authorization-required',requestId:prior.id,card:card(prior)}
  const id='authorization-'+text(newId(),'request nonce',120)
  assert(!Object.hasOwn(state.requests,id),'Duplicate authorization request nonce')
  const row={id,status:'pending',ownerSessionId:args.ownerSessionId,experimentId:args.experimentId,versionId:args.versionId,scopeId:args.scopeId,services,signature:signature(services),maxCalls,durationMs,createdAt:stamp(at)}
  state.requests[id]=row;commit(state)
  return{status:'authorization-required',requestId:id,card:card(row)}
 }
 function decide(args){
  keys(args,['sessionId','requestId','decision','maxCalls','durationMs'])
  text(args.sessionId,'human session');text(args.requestId,'request id')
  assert(['approve','reject'].includes(args.decision),'Invalid authorization decision')
  const state=load(),row=state.requests[args.requestId]
  if(!row||row.ownerSessionId!==args.sessionId)throw fail('AUTHORIZATION_NOT_FOUND','Authorization request does not belong to this conversation')
  if(row.status!=='pending'){
   if(row.status==='approved'&&args.decision==='approve')return{status:'approved',requestId:row.id,grantId:row.grantId,reused:true}
   if(row.status==='rejected'&&args.decision==='reject')return{status:'rejected',requestId:row.id,reused:true}
   throw fail('AUTHORIZATION_ALREADY_DECIDED','This authorization request already has a final decision')
  }
  const at=clock()
  if(args.decision==='reject'){
   row.status='rejected';row.decidedAt=stamp(at);commit(state)
   return{status:'rejected',requestId:row.id}
  }
  const maxCalls=integer(args.maxCalls??row.maxCalls,1,10000,'maximum calls'),durationMs=integer(args.durationMs??row.durationMs,1000,86400000,'duration')
  const id='grant-'+text(newId(),'grant nonce',120)
  assert(!Object.hasOwn(state.grants,id),'Duplicate authorization grant nonce')
  const expiresAt=time(at+durationMs)
  state.grants[id]={id,requestId:row.id,ownerSessionId:row.ownerSessionId,experimentId:row.experimentId,scopeId:row.scopeId,services:clone(row.services),maxCalls,expiresAt,usedCalls:0,calls:{},createdAt:stamp(at),source:'human-http'}
  row.status='approved';row.grantId=id;row.decidedAt=stamp(at);row.approvedBoundary={maxCalls,durationMs,approvedAt:at,expiresAt};commit(state)
  return{status:'approved',requestId:row.id,grantId:id,maxCalls,expiresAt:stamp(expiresAt),unknownCost:row.services.some(service=>service.billing==='unknown'),monetaryLimitEnforced:false}
 }
 function consume(args){
  keys(args,['grantId','ownerSessionId','experimentId','scopeId','toolName','callId','now'])
  scopeArgs(args);text(args.grantId,'grant id');text(args.toolName,'tool name',300);text(args.callId,'call id',200)
  const state=load(),grant=state.grants[args.grantId],at=args.now===undefined?clock():time(args.now)
  if(!grant||!sameScope(grant,args))throw fail('TASK_AUTHORIZATION_REQUIRED','Confirm external service use for this task before continuing')
  if(Object.hasOwn(grant.calls,args.callId))throw fail('AUTHORIZATION_CALL_ALREADY_RESERVED','This external call already has a durable reservation; inspect its outcome before any new execution')
  if(grant.expiresAt<=at)throw fail('TASK_AUTHORIZATION_EXPIRED','The approved task duration has ended; confirm a new boundary before continuing')
  const service=grant.services.find(item=>item.toolNames.includes(args.toolName))
  if(!service)throw fail('TASK_SERVICE_NOT_AUTHORIZED','This tool is outside the approved task services')
  const used=Object.keys(grant.calls).length
  if(used>=grant.maxCalls)throw fail('TASK_AUTHORIZATION_EXHAUSTED','The approved external call limit has been reached')
  // Call IDs are external identifiers, so use a data property even for names
  // such as __proto__; never invoke Object.prototype's legacy setter.
  Object.defineProperty(grant.calls,args.callId,{value:{toolName:args.toolName,serviceId:service.id,status:'outcome-unknown',reservedAt:stamp(at)},enumerable:true,writable:true,configurable:true})
  grant.usedCalls=used+1
  commit(state)
  return{grantId:grant.id,callId:args.callId,serviceId:service.id,remainingCalls:grant.maxCalls-used-1,expiresAt:stamp(grant.expiresAt),outcome:'unknown',monetaryLimitEnforced:false}
 }
 function settle({grantId,toolCalls,now}={}){
  if(typeof grantId!=='string'||!Array.isArray(toolCalls)||!toolCalls.length)return
  const state=load(),grant=state.grants[grantId]
  if(!grant||!grant.calls)return
  const at=now===undefined?clock():time(now)
  let changed=false
  for(const call of toolCalls){
   if(!call||typeof call.callId!=='string'||!Object.hasOwn(grant.calls,call.callId))continue
   const nextStatus=call.status==='completed'?'completed':call.dispatchDisposition==='not-dispatched'?'not-dispatched':call.status==='failed'?'failed':null
   if(nextStatus&&grant.calls[call.callId].status==='outcome-unknown'){
    grant.calls[call.callId]={...grant.calls[call.callId],status:nextStatus,settledAt:stamp(at)}
    changed=true
   }
  }
  if(changed)commit(state)
 }
 function pending(ownerSessionId){
  if(ownerSessionId!==undefined)text(ownerSessionId,'owner')
  return Object.values(load().requests).filter(row=>row.status==='pending'&&(!ownerSessionId||row.ownerSessionId===ownerSessionId)).map(card)
 }
 return{request,decide,consume,settle,pending}
}

/** Synchronous native tools.guard adapter. Unknown selected external tools must
 * already be included in services by the trusted composition layer. */
export function createTaskAuthorizationGuard({authorization,grantId,ownerSessionId,experimentId,scopeId,services,onConsumed}={}){
 assert(typeof authorization?.consume==='function','Authorization service required')
 const tools=new Set(charged(normalizeAuthorizationServices(services)).flatMap(service=>service.toolNames))
 return exec=>{
  if(!tools.has(exec.name))return undefined
  try{
   const receipt=authorization.consume({grantId,ownerSessionId,experimentId,scopeId,toolName:exec.name,callId:exec.callId})
   if(onConsumed)onConsumed(receipt)
   return undefined
  // alpha.2 checkGuards returns the reason directly (rc.5 adds structured
  // denials). Use the supported string contract and never echo source errors.
  }catch(error){return`[${error.code??'TASK_AUTHORIZATION_PERSISTENCE_FAILED'}] ${error.code?'External tool call requires confirmed task authorization.':'External tool dispatch stopped because its authorization could not be persisted.'}`}
 }
}
