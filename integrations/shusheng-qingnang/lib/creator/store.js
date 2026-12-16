import fs from 'node:fs'
import path from 'node:path'
import {clone,ensure} from './contracts.js'
import {guardPath,ensureDirectory} from './paths.js'
import {createLegacyAtomicState} from '../atomic-legacy-state.js'

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)
const initial=()=>({schemaVersion:1,experiments:{},agents:{},memory:[],taskRuns:{},conversations:{},hiddenConversations:{},pinnedConversations:{},conversationTitles:{},selectedWorkspace:null,recentWorkspaces:[],optimizationPreferences:{},standardSessions:{},creatorLatchedSessions:{}})
function valid(state){
 if(!object(state)||state.schemaVersion!==1||!object(state.experiments)||!object(state.agents)||!Array.isArray(state.memory))return false
 state.taskRuns??={};state.conversations??={};state.hiddenConversations??={};state.pinnedConversations??={};state.conversationTitles??={};state.optimizationPreferences??={};state.standardSessions??={};state.creatorLatchedSessions??={}
 if(state.taskRefinements!==undefined && (!object(state.taskRefinements) ||
   !Object.values(state.taskRefinements).every(row=>object(row)&&typeof row.sessionId==='string'&&
     Number.isSafeInteger(row.seq)&&object(row.contract)&&object(row.budget)&&Array.isArray(row.revisions)&&
     (row.bestRevision===null || Number.isSafeInteger(row.bestRevision)&&object(row.best)&&
       Array.isArray(row.best.files)&&Array.isArray(row.revisions[row.bestRevision]?.checks)))))return false
 if(state.selectedWorkspace===undefined)state.selectedWorkspace=null
 state.recentWorkspaces??=[]
 return object(state.taskRuns)&&object(state.conversations)&&object(state.hiddenConversations)&&object(state.pinnedConversations)&&object(state.conversationTitles)&&object(state.optimizationPreferences)&&Object.values(state.optimizationPreferences).every(object)&&object(state.standardSessions)&&Object.values(state.standardSessions).every(object)&&object(state.creatorLatchedSessions)&&(state.selectedWorkspace===null||typeof state.selectedWorkspace==='string')&&Array.isArray(state.recentWorkspaces)&&Object.values(state.experiments).every(object)&&Object.values(state.taskRuns).every(object)
}
const failure=(code,message,status=503)=>Object.assign(new Error(message),{code,status,storePersistenceFailure:true,reloadRequired:true})
function storageError(source){
 if(source?.storePersistenceFailure)return source
 const suffix=typeof source?.code==='string'&&source.code.startsWith('LEGACY_STATE_')?source.code.slice('LEGACY_STATE_'.length):'WRITE_FAILED'
 const messages={
  CONFLICT:'Creator state changed on disk. Inspect current receipts, then reload or restart the Host before changing it again; the operation was not replayed.',
  LOCKED:'Creator state has an active or unknown writer lock. Inspect that lock and current receipts before reloading; it was not removed or taken over.',
  LOCK_CHANGED:'Creator writer identity changed. Inspect the remaining lock and receipts before reloading; the operation was not replayed.',
  INVALID:'Invalid Creator state; nothing was saved. Inspect its producer before reloading.',
  UNAVAILABLE:'Creator state unavailable; refusing to reset it. Verify storage paths (no symlinks or junctions), then reload or restart the Host.',
  CLEANUP_REQUIRED:'Creator state was saved, but its writer lock requires inspection before another change.',
  CLEANUP_FAILED:'Creator save stopped; its temporary file requires inspection before reloading.',
  WRITE_FAILED:'Creator state persistence failed. Inspect current receipts, then reload or restart the Host before changing it again; no operation was replayed.',
 }
 const error=failure('CREATOR_STATE_'+suffix,messages[suffix]??messages.WRITE_FAILED,source?.status??503)
 if(source?.cleanupRequired)error.cleanupRequired=true
 if(source?.code&&!source.code.startsWith('LEGACY_STATE_'))error.ioCode=source.code
 return error
}

