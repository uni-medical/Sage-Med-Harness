// LOCKED: false
import assert from 'node:assert/strict'
import {AsyncLocalStorage} from 'node:async_hooks'
import {randomUUID} from 'node:crypto'
import {assertIntakePath,intakeChild,intakeHash,readIntakeFile} from '../../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {object,parseUnambiguousJson} from '../../metaharness/manifest.js'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {stringify} from 'yaml'
import {DshTurnDeadline, executeDsh, interruptedDshStream, modelPatch, summarizeUsage} from '../../metaharness/runtime.js'
import {skillResourceDirectory} from '../../metaharness/participation.js'
import {BatchQuotaPause,ProviderQuotaPause,ProviderAuthPause,reserveBatchCall,requireModelKey,type ProviderStop} from '../../metaharness/batch-quota.js'
import {effectiveHarnessTimeout, loadSettings, parseSettings, type HarnessSettings, type ModelUsage} from '../../metaharness/settings.js'
import {atomicWrite} from '../../metaharness/store.js'
import {batchCaseAuthor,caseAuthorBatchActive,verifyCaseAuthorBatchRecord,type CaseAuthorBatchRef,type CheckAuthorPhase} from './case-author-batch.js'

export class DshTaskInterruption extends Error {
  readonly retryable: boolean
  readonly attempts: number
  get truncated() {return this.kind==='truncated'}
  constructor(message: string, retryable: boolean, attempts: number,
    readonly kind:'quota'|'provider-quota'|'provider-auth'|'timeout'|'rate-limit'|'truncated'|'provider') {
    super(message)
    this.retryable = retryable
    this.attempts = attempts
  }
}

export interface PendingRuleReview {
  scopeSha256:string
  receiptSha256:string
  casesSha256:string
  deliverySha256:string
  sessionId:string
  completedReviews:number
}

// The task already produced an actual delivery. Only its independent
// measurement is interrupted; keep the completed execution available.
export class SkillRuleReviewInterruption extends Error {
  readonly kind:DshTaskInterruption['kind']|'rule-review'
  readonly retryable:boolean
  readonly attempts:number
  constructor(cause:DshTaskInterruption|{kind:'rule-review';message:string;retryable:boolean;attempts:number},readonly pending:PendingRuleReview) {
    super('已保存实际交付物，独立验收待继续。'+cause.message)
    this.kind=cause.kind
    this.retryable=cause.retryable
    this.attempts=cause.attempts
  }
}

// Preserve a failed invocation as an actual, non-retryable observation.
// A scope violation is distinct from an unsuccessful read-only Skill load.
export class SkillExecutionInterruption extends Error {
  readonly retryable=false
  constructor(message:string,readonly attempts:number,readonly kind:'skill-load'|'skill-scope'='skill-load') {super(message)}
}

const maxDshRetries = 5
export function dshRetryDelayMs(retry:number, random = Math.random()) {
  assert(Number.isSafeInteger(retry) && retry >= 0 && retry < maxDshRetries, 'invalid DSH retry')
  return Math.round(Math.min(120_000, 12_000 * 2 ** retry) * (0.75 + 0.25 * random))
}

type DshRun = {finishReason: string | null; events: Record<string, unknown>[]; finalResponse: string}

function turnError(run:DshRun) {
  if(run.finishReason!=='error')return
  const end=run.events.findLast(e=>e.type==='turn/end')?.data as {reason?:{kind?:unknown;error?:{code?:unknown;message?:unknown}}}|undefined
  return end?.reason
}
function turnErrorCode(run:DshRun) {
  return turnError(run)?.error?.code
}

function providerStop(code:unknown):ProviderStop {
  if(code==='AUTH')return 'auth'
  return code==='QUOTA'||code==='ACCOUNT_QUOTA'
}

