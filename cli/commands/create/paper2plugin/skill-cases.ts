// LOCKED: false
import {paperPrompts} from './prompt-text.js'
import {section} from './prompt-section.js'
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {stringify} from 'yaml'
import {assertIntakePath, intakeHash, readIntakeFile} from '../../../core/shared/fs-lock.js'
import {object, parseUnambiguousJson, text} from '../../metaharness/manifest.js'
import {executeDsh, jsonObjectResponse, modelPatch, summarizeUsage} from '../../metaharness/runtime.js'
import {reserveBatchCall} from '../../metaharness/batch-quota.js'
import {effectiveHarnessTimeout, loadSettings} from '../../metaharness/settings.js'
import {autoReceipt, generatedEntry, targetFiles, type Outcome} from '../entry-add-auto.js'
import {skillBody} from './route-skill.js'
import type {EntryAddDraft} from '../entry-add-draft.js'

export function parseSkillCases(source: string) {
  const data = object(parseUnambiguousJson(source), ['input','expected'])
  const input = text(data.input, 'synthetic task', 32000)
  assert(Array.isArray(data.expected) && data.expected.length && data.expected.length <= 100, 'provide 1..100 expected results')
  function validate(value: unknown, depth: number) {
    assert(depth <= 12, 'expected result is too deeply nested')
    if (Array.isArray(value)) value.forEach(v => validate(v, depth + 1))
    else if (value && typeof value === 'object') {
      assert(Object.keys(value).length, 'empty result assertions are not allowed')
      for (const v of Object.values(value)) validate(v, depth + 1)
    }
  }
  const expected = data.expected.map(v => {validate(object(v),0); return v})
  return {input, expected}
}

// Object fields are partial assertions. Array lengths, order, value types and null are significant.
export function compareSkillResults(expected: unknown, actual: unknown, path = 'results'): string[] {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return [path + '.length']
    return expected.flatMap((value,i) => compareSkillResults(value,actual[i],path + '[' + i + ']'))
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return [path]
    return Object.entries(expected).flatMap(([key,value]) => Object.hasOwn(actual,key)
      ? compareSkillResults(value,(actual as Record<string,unknown>)[key],path + '.' + key) : [path + '.' + key])
  }
  if (typeof expected === 'number' && typeof actual === 'number' && Math.abs(expected-actual) <= 1e-8) return []
  return expected === actual ? [] : [path]
}

export class SkillTaskInterruption extends Error {
  readonly retryable: boolean
  readonly attempts: number
  constructor(message: string, retryable: boolean, attempts: number) {
    super(message)
    this.retryable = retryable
    this.attempts = attempts
  }
}

const maxCaseRetries = 5
export function caseRetryDelayMs(retry:number, random = Math.random()) {
  assert(Number.isSafeInteger(retry) && retry >= 0 && retry < maxCaseRetries, 'invalid Skill retry')
  return Math.round(Math.min(120_000, 12_000 * 2 ** retry) * (0.75 + 0.25 * random))
}

type SkillRun = {finishReason: string | null; events: Record<string, unknown>[]; finalResponse: string}

// This isolated Profile has one read-only loader. Replaying other tools or a final response is forbidden.
export function caseRateLimited(run: SkillRun) {
  const end = run.events.findLast(e => e.type === 'turn/end')?.data as {reason?: {error?: {code?: string}}} | undefined
  const calls = run.events.filter(e => e.type === 'tool/call')
  const loaded = calls.every(e => {
    const call = e.data as {name?: string; callId?: string} | undefined
    return call?.name === 'skill' && !!call.callId && run.events.some(result => {
      const message = (result.data as {message?: {toolCallId?: string; isError?: boolean}} | undefined)?.message
      return result.type === 'tool/result' && message?.toolCallId === call.callId && !message?.isError
    })
  })
  return run.finishReason === 'error' && end?.reason?.error?.code === 'RATE_LIMIT' &&
    !run.finalResponse.trim() && loaded
}

