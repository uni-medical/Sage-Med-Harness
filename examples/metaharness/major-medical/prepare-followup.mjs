// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir,readFile,writeFile,cp} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {modelPatch} from '../../../dist/metaharness/runtime.js'
const primary=resolve(process.argv[2]),root=join(primary,'budget-followup')
const prepared=JSON.parse(await readFile(join(primary,'prepared.json'),'utf8'))
const previousMaxTokens=prepared.settings.maxTokens
prepared.settings.maxTokens=previousMaxTokens*2
assert(Number.isSafeInteger(prepared.settings.maxTokens)&&prepared.settings.maxTokens<=65536,'doubled output limit exceeds supported settings')
await mkdir(root)
const patch=join(root,'larger-output.patch.json')
await writeFile(patch,JSON.stringify(modelPatch(prepared.settings),null,2)+'\n')
for(const arm of ['native','enhanced']) prepared.tasks.trial[arm].patches.push(patch)
for(const name of ['inputs','gold','reference-audit.json','scorer-checks.json','input-manifest.json','.gitignore']) await cp(join(primary,name),join(root,name),{recursive:true})
await writeFile(join(root,'prepared.json'),JSON.stringify(prepared,null,2)+'\n')
await writeFile(join(root,'protocol.json'),JSON.stringify({_locked:false,frozenAt:new Date().toISOString(),kind:'output-budget-sensitivity',tasks:['trial'],repeats:1,
 primary,trigger:'Operator-requested optional output-budget comparison',
 changes:{maxOutputTokensPerCall:{from:previousMaxTokens,to:prepared.settings.maxTokens}},wallClockMs:prepared.settings.timeoutMs,unchanged:['model','task inputs and prompt','selected Entry','base system patch','permissions','wall-clock limit'],
 order:['trial-r1-native','trial-r1-enhanced'],interpretation:'One additional paired observation, not a replacement for the original 12 runs'},null,2)+'\n')
console.log(root)