function rateLimitNotices(events:DshRun['events']) {
  return events.flatMap(event=>{
    if(event.type!=='llm/retry')return []
    const data=event.data as {provider?:unknown;retryId?:unknown;retry?:unknown;delayMs?:unknown;failure?:{code?:unknown}}|undefined
    if(data?.provider!=='medical-model' || data.failure?.code!=='RATE_LIMIT')return []
    assert(typeof data.retryId==='string' && data.retryId && Number.isSafeInteger(data.retry) &&
      typeof data.delayMs==='number' && Number.isFinite(data.delayMs) && data.delayMs>0,
      'invalid native rate-limit retry event')
    return [{retryId:data.retryId,retry:data.retry,delayMs:Math.min(120000,Math.ceil(data.delayMs))}]
  })
}

// A fresh session must never repeat a previous action or discard a partial
// answer. The separately attested Skill loader exception is rate-limit only.
function emptyStreamFailure(run:DshRun) {
  const reason=turnError(run)
  if (reason?.kind!=='error' || run.finalResponse.trim()) return false
  const code=reason.error?.code
  if (code!=='SERVER' && code!=='TRANSPORT' && code!=='EMPTY_RESPONSE' && !interruptedDshStream(reason)) return false
  return run.events.filter(e=>e.type==='turn/end').length===1 &&
    !run.events.some(e=>e.type==='assistant/message' || e.type==='compaction/summary' ||
      typeof e.type==='string' && e.type.startsWith('tool/'))
}

// This isolated Profile has one read-only loader. Replaying other tools or a final response is forbidden.
export function dshRateLimited(run: DshRun) {
  if (turnErrorCode(run)!=='RATE_LIMIT' || run.finalResponse.trim()) return false
  const seen=new Set<string>(), pending=new Set<string>()
  for (const event of run.events) {
    if (event.type==='tool/call') {
      const call=event.data as {name?:string;callId?:string} | undefined
      if (call?.name!=='skill' || typeof call.callId!=='string' || !call.callId || seen.has(call.callId)) return false
      seen.add(call.callId)
      pending.add(call.callId)
    }
    if (event.type==='tool/result') {
      const result=(event.data as {message?:{toolCallId?:string;isError?:boolean}} | undefined)?.message
      if (result?.isError || !result?.toolCallId || !pending.delete(result.toolCallId)) return false
    }
  }
  return pending.size===0
}

// A local budget can run out between two transport attempts. Preserve
// their order, without forwarding provider messages or arbitrary codes.
const budgetReasons=new Set(['batch request budget reached','batch token budget reached'])
const retryCodes=new Set(['RATE_LIMIT','SERVER','TRANSPORT','EMPTY_RESPONSE','TIMEOUT','PI_AI_ERROR'])
const priorAttempts=', prior attempts: '
export function dshBudgetPause(message:unknown) {
  if(typeof message!=='string'||message.length>200)return false
  if(budgetReasons.has(message))return true
  const [reason,prior,...extra]=message.split(priorAttempts)
  if(extra.length||!prior||!budgetReasons.has(reason!))return false
  const codes=prior.split(' -> ')
  return codes.length<=maxDshRetries&&codes.every(code=>retryCodes.has(code))
}

