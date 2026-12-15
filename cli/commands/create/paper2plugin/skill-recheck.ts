// LOCKED: false
import assert from 'node:assert/strict'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {autoReceipt, targetFiles, type Outcome} from '../entry-add-auto.js'
import {reviseEntryAddDraft, type EntryAddDraft} from '../entry-add-draft.js'
import {structuredReply} from './plan.js'
import {readRuleReview, ruleReviewPrompt} from './plan-review.js'
import {routeSources} from './route-sources.js'
import {admissionLoop, maxProposals} from './admission-loop.js'
import {runSkillCases, SkillTaskInterruption} from './skill-cases.js'

function instructions(draft: EntryAddDraft, target: Outcome) {
  const skill = targetFiles(draft, target).find(f => f.filename === 'SKILL.md')
  assert(skill, 'missing Skill')
  return skill.content
}

/** A change to reviewed instructions produces a child draft. The expected results never go to the model. */
export async function recheckSkill(initial: EntryAddDraft, selected: Outcome, file: string, limit: number) {
  let draft = initial, target = selected
  const seen = new Set([intakeHash(instructions(initial, selected))])
  const history: Array<{draftId:string; differences:string[]; sessionId:string; attempts:number; proposals:string[]; review?:ReturnType<typeof readRuleReview>}> = []
  let frozen: string | undefined, beforeSteps: string[] | undefined
  return admissionLoop(limit, async (round, exhausted) => {
    let taskCheck
    try {taskCheck = await runSkillCases(draft, [target], file, frozen)}
    catch (error) {
      if (!(error instanceof SkillTaskInterruption)) throw error
      return {draft, target, taskCheck:undefined, repair:{status:'interrupted' as const, maxRounds:limit,
        actualRechecks:Math.max(0, round - 1), history, reason:error.message, retryable:error.retryable, attempts:error.attempts}}
    }
    frozen = taskCheck.casesSha256
    const proposals: string[] = []
    history.push({draftId:draft.draftId, differences:taskCheck.differences, sessionId:taskCheck.sessionId, attempts:taskCheck.attempts, proposals})
    const finish = (status: 'passed' | 'no-progress' | 'exhausted') =>
      ({draft, target, taskCheck, repair:{status, maxRounds:limit, actualRechecks:round, history}})
    if (taskCheck.passed) return finish('passed')
    if (exhausted) return finish('exhausted')
    const {differences} = taskCheck
    const previous = history.slice(0, -1).findLast(h => h.differences.some(key => differences.includes(key)))?.review
    const last = history.at(-2)
    const added = last ? differences.filter(key => !last.differences.includes(key)) : []
    const paths = (keys:string[]) => keys.slice(0,12).map(path => path.slice(0,80))
    const fields = paths(differences)
    const plan = autoReceipt(draft)!.routingPlan.items.find(t => t.id === target.id)!
    const {prompt, passages} = ruleReviewPrompt({
      query:draft.query, sources:routeSources(draft.paper!).sources, steps:plan.skill!.steps,
      instructions:instructions(draft, target), fields,
      ...(added.length && beforeSteps ? {regression:{fields:paths(added), beforeSteps}} : {}),
      ...(previous && previous.cause !== 'unclear' ? {previous:previous.rule} : {}),
    })
    const review = await structuredReply(prompt, (raw, last) => {
      try {return readRuleReview(raw, passages)}
      catch (error) {
        if (!last) throw error
        return {cause:'unclear', reason:'复核意见或引文未通过校验，未采用本次修正。'} as const
      }
    })
    history.at(-1)!.review = review
    if (review.cause === 'unclear') return finish('no-progress')
    for (let attempt = 0; attempt < maxProposals; attempt++) {
      const feedback = '以下自动复核意见只作待验证的假设。核对原文引文和反例后再修订，保留原任务和所有未受影响的要求。' +
        '只修复失败字段，保留未失败字段的原有规则，禁止扩大前提或合并不同输出。' +
        '在目标 evidence 中引用直接说明该字段的材料。禁止硬编码测试数据或修改测试。' +
        (attempt ? '上次未得到可重验的新正文，请给出不同的有效修订。' : '') + JSON.stringify({fields, newFailures:paths(added), review})
      const next = (await reviseEntryAddDraft(draft.draftId, feedback, undefined, target.id, initial.feedback)).draft
      proposals.push(next.draftId)
      const receipt = autoReceipt(next)
      const outcome = receipt?.outcomes.find(o => o.id === target.id)
      if (!outcome || outcome.outcome !== 'generated' || outcome.bindings?.length) continue
      const hash = intakeHash(instructions(next, outcome))
      if (seen.has(hash)) continue
      seen.add(hash)
      beforeSteps = plan.skill!.steps
      draft = next
      target = outcome
      return
    }
    return finish('no-progress')
  })
}