export class CreatorStore {
 constructor(root,options={}){
  this.root=path.resolve(root)
  ensureDirectory(this.root)
  this.file=path.join(this.root,'creator-state.json')
  this.canonicalFile=this.file
  this.busy=new Set()
  const io=options.io??fs,rootInfo=io.lstatSync(this.root),rootPath=this.root
  const guard=()=>{
   guardPath(this.canonicalFile,rootPath)
   const current=io.lstatSync(rootPath)
   if(!current.isDirectory()||current.isSymbolicLink()||current.dev!==rootInfo.dev||current.ino!==rootInfo.ino)throw failure('CREATOR_STATE_UNAVAILABLE','Creator storage root changed; refusing to recreate it. Inspect storage before reloading.')
  }
  this.persistence=createLegacyAtomicState(this.file,{...options,kind:'Creator',initialState:initial,validate:valid,io,guard,createParents:false,singleLink:true,
   retryDelays:options.retryDelays??(process.platform==='win32'?[10,20,40,80,160]:[])})
  try{this._state=this.persistence.read()}catch(error){throw storageError(error)}
  // A second reader is not evidence of a Host restart. Only the exclusive
  // Host owner (or an explicit trusted recovery caller) may mark interruption.
  if(options.recoverRunning===true)this.recoverInterrupted()
 }
 get state(){
  if(this.closed)throw failure('CREATOR_STATE_CLOSED','This Creator Host has closed. Resume the current Host instead of retrying an old callback.',409)
  if(this.unavailable)throw this.unavailable
  return this._state
 }
 set state(value){
  if(this.closed)throw failure('CREATOR_STATE_CLOSED','This Creator Host has closed; its state cannot be changed.',409)
  if(this.unavailable)throw this.unavailable
  if(this.writeBlocked)throw this.writeBlocked
  this._state=value
 }
 writable(){
  this.state
  if(this.writeBlocked)throw this.writeBlocked
 }
 save(next=this.state){
  this.writable()
  try{
   if(this.file!==this.canonicalFile)throw failure('CREATOR_STATE_TARGET_CHANGED','Creator storage target changed; inspect it before reloading.',409)
   this._state=this.persistence.commit(next)
   const warning=this.persistence.warning();this.lastSaveWarning=warning?storageError(warning):null
  }catch(source){
   let error=storageError(source)
   // Refresh only for inspection. Service catch blocks must not turn a failed
   // final receipt into an implicit retry with a newly accepted SHA baseline.
   try{this._state=this.persistence.read()}
   catch(unavailable){error=storageError(unavailable);this.unavailable=error}
   this.writeBlocked=error
   throw error
  }
 }
 reload(){
  if(this.closed)throw failure('CREATOR_STATE_CLOSED','This Creator Host has closed; use the current Host.',409)
  try{
   if(this.file!==this.canonicalFile)throw failure('CREATOR_STATE_TARGET_CHANGED','Creator storage target changed; inspect it before reloading.',409)
   const state=this.persistence.read();this._state=state;this.unavailable=null;this.writeBlocked=null;return clone(state)
  }catch(source){const error=storageError(source);this.unavailable=error;throw error}
 }
 recoverInterrupted(){
  this.writable()
  const next=clone(this.state),taskRunIds=[],experimentIds=[],diagnosisIds=[],designIds=[],benchmarkImportIds=[],resumableDesignIds=[],resumableBenchmarkImportIds=[]
  for(const [id,run] of Object.entries(next.taskRuns))if(run?.status==='running'){
   run.status='outcome-unknown';run.error='Host restarted during task execution; inspect receipts before retrying';taskRunIds.push(id)
  }
  for(const [id,design] of Object.entries(next.evaluationDesigns??{})){
   if(design?.status==='running'){
    design.status='outcome-unknown'
    design.error='Host restarted during independent evaluation design; inspect private diagnostics before another explicit attempt'
    designIds.push(id)
   }else if(design?.status==='prepared'||design?.status==='creating'){
    resumableDesignIds.push(id)
   }
  }
  for(const [id,imp] of Object.entries(next.benchmarkImports??{})){
   if(imp?.status==='reading'){
    imp.status='outcome-unknown'
    imp.error='Host restarted during supplied benchmark import; inspect private diagnostics before another explicit attempt'
    benchmarkImportIds.push(id)
   }else if(imp?.status==='prepared'||imp?.status==='creating'){
    resumableBenchmarkImportIds.push(id)
   }
  }
  for(const [id,experiment] of Object.entries(next.experiments)){
   if(experiment?.operation?.status==='running'){
    const operation=experiment.operation,checkpoint=operation.installDispatch
    // Prompt saves retain the accepted temporary version until the dispatch
    // checkpoint. This includes a crash before the first approval callback.
    const preparingPrompt=operation.kind==='install' && operation.promptSave &&
     experiment.versions?.some(v=>v.id===operation.versionId && v.ephemeral && v.application==='temporary')
    if(operation.kind==='install' && (checkpoint?.phase==='approval-pending' && checkpoint.requestId===operation.id ||
       !checkpoint && preparingPrompt)){
     operation.status='not-dispatched';operation.operationPerformed=false
     operation.error='Host restarted before package-manager dispatch; a new explicit installation still requires native approval'
     if(!preparingPrompt)experiment.status='staged'
    }else{operation.status='outcome-unknown';experiment.status='attention-required'}
    if(operation.kind==='evaluate'){
     const attempt=[experiment.baseline,...(experiment.attempts??[])].find(a=>a?.id===operation.id)
     if(attempt?.status==='running')attempt.status='outcome-unknown'
    }
    experimentIds.push(id)
   }
   for(const calibration of [experiment.evaluatorCalibration,...(experiment.evaluatorCalibrations??[])].filter(Boolean))if(calibration.status==='running'){calibration.status='outcome-unknown';for(const row of calibration.rows??[])if(row.status==='running')row.status='outcome-unknown';if(!experimentIds.includes(id))experimentIds.push(id)}
   // Advice has its own receipt and never owns the Target operation. A Host
   // interruption must not leave it looking live, or replay its model call.
   for(const attempt of [experiment.baseline,...(experiment.attempts??[])].filter(Boolean))for(const diagnosis of attempt.diagnoses??[])if(diagnosis?.status==='running'){
    diagnosis.status='outcome-unknown';diagnosis.error='Host restarted during trajectory diagnosis; inspect the same receipt before continuing';diagnosisIds.push(diagnosis.id)
   }
  }
  const recovered=!!(taskRunIds.length||experimentIds.length||diagnosisIds.length||designIds.length||benchmarkImportIds.length)
  if(recovered)this.save(next)
  return {recovered,taskRunIds,experimentIds,diagnosisIds,designIds,benchmarkImportIds,resumableDesignIds,resumableBenchmarkImportIds,automaticReplayAllowed:false}
 }
 close(){this.closed=true}
 get(id){ensure(Object.hasOwn(this.state.experiments,id),'Unknown experiment');return clone(this.state.experiments[id])}
 put(experiment){
  this.writable()
  experiment.updatedAt=new Date().toISOString()
  const next=clone(this.state);next.experiments[experiment.id]=clone(experiment);this.save(next);return clone(experiment)
 }
 async exclusive(id,fn){
  this.writable();ensure(!this.busy.has(id),'Experiment already has an active operation');this.busy.add(id)
  try{return await fn()}finally{this.busy.delete(id)}
 }
}
