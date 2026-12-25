// LOCKED: false
import assert from 'node:assert/strict'
import {basename,join,resolve} from 'node:path'
import {readIntakeFile} from '../../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {defaultUserInventoryRoot} from '../../../core/catalog/user-inventory.js'
import {object,parseUnambiguousJson} from '../../metaharness/manifest.js'
import {readFeedbackJournal,writeFeedbackJournal,type FeedbackObservation} from './feedback-journal.js'
import {maxCaseFields,maxStructuredDepth} from './skill-case-fields.js'

export interface CasePreparationScope {
  draftId:string
  acceptanceSha256:string
  targetId:string
  contextSha256:string
  criteriaSha256:string
  criteriaCount:number
}

export const preparationCheckpoint=(scope:CasePreparationScope,file:string,keepInputs=false)=>
  snapshotDigest({scope,file:resolve(file),...(keepInputs?{keepInputs:true}:{})})

// A staged copy can point back to the identity used to hash the original
// prompts. The old path is data for hashing only. All reads stay local.
export async function preparationOrigin(directory:string,scope:CasePreparationScope,file:string,keepInputs=false) {
  const bytes=await readIntakeFile(join(directory,'author-checkpoints','origin.json'),true,16384)
  const destination=preparationCheckpoint(scope,file,keepInputs)
  if(!bytes)return {file:resolve(file),key:destination}
  const row=object(parseUnambiguousJson(bytes.toString('utf8')),['schemaVersion','file','key','destination'])
  assert(row.schemaVersion===1&&row.destination===destination&&typeof row.file==='string'&&
    !row.file.includes('\0')&&resolve(row.file)===row.file&&basename(row.file)===basename(file)&&
    row.key===preparationCheckpoint(scope,row.file,keepInputs),'case preparation origin changed')
  return {file:row.file,key:row.key}
}
export const preparationKinds=['evidence','coverage','input','entrypoint','calculation','validation','interrupted'] as const
export const preparationIssues=['inputIssue','coverage','unavailable','invalid','disagreement','precision'] as const
export const preparationFieldIssues=['format','condition','scope','evidence','invariant'] as const
export const maxFeedbackPaths=12
export const maxFeedbackPathLength=240
type MissingRange=[requirementId:number,start:number,end:number]
type PublicRequirement={id:number;text:string}
export interface CasePreparationFeedback {
  kind:typeof preparationKinds[number]
  requirementIds?:number[]
  missingRanges?:MissingRange[]
  affectedFields?:string[]
  affectedPaths?:string[]
  issues?:typeof preparationIssues[number][]
  fieldIssues?:typeof preparationFieldIssues[number][]
}

const limit=6
const hash=(value:unknown)=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)

// Reuse only literal, unambiguous locations in the public requirement.
// A journal cannot supply free text to a later field author.
function excerpt(row:PublicRequirement|undefined,[id,start,end]:MissingRange) {
  if(!row||row.id!==id||end>row.text.length)return
  const part=row.text.slice(start,end)
  if(!part.trim()||/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(part)||
    row.text.indexOf(part)!==start||row.text.lastIndexOf(part)!==start)return
  return part
}

export function coverageLocations(criteria:PublicRequirement[],rows:{id:number;missing:string[]}[]) {
  const queues=rows.filter(r=>r.missing.length).slice(0,64).map(({id,missing})=>{
    const row=criteria[id-1]
    const ranges:MissingRange[]=[]
    for(const text of missing){
      const start=row?.text.indexOf(text)??-1
      const range:MissingRange=[id,start,start+text.length]
      if(start>=0&&text.length<=400&&excerpt(row,range)===text)ranges.push(range)
    }
    return ranges
  })
  const missingRanges:MissingRange[]=[]
  // Give distinct requirements a turn before taking a second excerpt.
  for(let i=0;queues.some(q=>q[i])&&missingRanges.length<maxFeedbackPaths;i++){
    for(const queue of queues)if(queue[i]&&missingRanges.length<maxFeedbackPaths)missingRanges.push(queue[i]!)
  }
  return missingRanges.length?{missingRanges}:{}
}

export function publicPreparationFeedback(history:readonly CasePreparationFeedback[],criteria:PublicRequirement[]) {
  const seen=new Set<string>()
  return [...history].reverse().map(({missingRanges,...feedback})=>{
    const missingResults=[]
    for(const range of missingRanges??[]){
      const [id]=range,key=range.join('/')
      const text=excerpt(criteria[id-1],range)
      assert(text,'case coverage location changed')
      if(seen.size>=maxFeedbackPaths||seen.has(key))continue
      seen.add(key)
      missingResults.push({id,text})
    }
    return missingResults.length?{...feedback,missingResults}:feedback
  }).reverse()
}

function validLocations(f:CasePreparationFeedback) {
  const ranges=f.missingRanges
  return ranges===undefined||f.kind==='coverage'&&Array.isArray(ranges)&&
    ranges.length>0&&ranges.length<=maxFeedbackPaths&&ranges.every(row=>
      Array.isArray(row)&&row.length===3&&row.every(Number.isSafeInteger)&&f.requirementIds?.includes(row[0])&&
      row[1]>=0&&row[2]>row[1]&&row[2]-row[1]<=400)&&
    new Set(ranges.map(row=>row.join('/'))).size===ranges.length
}

