import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {auditArtifacts, contentHash, deliverySummary} from '../../integrations/shusheng-qingnang/lib/creator/artifacts.js'
import {normalizeSpec} from '../../integrations/shusheng-qingnang/lib/creator/bundles.js'
import {CONTEXT_MODULE} from '../../integrations/shusheng-qingnang/lib/creator/context-template.js'
import {observeToolCall, observeToolResult} from '../../integrations/shusheng-qingnang/lib/creator/observations.js'
import {replayTaskObservations, taskFileHandoff, taskVerificationInstructions} from '../../integrations/shusheng-qingnang/lib/creator/verification.js'

const nativePathCheck = {tool:'check_report',pathField:'path',passField:'ok',requiredCriteria:['shape']}
const legacy = {tool:'check_text',inputField:'text',passField:'ok'}
const response = data => ({isError:false,content:[{type:'text',text:JSON.stringify(data)}]})
const original = Buffer.from('\uFEFFtitle,count\r\n示例,12\r\n')

test('declares exactly one checker input form and preserves historical specs', () => {
  const spec={name:'Report verifier',instructions:'Check the generated report.'}
  assert.deepEqual(normalizeSpec({...spec,artifactChecks:[legacy]}).artifactChecks,[legacy])
  assert.deepEqual(normalizeSpec({...spec,artifactChecks:[nativePathCheck]}).artifactChecks,[nativePathCheck])
  assert.throws(()=>normalizeSpec({...spec,artifactChecks:[{...nativePathCheck,inputField:'text'}]}),/exactly one/)
  assert.throws(()=>normalizeSpec({...spec,artifactChecks:[{tool:'bad',passField:'ok'}]}),/exactly one/)
  assert.throws(()=>normalizeSpec({...spec,artifactChecks:[{...nativePathCheck,passField:'artifactSha256'}]}),/file hash/)
  assert.doesNotMatch(taskVerificationInstructions({artifactChecks:[nativePathCheck]}),/exact UTF-8 text/)
  assert.match(taskVerificationInstructions({artifactChecks:[legacy]}),/exact UTF-8 text/)
  assert.match(taskVerificationInstructions({tools:['@deepseek-ai/dsh-tool-fs','@deepseek-ai/dsh-tool-pwsh']}),/task-file-self-check/)
  assert.match(taskVerificationInstructions({tools:['@deepseek-ai/dsh-tool-fs','@deepseek-ai/dsh-tool-pwsh']}),/Do not write a separate verification script file/)
  assert.doesNotMatch(taskVerificationInstructions({tools:['@deepseek-ai/dsh-tool-fs']}),/native shell/)
})