/** Keep transport attempts inside one task deadline and outside the repair budget. */
export async function runDshTaskWithRetries<T extends DshRun>(
  timeout: number, execute: (remainingMs: number, cooldownMs: number) => Promise<T>,
  pause: (ms: number) => Promise<void> = delay, now = Date.now, nativeRateRetry:boolean|(()=>boolean)=false,
) {
  const deadline = timeout ? now() + timeout : Infinity
  let attempts = 0, wait = 0
  const history:string[]=[]
  async function request(ms:number) {
    try {
      // Share one jittered delay with the other workers even on the last
      // allowed call. A later retry must not reset the batch to 12 seconds.
      wait=dshRetryDelayMs(Math.min(attempts,maxDshRetries-1))
      const result=await execute(ms,wait)
      attempts++
      return result
    } catch (error) {
      if (error instanceof DshTurnDeadline) throw new DshTaskInterruption(error.message,true,attempts+1,'timeout')
      if (error instanceof ProviderAuthPause) throw new DshTaskInterruption(error.message,true,attempts,'provider-auth')
      if (error instanceof ProviderQuotaPause) throw new DshTaskInterruption(error.message,true,attempts,'provider-quota')
      if (error instanceof BatchQuotaPause) {
        const summary=history.length&&budgetReasons.has(error.message)?priorAttempts+history.join(' -> '):''
        throw new DshTaskInterruption(error.message+summary,true,attempts,'quota')
      }
      throw error
    }
  }
  let run = await request(timeout)
  for (let retry = 0; retry < maxDshRetries; retry++) {
    const limited=dshRateLimited(run)
    if(limited && (typeof nativeRateRetry==='function'?nativeRateRetry():nativeRateRetry))break
    if (!limited && !emptyStreamFailure(run)) break
    if (now() + wait + 1000 >= deadline) break
    if (process.env.DSH_MED_RETRY_LOG === '1') {
      const data={retry:retry+1, waitMs:wait}
      console.error(limited ? 'DSH_MED_RATE_LIMIT ' + JSON.stringify(data) :
        JSON.stringify({level:'info',scope:'entry_add',event:'stream_retry',data:{...data,code:turnErrorCode(run)}}))
    }
    await pause(wait)
    const remaining = deadline - now()
    if (remaining < 1000) break
    const code=turnErrorCode(run)
    if(typeof code==='string'&&retryCodes.has(code))history.push(code)
    run = await request(timeout ? remaining : 0)
  }
  if (run.finishReason !== 'completed') {
    const code = turnErrorCode(run)
    const stop=providerStop(code)
    if(stop) {
      // A rejected request can be resumed after replenishment. A partial
      // response or executed tool must be reviewed before any replay.
      const clean=!run.finalResponse.trim() && !run.events.some(e=>e.type==='tool/call'||e.type==='tool/result')
      const pause=stop==='auth'?new ProviderAuthPause():new ProviderQuotaPause()
      throw new DshTaskInterruption(pause.message+(clean?'':' (review incomplete turn)'),clean,attempts,stop==='auth'?'provider-auth':'provider-quota')
    }
    const detail = typeof code==='string' && ['RATE_LIMIT','TIMEOUT','PI_AI_ERROR','SERVER','TRANSPORT','CONTEXT_WINDOW_EXCEEDED','EMPTY_RESPONSE'].includes(code) ? ' (' + code + ')' : ''
    const limited=dshRateLimited(run)
    const kind=run.finishReason==='max-tokens' ? 'truncated' : limited ? 'rate-limit' : code==='TIMEOUT' ? 'timeout' : 'provider'
    throw new DshTaskInterruption('DSH task ended with ' + run.finishReason + detail + ', attempts: ' + attempts, limited, attempts, kind)
  }
  return {run, attempts}
}

// Names, arguments and identifiers are untrusted. Keep the diagnostic a
// closed vocabulary even if a model includes input text in a tool name.
function unexpectedToolCategory(name:unknown) {
  switch (name) {
    case 'bash':case 'pwsh':case 'shell':case 'exec_command':case 'python':return 'execution'
    case 'read':case 'write':case 'edit':case 'ls':case 'find':case 'grep':return 'filesystem'
    case 'web_search':case 'web_fetch':case 'web':return 'network'
    case 'task':case 'subagent':case 'spawn_agent':case 'agent':return 'delegation'
    default:return 'other'
  }
}