function validPaths(f:CasePreparationFeedback) {
  const paths=f.affectedPaths
  if(paths===undefined)return true
  return f.kind==='calculation' && f.issues?.some(code=>code==='disagreement'||code==='precision') &&
    Array.isArray(paths) && paths.length>0 && paths.length<=maxFeedbackPaths && new Set(paths).size===paths.length &&
    paths.every(path=>typeof path==='string' && path.length<=maxFeedbackPathLength &&
      /^[a-z][a-z0-9_]{0,47}(?:\[\]|\.[a-z][a-z0-9_]{0,47})+$/.test(path) &&
      f.affectedFields?.includes(path.split(/\[\]|\./,1)[0]!) && path.split(/\[\]|\./).length<=1+maxStructuredDepth)
}

export function readPreparationFeedback(raw:unknown,scope:CasePreparationScope):CasePreparationFeedback {
  const f=object(raw,['kind','requirementIds','missingRanges','affectedFields','affectedPaths','issues','fieldIssues']) as unknown as CasePreparationFeedback
  assert(preparationKinds.includes(f.kind) &&
    (f.requirementIds===undefined || Array.isArray(f.requirementIds) && f.requirementIds.length>0 && f.requirementIds.length<=Math.min(scope.criteriaCount,64) &&
      f.requirementIds.every((id,i)=>Number.isSafeInteger(id) && id>(f.requirementIds![i-1]??0) && id<=scope.criteriaCount)) &&
    (f.affectedFields===undefined || Array.isArray(f.affectedFields) && f.affectedFields.length>0 &&
      f.affectedFields.length<=maxCaseFields && new Set(f.affectedFields).size===f.affectedFields.length &&
      f.affectedFields.every(name=>typeof name==='string'&&/^[a-z][a-z0-9_]{0,47}$/.test(name))) &&
    (f.issues===undefined || Array.isArray(f.issues) && f.issues.length>0 && f.issues.length<=preparationIssues.length &&
      new Set(f.issues).size===f.issues.length && f.issues.every(code=>preparationIssues.includes(code))) &&
    validLocations(f) && validPaths(f) &&
    (f.fieldIssues===undefined || Array.isArray(f.fieldIssues) && f.fieldIssues.length>0 && f.fieldIssues.length<=preparationFieldIssues.length &&
      new Set(f.fieldIssues).size===f.fieldIssues.length && f.fieldIssues.every(code=>preparationFieldIssues.includes(code))),
  'invalid case preparation feedback')
  return f
}

function observationReader(scope:CasePreparationScope) {
  return (raw:unknown):FeedbackObservation<CasePreparationFeedback>=>{
    const row=object(raw,['id','observedAt','feedback'])
    const feedback=readPreparationFeedback(row.feedback,scope)
    assert(row.id===snapshotDigest({scope,feedback}) && Number.isSafeInteger(row.observedAt) && Number(row.observedAt)>=0,
      'invalid case preparation observation')
    return {id:row.id,observedAt:Number(row.observedAt),feedback}
  }
}

function fileFor(scope:CasePreparationScope,root:string) {
  assert(/^a-[a-f0-9]{20}$/.test(scope.draftId) && hash(scope.acceptanceSha256) && hash(scope.contextSha256) &&
    hash(scope.criteriaSha256) && Number.isSafeInteger(scope.criteriaCount) && scope.criteriaCount>0 &&
    typeof scope.targetId==='string' && scope.targetId.length>0 && scope.targetId.length<=200,'invalid case preparation scope')
  return join(root,'repairs','case-feedback',snapshotDigest(scope)+'.json')
}

export async function loadCasePreparationFeedback(scope:CasePreparationScope,root=defaultUserInventoryRoot()) {
  const rows=await readFeedbackJournal(fileFor(scope,root),scope,limit,'case preparation',observationReader(scope))
  return rows.map(row=>row.feedback)
}

export async function saveCasePreparationFeedback(scope:CasePreparationScope,feedback:CasePreparationFeedback,root=defaultUserInventoryRoot()) {
  const checked=readPreparationFeedback(feedback,scope)
  // The interrupted report and author checkpoints already record the pause.
  // It must not evict a real diagnosis or change a resumed author's prompt.
  if(checked.kind==='interrupted')return
  const row={id:snapshotDigest({scope,feedback:checked}),observedAt:Date.now(),feedback:checked}
  await writeFeedbackJournal(fileFor(scope,root),scope,limit,'case preparation',observationReader(scope),[row])
}

// Batch workers may reopen the same reviewed task in a new inventory.
// Carry the actual matching observations, including their original order,
// through the existing journal merge and exact scope validation.
export async function mergeCasePreparationFeedback(scope:CasePreparationScope,sourceRoot:string,root=defaultUserInventoryRoot()) {
  const reader=observationReader(scope)
  const previous=(await readFeedbackJournal(fileFor(scope,sourceRoot),scope,limit,'case preparation',reader))
    .filter(row=>row.feedback.kind!=='interrupted')
  if(previous.length)await writeFeedbackJournal(fileFor(scope,root),scope,limit,'case preparation',reader,previous)
  return previous.length
}