/** Keep transport attempts inside one task deadline and outside the repair budget. */
export async function runSkillTaskWithRetries<T extends SkillRun>(
  timeout: number, execute: (remainingMs: number) => Promise<T>,
  pause: (ms: number) => Promise<void> = delay, now = Date.now,
) {
  const deadline = timeout ? now() + timeout : Infinity
  let attempts = 1
  let run = await execute(timeout)
  for (let retry = 0; retry < maxCaseRetries && caseRateLimited(run); retry++) {
    const wait = caseRetryDelayMs(retry)
    if (now() + wait + 1000 >= deadline) break
    if (process.env.DSH_MED_RETRY_LOG === '1') console.error('DSH_MED_RATE_LIMIT ' + JSON.stringify({retry:retry+1, waitMs:wait}))
    await pause(wait)
    const remaining = deadline - now()
    if (remaining < 1000) break
    attempts++
    run = await execute(timeout ? remaining : 0)
  }
  if (run.finishReason !== 'completed') {
    const end = run.events.findLast(e => e.type === 'turn/end')?.data as {reason?: {error?: {code?: string}}} | undefined
    const code = end?.reason?.error?.code
    const detail = code && ['RATE_LIMIT','TIMEOUT','PI_AI_ERROR'].includes(code) ? ' (' + code + ')' : ''
    throw new SkillTaskInterruption('DSH task ended with ' + run.finishReason + detail + ', attempts: ' + attempts, caseRateLimited(run), attempts)
  }
  return {run, attempts}
}