// The read-only loader may reject one call before the agent corrects its
// arguments. Only a later complete, matching tool result proves a load.
export function reviewedSkillLoads(events: DshRun['events'], skills: {name:string; body:string}[], home:string, complete=true, attempts=1) {
  // A read-only loader failure invalidates the execution. Keep the case
  // authors' receipt and spent budget without treating it as a model retry.
  function requireLoad(ok:unknown,reason:string):asserts ok {
    if (!ok) throw new SkillExecutionInterruption(reason,attempts)
  }
  const pending = new Map<string,unknown>(), seen = new Set<string>()
  const loaded = new Set<string>(), retried = new Set<string>()
  for (const event of events) {
    if (event.type === 'tool/call') {
      const call = event.data as {name?:string; callId?:string; arguments?:unknown}
      if(call?.name!=='skill'||!call.callId||seen.has(call.callId))
        throw new SkillExecutionInterruption('unexpected tool in Skill check: '+
          (call?.name!=='skill'?'a non-Skill call was emitted ('+unexpectedToolCategory(call?.name)+', '+
            (loaded.size?'after load':pending.size?'pending load':'before load')+')':
            !call.callId?'the call has no identifier':'a call identifier was repeated')+
          '. Review the required entrypoints and tool bindings',attempts,'skill-scope')
      seen.add(call.callId)
      pending.set(call.callId,call.arguments)
    }
    if (event.type !== 'tool/result') continue
    const result = (event.data as {message?: {toolCallId:string;isError?:boolean;content:Array<{type:string;text?:string}>}})?.message
    if(!result||!pending.has(result.toolCallId))
      throw new SkillExecutionInterruption('unexpected Skill result. Review the invocation scope before replay',attempts,'skill-scope')
    let args = pending.get(result.toolCallId)
    pending.delete(result.toolCallId)
    if (typeof args === 'string') {
      try {args = parseUnambiguousJson(args)} catch {args = undefined}
    }
    const name = (args as {name?:unknown})?.name
    const skill = skills.find(s=>s.name === name)
    if (result.isError) {
      const target = skill ?? (name === undefined && skills.length === 1 ? skills[0] : undefined)
      requireLoad(target,'failed Skill invocation. Use only a name listed in required_skills and its exact skill_arguments object')
      requireLoad(!loaded.has(target.name),'failed Skill invocation. The reviewed Skill is already loaded, reuse its instructions')
      requireLoad(!retried.has(target.name),'failed Skill invocation. The single loader retry failed, check the exact Skill name and arguments')
      retried.add(target.name)
      continue
    }
    requireLoad(skill,'unexpected Skill invocation. The returned name does not match the reviewed target in required_skills. '+
      'Use only the exact name and arguments in skill_arguments')
    requireLoad(Array.isArray(result.content),'unexpected Skill result content. Load the reviewed Skill with skill_arguments')
    const directory = join(home,'skills',skill.name).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    const opening = '\n<skill_instructions>\n'
    requireLoad(result.content.some(b => b?.type === 'text' && skillResourceDirectory(args,[b]) === directory &&
      b.text?.slice(b.text.indexOf(opening)) === opening+skill.body+'\n</skill_instructions>\n</skill_content>'),
      'agent did not receive the reviewed Skill directory and instructions')
    loaded.add(skill.name)
  }
  requireLoad(!pending.size,'missing Skill tool result')
  const missing = skills.filter(s=>!loaded.has(s.name)).map(s=>s.name)
  if (complete) requireLoad(!missing.length,'missing Skill loads: '+missing.join(', '))
  return {loaded:[...loaded],loadRetries:retried.size}
}

// Authoring and execution use the same named DSH Profile, local deadline,
// quota and retry rules. An author receives only the prompt, never a loader
// or the solver's workspace. Each call has a distinct home and session.
// Only the named create session opts in. Keep the original provider and
// model, including the non-reasoning default on the batch path.
export function createReasoningEffort(model:string,requested:string|undefined) {
  assert(requested===undefined || requested==='off' || requested==='high',
    'DSH_MED_CREATE_REASONING must be off or high')
  if (!/^deepseek-v4(?:[.-]|$)/i.test(model)) {
    assert(requested===undefined,'DSH_MED_CREATE_REASONING requires a DeepSeek V4 profile')
    return
  }
  return requested==='high'?'high' as const:'off' as const
}

export type FixedSkillSettings=Pick<HarnessSettings,'profile'|'model'> & {reasoningEffort?:'off'|'high'}

// The same reviewed fixed task can span several commands. Only its execution
// setting follows it. Never inherit the prompt, output or settings of a judge.
export function fixedSkillReasoning(previous:FixedSkillSettings,current:Pick<HarnessSettings,'profile'|'model'>,
    requested:string|undefined) {
  assert(previous.profile===current.profile,'fixed Skill verification requires the recorded DSH Profile')
  const selected=createReasoningEffort(current.model,requested)
  if(previous.model!==current.model || previous.reasoningEffort===undefined)return selected
  const recorded=createReasoningEffort(current.model,previous.reasoningEffort)
  assert(requested===undefined || selected===recorded,
    'DSH_MED_CREATE_REASONING conflicts with the previous fixed Skill execution. Confirm with the recorded setting.')
  return recorded
}

