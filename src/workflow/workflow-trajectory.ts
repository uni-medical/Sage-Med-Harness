import { randomUUID } from 'node:crypto'
import { interfaceDigest } from '../relations/interface-contracts.js'

export type CaptureKind = 'instrumented'|'reported'|'replay'|'synthetic'
export type TrajectoryEndpoint = { entryId:string; repository:string; revision:string; interfaceDigest?:string }
export type FieldShape = {path:string; type:'string'|'number'|'boolean'|'object'|'array'|'null'|'missing'}
export type FlowMapping = {
  outputPath:string; inputPath:string; decode:'none'|'json-string'|'mcp-text-json'; coercion:'none'|'number-to-string'
  conditions:Array<'producer-success'|'valid-plan-branch'|'explicit-selection'|'lossless-integer'>
}
export interface TrajectoryCall {
  id:string; sequence:number; entry:TrajectoryEndpoint; outcome:'succeeded'|'failed'|'blocked'
  failureKind?:'environment'|'execution'|'input'|'unknown'
  skill?:TrajectoryEndpoint
  inputs:FieldShape[]; outputs:FieldShape[]
}
export interface TrajectoryFlow { id:string; fromCallId:string; toCallId:string; mapping:FlowMapping; valueMatch:boolean|null }
export interface WorkflowTrajectory {
  schemaVersion:1; kind:'dsh-med-workflow-trajectory'; runId:string; attemptId:string
  taskDigest:string; planDigest:string; profileDigest:string|null; capture:CaptureKind
  calls:TrajectoryCall[]; flows:TrajectoryFlow[]
  assertions:Array<{id:string; scope:'mapping'|'task'; flowIds:string[]; status:'passed'|'failed'; evidenceDigest:string}>
}
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x)
const digest=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)
const id=(x:unknown):x is string=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(x)
export const trajectoryPointer=(x:unknown):x is string=>typeof x==='string'&&x.length<=300&&/^(?:\/(?:[^~/]|~[01])+)+$/.test(x)&&!x.split('/').some(s=>['__proto__','constructor','prototype','*'].includes(s))
function only(x:object,names:string[]){if(Object.keys(x).some(k=>!names.includes(k)))throw Error('unexpected trajectory field; payloads and free-form logs are not accepted')}
function endpoint(x:unknown):asserts x is TrajectoryEndpoint {
  if(!object(x)||typeof x.entryId!=='string'||!/^(mcp|cli|skill|dsh-plugin):[^\s]{1,300}$/.test(x.entryId)||typeof x.repository!=='string'||!/^https:\/\/github.com\/[\w.-]+\/[\w.-]+\/?$/.test(x.repository)||typeof x.revision!=='string'||!/^[a-f0-9]{40}$/.test(x.revision)||(x.interfaceDigest!==undefined&&!digest(x.interfaceDigest)))throw Error('trajectory endpoint needs an exact Entry and pinned revision')
  only(x,['entryId','repository','revision','interfaceDigest'])
}
function mapping(x:unknown):asserts x is FlowMapping {
  if(!object(x)||!trajectoryPointer(x.outputPath)||!trajectoryPointer(x.inputPath)||!['none','json-string','mcp-text-json'].includes(String(x.decode))||!['none','number-to-string'].includes(String(x.coercion))||!Array.isArray(x.conditions)||x.conditions.length>4||new Set(x.conditions).size!==x.conditions.length||!x.conditions.every(c=>['producer-success','valid-plan-branch','explicit-selection','lossless-integer'].includes(String(c))))throw Error('invalid trajectory mapping')
  only(x,['outputPath','inputPath','decode','coercion','conditions'])
}
function shapes(x:unknown){
  if(!Array.isArray(x)||x.length>128)throw Error('invalid trajectory field shapes')
  const paths=new Set<string>()
  for(const f of x){if(!object(f)||!trajectoryPointer(f.path)||paths.has(f.path)||!['string','number','boolean','object','array','null','missing'].includes(String(f.type)))throw Error('invalid/duplicate trajectory shape');only(f,['path','type']);paths.add(f.path)}
}
/** Structural integrity only. A capture label supplied by an importer is not an attestation. */
export function parseWorkflowTrajectory(raw:unknown):WorkflowTrajectory {
  if(!object(raw)||raw.schemaVersion!==1||raw.kind!=='dsh-med-workflow-trajectory'||!id(raw.runId)||!id(raw.attemptId)||!digest(raw.taskDigest)||!digest(raw.planDigest)||(raw.profileDigest!==null&&!digest(raw.profileDigest))||!['instrumented','reported','replay','synthetic'].includes(String(raw.capture))||!Array.isArray(raw.calls)||raw.calls.length>2000||!Array.isArray(raw.flows)||raw.flows.length>4000||!Array.isArray(raw.assertions)||raw.assertions.length>4000)throw Error('invalid workflow trajectory')
  only(raw,['schemaVersion','kind','runId','attemptId','taskDigest','planDigest','profileDigest','capture','calls','flows','assertions'])
  const calls=new Map<string,TrajectoryCall>()
  for(const c of raw.calls){
    if(!object(c)||!id(c.id)||calls.has(c.id)||c.sequence!==calls.size||!['succeeded','failed','blocked'].includes(String(c.outcome))||(c.failureKind!==undefined&&!['environment','execution','input','unknown'].includes(String(c.failureKind))))throw Error('invalid trajectory call/order')
    only(c,['id','sequence','entry','outcome','failureKind','skill','inputs','outputs']);endpoint(c.entry);if(c.skill!==undefined){endpoint(c.skill);if(!c.skill.entryId.startsWith('skill:'))throw Error('skill context must name a Skill Entry')}
    shapes(c.inputs);shapes(c.outputs);calls.set(c.id,c as unknown as TrajectoryCall)
  }
  const flows=new Set<string>()
  for(const f of raw.flows){
    if(!object(f)||!id(f.id)||flows.has(f.id)||typeof f.fromCallId!=='string'||typeof f.toCallId!=='string'||!(f.valueMatch===null||typeof f.valueMatch==='boolean'))throw Error('invalid trajectory flow')
    only(f,['id','fromCallId','toCallId','mapping','valueMatch']);mapping(f.mapping)
    const from=calls.get(f.fromCallId),to=calls.get(f.toCallId)
    const inputPath=f.mapping.inputPath
    if(!from||!to||from.sequence>=to.sequence||!to.inputs.some(p=>p.path===inputPath))throw Error('flow needs preceding producer and declared consumer input')
    flows.add(f.id)
  }
  const assertions=new Set<string>()
  for(const a of raw.assertions){
    if(!object(a)||!id(a.id)||assertions.has(a.id)||!['mapping','task'].includes(String(a.scope))||!['passed','failed'].includes(String(a.status))||!digest(a.evidenceDigest)||!Array.isArray(a.flowIds)||a.flowIds.length>4000||new Set(a.flowIds).size!==a.flowIds.length||!a.flowIds.every(f=>typeof f==='string'&&flows.has(f))||(a.scope==='mapping'&&!a.flowIds.length))throw Error('invalid trajectory assertion')
    only(a,['id','scope','flowIds','status','evidenceDigest']);assertions.add(a.id)
  }
  return structuredClone(raw) as unknown as WorkflowTrajectory
}
function valueAt(value:unknown,path:string):unknown {
  if(!trajectoryPointer(path))throw Error('invalid payload pointer')
  let current=value
  for(const key of path.slice(1).split('/').map(k=>k.replaceAll('~1','/').replaceAll('~0','~'))){
    if(!current||typeof current!=='object'||!Object.hasOwn(current,key))return undefined
    current=(current as Record<string,unknown>)[key]
  }
  return current
}
function fieldShapes(value:unknown,paths:string[]):FieldShape[]{
  return paths.map(path=>{const v=valueAt(value,path);return {path,type:v===undefined?'missing':v===null?'null':Array.isArray(v)?'array':typeof v==='string'?'string':typeof v==='number'?'number':typeof v==='boolean'?'boolean':'object'}})
}
function transferred(value:unknown,m:FlowMapping):unknown {
  if(m.decode==='mcp-text-json')value=valueAt(value,'/content/0/text')
  if(m.decode!=='none'){
    if(typeof value!=='string'||value.length>1_000_000)throw Error('missing/bounded JSON payload')
    value=JSON.parse(value)
  }
  value=valueAt(value,m.outputPath)
  if(m.coercion==='number-to-string'){
    if(typeof value!=='number'||!Number.isSafeInteger(value))throw Error('numeric ID is not a safe integer')
    value=String(value)
  }
  return value
}
export interface RecordedCallSpec {
  id:string; entry:TrajectoryEndpoint; skill?:TrajectoryEndpoint; input:unknown; inputPaths:string[]; outputPaths:string[]
  links?:Array<{fromCallId:string; mapping:FlowMapping}>
}
/** Instrument an executor's actual invocation boundary. Raw values remain in memory only. */
export function createTrajectoryRecorder(context:{taskDigest:string;planDigest:string;profileDigest?:string;runId?:string;attemptId?:string;capture?:CaptureKind}){
  const trace:WorkflowTrajectory={schemaVersion:1,kind:'dsh-med-workflow-trajectory',runId:context.runId??randomUUID(),attemptId:context.attemptId??randomUUID(),taskDigest:context.taskDigest,planDigest:context.planDigest,profileDigest:context.profileDigest??null,capture:context.capture??'instrumented',calls:[],flows:[],assertions:[]}
  parseWorkflowTrajectory(trace)
  const values=new Map<string,unknown>(),pending=new Set<string>()
  const snapshot=()=>{if(pending.size)throw Error('cannot close a trajectory with in-flight calls');return parseWorkflowTrajectory(trace)}
  return {
    snapshot,
    assert(assertion:WorkflowTrajectory['assertions'][number]){const next={...trace,assertions:[...trace.assertions,assertion]};parseWorkflowTrajectory(next);trace.assertions=next.assertions},
    async call<T>(spec:RecordedCallSpec,invoke:()=>Promise<T>):Promise<T>{
      if(pending.size)throw Error('v1 recorder requires sequential calls; use separate traces for parallel branches')
      if(trace.calls.some(c=>c.id===spec.id))throw Error('duplicate recorded call')
      shapes(fieldShapes(undefined,spec.outputPaths))
      const call:TrajectoryCall={id:spec.id,sequence:trace.calls.length,entry:spec.entry,outcome:'blocked',inputs:fieldShapes(spec.input,spec.inputPaths),outputs:[],...(spec.skill?{skill:spec.skill}:{})}
      const links:TrajectoryFlow[]=(spec.links??[]).map((l,index)=>{
        let valueMatch:boolean|null=null
        if(values.has(l.fromCallId))try{const expected=transferred(values.get(l.fromCallId),l.mapping),actual=valueAt(spec.input,l.mapping.inputPath);valueMatch=expected!==undefined&&actual!==undefined&&interfaceDigest(expected)===interfaceDigest(actual)}catch{valueMatch=false}
        return {id:`${spec.id}-flow-${index}`,fromCallId:l.fromCallId,toCallId:spec.id,mapping:l.mapping,valueMatch}
      })
      parseWorkflowTrajectory({...trace,calls:[...trace.calls,call],flows:[...trace.flows,...links]})
      trace.calls.push(call);trace.flows.push(...links);pending.add(spec.id)
      try{
        const result=await invoke();values.set(spec.id,structuredClone(result));call.outputs=fieldShapes(result,spec.outputPaths);call.outcome='succeeded';return result
      }catch(error){call.outcome='failed';call.failureKind='execution';throw error}
      finally{pending.delete(spec.id)}
    },
  }
}
export type TrajectoryRecorder = ReturnType<typeof createTrajectoryRecorder>
export function planTrajectoryContext(plan:{task:unknown;mode:string;components:Array<{entryId:string;sourceRevision?:string}>}){
  return {schemaVersion:1 as const,taskDigest:interfaceDigest(plan.task),planDigest:interfaceDigest({task:plan.task,mode:plan.mode,components:plan.components.map(c=>({entryId:c.entryId,revision:c.sourceRevision??null})).sort((a,b)=>a.entryId.localeCompare(b.entryId))})}
}
