// LOCKED: false
import {maxPythonBytes} from './python-entries.js'
import assert from 'node:assert/strict'
import {inspectPythonFiles, pythonBin, type PythonEntry, type PythonInputCall} from './python-entries.js'
import {collectBatches} from './planning-batches.js'
import {section} from './prompt-section.js'
import {paperPrompts} from './prompt-text.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {intakeHash} from '../../../core/shared/fs-lock.js'

export interface ScanTask {
  query?:string; objectives?:string; auto?:boolean; reviewedFunctions?:readonly PythonEntry[]
  snapshotBytes?:number
}
export interface PythonScan {
  eligibleFiles:number; scannedFiles:number; skippedFiles:number; discovered:number
  frozen:number; modelBatches:number; failedBatches:number
}
export const defaultPythonSnapshotBytes=4*1024*1024
export interface PythonIndexEntry {
  path:string
  name:string|null
  inputCalls?:PythonInputCall[]
  command:string
  sha256:string
  selected:boolean
  frozen:boolean
  deferred?:'source-budget'|'source-unavailable'|'project-budget'|'project-unavailable'
}
export interface PythonDiscoveryIndex {
  entries:PythonIndexEntry[]
  skipped:{path:string;reason:'source-unavailable'|'source-too-large'|'invalid-python'}[]
}
type Candidate={entry:PythonEntry; command:string;exact:boolean;score:number}
type Ranker=(prompt:string)=>Promise<unknown>

// Search the lightweight index before applying source and planning budgets.
// Match exact names across the whole scan, including duplicate names in different modules.
export async function shortlist(rows:PythonEntry[],repo:string,directory:string,task:ScanTask,rank?:Ranker,
    inputCalls?:ReadonlyMap<PythonEntry,PythonInputCall[]>) {
  const q=task.query?.toLowerCase() ?? ''
  const terms=new Set(q.match(/[a-z0-9][a-z0-9_.-]*/g))
  const scope=[task.query,task.objectives].filter(Boolean).join('\n')
  const keywords=new Set(scope.toLowerCase().split(/[^a-z0-9]+/).filter(w=>w.length>2))
  const sorted:Candidate[]=rows.map(entry=>{
    const command=pythonBin(repo,directory,entry)
    const name=(entry.name ?? entry.path.split('/').at(-1)!).toLowerCase()
    const exact=terms.has(name) || terms.has(command)
    const tokens=new Set([entry.path,name,entry.description].join(' ').toLowerCase().split(/[^a-z0-9]+/))
    const score=[...keywords].filter(w=>tokens.has(w)).length
    return {entry,command,exact,score}
  }).sort((a,b)=>Number(b.exact)-Number(a.exact) || b.score-a.score)
  let failedBatches=0,modelBatches=0
  const priority=new Map<string,number>()
  const fallback=new Set<string>()
  const paths=new Set(sorted.map(r=>r.entry.path))
  if (task.auto && rank && !sorted.some(r=>r.exact) && (rows.length>48 || paths.size>8)) {
    const batches=[]
    for(let i=0;i<sorted.length;i+=48) batches.push(sorted.slice(i,i+48))
    modelBatches=batches.length
    const assess=async(batch:Candidate[])=>{
      const symbols=batch.map(({entry:e},id)=>({id,path:e.path,name:e.name,description:e.description,
        parameters:e.parameters.map(p=>p.name),returns:e.returns,inputCalls:inputCalls?.get(e)}))
      try {
        const raw=await rank(section('repository',{task:scope,symbols})+'\n'+paperPrompts['1-02-repository'])
        const ids=(raw as {ids:unknown}).ids
        assert(Array.isArray(ids) && ids.length<=batch.length && new Set(ids).size===ids.length &&
          ids.every(id=>Number.isSafeInteger(id) && id>=0 && id<batch.length))
        return ids.map((id,i)=>[batch[id]!.command,i] as const)
      } catch {
        failedBatches++
        for(const item of batch)fallback.add(item.command)
        return []
      }
    }
    // Keep the complete ranking input while allowing only a bounded number
    // of prompts to wait on the shared model gateway at once.
    for(let start=0;start<batches.length;start+=8) {
      const results=await collectBatches(batches.slice(start,start+8),assess)
      for (const [command,i] of results) priority.set(command,i)
    }
  }
  // Preserve order within a tie, but give each module one choice before
  // allowing a file with many helpers to fill all remaining slots.
  const depth=new Map<string,number>()
  const choices=sorted.map(c=>{
    const n=depth.get(c.entry.path) ?? 0
    depth.set(c.entry.path,n+1)
    return {...c,n,rank:priority.get(c.command) ?? 99,selected:!modelBatches||priority.has(c.command)||fallback.has(c.command)}
  }).sort((a,b)=>Number(b.exact)-Number(a.exact) || a.rank-b.rank || b.score-a.score || a.n-b.n)
  return {choices,failedBatches,modelBatches}
}

