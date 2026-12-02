// LOCKED: false
// 数据：最终统计、原始事件和 Harness。算法：独立核对 SDK 用量，记录实际组件与反馈后的修订。
import assert from 'node:assert/strict'
import {readFile, writeFile, readdir} from 'node:fs/promises'
import {resolve, join} from 'node:path'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import YAML from 'yaml'
import {summarizeUsage} from '../../../dist/metaharness/runtime.js'

const root=resolve(process.argv[2])
const json=async file=>JSON.parse(await readFile(file,'utf8'))
const results=await json(join(root,'results.json'))
const protocol=await json(join(root,'protocol.json'))
assert.equal(protocol.ecosystemMode,'agentic','This audit covers the autonomous ecosystem workflow')
const rows=[]
let checkedUsageFields=0

// 数据：汇总中选择的单一事件文件。算法：只读完整事件或流之一，避免重复统计。
async function eventsFrom(file) {
  if(file.endsWith('notifications.jsonl')) {
    const events=[]
    for(const line of (await readFile(file,'utf8')).split('\n')) {
      if(!line.trim()) continue
      let notification
      try {notification=JSON.parse(line)} catch {continue}
      if(notification.method==='session.event') events.push(notification.params.event)
    }
    return events
  }
  const data=await json(file)
  return Array.isArray(data)?data:data.events
}

for(const row of results.runs) {
  const directory=resolve(root,row.attemptDirectory)
  const childRuns=[]
  const requestLimits=[]
  const shellCliAttempts=[]
  const cliFailures=new Map()
  for(const part of row.usageBreakdown??[]) {
    if(part.kind==='generation-api') continue
    const events=await eventsFrom(join(directory,part.path))
    const independent=summarizeUsage(events)
    if(part.kind==='parent') {
      const cliCallIds=new Set(events.filter(e=>e.type==='tool/call'&&e.data.name==='med_cli').map(e=>e.data.callId))
      for(const event of events.filter(e=>e.type==='tool/result')) {
        const message=event.data.message??{}
        if(!cliCallIds.has(message.toolCallId)) continue
        for(const block of message.content??[]) {
          if(block.type!=='text') continue
          let result
          try {result=JSON.parse(block.text)} catch {continue}
          if(result&&typeof result.exitCode==='number'&&result.exitCode!==0) {
            cliFailures.set(message.toolCallId,{seq:event.seq,callId:message.toolCallId,exitCode:result.exitCode,
              diagnostic:String(result.diagnostic??'').replace(/sk-[A-Za-z0-9_-]{20,}/g,'[REDACTED]').slice(0,1200)})
          }
        }
      }
      for(const event of events.filter(e=>e.type==='tool/call'&&e.data.name==='bash')) {
        let args=event.data.arguments
        if(typeof args==='string') {try {args=JSON.parse(args)} catch {continue}}
        const commands=[...JSON.stringify(args).matchAll(/metaharness\s+(generate|edit|assemble|run|feedback)\b/g)].map(m=>m[1])
        if(commands.length) shellCliAttempts.push({seq:event.seq,description:args.description??null,commands:[...new Set(commands)]})
      }
    }
    const limits=[...new Set(events.filter(e=>e.type==='request/header').map(e=>e.data.header.config.maxTokens))]
    assert(limits.every(limit=>limit===protocol.maxOutputTokensPerCall),`${row.run}: task output limit differs`)
    const compactions=events.filter(e=>e.type==='compaction/summary')
    const starts=new Map(events.filter(e=>e.type==='compaction/start').map(e=>[e.data.compactionId,e.time]))
    const failedCompactions=events.filter(e=>e.type==='compaction/end'&&e.data.error).map(e=>({
      id:e.data.compactionId,error:e.data.error,elapsedMs:e.time-(starts.get(e.data.compactionId)??e.time),
      usageReported:compactions.some(c=>c.data.compactionId===e.data.compactionId&&c.data.usage)}))
    requestLimits.push({path:part.path,taskLimits:limits,compactionLimits:[...new Set(compactions.map(e=>e.data.maxTokens))],
      largestReportedCompactionOutput:Math.max(0,...compactions.map(e=>e.data.usage?.outputTokens??0)),failedCompactions})
    for(const field of ['inputTokens','outputTokens','totalTokens','cachedInputTokens','modelCalls','messagesWithoutUsage']) {
      assert.equal(part.usage[field],independent[field],`${row.run} ${part.path} ${field}`)
      checkedUsageFields++
    }
    if(part.kind==='child') {
      const resultFile=join(directory,part.path.replace(/[^/]+$/,'result.json'))
      let result
      try {result=await json(resultFile)} catch {result={status:'interrupted-result-unavailable'}}
      childRuns.push({path:part.path,status:result.status,elapsedMs:result.elapsedMs??null,
        revision:result.revision??null,runId:result.runId??null,iteration:result.iteration??null,previousRunId:result.previousRunId??null,diagnostics:result.diagnostics??null,tokens:independent.totalTokens,
        errorCode:events.findLast(e=>e.type==='turn/end')?.data?.reason?.error?.code??null,
        skills:events.filter(e=>e.type==='tool/call'&&e.data.name==='skill').map(e=>e.data.arguments)})
    }
  }
  const store=join(directory,'ecosystem/harnesses')
  const harnesses=[]
  for(const item of await readdir(store,{withFileTypes:true})) {
    if(!item.isDirectory()||item.name.startsWith('_')) continue
    let manifest
    try {manifest=YAML.parse(await readFile(join(store,item.name,'metaharness.yaml'),'utf8'))} catch {continue}
    const feedback=[]
    for(const file of await readdir(join(store,item.name,'feedback')).catch(()=>[])) {
      if(!file.endsWith('.json')) continue
      const record=await json(join(store,item.name,'feedback',file))
      feedback.push(Object.fromEntries(['id','runId','revision','outcome','createdAt','gaps','failedEntries','workflowStatus','decision','efficiency','evidenceKind'].map(k=>[k,record[k]])))
    }
    const revisions=[]
    for(const file of await readdir(join(store,item.name,'revisions'))) {
      if(!file.endsWith('.yaml')) continue
      const revision=YAML.parse(await readFile(join(store,item.name,'revisions',file),'utf8'))
      const updatedAt=revision.provenance.updatedAt
      revisions.push({revision:revision.revision,updatedAt,review:revision.review??null,
        afterFeedback:feedback.some(f=>Date.parse(f.createdAt)<Date.parse(updatedAt))})
    }
    harnesses.push({id:manifest.id,revision:manifest.revision,
      environment:manifest.environment.entries.map(e=>({entryId:e.entryId,type:e.type,source:e.source})),
      mechanisms:manifest.mechanisms,review:manifest.review??null,pending:manifest.pending,feedback,revisions:revisions.sort((a,b)=>a.revision-b.revision)})
  }
  const inventory=await json(join(directory,'ecosystem/inventory/index.json'))
  assert.equal(row.usage.unreportedFailedCompactions,requestLimits.flatMap(r=>r.failedCompactions).filter(c=>!c.usageReported).length,
    `${row.run}: failed compaction count differs`)
  rows.push({run:row.run,taskChecksPassed:row.complete,normalTermination:row.finishReason==='completed',
    harnesses,childRuns,requestLimits,shellCliAttempts,cliFailures:[...cliFailures.values()],formalUserEntries:inventory.entries.map(e=>e.id??e.entryId),
    cliCommands:row.observations.workflowCalls??[],generationApiCalls:(row.usageBreakdown??[]).filter(p=>p.kind==='generation-api').length})
}

