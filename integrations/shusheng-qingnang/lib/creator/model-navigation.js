import {CREATOR_ID,clone,ensure} from './contracts.js'
import {preparedComponents} from './composition-review.js'
import {componentLifecycle} from './compatibility.js'
import {ownedMemory} from './memory-projection.js'

const PAGE_SIZE=10
const ordered=(rows,date)=>[...rows].sort((a,b)=>{
 const first=String(a[date]??''),second=String(b[date]??'')
 if(first!==second)return first>second?-1:1
 const left=String(a.id??''),right=String(b.id??'');return left<right?-1:left>right?1:0
})
const status=value=>typeof value==='string'?(value.length<=80?value:'unknown'):null
const date=value=>typeof value==='string'&&value.length<=40?value:null
const count=value=>Number.isSafeInteger(value)&&value>=0?value:null
const label=value=>typeof value==='string'?value.slice(0,200):''
const application=value=>status(typeof value==='string'?value:value?.status)
const version=value=>value?{id:value.id,presetId:value.bundle?.presetId??null,application:application(value.application),
 activationStatus:status(value.activation?.status),preflightStatus:status(value.preflight?.status),evidenceRevision:count(value.preflight?.evidenceRevision)}:null

/** A derived navigation page for the model; the full human summary stays in
 * CreatorService.summary(). Never project raw history and then redact it. */
export function modelNavigation(state,{ownerSessionId,workspaceRoot,page=0,capabilities,authorization,componentStatus}){
 ensure(typeof ownerSessionId==='string'&&ownerSessionId.trim(),'A native creator owner is required for navigation')
 ensure(Number.isSafeInteger(page)&&page>=0,'inspect page must be a non-negative safe integer')
 const own=record=>record.ownerSessionId===ownerSessionId
 const experiments=ordered(Object.values(state.experiments).filter(own),'updatedAt')
 const runs=ordered(Object.values(state.taskRuns).filter(own),'startedAt')
 const agents=ordered(Object.values(state.agents),'publishedAt')
 const start=page*PAGE_SIZE,section=rows=>rows.slice(start,start+PAGE_SIZE)
 const counts={experiments:experiments.length,taskRuns:runs.length,agents:agents.length}
 const pages=Math.max(1,...Object.values(counts).map(count=>Math.ceil(count/PAGE_SIZE)))
 const request=page=>({action:'inspect',page})
 const jobs=componentStatus.componentJobs?.filter(own)??null
 return{
  creatorPresetId:CREATOR_ID,ownerSessionId,workspaceRoot,
  capabilities,
  pagination:{page,pageSize:PAGE_SIZE,counts,pages,hasMore:page+1<pages,next:page+1<pages?request(page+1):null,previous:page>0?request(Math.min(page-1,pages-1)):null,first:request(0),last:request(pages-1)},
  experiments:section(experiments).map(e=>{
   const versions=e.versions??[],current=versions.find(v=>v.id===e.currentVersionId),latest=versions.at(-1)
   return{id:e.id,name:label(e.name),mode:status(e.mode??'optimize'),status:status(e.status),updatedAt:date(e.updatedAt),
    attempts:Array.isArray(e.attempts)?e.attempts.length:null,maxRounds:count(e.contract?.maxRounds),versionCount:versions.length,
    currentVersionId:e.currentVersionId??null,latestVersionId:latest?.id??null,
    versions:[current,latest].filter((v,index,all)=>v&&all.findIndex(other=>other?.id===v.id)===index).map(version),
    operation:e.operation?{kind:status(e.operation.kind),status:status(e.operation.status),versionId:e.operation.versionId??null}:null,
    inspect:{action:'inspect',experimentId:e.id}}
  }),
  taskRuns:section(runs).map(r=>({id:r.id,experimentId:r.experimentId,versionId:r.versionId,status:status(r.status),
   startedAt:date(r.startedAt),completedAt:r.completedAt===undefined?undefined:date(r.completedAt),sourceRunId:r.sourceRunId??null,
   execution:r.diagnostics?.execution?{toolCalls:count(r.diagnostics.execution.toolCalls),completed:count(r.diagnostics.execution.completed),failed:count(r.diagnostics.execution.failed),reportedFailures:count(r.diagnostics.execution.reportedFailures)}:null,
   inspect:{action:'inspect',runId:r.id}})),
  agents:section(agents).map(agent=>{
   const spec=state.experiments[agent.id]?.versions?.find(v=>v.id===agent.version)?.bundle?.spec
   const tools=spec?.tools??[]
   return{id:agent.id,name:label(agent.name),presetId:agent.presetId,version:agent.version,application:application(agent.application),
    evidence:status(agent.evidence),scientificValidation:agent.scientificValidation===true,publishedAt:date(agent.publishedAt),
    description:String(spec?.instructions??'').split('\n').find(line=>line.trim())?.slice(0,140)??'',
    tools:tools.slice(0,8).map(tool=>typeof tool==='string'&&tool.length<=160?tool:'[name-too-long]'),toolCount:tools.length,toolsTruncated:tools.length>8}
  }),
  pendingSaves:experiments.map(e=>e.pendingSave).filter(row=>row?.status==='pending'&&own(row)).map(clone),
  pendingAuthorizations:authorization.pendingAuthorizations?.filter(own).map(clone)??null,
  authorizationError:authorization.authorizationError,
  pendingConfigurations:Object.values(state.componentConfigurationRequests??{}).filter(row=>row.status==='requires-configuration'&&own(row)).map(clone),
  preparedComponents:jobs===null?null:preparedComponents(jobs),componentLifecycle:jobs===null?null:componentLifecycle(jobs),
  ...(componentStatus.componentJobsError?{componentJobsError:componentStatus.componentJobsError}:{}),
  memoryCount:ownedMemory(state,state.memory,ownerSessionId).length,
 }
}