export async function runDshSession(prompt:string,skills:{name:string;manifest:string;body:string}[]=[],config?:HarnessSettings,
    reasoning?:'off'|'high') {
  const settings = config ? parseSettings(config) : await loadSettings()
  try {await requireModelKey(settings.keyEnv)}catch(error){
    if(error instanceof ProviderAuthPause)throw new DshTaskInterruption(error.message,true,0,'provider-auth')
    if(error instanceof BatchQuotaPause)throw new DshTaskInterruption(error.message,true,0,'quota')
    throw error
  }
  const home = await mkdtemp(join(tmpdir(),'med-create-'))
  const {profile} = settings, dir = join(home,'profiles',profile), cwd = join(home,'task')
  const skillRoot=join(home,'skills')
  try {
    await mkdir(dir,{recursive:true}); await mkdir(cwd); await mkdir(skillRoot)
    for (const skill of skills) {
      const root = intakeChild(skillRoot,skill.name)
      await mkdir(root,{recursive:true})
      await writeFile(join(root,'SKILL.md'),skill.manifest)
    }
    const disabled = ['session-title-llm','hmr','agent-instructions','tool-plugin-manager','tool-bash','tool-pwsh','tool-jobs',
      'tool-fs','tool-fs-search','tool-agent-team','tool-subagent-control','tool-subagent','tool-subagent-fork','tool-workflow','tool-web',
      'tool-working-directory','tool-ask-user','tool-goal','tool-schedule','tool-todo','present','tool-office','skill-office','workspace-dependencies']
    if (!skills.length) disabled.push('tool-skill')
    // Keep the native DSH tools registry scoped to the task even if the
    // installed SDK adds another default tool. Event verification below
    // still requires the complete reviewed load receipt.
    const scopeModule=join(dir,'paper-task-tools.mjs')
    await writeFile(scopeModule,`export const name = 'paper-task-tools'
export const inject = ['tools']
export function apply(ctx, config) {
  ctx.on('agent/created', ({agent}) => {
    agent.ctx.tools.restrict({allow: config.allow})
  })
}
`)
    const effort = createReasoningEffort(settings.model,reasoning??process.env.DSH_MED_CREATE_REASONING)
    await writeFile(join(dir,'package.json'),JSON.stringify({name:profile,private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-sdk-app']}}}))
    const timeout = effectiveHarnessTimeout(settings.timeoutMs)
    const options = {home, profile, cwd, prompt, boundTurn:true, maxContinuations:0, ...(effort ? {reasoningEffort:effort} : {})}
    let issued=0,rateLimitRetries=0,nativeRateRetry=false
    const execute=async (timeoutMs:number,exclusiveProvider:boolean)=>{
      // A live adaptive limit of one allows the host to retry the failed
      // model step without discarding the already loaded read-only Skill.
      // Check each new reservation so recovery to parallel mode cannot
      // leave native retries running in multiple provider slots.
      const retryBudget=Math.max(0,maxDshRetries-issued-rateLimitRetries)
      nativeRateRetry=skills.length>0 && exclusiveProvider && retryBudget>0
      const patches=[...modelPatch(settings,false,effort,nativeRateRetry?{
        mode:'normal',maxRetries:retryBudget,retryableCodes:['RATE_LIMIT'],
        backoff:{initialDelayMs:12000,maxDelayMs:120000,jitterRatio:0.1}
      }:undefined),{id:'skill-filesystem',config:{includeDefaultRoots:false,customSkillDirs:[skillRoot],watch:false}},
        ...disabled.map(id=>({id,disabled:true})),{insert:[{id:'paper-task-tools',name:pathToFileURL(scopeModule).href,
          config:{allow:skills.length?['skill']:[]}}]}]
      await writeFile(join(dir,'cordis.patch.yml'),stringify(patches))
      issued++
      const result=await executeDsh({...settings,home,timeoutMs},options)
      const notices=rateLimitNotices(result.events)
      rateLimitRetries+=result.events.filter(event=>{
        if(event.type!=='llm/retry-started')return false
        const data=event.data as {retryId?:unknown;retry?:unknown}|undefined
        return notices.some(notice=>notice.retryId===data?.retryId && notice.retry===data?.retry)
      }).length
      if (!skills.length) assert(!result.events.some(e=>e.type==='tool/call' || e.type==='tool/result'),
        'DSH authoring sessions must not invoke tools')
      else if (dshRateLimited(result)) reviewedSkillLoads(result.events,skills,home,false,issued)
      return result
    }
    const {run, attempts} = await runDshTaskWithRetries(timeout,async (timeoutMs,cooldownMs)=>{
      const root=process.env.DSH_MED_BATCH_QUOTA_DIR
      if (!root) return execute(timeoutMs,true)
      const deadline=timeoutMs ? Date.now()+timeoutMs : null
      const release=await reserveBatchCall(root,deadline)
      let until=0, usage, providerPaused:ProviderStop=false, internalRateLimits=0
      try {
        const remaining=deadline===null ? 0 : deadline-Date.now()
        if (deadline!==null && remaining<1000) throw new BatchQuotaPause('DSH quota wait exceeded deadline')
        const result=await execute(remaining,release.exclusiveProvider)
        providerPaused=providerStop(turnErrorCode(result))
        const nativeRates=rateLimitNotices(result.events)
        internalRateLimits=nativeRates.length
        if (turnErrorCode(result)==='RATE_LIMIT') until=Date.now()+Math.max(cooldownMs,
          ...nativeRates.map(event=>event.delayMs))
        const counts=summarizeUsage(result.events)
        if (counts.modelCalls) usage={prompt_tokens:counts.inputTokens,completion_tokens:counts.outputTokens}
        return result
      } finally {await release(until,usage,providerPaused,internalRateLimits)}
    },delay,Date.now,()=>nativeRateRetry)
    const loads = reviewedSkillLoads(run.events,skills,home,true,attempts)
    assert(run.sessionId,'missing DSH session')
    return {response:run.finalResponse,...loads,profile,model:settings.model,...(effort ? {reasoningEffort:effort} : {}),
      ...(rateLimitRetries?{rateLimitRetries}:{}),
      sessionId:run.sessionId,attempts,usage:summarizeUsage(run.events)}
  } finally { await rm(home,{recursive:true,force:true}) }
}

export type AuthorStage = keyof typeof import('./prompt-text.js').paperPrompts
export interface AuthorSession {
  stage:AuthorStage; reasoningEffort?:'off'|'high'; sessionId:string; profile:string; model:string; attempts:number; promptSha256:string; responseSha256:string; jsonSha256?:string; batch?:CaseAuthorBatchRef
}

// Keep per-draft provenance in its private research report, including
// parallel roles. The deterministic artifacts and install records stay clean.
interface AuthorReply {content:string;session:AuthorSession;usage:ModelUsage}
interface AuthorCheckpoint {directory:string;scope:string;occurrences:Map<string,number>;state:string;attempt:string;evidenceDirectory?:string}
const draftAuthors=new AsyncLocalStorage<{sessions:AuthorSession[];resumed:string[];checkpoint?:AuthorCheckpoint}>()
async function checkpointState(checkpoint:AuthorCheckpoint,open:boolean) {
  const state={schemaVersion:1,scope:checkpoint.scope,attempt:checkpoint.attempt,open}
  await atomicWrite(checkpoint.state,JSON.stringify({...state,sha256:snapshotDigest(state)})+'\n')
}
async function openAuthorCheckpoint(directory:string,scope:string,evidenceDirectory?:string):Promise<AuthorCheckpoint> {
  const root=join(directory,'author-checkpoints'),state=join(root,'active.json')
  const saved=await readIntakeFile(state,true,8192)
  let attempt:string=randomUUID()
  if(saved){
    const {sha256,...prior}=object(parseUnambiguousJson(saved.toString('utf8')),['schemaVersion','scope','attempt','open','sha256'])
    assert(prior.schemaVersion===1 && typeof prior.scope==='string' && typeof prior.open==='boolean' &&
      typeof prior.attempt==='string' && /^[a-f0-9-]{36}$/.test(prior.attempt) && snapshotDigest(prior)===sha256,
      'author checkpoint state changed')
    if(prior.open && prior.scope===scope)attempt=prior.attempt
  }
  const checkpoint={directory:join(root,attempt),scope,occurrences:new Map<string,number>(),state,attempt,...(evidenceDirectory?{evidenceDirectory}:{})}
  await assertIntakePath(checkpoint.directory)
  await mkdir(checkpoint.directory,{recursive:true,mode:0o700})
  await checkpointState(checkpoint,true)
  return checkpoint
}
export async function recordDshAuthors<T>(research:()=>Promise<T>, checkpoint?:{directory:string;scope:string;evidenceDirectory?:string},resumedAuthorSessions:string[]=[]) {
  const authorSessions:AuthorSession[]=[]
  const active=checkpoint && await openAuthorCheckpoint(checkpoint.directory,checkpoint.scope,checkpoint.evidenceDirectory)
  let interrupted=false
  try {
    const result=await draftAuthors.run({sessions:authorSessions,resumed:resumedAuthorSessions,
      ...(active?{checkpoint:active}:{})},research)
    return {result,authorSessions,resumedAuthorSessions}
  }catch(error){
    interrupted=error instanceof DshTaskInterruption && error.retryable || error instanceof BatchQuotaPause
    throw error
  }finally{
    // A completed assessment, including an explicit result with no viable
    // function, must not freeze future revisions of the same draft.
    if(active&&!interrupted)await checkpointState(active,false)
  }
}

const truncatedAuthorFeedback='\n上次返回被截断。保留全部必需字段和行为，精简重复表达后重新返回完整结果。'
export const maxAuthorCheckpointBytes=16*1024*1024

// Only complete tool-free author replies on the same unfinished draft can
// be replayed. The caller still parses them and applies all current gates.
async function readAuthorCheckpoint(bytes:Uint8Array,key:string,stage:AuthorStage,prompt:string,settings:HarnessSettings,
    reasoningEffort:'off'|'high'|undefined,evidenceDirectory?:string):Promise<AuthorReply> {
  const {sha256,...body}=object(parseUnambiguousJson(Buffer.from(bytes).toString('utf8')),
    ['schemaVersion','key','content','session','usage','sha256'])
  assert(body.schemaVersion===1 && body.key===key && snapshotDigest(body)===sha256,'author checkpoint changed')
  const session=object(body.session,['stage','profile','model','reasoningEffort','sessionId','attempts','promptSha256','responseSha256','batch'])
  assert(typeof body.content==='string' && session.stage===stage && session.profile===settings.profile && session.model===settings.model &&
    session.reasoningEffort===reasoningEffort &&
    typeof session.sessionId==='string' && session.sessionId.length>0 && session.sessionId.length<=200 &&
    Number.isSafeInteger(session.attempts) && Number(session.attempts)>=1 && Number(session.attempts)<=1+maxDshRetries,
    'author checkpoint scope changed')
  if(session.batch!==undefined){
    assert(evidenceDirectory,'missing batch author evidence directory')
    await verifyCaseAuthorBatchRecord(evidenceDirectory,session as unknown as AuthorSession,prompt,body.content)
  } else assert([intakeHash(prompt),intakeHash(prompt+truncatedAuthorFeedback)].includes(String(session.promptSha256)) &&
    session.responseSha256===intakeHash(body.content),'author checkpoint scope changed')
  const usage=object(body.usage,['inputTokens','outputTokens','totalTokens','cachedInputTokens'])
  const count=(value:unknown)=>Number.isSafeInteger(value) && Number(value)>=0
  assert([usage.inputTokens,usage.outputTokens,usage.totalTokens].every(count) &&
    (usage.cachedInputTokens===null || count(usage.cachedInputTokens)),'invalid author checkpoint usage')
  return {content:body.content,session:session as unknown as AuthorSession,usage:usage as unknown as ModelUsage}
}

// A batch is an optional presentation of several author requests to this
// same tool-free session function. The individual path also uses it.
async function requestAuthor(stage:AuthorStage,prompt:string,settings:HarnessSettings,effort?:'off'|'high') {
  const launch = () => runDshSession(prompt,[],settings,effort)
  const {sessionId,profile,model,attempts,response,usage,reasoningEffort}=await launch().catch(error=>{
    if (!(error instanceof DshTaskInterruption) || !error.truncated) throw error
    // A truncated response is unusable. Retry once in a new session and
    // never feed a partial answer or arbitrary transport error to the author.
    prompt+=truncatedAuthorFeedback
    return launch()
  })
  const session:AuthorSession={stage,sessionId,profile,model,attempts,...(reasoningEffort?{reasoningEffort}:{}),promptSha256:intakeHash(prompt),responseSha256:intakeHash(response)}
  const {inputTokens,outputTokens,totalTokens,cachedInputTokens}=usage
  const reply:AuthorReply={content:response,session,usage:{inputTokens,outputTokens,totalTokens,cachedInputTokens:usage.modelCalls?cachedInputTokens:null}}
  return {prompt,reply}
}

// Only the returned proposal is visible to the CLI's normal parsers. The
// session cannot edit the catalog, choose a working directory or write files.
export async function callDshAuthor(stage:AuthorStage,prompt:string,config?:HarnessSettings,log?:AuthorSession[],
    checkPhase?:CheckAuthorPhase,preferReasoning=false,individual=false):Promise<AuthorReply> {
  const settings=config?parseSettings(config):await loadSettings()
  // Escalate a targeted independent re-read on the same supported model.
  // The actual effort is part of the author receipt, checkpoint and batch key.
  const effort=createReasoningEffort(settings.model,preferReasoning&&/^deepseek-v4(?:[.-]|$)/i.test(settings.model)?
    'high':process.env.DSH_MED_CREATE_REASONING)
  const current=draftAuthors.getStore(),checkpoint=current?.checkpoint
  let reply:AuthorReply|undefined,checkpointFile:string|undefined,key:string|undefined
  if(checkpoint){
    key=snapshotDigest({scope:checkpoint.scope,stage,promptSha256:intakeHash(prompt),settings,
      reasoningEffort:effort,truncatedAuthorFeedback,
      ...(individual?{individual:true}:{}),
      ...(checkPhase?{checkPhase}:{})})
    // Equal prompts can be intentional independent calls. Keep one distinct
    // session for each occurrence and never reuse it twice in a draft.
    const occurrence=checkpoint.occurrences.get(key)??0
    checkpoint.occurrences.set(key,occurrence+1)
    checkpointFile=join(checkpoint.directory,key+'-'+occurrence+'.json')
    const saved=await readIntakeFile(checkpointFile,true,maxAuthorCheckpointBytes)
    if(saved){
      reply=await readAuthorCheckpoint(saved,key,stage,prompt,settings,effort,checkpoint.evidenceDirectory)
      current.resumed.push(reply.session.sessionId)
    }
  }
  if(!reply){
    if(!individual&&(!checkpoint||checkpoint.evidenceDirectory)&&caseAuthorBatchActive(stage,checkpoint?.evidenceDirectory)){
      const batchKey=snapshotDigest({settings,reasoningEffort:effort??null})
      const budget=settings.contextWindow===undefined?undefined:Math.max(0,settings.contextWindow-settings.maxTokens)
      reply=await (batchCaseAuthor(stage,prompt,batchKey,message=>requestAuthor(stage,message,settings,effort),budget,checkPhase)??
        requestAuthor(stage,prompt,settings,effort).then(result=>result.reply))
    } else reply=(await requestAuthor(stage,prompt,settings,effort)).reply
    if(checkpointFile){
      const body={schemaVersion:1,key,...reply}
      const bytes=JSON.stringify({...body,sha256:snapshotDigest(body)})+'\n'
      if(Buffer.byteLength(bytes)<=maxAuthorCheckpointBytes){
        await atomicWrite(checkpointFile,bytes)
      }
    }
  }
  assert(reply,'missing DSH author reply')
  const session=reply.session
  for (const records of new Set([log,current?.sessions])) {
    if (!records) continue
    assert(!records.some(s=>s.sessionId===session.sessionId),'DSH reused an authoring session')
    records.push(session)
  }
  return reply
}