export async function discoverPython(paths:string[],read:(path:string)=>Promise<string|undefined>,
  repo:string,directory:string,task:ScanTask,rank?:Ranker) {
  const scanned=new Set<string>(), rows:PythonEntry[]=[]
  const inputCalls=new Map<PythonEntry,PythonInputCall[]>()
  const skipped:PythonDiscoveryIndex['skipped']=[]
  const reviewed=task.reviewedFunctions
  const budget=task.snapshotBytes??defaultPythonSnapshotBytes
  assert(Number.isSafeInteger(budget) && budget>=0 && budget<=defaultPythonSnapshotBytes,'invalid Python source budget')
  assert(new Set(paths).size===paths.length,'duplicate Python source paths')
  if(reviewed)assert(paths.length===1 && reviewed.length>0 &&
    reviewed.every(e=>e.path===paths[0] && e.name!==null) && new Set(reviewed.map(e=>e.name)).size===reviewed.length,
    'expected prior function signatures from a single pinned file')
  async function inspect(batch:[string,string][]):Promise<void> {
    if (!batch.length) return
    try {
      const found=await inspectPythonFiles(Object.fromEntries(batch),
        reviewed?'declarations':'entrypoints',inputCalls,reviewed)
      for(const [path] of batch)scanned.add(path)
      if(!reviewed)for(const entry of found)rows.push(entry)
      else {
        // An argv reader can hide a previously reviewed function from normal
        // discovery. A rescan cannot introduce any new declaration or script.
        const exact=found.filter(e=>reviewed.some(old=>snapshotDigest(old)===snapshotDigest(e)))
        if(exact.length===reviewed.length && new Set(exact.map(e=>e.name)).size===reviewed.length)for(const entry of exact)rows.push(entry)
      }
    } catch {
      if (batch.length===1) {skipped.push({path:batch[0]![0],reason:'invalid-python'});return}
      const mid=Math.floor(batch.length/2)
      await inspect(batch.slice(0,mid))
      await inspect(batch.slice(mid))
    }
  }
  // Four concurrent reads at most, deterministic order even for slow files.
  const terms=new Set([task.query,task.objectives].join(' ').toLowerCase().split(/[^a-z0-9]+/).filter(s=>s.length>2))
  function pathScore(p:string) {return p.toLowerCase().split(/[^a-z0-9]+/).filter(s=>terms.has(s)).length}
  const sorted=[...paths].sort((a,b)=>pathScore(b)-pathScore(a))
  for(let i=0;i<sorted.length;i+=8) {
    const batch=sorted.slice(i,i+8)
    const files:[string,string][]=[]
    for(let k=0;k<batch.length;k+=4) {
      const contents=await Promise.all(batch.slice(k,k+4).map(read))
      for (const [idx,content] of contents.entries()) {
        const path=batch[k+idx]!
        if (content===undefined || content.includes('\0')) {
          skipped.push({path,reason:'source-unavailable'})
          continue
        }
        const size=Buffer.byteLength(content)
        if (size>maxPythonBytes) {skipped.push({path,reason:'source-too-large'});continue}
        files.push([path,content])
      }
    }
    await inspect(files)
  }
  const {choices,modelBatches,failedBatches}=await shortlist(rows,repo,directory,task,rank,inputCalls)
  const samples:Record<string,string>={},entries:PythonEntry[]=[]
  const index:PythonDiscoveryIndex={entries:[],skipped}
  const deferred=new Map<string,NonNullable<PythonIndexEntry['deferred']>>()
  // Read selected files again from the immutable source cache instead of
  // retaining all repository bytes. Index entries never grant execution.
  let available=Math.floor(budget/2)
  for (const {entry,command,selected} of choices) {
    const row:PythonIndexEntry={path:entry.path,name:entry.name,command,sha256:entry.sha256,selected,frozen:false}
    const calls=inputCalls.get(entry)
    if(calls)row.inputCalls=calls
    index.entries.push(row)
    if(!selected)continue
    if(!Object.hasOwn(samples,entry.path) && !deferred.has(entry.path)){
      const src=await read(entry.path)
      if(src===undefined || Buffer.byteLength(src)>maxPythonBytes ||
        intakeHash(src)!==entry.sha256) {
        deferred.set(entry.path,'source-unavailable')
      }else if(Buffer.byteLength(src)>available)deferred.set(entry.path,'source-budget')
      else {
        samples[entry.path]=src
        available-=Buffer.byteLength(src)
      }
    }
    const reason=deferred.get(entry.path)
    if(reason){row.deferred=reason;continue}
    row.frozen=true
    entries.push(entry)
  }
  assert(new Set(index.entries.map(e=>e.command)).size===index.entries.length,'duplicate Python index entry')
  const scan:PythonScan={eligibleFiles:paths.length,scannedFiles:scanned.size,skippedFiles:paths.length-scanned.size,
    discovered:rows.length,frozen:entries.length,modelBatches,failedBatches}
  return {samples,entries,scan,index}
}