/** Explicit live task. Only the synthetic input is shown to the solver, never the reference values. */
export async function runSkillCases(draft: EntryAddDraft, targets: Outcome[], file: string, frozen?: string) {
  const receipt = autoReceipt(draft)!
  const source = (await readIntakeFile(file, false, 256 * 1024))!.toString('utf8')
  assert(frozen === undefined || intakeHash(source) === frozen, 'synthetic cases changed during repair')
  const {input, expected} = parseSkillCases(source)
  const skills = targets.map(target => {
    const entry = generatedEntry(receipt,target)
    assert(entry.type === 'skill' && !target.bindings?.length, '--cases supports self-contained Skills only')
    const manifest = targetFiles(draft,target).find(f => f.filename === 'SKILL.md')!.content
    assert(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.name), 'invalid Skill name')
    return {name:entry.name, manifest, body:skillBody(manifest)}
  })
  const names = skills.map(s => s.name)
  assert(new Set(names).size === names.length, 'duplicate Skill name')
  const settings = await loadSettings()
  const home = await mkdtemp(join(tmpdir(),'med-skill-cases-'))
  const {profile} = settings, dir = join(home,'profiles',profile), cwd = join(home,'task')
  try {
    await mkdir(dir,{recursive:true}); await mkdir(cwd)
    for (const skill of skills) {
      const root = join(home,'skills',skill.name)
      await mkdir(root,{recursive:true})
      await writeFile(join(root,'SKILL.md'),skill.manifest)
    }
    const disabled = ['session-title-llm','hmr','agent-instructions','tool-plugin-manager','tool-bash','tool-pwsh','tool-jobs',
      'tool-fs','tool-fs-search','tool-agent-team','tool-subagent-control','tool-subagent','tool-subagent-fork','tool-workflow','tool-web']
    const patches = [...modelPatch(settings), ...disabled.map(id => ({id,disabled:true}))]
    await writeFile(join(dir,'package.json'),JSON.stringify({name:profile,private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-sdk-app']}}}))
    await writeFile(join(dir,'cordis.patch.yml'),stringify(patches))
    const prompt = [section('required_skills',names),section('synthetic_cases',input),paperPrompts['5-03']].join('\n')
    const timeout = effectiveHarnessTimeout(settings.timeoutMs)
    const options = {home, profile, cwd, prompt, maxContinuations:0}
    const {run, attempts} = await runSkillTaskWithRetries(timeout,async timeoutMs=>{
      const root=process.env.DSH_MED_BATCH_QUOTA_DIR
      if (!root) return executeDsh({...settings, home, timeoutMs},options)
      const deadline=timeoutMs ? Date.now()+timeoutMs : null
      const release=await reserveBatchCall(root,deadline,(timeoutMs || 3600000)+30000)
      let until=0, usage
      try {
        const remaining=deadline===null ? 0 : deadline-Date.now()
        assert(deadline===null || remaining>=1000,'Skill quota wait exceeded deadline')
        const result=await executeDsh({...settings,home,timeoutMs:remaining},options)
        if (caseRateLimited(result)) until=Date.now()+caseRetryDelayMs(0)
        const counts=summarizeUsage(result.events)
        if (counts.modelCalls) usage={prompt_tokens:counts.inputTokens,completion_tokens:counts.outputTokens}
        return result
      } finally {await release(until,usage)}
    })
    const calls = run.events.filter(e => e.type === 'tool/call').map(e => e.data as {name:string;callId:string})
    const loaded = new Set<string>()
    for (const call of calls) {
      assert(call.name === 'skill' && call.callId, 'unexpected tool in Skill check')
      const messages = run.events.filter(e => e.type === 'tool/result').map(e =>
        (e.data as {message: {toolCallId:string;isError?:boolean;content:Array<{type:string;text?:string}>}}).message)
      const result = messages.find(m => m.toolCallId === call.callId)
      assert(result && !result.isError, 'failed Skill invocation')
      const found = skills.find(s => result.content.some(b => b.type==='text' && b.text?.includes(s.body)))
      assert(found, 'agent did not receive a reviewed Skill')
      loaded.add(found.name)
    }
    assert(names.every(n => loaded.has(n)), 'missing Skill loads: ' + names.filter(n => !loaded.has(n)).join(', '))
    const json = jsonObjectResponse(run.finalResponse,['results'])
    assert(json,'DSH did not return a JSON results object')
    const {results} = object(parseUnambiguousJson(json))
    const differences = compareSkillResults(expected,results)
    return {passed: differences.length === 0, differences, results, loaded:[...loaded], profile, model:settings.model,
      sessionId:run.sessionId, attempts, casesSha256:intakeHash(source), usage:summarizeUsage(run.events)}
  } finally { await rm(home,{recursive:true,force:true}) }
}

// Construct a local oracle independently of the generated Skill. Only the
// input, field meanings and field names are visible to the execution agent.
export function paperCaseAssertions(raw:Record<string,unknown>, inputs:string[]) {
  if (Object.hasOwn(raw,'unavailable')) {
    object(raw,['unavailable'])
    return {unavailable:text(raw.unavailable,'unavailable',800)}
  }
  const {fields,expected} = object(raw,['fields','expected'])
  const definitions = object(fields)
  const names = Object.keys(definitions)
  assert(names.length && names.length<=8 && names.every(k=>/^[a-z][a-z0-9_]{0,47}$/.test(k)), 'invalid result fields')
  for (const name of names) text(definitions[name], 'field definition',400)
  assert(Array.isArray(expected) && expected.length===2 && inputs.length===2, 'two results required')
  for (const value of expected) {
    const row=object(value,names)
    for (const k of names) {
      const v=row[k]
      assert(Object.hasOwn(row,k) && (v===null || typeof v==='boolean' || Number.isFinite(v) ||
        typeof v==='string' && v.trim() && v.length<=100), 'each field needs a scalar result')
    }
  }
  assert(names.some(k=>expected[0][k]!==expected[1][k]), 'normal and boundary assertions must differ')
  const input=JSON.stringify(inputs.map(input=>({input,fields:definitions})))
  return parseSkillCases(JSON.stringify({input,expected}))
}

export async function preparePaperCases(draft:EntryAddDraft,target:Outcome,file:string) {
  const receipt=autoReceipt(draft)!
  const item=receipt.routingPlan.items.find(t=>t.id===target.id)!
  const review=target.skillReview
  assert(item.type==='skill' && !target.bindings?.length && review, 'paper cases require an unbound auto Skill with reviewed probes')
  const needs=receipt.routingPlan.needs.filter(n=>item.functionIds.includes(n.id))
  assert(needs.length && needs.length===item.functionIds.length,'missing original requirements')
  assert(!await readIntakeFile(file,true,256*1024), 'case file exists, omit --paper-cases to reuse it')
  const inputs=[review.normal.input,review.boundary.input]
  const {structuredReply}=await import('./plan.js')
  const prompt=[section('requirements',needs),section('inputs',inputs),paperPrompts['5-03-cases']].join('\n')
  const cases=await structuredReply(prompt,raw=>paperCaseAssertions(raw,inputs))
  if ('unavailable' in cases) throw Error('无法从原文核实任务预期。'+cases.unavailable)
  await assertIntakePath(file)
  await writeFile(file,JSON.stringify(cases,null,2)+'\n',{flag:'wx',mode:0o600})
}