const inputChecks=[]
for(const [file,expected] of Object.entries(protocol.inputs.files)) {
  const actual=createHash('sha256').update(await readFile(join(root,file))).digest('hex')
  assert.equal(actual,expected,`Input changed: ${file}`)
  inputChecks.push({file,unchanged:true})
}
const source=fileURLToPath(new URL('.',import.meta.url))
const runtimeChecks=[]
for(const file of ['batch.py','run-one.mjs','setup-agentic.mjs','agentic-instructions.md','score.py']) {
  const input=file==='agentic-instructions.md'&&protocol.followup?join(root,file):join(source,file)
  const actual=createHash('sha256').update(await readFile(input)).digest('hex')
  assert.equal(actual,protocol.codeSha256[file],`Execution source changed: ${file}`)
  runtimeChecks.push({file,unchanged:true})
}
for(const [file,digest] of Object.entries(protocol.compiledCodeSha256)) {
  const current=await readFile(resolve(source,'../../..',file))
  assert.equal(createHash('sha256').update(current).digest('hex'),digest,`Compiled runtime changed: ${file}`)
  runtimeChecks.push({file,unchanged:true})
}
const output={_locked:false,kind:'post-hoc-execution-audit',status:'passed',checkedUsageFields,inputChecks,runtimeChecks,runs:rows,
  interpretation:'Skill loading does not prove benefit. Feedback is agent self-review. Revisions are classified by time, not claimed causal improvement. Reported usage is a lower bound: interrupted requests and rejected compaction summaries can lack usage events. No additional model calls.'}
await writeFile(join(root,'workflow-audit.json'),JSON.stringify(output,null,2)+'\n')
console.log(JSON.stringify({status:output.status,runs:rows.length,checkedUsageFields,
  normalTerminations:rows.filter(r=>r.normalTermination).length,feedbackRecords:rows.flatMap(r=>r.harnesses.flatMap(h=>h.feedback)).length,
  linkedRevisions:rows.flatMap(r=>r.childRuns).filter(r=>r.previousRunId).length,
  failedCompactionsWithoutUsage:rows.flatMap(r=>r.requestLimits.flatMap(s=>s.failedCompactions)).filter(c=>!c.usageReported).length}))
