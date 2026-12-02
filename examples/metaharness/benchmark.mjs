// LOCKED: false
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, readFile, writeFile, copyFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {loadSettings} from '../../dist/metaharness/settings.js'
import {modelPatch,executeDsh,assembleHarness,runHarness} from '../../dist/metaharness/runtime.js'
import {generateHarness,searchHarnessEntries,resolveHarnessEntries} from '../../dist/metaharness/generate.js'
import {recordHarnessFeedback} from '../../dist/metaharness/feedback.js'
import {editStoredHarness} from '../../dist/metaharness/store.js'

import {evaluate} from './cohort/reference.mjs'

async function save(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n',{flag:'wx'})}

const args=process.argv.slice(2), options=new Map()
for(let i=0;i<args.length;i+=2){assert(['--out','--entry','--id'].includes(args[i])&&args[i+1],'usage: --out DIR --entry ENTRY_ID [--id ID]');assert(!options.has(args[i]),'duplicate option');options.set(args[i],args[i+1])}
assert(options.has('--out')&&options.has('--entry'),'--out and --entry are required')
const out=resolve(options.get('--out')),reference=options.get('--entry'), id=options.get('--id')??'cohort-benchmark'
const settings=await loadSettings(),selected=await resolveHarnessEntries([reference])
assert(selected.entries[0].install.source.startsWith('user-plugin:'),'benchmark expects an admitted generated Plugin Entry')
await mkdir(out,{recursive:false})
const sample=fileURLToPath(new URL('./cohort/',import.meta.url)), task=await readFile(join(sample,'task.md'),'utf8'), data=await readFile(join(sample,'data.json'))
await save(join(out,'protocol.json'),{schemaVersion:1,task:'synthetic-ehr-cohort-audit',model:settings.model,dshVersion:'0.2.2-rc.2',baseProfile:'sdk',maxTokensPerCall:settings.maxTokens,timeoutMs:settings.timeoutMs,permissionMode:process.env.DSH_PERMISSION_MODE??'workspace-write',dataSha256:createHash('sha256').update(data).digest('hex'),promptSha256:createHash('sha256').update(task).digest('hex'),entry:reference,unitTests:'passed at Entry admission',buildUsage:null,scoring:'9 pre-specified fields, numeric tolerance 1e-6',preparation:'operator supplies task specification, Agent-generated plugin and tests',createdAt:new Date().toISOString()})
await save(join(out,'search.json'),await searchHarnessEntries('EHR cohort creatinine readmission data quality'))
await generateHarness({id,query:'合成 EHR 队列时间窗与数据质量审计',instructions:task,gaps:[],entries:[reference]})
const reviewPatch=JSON.parse(await readFile(fileURLToPath(new URL('./mechanism.patch.json',import.meta.url)),'utf8'))
reviewPatch.review.checks=['Independent reference: all nine fields, time windows and denominators must match','Inspect actual tool errors and execution diagnostics']
await editStoredHarness(id,reviewPatch,{reason:'Apply documented mechanism edit and pre-execution review before paired evaluation',expectedRevision:1})
const assembly=await assembleHarness(id);await save(join(out,'assembly.json'),assembly)
const home=join(out,'native-home'), profile=join(home,'profiles','native')
await mkdir(profile,{recursive:true})
await save(join(profile,'package.json'),{name:'dsh-profile-native',private:true,dependencies:{},dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-sdk-app']}}})
await writeFile(join(profile,'cordis.patch.yml'),JSON.stringify([...modelPatch(settings),{id:'agent-loop',config:{agents:[],maxParallelToolCalls:2}}],null,2))
const results={}
for(const arm of ['native','enhanced']){
 const cwd=join(out,arm);await mkdir(cwd)
 await copyFile(join(sample,'data.json'),join(cwd,'data.json'));await writeFile(join(cwd,'task.md'),task)
 console.log(JSON.stringify({stage:'start',arm}))
 const result=arm==='native'?await executeDsh(settings,{home,profile:'native',cwd,prompt:task}):await runHarness(id,{cwd,prompt:task})
 await save(join(out,arm+'-run.json'),result)
 const score=await evaluate(join(cwd,'answer.json'));await save(join(out,arm+'-score.json'),score)
 results[arm]={usage:result.usage,elapsedMs:result.elapsedMs,score,finishReason:result.finishReason??result.status}
 if(arm==='enhanced'){
  const errors=result.capabilityVerification.toolErrors, outcome=score.complete?(errors.length?'partial':'pass'):'fail'
  const satisfied=outcome==='pass'&&result.status==='completed'&&result.efficiency.status==='within-observed-limits'
  await save(join(out,'feedback.json'),await recordHarnessFeedback(id,{runId:result.runId,outcome,evidence:`Independent reference matched ${score.passed}/${score.total} fields. Runtime recorded ${errors.length} tool errors. Inspect component evidence separately from final accuracy.`,improvement:outcome==='pass'?'Test unseen cohorts before broader reuse.':'Review failed calls and mismatched fields. Quarantine a plugin only after attributing the failure.',decision:{action:'stop',target:'harness',mechanisms:[],reason:'This fixed paired protocol does not include an adaptive rerun; preserve all unresolved quality or efficiency findings.',stopReason:satisfied?'satisfied':'budget-exhausted'}}))
 }
 console.log(JSON.stringify({stage:'complete',arm,usage:result.usage,passed:score.passed,total:score.total}))
}
const build=null // Generation cost is recorded in metaharness edit add draft research and _model-calls, not inferred from Entry reuse.
await save(join(out,'summary.json'),{schemaVersion:1,results,buildUsage:build,enhancedColdTotalTokens:build?build.totalTokens+results.enhanced.usage.totalTokens:null,enhancedReuseTotalTokens:results.enhanced.usage.totalTokens,limits:['One synthetic task and one run per arm','Operator supplied specification and selected paper','Generated unit tests are supplemented by independent task scoring','Generation usage must be collected separately from Entry add history; cold total is unavailable here','Build preflight/debugging runs are outside this paired protocol','No clinical, statistical-significance or broad benchmark claim']})
console.log(JSON.stringify({stage:'done',directory:out}))
