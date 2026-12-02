// LOCKED: false
import {readFile,writeFile,appendFile} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
const config=JSON.parse(await readFile(process.argv[2],'utf8'))
const {settings,home,profile,cwd,patches,evidence,cli}=config
const {DeepSeekHarness}=await import(pathToFileURL(settings.runtime+'/node_modules/@deepseek-ai/dsh-sdk-client/lib/index.js'))
const {summarizeUsage}=await import(pathToFileURL(cli+'/dist/metaharness/runtime.js'))
const harness=new DeepSeekHarness({dshBin:settings.runtime+'/node_modules/@deepseek-ai/dsh/lib/bin.js',profile,dshHome:home,processCwd:cwd,cwd,provider:'medical-model',model:settings.model,maxTokens:settings.maxTokens,initializeTimeoutMs:60000,...(settings.timeoutMs===0?{}:{requestTimeoutMs:settings.timeoutMs}),patches,env:{...process.env,DSH_MED_DEPTH:'1'}})
const started=Date.now(), notifications=[]
let timeout, result
try{
 const execution=harness.run(await readFile(config.promptFile??cwd+'/task.md','utf8'),{onNotification:n=>{notifications.push(n);appendFile(evidence+'/notifications.jsonl',JSON.stringify(n)+'\n').catch(()=>{})}})
 result=settings.timeoutMs===0?await execution:await Promise.race([
  execution,
  new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error(`Pre-specified ${settings.timeoutMs/1000}s wall-clock limit`)),settings.timeoutMs)})
 ])
}catch(error){result={finishReason:'error',error:String(error),events:notifications.filter(n=>n.method==='session.event').map(n=>n.params.event)}}
finally{clearTimeout(timeout);await harness.close()}
await writeFile(evidence+'/result.json',JSON.stringify({...result,usage:summarizeUsage(result.events),elapsedMs:Date.now()-started},null,2)+'\n')
console.log(JSON.stringify({finishReason:result.finishReason,usage:summarizeUsage(result.events),elapsedMs:Date.now()-started}))
