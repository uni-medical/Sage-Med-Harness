// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {existsSync} from 'node:fs'
import {loadSettings} from '../../../dist/metaharness/settings.js'
import {generateHarness} from '../../../dist/metaharness/generate.js'
import {editStoredHarness} from '../../../dist/metaharness/store.js'
import {mechanismPatch,modelPatch,hostCompactionPatch} from '../../../dist/metaharness/runtime.js'

const root=resolve(process.argv[2]), settings={...await loadSettings(),maxTokens:32768,timeoutMs:2400000}
assert(!existsSync(join(root,'protocol.json'))&&!existsSync(join(root,'prepared.json')),'experiment already prepared or frozen')
const scaffold=join(root,'scaffold')
await generateHarness({id:'comparison-base',query:'Complete the supplied medical research workflow',instructions:'Complete the supplied research workflow from actual files. Follow its explicit definitions and output contract. Use locally available skills when relevant, adapting their assumptions to the task. Verify numerical results and report unresolved limitations. Do not seek benchmark answers.',root:scaffold})
const manifest=await editStoredHarness('comparison-base',{mechanisms:{orchestration:{config:{agents:[],maxParallelToolCalls:2}}}},{reason:'Same native base for both arms; ecosystem orchestration is the enhanced intervention',expectedRevision:1,root:scaffold})
const patch=[...modelPatch(settings),...await mechanismPatch(manifest,settings,scaffold),...await hostCompactionPatch(settings)]
const home=join(root,'base-home'),profile='comparison',directory=join(home,'profiles',profile)
await mkdir(directory,{recursive:true})
await writeFile(join(directory,'package.json'),JSON.stringify({private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-sdk-app']}}}))
await writeFile(join(directory,'cordis.patch.yml'),JSON.stringify(patch))
const tasks=Object.fromEntries(['icu','trial','allocation'].map(task=>[task,{native:{home,profile,patches:[]},enhanced:{home,profile,patches:[]}}]))
await writeFile(join(root,'prepared.json'),JSON.stringify({_locked:false,mode:'agentic',settings,tasks},null,2)+'\n',{flag:'wx'})
console.log(JSON.stringify({mode:'agentic',tasks:Object.keys(tasks),maxTokens:settings.maxTokens,timeoutMs:settings.timeoutMs,preselectedEntries:0}))
