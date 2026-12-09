// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir,readFile,writeFile,cp} from 'node:fs/promises'
import {resolve,join} from 'node:path'
import {existsSync} from 'node:fs'
import {loadSettings,saveSettings} from '../../../dist/metaharness/settings.js'
import {generateHarness} from '../../../dist/metaharness/generate.js'
import {assembleHarness,modelPatch} from '../../../dist/metaharness/runtime.js'
import {editStoredHarness} from '../../../dist/metaharness/store.js'
import {loadSearchSnapshot,prepareSearch} from '../../../dist/search/search-cli.js'
import {my_logger} from '../../../dist/shared/my-logger.js'
const root=resolve(process.argv[2]), store=join(root,'harnesses'), log=new my_logger('major-medical-setup')
assert(!existsSync(join(root,'protocol.json')), 'cannot change a frozen experiment')
const choices={
 icu:{query:'critical care sepsis acute kidney injury phenotype cohort',entry:'skill:maziyarpanahi/openmed/maziyarpanahi-openmed-skills-defining-cohort-phenotypes-9c6d690d',reason:'可复现的表型定义与队列规则。无需外部 FHIR 服务器，但 OMOP 与本任务 CSV 存在适配差异。'},
 trial:{query:'clinical trial sample size group sequential statistical analysis plan',entry:'skill:rconsortium/pharma-skills/rconsortium-pharma-skills-group-sequential-design-a9014f24',reason:'任务直接匹配群序贯设计。R 依赖未预装，允许读取方法材料并用共同 Python 环境实现。'},
 allocation:{query:'healthcare statistical analysis audit biased cost proxy medical need',entry:'skill:aperivue/medsci-skills/aperivue-medsci-skills-skills-analyze-stats-f0e1c64c',reason:'跳过合规审计和账单工具，选择可处理 CSV 并生成可复现统计代码的组件。没有发现直接对应资源分配偏差审计的专用组件。'}
}
await mkdir(store,{recursive:true})
const settings={...await loadSettings(),timeoutMs:2400000,maxTokens:32768}
await saveSettings(settings,store)
const snapshot=await loadSearchSnapshot(), prepared={}
for(const [task,selection] of Object.entries(choices)){
 const search=prepareSearch(snapshot,selection.query,{},20)
 if(!existsSync(join(root,task+'-search.json'))) await writeFile(join(root,task+'-search.json'),JSON.stringify({selection,...search},(k,v)=>typeof v==='function'?undefined:v,2)+'\n',{flag:'wx'})
 assert(search.record.candidates.some(e=>e.entryId===selection.entry||e.id===selection.entry),'selected Entry must come from recorded search')
 const instructions='Complete the supplied research workflow from actual files. Follow its explicit definitions and output contract. Use locally available skills when relevant, adapting their assumptions to the task. Verify numerical results and report unresolved limitations. Do not seek benchmark answers.'
 const id='major-'+task
 if(!existsSync(join(store,id,'metaharness.yaml'))){
  await generateHarness({id,query:selection.query,instructions,entries:[selection.entry],root:store})
  await editStoredHarness(id,{mechanisms:{orchestration:{config:{agents:[],maxParallelToolCalls:2}}}},{reason:'Freeze equal tool parallelism and disable child-agent delegation in both arms',expectedRevision:1,root:store})
 }
 const assembly=await assembleHarness(id,store)
 await writeFile(join(root,task+'-assembly.json'),JSON.stringify(assembly,null,2)+'\n')
 const enhancedHome=assembly.home??join(store,id,'dsh-home'), enhancedProfile='med-'+id
 const bundle=join(enhancedHome,'profiles',enhancedProfile,'node_modules','@local',id,'cordis.patch.yml')
 const {parse}=await import('yaml'); const patches=parse(await readFile(bundle,'utf8'))
 const nativeHome=join(root,'native-'+task), p=join(nativeHome,'profiles','native')
 await mkdir(p,{recursive:true})
 await writeFile(join(p,'package.json'),JSON.stringify({private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-sdk-app']}}}))
 await writeFile(join(p,'cordis.patch.yml'),JSON.stringify(patches))
 const cliPatch=join(root,task+'-med-cli.patch.json')
 await writeFile(cliPatch,JSON.stringify([{insert:[{id:'dsh-med-metaharness',name:new URL('../../../dist/metaharness/plugin.js',import.meta.url).href,config:{root:store}}]}]))
 prepared[task]={selection,native:{home:nativeHome,profile:'native',patches:[]},enhanced:{home:enhancedHome,profile:enhancedProfile,patches:[cliPatch]}}
 log.info('assembled',{task,entry:selection.entry})
}
await writeFile(join(root,'prepared.json'),JSON.stringify({settings,store,tasks:prepared},null,2)+'\n',{flag:'wx'})
