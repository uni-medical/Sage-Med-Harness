// LOCKED: false
import assert from 'node:assert/strict'
import {AsyncLocalStorage} from 'node:async_hooks'
import {mkdir,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {assertIntakePath,intakeHash,readIntakeFile} from '../../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {object,parseUnambiguousJson} from '../../metaharness/manifest.js'
import {jsonObjectResponse} from '../../metaharness/runtime.js'
import type {ModelUsage} from '../../metaharness/settings.js'
import type {AuthorSession,AuthorStage} from './dsh-session.js'
import {section} from './prompt-section.js'

export interface CaseAuthorBatchRef {
  item:number
  promptSha256:string
  responseSha256:string
  recordSha256:string
}
export type AuthorReviewGroup={rowIds:number[];sessionId:string}

// Independent parts of a public review may arrive in different sessions.
// Each group binds the exact ordered portion of the final result to a
// distinct, accepted author response.
export function verifyOrderedReviewGroups(rows:readonly unknown[],ids:readonly number[],key:'coverage'|'observations',
    sessions:AuthorSession[],raw:unknown,label:string) {
  assert(rows.length===ids.length&&ids.length>0&&new Set(ids).size===ids.length,'invalid '+label+' rows')
  if(raw===undefined){
    assert(sessions.at(-1)?.jsonSha256===snapshotDigest({[key]:rows}),'changed '+label)
    return
  }
  assert(Array.isArray(raw)&&raw.length>0&&raw.length<=rows.length,'invalid '+label+' review groups')
  let offset=0,previous=-1
  for(const value of raw){
    const {rowIds,sessionId}=object(value,['rowIds','sessionId'])
    assert(Array.isArray(rowIds)&&rowIds.length>0&&typeof sessionId==='string','invalid '+label+' review group')
    const part=rows.slice(offset,offset+rowIds.length),position=sessions.findIndex(s=>s.sessionId===sessionId)
    assert(position>previous&&part.length===rowIds.length&&rowIds.every((id,i)=>id===ids[offset+i])&&
      sessions[position]!.jsonSha256===snapshotDigest({[key]:part}),'changed '+label+' review group')
    offset+=part.length
    previous=position
  }
  assert(offset===rows.length,label+' review groups are incomplete')
}
type Reply={content:string;session:AuthorSession;usage:ModelUsage}
type Send=(prompt:string)=>Promise<{prompt:string;reply:Reply}>
export type CheckAuthorPhase='source'|'edits'|'coverage'|'counterevidence'
type Pending={scope:string;directory:string;key:string;prompt:string;maximumBytes:number;checkPhase?:CheckAuthorPhase;send:Send;
  resolve:(reply:Reply)=>void;reject:(error:unknown)=>void}
type BatchRecord={prompt:string;response:string;session:AuthorSession}&
  ({schemaVersion:2}|{schemaVersion:3;phase:CheckAuthorPhase})

const maximumRows=4
const defaultPromptBytes=96*1024
const maxPromptBytes=180_000
const maximumRecordBytes=4*1024*1024
const stageAllowed=(stage:AuthorStage)=>stage==='1-02-controls'||stage==='5-03-cases'||stage==='5-03-recompute'||stage==='5-03-measure'||stage==='5-02'
const checkPhaseAllowed=(value:unknown):value is CheckAuthorPhase=>
  value==='source'||value==='edits'||value==='coverage'||value==='counterevidence'
const hash=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
const batchContract='各项是独立的公开论文提取或用例作者任务。只按本项 prompt 中的材料、功能、字段和要求生成对应的 JSON 对象。不同项之间不得借用数据、判据或答案。本次最终答复由若干个独立的编号结果块组成。本项 prompt 要求的 JSON 对象放在对应结果块内。每个结果块的首尾标签各占一行，内部只放本项的完整 JSON 对象，可分多行。逐项保留原整数 id，依次完整返回所有项，不加外层数组、Markdown 围栏或说明。格式如下：\n<answer id="1">\n{"本项要求的键":"本项结果"}\n</answer>\n<answer id="2">\n{"本项要求的键":"本项结果"}\n</answer>'
const checkBatchContract='各项是独立的验收脚本编写或复核任务。只使用本项 prompt 内的材料和公开接口。不同项之间不得借用源码、规则或结果。严格按本项要求返回完整 ESM 源码或 JSON，每项放入独立编号的结果块。每个首尾标签各占一行，不添加额外的 Markdown 围栏、说明或外层数组。逐项使用原整数 id。格式为：\n<answer id="1">\n本项完整结果\n</answer>\n<answer id="2">\n本项完整结果\n</answer>'
const context=new AsyncLocalStorage<{scope:string;directory:string;enqueue:(pending:Pending)=>void}>()

function promptFor(rows:readonly Pending[]){
  return section('case_author_batch',rows.map((row,i)=>({id:i+1,prompt:row.prompt})))+'\n'+(rows[0]?.checkPhase?checkBatchContract:batchContract)
}
function inputsFrom(prompt:string) {
  const match=/^<case_author_batch>\n([\s\S]*?)\n<\/case_author_batch>\n/.exec(prompt)
  assert(match,'missing batch author request')
  const rows=parseUnambiguousJson(match[1]!)
  assert(Array.isArray(rows)&&rows.length>=2&&rows.length<=maximumRows,'invalid batch author request size')
  return rows.map((raw,i)=>{
    const {id,prompt}=object(raw,['id','prompt'])
    assert(id===i+1&&typeof prompt==='string'&&prompt.trim(),'invalid batch author request row')
    return prompt
  })
}
// A reply row is usable only when it is the unique answer to this ID.
// The caller's ordinary structuredReply parser validates the actual stage.
// Version 1 receipts use the original single JSON envelope. They are replayed unchanged.
function recordedEnvelopeRow(response:string,id:number) {
  try{
    const json=jsonObjectResponse(response,['items'])
    if(!json)return ''
    const {items}=object(parseUnambiguousJson(json),['items'])
    if(!Array.isArray(items))return ''
    const matches=items.filter(row=>row&&typeof row==='object'&&row.id===id)
    if(matches.length!==1)return ''
    return JSON.stringify(object(object(matches[0],['id','answer']).answer))
  }catch{return ''}
}


// Each answer has an independent JSON boundary. A missing close or an
// invalid object cannot consume the next numbered block. An ambiguous ID
// is unusable even when one occurrence contains a valid answer.
export function framedRows(response:string,count:number,sourceText=false):string[] {
  const rows=Array<string>(count).fill('')
  const seen=new Set<number>()
  let current:{id:number;unique:boolean;lines:string[]}|undefined
  const empty=()=>Array<string>(count).fill('')
  for(const line of response.split(/\r?\n/)){
    const entry=/^<answer id="([1-9][0-9]*)">$/.exec(line.trim())
    if(entry){
      const id=Number(entry[1])
      if(!Number.isSafeInteger(id)||id<1||id>count)return empty()
      const unique=!seen.has(id)
      seen.add(id)
      if(!unique)rows[id-1]=''
      current={id,unique,lines:[]}
      continue
    }
    if(line.trim()==='</answer>'){
      if(!current)return empty()
      if(current.unique){
        const content=current.lines.join('\n')
        if(sourceText)rows[current.id-1]=content.trim()?content:''
        else try{rows[current.id-1]=JSON.stringify(object(parseUnambiguousJson(content)))}
        catch{ /* The other framed answers remain independently parseable. */ }
      }
      current=undefined
    }else if(current)current.lines.push(line)
    else if(line.trim())return empty()
  }
  return rows
}

export function readCaseAuthorBatchRef(raw:unknown):CaseAuthorBatchRef {
  const row=object(raw,['item','promptSha256','responseSha256','recordSha256'])
  assert(Number.isSafeInteger(row.item)&&Number(row.item)>=1&&Number(row.item)<=maximumRows&&
    hash(row.promptSha256)&&hash(row.responseSha256)&&hash(row.recordSha256),'invalid case author batch reference')
  return row as unknown as CaseAuthorBatchRef
}

function recordPath(directory:string,sha256:string) {
  assert(hash(sha256),'invalid batch author record digest')
  return join(resolve(directory),'author-batches',sha256+'.json')
}
async function storeRecord(directory:string,sha256:string,bytes:Buffer) {
  const file=recordPath(directory,sha256)
  await assertIntakePath(file)
  await mkdir(join(resolve(directory),'author-batches'),{recursive:true,mode:0o700})
  try{await writeFile(file,bytes,{flag:'wx',mode:0o600})}
  catch(error){
    if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error
    assert(bytes.equals((await readIntakeFile(file,false,maximumRecordBytes))!),'batch author record changed')
  }
}

// The receipt keeps the actual DSH session's full request and response
// hashes, plus the particular row's hashes. Replay authenticates the row
// against its saved outer request and response before using its answer.
export async function verifyCaseAuthorBatchRecord(directory:string,session:AuthorSession,innerPrompt?:string,innerContent?:string) {
  const ref=readCaseAuthorBatchRef(session.batch)
  const bytes=(await readIntakeFile(recordPath(directory,ref.recordSha256),false,maximumRecordBytes))!
  assert(intakeHash(bytes)===ref.recordSha256,'batch author record digest changed')
  const record=object(parseUnambiguousJson(bytes.toString('utf8')),['schemaVersion','prompt','response','session','phase'])
  const checkRecord=record.schemaVersion===3
  assert((checkRecord?session.stage==='5-02'&&checkPhaseAllowed(record.phase):
    (record.schemaVersion===1||record.schemaVersion===2)&&session.stage!=='5-02'&&record.phase===undefined)&&
    typeof record.prompt==='string'&&typeof record.response==='string','invalid batch author record')
  const {batch,jsonSha256,...outer}=session
  assert(stageAllowed(session.stage)&&snapshotDigest(record.session)===snapshotDigest(outer)&&
    intakeHash(record.prompt)===outer.promptSha256&&intakeHash(record.response)===outer.responseSha256,
    'batch author session changed')
  const prompts=inputsFrom(record.prompt)
  const prompt=prompts[ref.item-1]
  const content=record.schemaVersion===1?recordedEnvelopeRow(record.response,ref.item):(framedRows(record.response,prompts.length,checkRecord)[ref.item-1]??'')
  assert(prompt&&intakeHash(prompt)===ref.promptSha256&&intakeHash(content)===ref.responseSha256&&
    (innerPrompt===undefined||innerPrompt===prompt)&&(innerContent===undefined||innerContent===content),
    'batch author response row changed')
  if(jsonSha256!==undefined)assert(content&&snapshotDigest(parseUnambiguousJson(content))===jsonSha256,'batch author JSON receipt changed')
}

// Only independent author requests in the same stage and phase share a call.
// The same target's design, independent review and recomputation stay distinct.
export function caseAuthorBatchActive(stage:AuthorStage,directory?:string) {
  const current=context.getStore()
  if(!current||!stageAllowed(stage))return false
  assert(directory===undefined||resolve(directory)===current.directory,'case author batch directory changed')
  return true
}

export function batchCaseAuthor(stage:AuthorStage,prompt:string,key:string,send:Send,contextBudget=defaultPromptBytes,
    checkPhase?:CheckAuthorPhase) {
  const current=context.getStore()
  const maximumBytes=Math.min(maxPromptBytes,contextBudget)
  if(!current||!stageAllowed(stage)||Buffer.byteLength(prompt)>maximumBytes||
    (stage==='5-02'?!checkPhaseAllowed(checkPhase):checkPhase!==undefined))return
  return new Promise<Reply>((resolve,reject)=>current.enqueue({scope:current.scope,directory:current.directory,key:stage+'\0'+(checkPhase??'')+'\0'+key,
    prompt,maximumBytes,...(checkPhase?{checkPhase}:{}),send,resolve,reject}))
}

// In-process batch scheduling uses the same DSH request function and quota.
// It never batches Skill execution or mixes two requests for one target.
export function createCaseAuthorBatch() {
  const waiting:Pending[]=[]
  const activeScopes=new Set<string>()
  // A combined response can be structurally invalid even at modest input
  // size. Do not keep nesting the same rejected batch on every retry.
  const individualScopes=new Set<string>()
  let scheduled=false,running=false
  function schedule(){
    if(running||scheduled||!waiting.length)return
    scheduled=true
    setTimeout(()=>{scheduled=false;void flush()},50)
  }
  async function dispatch(rows:Pending[]):Promise<void> {
    try{
      if(rows.length===1){
        rows[0]!.resolve((await rows[0]!.send(rows[0]!.prompt)).reply)
        return
      }
      const {prompt,reply}=await rows[0]!.send(promptFor(rows))
      const batchInputs=inputsFrom(prompt)
      assert(batchInputs.length===rows.length&&batchInputs.every((input,i)=>input===rows[i]!.prompt)&&
        intakeHash(prompt)===reply.session.promptSha256&&intakeHash(reply.content)===reply.session.responseSha256&&
        !reply.session.batch&&reply.session.jsonSha256===undefined,'unexpected DSH author batch response')
      const phase=rows[0]!.checkPhase
      const record:BatchRecord={prompt,response:reply.content,session:reply.session,
        ...(phase?{schemaVersion:3,phase}:{schemaVersion:2})}
      const bytes=Buffer.from(JSON.stringify(record)+'\n')
      assert(bytes.length<=maximumRecordBytes,'DSH author batch receipt exceeds its storage limit')
      const sha256=intakeHash(bytes)
      const contents=framedRows(record.response,rows.length,record.schemaVersion===3)
      for(const [i,row] of rows.entries()){
        try{
          await storeRecord(row.directory,sha256,bytes)
          const content=contents[i]!
          // Retry only the owner of an invalid frame individually. A valid
          // neighboring answer remains usable and can still be batched.
          if(!content)individualScopes.add(row.scope)
          const session:AuthorSession={...reply.session,batch:{item:i+1,promptSha256:intakeHash(row.prompt),
            responseSha256:intakeHash(content),recordSha256:sha256}}
          row.resolve({content,session,usage:reply.usage})
        }catch(error){row.reject(error)}
      }
    }catch(error){
      const {DshTaskInterruption}=await import('./dsh-session.js')
      if(error instanceof DshTaskInterruption&&error.truncated&&rows.length>1){
        const middle=Math.floor(rows.length/2)
        await dispatch(rows.slice(0,middle))
        await dispatch(rows.slice(middle))
      }else for(const row of rows)row.reject(error)
    }
  }
  async function flush(){
    const first=waiting.shift()
    if(!first)return
    running=true
    const rows=[first]
    try{
      for(let i=0;!individualScopes.has(first.scope)&&i<waiting.length&&rows.length<maximumRows;){
        const item=waiting[i]!
        if(individualScopes.has(item.scope)||item.key!==first.key||rows.some(row=>row.scope===item.scope)||
          Buffer.byteLength(promptFor([...rows,item]))>Math.min(first.maximumBytes,item.maximumBytes)){i++;continue}
        rows.push(item)
        waiting.splice(i,1)
      }
      await dispatch(rows)
    }catch(error){for(const row of rows)row.reject(error)}
    finally{running=false;schedule()}
  }
  return {
    async run<T>(scope:string,directory:string,operation:()=>Promise<T>):Promise<T> {
      assert(scope&&scope.length<=200&&!activeScopes.has(scope),'duplicate case author batch target')
      activeScopes.add(scope)
      try{
        await assertIntakePath(directory)
        return await context.run({scope,directory:resolve(directory),enqueue:row=>{waiting.push(row);schedule()}},operation)
      }finally{activeScopes.delete(scope)}
    }
  }
}