test('reads one task file through native FS and binds result to unmodified bytes and path', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'sagemed-test-artifact-'))
  t.after(async()=>{
    for(const name of ['report.csv','second.csv','events.jsonl']) await fs.rm(path.join(cwd,name),{force:true})
    await fs.rmdir(cwd)
  })
  const {taskContext} = await import('data:text/javascript;base64,'+Buffer.from(CONTEXT_MODULE).toString('base64'))
  const exec={agent:{},signal:new AbortController().signal}
  let reads=0
  const ctx={workingDirectory:{ensure:async()=>cwd},fs:{
    resolve:async file=>file,
    processPath:async file=>file,
    readBytes:async (target,signal,maxBytes)=>{
      assert.equal(maxBytes,32*1024*1024+1)
      assert.equal(signal,exec.signal)
      reads++
      return fs.readFile(target)
    },
  }}
  const task=await taskContext(ctx,exec)
  const file=path.join(cwd,'report.csv')
  await fs.writeFile(file,original)
  await fs.writeFile(path.join(cwd,'second.csv'),original)
  for(const unsafe of ['../other.csv','..\\other.csv',file,'/other.csv','C:other.csv','report.csv:alternate','report.csv\0']) {
    await assert.rejects(()=>task.readArtifact(unsafe),/path/i)
    assert.equal(observeToolCall(nativePathCheck.tool,{path:unsafe},[nativePathCheck]),undefined)
  }
  const {bytes,artifactSha256}=await task.readArtifact('report.csv')
  assert.deepEqual(bytes,original)
  assert.equal(artifactSha256,contentHash(original))
  assert.equal(reads,1)
  const name=nativePathCheck.tool
  const args=JSON.stringify({path:'report.csv'})
  const call={name,callId:'check',status:'completed',observation:observeToolCall(name,args,[nativePathCheck])}
  const message={...response({ok:true,artifactSha256,checks:[{id:'shape',passed:true}]}),toolCallId:call.callId}
  call.observation=observeToolResult(call,message)
  assert.equal(call.observation.artifactCheck.passed,true)
  const second={name:'write',callId:'write',status:'completed',observation:{artifactPath:'second.csv'}}
  const audit = () => auditArtifacts(cwd,[second,call],[],[nativePathCheck])
  const [notChecked,checked]=audit()
  assert.equal(notChecked.status,'not-checked')
  assert.equal(checked.origin,'checker-path')
  assert.equal(checked.status,'checker-passed')
  const ordinaryArtifacts=auditArtifacts(cwd,[second])
  assert.equal(ordinaryArtifacts[0].status,'not-checked')
  const ordinaryDelivery=deliverySummary(ordinaryArtifacts)
  assert.equal(ordinaryDelivery.status,'no-checker-declared')
  assert.deepEqual(ordinaryDelivery.pending,[])
  assert.equal(ordinaryDelivery.next,null)
  assert.equal(deliverySummary([], [nativePathCheck]).status,'not-covered')
  assert.equal(deliverySummary([checked],[nativePathCheck]).status,'declared-checks-passed')
  assert.deepEqual(deliverySummary([notChecked,checked],[nativePathCheck]).pending.map(a=>a.path),['second.csv'])
  const checkResult={kind:'task-file-self-check',path:'second.csv',artifactSha256:contentHash(original),ok:true,
    checks:[{id:'expected-rows',passed:true},{id:'pooled-rate-11.1-percent',passed:true}]}
  const shellCall={name:'pwsh',callId:'self-check',status:'completed'}
  const shell={...shellCall,observation:observeToolResult(shellCall,response(checkResult))}
  const files=auditArtifacts(cwd,[second,shell])
  assert.equal(files[0].selfCheck.status,'matched')
  assert.equal(files[0].origin,'native-tool-input')
  assert.equal(files[0].checkerPassed,false)
  const reqs = ['6-column Markdown table including 局限', 'Write to reports/evidence.md']
  const handoff=taskFileHandoff({status:'completed',cwd, task:{input:'test',requirements:reqs}, diagnostics:{artifacts:files,delivery:deliverySummary(files)}})
  assert.equal(handoff.selfChecks[0].callId,'self-check')
  assert.equal(handoff.declaredChecks,'no-checker-declared')
  assert.deepEqual(handoff.requirements, reqs)
  assert.match(handoff.next, /handoff\.requirements/)
  const fail={...shellCall,callId:'self-check-failed',observation:observeToolResult(shellCall,response({...checkResult,ok:false}))}
  assert.equal(auditArtifacts(cwd,[second,fail])[0].selfCheck.status,'failed')
  assert.equal(auditArtifacts(cwd,[second,shell,fail])[0].selfCheck.status,'conflicting')
  for(const bad of [{...checkResult,path:'../second.csv'}, {...checkResult,artifactSha256:'not-a-hash'}, {...checkResult,checks:[]}]) {
    assert.equal(observeToolResult(shellCall,response(bad))?.fileSelfCheck,undefined)
  }
  assert.equal(observeToolResult(shellCall,{isError:false,content:[{type:'text',text:JSON.stringify(checkResult)+'\n[exit code: 1]'}]})?.fileSelfCheck,undefined)
  await fs.writeFile(path.join(cwd,'second.csv'),'changed since the check')
  assert.equal(auditArtifacts(cwd,[second,shell])[0].selfCheck.status,'file-changed')
  assert.equal(auditArtifacts(cwd,[call],[{name:'report.csv'}],[nativePathCheck])[0].status,'input-modified')
  assert.equal(auditArtifacts(cwd,[call,{...second,observation:{artifactPath:'report.csv'}}],[],[nativePathCheck])[0].origin,'native-tool-input')
  for(const reply of [{ok:true}, {ok:true,artifactSha256:[artifactSha256]}, {ok:true,artifactSha256,checks:[{id:'shape',passed:'true'}]}]) {
    const fresh={...call,observation:observeToolCall(name,args,[nativePathCheck])}
    assert.equal(observeToolResult(fresh,response(reply)).artifactCheck.passed,null)
  }
  const childId='child'
  const eventFile=path.join(cwd,'events.jsonl')
  await fs.writeFile(eventFile,[
    {childId,event:{type:'tool/call',data:{callId:call.callId,name,arguments:args}}},
    {childId,event:{type:'tool/result',data:{message}}},
  ].map(row=>JSON.stringify(row)).join('\n'))
  const replay=replayTaskObservations({cwd,run:{childId,toolCalls:[call]}},[nativePathCheck])
  assert.equal(replay.source,'recorded-native-events')
  assert.deepEqual(replay.calls[0].observation,call.observation)
  await fs.writeFile(file,original.toString().replaceAll('\r\n','\n'))
  assert.equal(audit()[1].status,'no-check-for-final-bytes')
})
