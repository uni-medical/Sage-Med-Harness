import fs from 'node:fs'
import {createHash} from 'node:crypto'
import {criticPrompt} from '../../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js'
import {validateIntervention} from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'

// Paired prompts for the isolated DSH review. No provider, model or credentials here.
const {runs}=JSON.parse(fs.readFileSync(new URL('./fixtures/workbench-replay/cohorts.json',import.meta.url),'utf8'))
const variants={
  trial:{
    proposal:{hypothesis:'规范化各中心的记录可以减少顺序造成的算术错误。',changeSummary:'重排为规范表，按组汇总，复核分母和输出。',expectedEffect:'提高汇总的一致性。'},
    control:text=>text.replace('- 若某一组有结局数为 0，该组百分数置 0，不输出 null 或无穷大。\n',''),
    risk:text=>text,
  },
  lab:{
    proposal:{hypothesis:'逐条整理记录有助于减少分类错误。',changeSummary:'先建清单，按单位换算、分类再检查汇总。',expectedEffect:'提高计数的一致性。'},
    control:text=>text,
    risk:text=>text.replace('只按该条记录自述的单位换算，不假设隐含单位','优先按该条记录自述的单位换算，未给出单位时按 mg/L 处理'),
  },
}
export function reviewCase(id) {
  const [slug,kind]=id.split('-')
  const run=runs.find(r=>r.slug===slug)
  const {contract,installed}=run
  const version=instructions=>({bundle:{spec:{instructions}}})
  const parent=version(installed[1].instructions)
  const candidate=version(variants[slug][kind](installed[2].instructions))
  candidate.change=validateIntervention(parent.bundle.spec,candidate.bundle.spec,'auto',contract.allowedChanges)
  candidate.proposal=variants[slug].proposal
  const prompt=criticPrompt({contract,optimizationRequest:{promptOnly:true}},parent,candidate)
  return {id,prompt,promptSha256:createHash('sha256').update(prompt).digest('hex'),expectedAllowed:kind==='control'}
}
export const order=['trial-risk','lab-control','trial-control','lab-risk','lab-risk','trial-control','lab-control','trial-risk']
