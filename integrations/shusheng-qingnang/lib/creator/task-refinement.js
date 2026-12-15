import {registerTool} from './tool-registry.js'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { clone, digest, ensure, safeRelative, STANDARD_ID, validateDelivery } from './contracts.js'
import { nativeTurnIdentity } from './native-session-policy.js'
import { optimizationPolicy } from './optimization-policy.js'
import { guardPath } from './paths.js'
import { usableVersion, verifyAnswer } from './verification.js'
import {calculationSchema,calculations,inputPaths,calculationChecks} from './task-calculations.js'
import {sourceRule,sourceChecks} from './task-sources.js'
import {reviewSchema,reviewCriteria,reviewChecks,reviewWriting} from './task-review.js'

const MAX_BYTES = 2 * 1024 * 1024
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const get = (ctx,key) => typeof ctx.get === 'function' ? ctx.get(key) : ctx[key]
const keys = (value,allowed) => ensure(value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(k=>allowed.includes(k)), 'Unexpected refinement arguments')
const strings = {type:'array',items:{type:'string'},maxItems:32}
const rule = {type:'object',additionalProperties:false,properties:{requiredFields:{...strings,maxItems:64,minItems:1},requiredText:strings,
  calculations:calculationSchema,verifySources:{type:'boolean'},requiredIds:strings}}
const fileRule = {...rule,required:['path'],properties:{...rule.properties,path:{type:'string'}}}

function criteria(input,file) {
  keys(input,Object.keys(file ? fileRule.properties : rule.properties))
  const requiredText = input.requiredText ?? []
  ensure(Array.isArray(requiredText) && requiredText.length <= 32 && new Set(requiredText).size === requiredText.length &&
    requiredText.every(t=>typeof t === 'string' && t.trim() && t.length <= 160),'Expected unique required literal strings')
  const delivery = input.requiredFields === undefined ? undefined :
    validateDelivery({format:'json',requiredFields:input.requiredFields})
  const result = {requiredText,...(delivery ? {delivery} : {}),...sourceRule(input)}
  if (input.calculations!==undefined) result.calculations = calculations(input.calculations)
  if (file) {
    result.path = safeRelative(input.path)
    ensure(path.basename(result.path).toLowerCase()!=='creator-state.json' && !result.path.split('/').some(part=>part.startsWith('.')) &&
      /\.(?:txt|md|csv|tsv|json|jsonl|html|xml|yaml|yml|tex)$/i.test(result.path),'Use a task-relative UTF-8 output file')
  }
  return result
}

function contract(args) {
  keys(args,['action','answer','files','reviewCriteria'])
  const files = args.files ?? []
  ensure(Array.isArray(files) && files.length <= 8,'Expected up to eight output files')
  const outputs = files.map(f=>criteria(f,true))
  ensure(new Set(outputs.map(f=>f.path.toLowerCase())).size === outputs.length,'Duplicate output file')
  return {answer:args.answer !== undefined || !files.length ? criteria(args.answer ?? {},false) : null,files:outputs,
    ...(args.reviewCriteria!==undefined ? {reviewCriteria:reviewCriteria(args.reviewCriteria)} : {})}
}

// Bind the original native request, including attachments, without duplicating
// user content in the ledger. Runtime context and inherited messages are excluded.
function requestDigest(session,seq,until=Infinity) {
  const events = session.ownEvents?.() ?? session.snapshotEvents?.()
  ensure(Array.isArray(events),'Native request unavailable')
  const messages = events.filter(e=>e.seq>=seq && e.seq<until && e.type==='user/message' && e.data?.source?.kind==='user')
  ensure(messages.length,'No user request in this native turn')
  return digest(messages.map(e=>[e.seq,e.data.id ?? null,e.data.content]))
}

function scope(service,agent) {
  const session = agent?.session
  if (!session?.id || service.runtime?.ownsAgent?.(agent) || service.benchmarkRuns?.has(session)) return null
  const preset = get(service.ctx,'agentPresets')?.presetForSession?.(session)
  const recoveryOnly = !service.isOptimizationEnabled?.(session)
  if (recoveryOnly) {
    const row = service.store?.state.taskRefinements?.[digest(session.id)]
    if (!row?.restorePending || row.preset!==preset || !refiningCurrentTurn(service,session)) return null
  }
  if (preset === STANDARD_ID) return {preset,files:true,recoveryOnly}
  const found = preset && service.versionForPreset?.(preset)
  if (!found || !usableVersion(found.v)) return null
  return {preset,files:found.v.bundle.spec.tools?.includes('@deepseek-ai/dsh-tool-fs') === true,recoveryOnly}
}

const deadlineCauses = new WeakSet()

// The tool's AbortSignal ends with the individual call. The deadline belongs to
// the native root turn, including time spent in other tools and model backoff.
export function watchRefinement(service,agent) {
  const session = agent?.session
  if (!session) return
  const key = digest(session.id)
  const row = service.store.state.taskRefinements?.[key]
  const timers = service.refinementTimers
  if (row?.stop==='review-interrupted' && timers.get(session.id)?.seq===row.seq) return
  timers.get(session.id)?.dispose()
  if (!row || row.stop || row.restorePending || !Number.isSafeInteger(row.deadline) ||
      typeof agent.cancel!=='function' || !service.isOptimizationEnabled(session) ||
      !refiningCurrentTurn(service,session)) return

  let timer,off
  const dispose = () => {
    clearTimeout(timer)
    if (timers.get(session.id)?.dispose===dispose) timers.delete(session.id)
    off?.()
  }
  const expire = () => {
    if (timers.get(session.id)?.dispose!==dispose) return
    dispose()
    try {
      const current = service.store.state.taskRefinements?.[key]
      if (current?.seq!==row.seq || current.deadline!==row.deadline || current.sessionId!==session.id ||
          // A review checkpoint describes crash recovery, not a completed review.
          (current.stop!=='review-interrupted' && (current.stop || current.restorePending)) ||
          service._liveRootAgent(session.id)!==agent || agent.session!==session ||
          !service.isOptimizationEnabled(session) || scope(service,agent)?.preset!==row.preset ||
          !refiningCurrentTurn(service,session) || requestDigest(session,row.seq)!==row.original) return
      if (Date.now()<row.deadline) return watchRefinement(service,agent)
      const next = clone(service.store.state)
      next.taskRefinements[key].stop = 'timeout'
      const reason = current.restorePending ? '成果核验超时，文件待恢复。请在本会话开启自动优化后确认恢复。' :
        current.best ? '成果核验超时，已停止本轮并保留已检查的版本。' : '成果核验超时，已停止本轮，尚无已检查的版本。'
      const cause = {kind:'hook',reason}
      deadlineCauses.add(cause)
      try { service.store.save(next) }
      finally { agent.cancel(cause,{keepInbox:true}) }
    } catch {
      console.warn('Could not finalize the current refinement deadline')
    }
  }
  timers.set(session.id,{seq:row.seq,expire,dispose})
  off = agent.ctx?.on?.('session/event',(current,event)=>{
    if (current===session && event.type==='turn/end') dispose()
  })
  timer = setTimeout(expire,Math.max(0,row.deadline-Date.now()))
  timer.unref?.()
}

function measure(rule,text,source) {
  const checks = [{source,kind:'nonempty',passed:Boolean(text.trim())}]
  for (const literal of rule.requiredText) checks.push({source,kind:'literal',name:literal,passed:text.includes(literal)})
  if (rule.delivery) {
    const result = verifyAnswer(text,rule.delivery)
    const parsed = result.status === 'structure-verified' || result.reason === 'missing-fields'
    const obj = parsed ? JSON.parse(text) : {}
    for (const name of rule.delivery.requiredFields) {
      const value = obj[name]
      const empty = value && typeof value === 'object' && !Object.keys(value).length
      checks.push({source,kind:'field',name,...(!parsed ? {reason:result.reason} : {}),passed:parsed && !result.missing?.includes(name) && !empty})
    }
  }
  return checks
}

async function snapshots(task,paths) {
  const files = []
  let size = 0
  for (const file of paths) {
    const snapshot = await read(task,file)
    size += Buffer.byteLength(snapshot.text)
    ensure(size<=MAX_BYTES,'File snapshots exceed the 2 MiB task limit')
    files.push(snapshot)
  }
  return files
}

const inputDigest = files=>digest(files.map(f=>[f.path,f.sha256]))

async function read(task,file) {
  const absolute = guardPath(path.resolve(task.cwd,safeRelative(file)),task.cwd)
  const actual = await task.processPath(file,{output:true})
  ensure(path.relative(absolute,path.resolve(actual)) === '','Output path changed during resolution')
  guardPath(actual,task.cwd)
  const {bytes,artifactSha256} = await task.readArtifact(file,MAX_BYTES)
  const text = Buffer.from(bytes).toString('utf8')
  ensure(sha(text)===artifactSha256,'Output is not lossless UTF-8')
  return {path:file,text,sha256:artifactSha256}
}

function verification(checks) {
  const status = dimension=>{
    const items = checks.filter(c=>(c.dimension ?? 'structure')===dimension && c.kind!=='nonempty')
    if (!items.length || items.every(c=>c.unverified)) return 'not-verified'
    return items.every(c=>c.passed) && (dimension!=='structure' || checks.every(c=>c.kind!=='nonempty' || c.passed)) ? 'passed' : 'incomplete'
  }
  return Object.fromEntries(['structure','calculation','sources','independentReview'].map(d=>[d,status(d)]))
}

function report(row) {
  const best = row.revisions[row.bestRevision]
  const structure = best?.checks.filter(c=>!c.dimension) ?? []
  // Older file-only receipts used structure-passed for nonempty bytes alone.
  const stop = row.stop==='structure-passed' && best?.checks.every(c=>c.kind==='nonempty') ? 'no-criteria' : row.stop
  return {turn:row.turn,round:row.revisions.length ? row.revisions.length-1 : null,maxRounds:row.budget.maxRounds,
    bestRevision:row.bestRevision,passed:structure.filter(c=>c.passed).length,total:structure.length,
    verification:verification(best?.checks ?? []),
    status:row.restorePending ? 'restore-pending' : stop ?? 'active'}
}

export function refiningCurrentTurn(service,session) {
  const row = service.store.state.taskRefinements?.[digest(session.id)]
  if (!row) return false
  try { return row.seq===nativeTurnIdentity(session,service.ctx).seq }
  catch (error) {
    if (error.code==='NATIVE_TASK_IDENTITY_UNAVAILABLE') return false
    throw error
  }
}

export function refinementProgress(service) {
  const rows = Object.values(service.store.state.taskRefinements ?? {})
  if (!rows.length) return {}
  const agents = get(service.ctx,'agents')
  const live = agents?.roots ? new Map(agents.roots().map(agent=>[agent.session?.id,agent.session])) : null
  const progress = []
  for (const row of rows) {
    const session = live ? live.get(row.sessionId) : service._liveRootAgent(row.sessionId)?.session
    if (!session || (!row.revisions.length && row.stop!=='timeout')) continue
    try {
      const turn = agents.turnBoundaryOf?.(session)?.lastTurn ?? nativeTurnIdentity(session,service.ctx).turn
      if (turn===row.turn) progress.push([row.sessionId,report(row)])
      else if (row.restorePending && turn>row.turn && service.isOptimizationEnabled(session)) {
        // The new task has no verification result, even if a prior file is pending.
        progress.push([row.sessionId,{turn:row.turn,status:'restore-pending',previousTurn:true}])
      }
    } catch { /* No verifiable turn to display. */ }
  }
  return Object.fromEntries(progress)
}

// The draft is a baseline. Passing deterministic checks cannot review its meaning.
function pendingReview(row) {
  return !row.stop && !row.restorePending && row.revisions.length===1 && row.revisions[0].checks.every(c=>c.passed)
}

const reviewNote = {type:'string',minLength:1,maxLength:480}
const reviewSchemaForTurn = {type:'object',additionalProperties:false,required:['checked'],
  properties:{checked:reviewNote,correction:reviewNote}}
const reviewInstruction = '对照用户原要求和已有证据复核初稿的遗漏、关键结论、数字与引用。调用 med_task_refine(action="verify",round=1,review={checked:"具体核对项与结果"})。无须改动时省略 text。确有问题才在 review.correction 简述更正，并提交修订后的完整答复或文件。不要提交推理过程、私密数据或分数。'

// The native stop event does not classify the reply. In the absence of a
// measured draft, skip short requests for missing input or permission. Do
// not skip a short answer just because it needed no tools.
function waitingForInput(events) {
  const last = events.findLast(e=>e.type==='assistant/message')?.data
  const message = last?.message
  if (last?.error || ['error','aborted'].includes(last?.stopReason ?? message?.stopReason)) return true
  const text = message?.content?.filter(c=>c.type==='text').map(c=>c.text).join('').trim()
  if (!text || text.length>320 || text.includes('\n\n')) return false
  return /^(?:请(?:您|你)?(?:先|再)?(?:提供|上传|补充|指定|确认|授权|配置|允许|粘贴)|请问|能否(?:先)?(?:提供|上传|确认)|(?:我)?(?:尚未|没有|未能|未)(?:收到|看到|找到|检测到)|(?:缺少|需要先|权限不足|访问被拒绝|没有权限)|(?:please |could you |can you )(?:first )?(?:provide|upload|specify|share|confirm|authorize|configure|attach)\b|(?:i |we )?(?:need (?:the|your)|(?:do not|don't) have (?:access|permission))\b)/i.test(text)
}

const reviewAgents = new WeakSet()
// A model may try to end the turn without calling the tool or after the
// baseline. Request one continuation through DSH, never a new user turn.
export function attachRefinementReview(service,agent,createMessage) {
  if (typeof agent?.steer!=='function' || typeof agent.ctx?.on!=='function' || reviewAgents.has(agent)) return
  let prompted,disposed=false
  const inactive = event=>disposed || service.hostSignal?.aborted || event.signal?.aborted
  async function continueReview(event) {
    const session = agent.session
    if (event.agent!==agent || inactive(event) || prompted===event.turn ||
        !service.isOptimizationEnabled(session) || service._liveRootAgent(session.id)!==agent) return
    const access = scope(service,agent)
    if (!access || access.recoveryOnly) return
    const boundary=nativeTurnIdentity(session,service.ctx)
    if (boundary.turn!==event.turn) return
    const current = (session.ownEvents?.() ?? session.snapshotEvents?.() ?? []).filter(e=>e.seq>=boundary.seq)
    if (!current.some(e=>e.type==='user/message' && e.data?.source?.kind==='user') ||
        current.some(e=>e.type==='tool/call' && ['medical_creator','medical_creator_rsi'].includes(e.data?.name))) return
    const row = service.store.state.taskRefinements?.[digest(session.id)]
    const active = row?.seq===boundary.seq
    if (!(active && row.best) && waitingForInput(current)) return
    if (row?.restorePending || (active && (row.stop || row.revisions.length>1 ||
        row.preset!==access.preset || row.original!==requestDigest(session,boundary.seq) ||
        (row.deadline!==null && row.deadline<=Date.now())))) return
    const text = active && row.best ? (pendingReview(row) ? reviewInstruction :
      '根据初稿检查结果复核并修正缺项，使用 med_task_refine verify 检查第 1 轮，按保留版本交付。') :
      '自动优化已开启。将本轮已有答复作为初稿，使用 med_task_refine '+(active?'':'begin 后 ')+
      'verify(round=0) 并按回执复核一次。不要重新执行已完成的操作，不要重试被拒绝的请求。'
    prompted=event.turn
    const make = createMessage ?? (await import('@deepseek-ai/dsh-llm')).createUserMessage
    if (inactive(event) || !service.isOptimizationEnabled(session) || agent.session!==session ||
        service._liveRootAgent(session.id)!==agent ||
        scope(service,agent)?.preset!==access.preset || nativeTurnIdentity(session,service.ctx).seq!==boundary.seq) return
    await agent.steer(make({source:{kind:'qingnang-review'},content:[{type:'text',text}]}))
  }
  const off = agent.ctx.on('agent/turn-stopping',async event=>{
    // This is an optional continuation. A closed scope, missing host module or
    // concurrent turn change must never convert the finished reply to an error.
    try { await continueReview(event) }
    catch (error) {
      if (!inactive(event) && error?.code!=='NATIVE_TASK_IDENTITY_UNAVAILABLE')
        console.warn('[qingnang] Could not request a follow-up review')
    }
  })
  reviewAgents.add(agent)
  return ()=>{
    if (disposed) return
    disposed=true
    reviewAgents.delete(agent)
    if (typeof off==='function') return off()
  }
}

function receipt(row) {
  const best = row.revisions[row.bestRevision]
  if (pendingReview(row)) return {...report(row),criteria:row.contract,checks:best.checks,latest:best,
    next:'review-and-verify',message:reviewInstruction}
  const done = Boolean(row.stop && !row.restorePending)
  return {...report(row),criteria:row.contract,checks:best?.checks ?? [],latest:row.revisions.at(-1) ?? null,
    next:row.restorePending?'deliver':done?(best?'return-best':'stop-without-revision'):best?'repair-and-verify':'verify',
    ...(done && !best ? {message:'Refinement stopped without a measured revision. Do not call deliver or retry. Report that the result is unverified.'} : {}),
    ...(row.contract.answer?.delivery && row.revisions.at(-1)?.checks.some(c=>c.source==='answer' && c.reason==='invalid-json') ?
      {formatHint:'Only a JSON object in verify.text and the final answer. No Markdown fences, commentary or verification report.'} : {}),
    ...(best ? {bestText:row.best.text,files:best.files} : {})}
}

export function revisionDigest(text,files) {
  return digest([text,files.map(({path,sha256})=>({path,sha256}))])
}

function record(row,text,files,checks,review) {
  const best = row.revisions[row.bestRevision]
  const round = row.revisions.length
  const artifacts = files.map(({path,sha256})=>({path,sha256}))
  const candidate = revisionDigest(text,artifacts)
  const passed = checks.every(c=>c.passed)
  // A documented correction to an already passing draft must still pass every
  // frozen check. Self-review never adds points or counts as independent review.
  const correction = review?.correction && passed && candidate!==best.digest
  const keep = !best || Boolean(correction) || (best.checks.every((c,i)=>!c.passed || checks[i].passed) &&
    checks.some((c,i)=>c.passed && !best.checks[i].passed))
  row.revisions.push({round,checks,files:artifacts,digest:candidate,kept:keep,...(review?{selfReviewed:true}:{})})
  if (keep) {
    row.bestRevision = round
    row.best = {text,files}
    row.misses = 0
  } else {
    row.misses++
    row.restorePending = files.some((f,i)=>f.sha256!==best.files[i].sha256)
  }
  if (round===0 && !(passed && checks.some(c=>c.dimension==='independentReview' && !c.unverified))) return
  if (passed) row.stop = checks.some(c=>c.dimension) ? 'checks-passed' : checks.every(c=>c.kind==='nonempty') ? 'no-criteria' : 'structure-passed'
  else if (!row.stop && row.budget.maxRounds !== null && round>=row.budget.maxRounds) row.stop = 'round-limit'
  else if (!row.stop && row.misses>=row.budget.patience) row.stop = 'patience'
}

// Only bytes previously observed by this session can be replaced. Validate
// the entire set before touching the first file, then recheck at write time.
async function pendingWrites(task,row) {
  const changed = []
  for (const [i,file] of row.best.files.entries()) {
    const current = await read(task,file.path)
    if (current.sha256===file.sha256) continue
    const latest = row.revisions.at(-1).files[i]
    ensure(row.restorePending && latest?.path===file.path && current.sha256===latest.sha256 &&
      sha(file.text)===file.sha256,'Output changed outside refinement. No overwrite authorized.')
    changed.push({file,observed:current.sha256})
  }
  return changed
}

async function reconcileFiles(task,row,checkRequest,approvedPaths) {
  const changed = await pendingWrites(task,row)
  if (approvedPaths) ensure(changed.every(({file})=>approvedPaths.has(file.path)),
    'Recovery files changed during approval. No overwrite authorized.')
  for (const {file,observed} of changed) {
    const beforeWrite = async()=>{
      ensure((await read(task,file.path)).sha256===observed,'Output changed outside refinement. No overwrite authorized.')
      checkRequest()
    }
    checkRequest()
    await task.writeText(file.path,file.text,beforeWrite)
  }
  if (changed.length) {
    for (const file of row.best.files)
      ensure((await read(task,file.path)).sha256===file.sha256,'Restored file bytes differ from the best snapshot')
  }
}

// A later turn may finish an interrupted rollback, never resume the old
// task, inherit its score or return the previous answer to the model.
async function recoverPrevious(service,createTaskContext,exec,row,seq,checkRequest) {
  const session = exec.agent.session
  const events = session.ownEvents?.() ?? session.snapshotEvents?.()
  const start = events?.find(e=>e.type==='turn/start' && e.seq===row.seq)
  const until = events?.find(e=>e.seq>row.seq && (e.type==='turn/end' || e.type==='turn/start'))?.seq
  ensure(start?.data?.turn===row.turn && until<=seq,'Original turn unavailable for recovery')
  const guard = ()=>{
    checkRequest()
    ensure(requestDigest(session,row.seq,until)===row.original,'Recovery scope changed')
  }
  guard()
  const context = async()=>{
    const task = await createTaskContext(service.ctx,exec)
    guard()
    ensure(digest(task.cwd)===row.workspace,'The frozen task workspace changed')
    return task
  }
  ensure(row.best.files.length,'Missing recovery files')
  const task = await context()
  const paths = (await pendingWrites(task,row)).map(({file})=>file.path)
  guard()
  if (paths.length) {
    task.writePolicy()
    await service.approval(exec,'恢复本会话第 '+row.turn+' 回合保留的文件，覆盖仍与待恢复版本一致的内容：'+JSON.stringify(paths),'med_task_refine')
    guard()
    await reconcileFiles(await context(),row,guard,new Set(paths))
  }
  guard()
}

function validateSnapshot(row) {
  ensure(row.contractDigest===digest(row.contract),'Frozen requirements changed')
  if (!row.best) return
  const best = row.revisions[row.bestRevision]
  ensure(row.best.files.length===row.contract.files.length &&
    row.best.files.every((f,i)=>f.path===row.contract.files[i].path && f.path===best.files[i].path &&
      sha(f.text)===f.sha256 && f.sha256===best.files[i].sha256) &&
    digest([row.best.text,best.files])===best.digest,'Stored revision snapshot changed')
}

async function resolvePrevious({service,createTaskContext,exec,args,access,stored,key,seq,turn,checkRequest,save}) {
  const {agent} = exec, session = agent.session
  ensure(stored.seq<seq && Number.isSafeInteger(stored.turn) && stored.turn<turn &&
    !access.recoveryOnly && stored.sessionId===session.id,'Pending recovery requires the same session and a later turn')
  ensure(['deliver','dismiss_recovery'].includes(args?.action),
    'Previous turn has pending files. Use deliver to restore or dismiss_recovery to keep files unchanged. Resolve before begin.')
  keys(args,['action'])
  const pendingDigest = digest(stored)
  const guard = ()=>{
    checkRequest()
    const current = service.store.state.taskRefinements?.[key]
    ensure(agent.session===session && service._liveRootAgent(session.id)===agent &&
      service.isOptimizationEnabled(session) && current?.restorePending && digest(current)===pendingDigest,
      'Recovery scope changed')
  }
  guard()
  const row = clone(stored)
  const dismiss = args.action==='dismiss_recovery'
  if (dismiss) {
    // Only the session record changes. No access to prior files or messages
    // is needed, even when the original preset or workspace is unavailable.
    await service.approval(exec,'放弃本会话第 '+row.turn+' 回合的待恢复记录？不会读取或改写任务文件，已删除的文件不会重建。确认后不能再通过此记录恢复文件。','med_task_refine')
  } else {
    ensure(access.files && row.preset===access.preset && row.best,
      'Recovery requires the original file-capable preset. Use dismiss_recovery to keep files unchanged.')
    validateSnapshot(row)
    await recoverPrevious(service,createTaskContext,exec,row,seq,guard)
  }
  guard()
  row.restorePending=false
  save(row)
  return {status:dismiss?'recovery-dismissed':'restored',turn:row.turn,next:'begin'}
}

async function execute(service,createTaskContext,args,exec) {
  const {agent} = exec, session = agent.session, access = scope(service,agent)
  ensure(access,'Task refinement is disabled or unavailable in this session')
  ensure(!access.recoveryOnly || args?.action==='deliver','Only pending file recovery is available')
  const key = digest(session.id), {seq,turn} = nativeTurnIdentity(session,service.ctx)
  const check = () => {
    exec.signal?.throwIfAborted()
    const active = scope(service,agent)
    const boundary = nativeTurnIdentity(session,service.ctx)
    ensure(active?.preset===access.preset && active.files===access.files && (!active.recoveryOnly || args.action==='deliver') &&
      boundary.seq===seq && boundary.turn===turn,'Task scope changed')
  }
  return service.store.exclusive('refine:'+key,async()=>{
    check()
    const original = requestDigest(session,seq)
    const checkRequest = () => {
      check()
      ensure(requestDigest(session,seq)===original,'Original request changed')
    }
    const save = (snapshot=row) => {
      checkRequest()
      const stored = service.store.state.taskRefinements?.[key]
      ensure(stored?.seq!==seq || stored.stop!=='timeout' || snapshot.stop==='timeout','Refinement stopped at deadline')
      const next = clone(service.store.state)
      next.taskRefinements ??= {}
      next.taskRefinements[key] = clone(snapshot)
      service.store.save(next)
      if (snapshot===row && (snapshot.stop || snapshot.restorePending)) service.refinementTimers.get(session.id)?.dispose()
    }
    const stored = service.store.state.taskRefinements?.[key]
    let row = stored?.seq===seq ? clone(stored) : null
    if (!row && stored?.restorePending) {
      return resolvePrevious({service,createTaskContext,exec,args,access,stored,key,seq,turn,checkRequest,save})
    }
    if (row) {
      ensure(row.turn===turn && row.original===original && row.preset===access.preset &&
        row.sessionId===session.id,'Frozen request or preset changed')
      validateSnapshot(row)
    }
    const begin = args?.action==='begin'
    if (!begin) {
      ensure(row && ['inspect','verify','deliver'].includes(args?.action),'Begin this task before checking the deliverable')
      keys(args,args.action==='verify'?['action','round','text','review']:['action'])
    }
    const frozen = begin ? contract(args) : row.contract
    if (begin && row) ensure(digest(frozen)===digest(row.contract),'Requirements already frozen for this turn')
    const paths = inputPaths(frozen)
    const needsFiles = frozen.files.length || paths.length
    if (needsFiles) ensure(access.files,'This preset has no file capability')
    // Once delivery takes ownership, the deadline can stop new work but must
    // not abort the native filesystem checks. Re-arm if setup fails.
    const delivering = args.action==='deliver' && row.best && !row.stop && !row.restorePending
    if (delivering) service.refinementTimers.get(session.id)?.dispose()
    let task,workspace
    try {
      task = needsFiles ? await createTaskContext(service.ctx,exec) : null
      workspace = task ? digest(task.cwd) : null
      checkRequest()
      if (row) ensure(row.workspace===workspace,'The frozen task workspace changed')
    } catch (error) {
      if (delivering && refiningCurrentTurn(service,session) && service._liveRootAgent(session.id)===agent)
        watchRefinement(service,agent)
      throw error
    }
    if (begin && !row) {
      const settings = service.optimizationSettings(session)
      const policy = optimizationPolicy(session,service.ctx,settings)
      const prefs = settings.preferences
      const timeoutMs = prefs.timeoutMs === undefined ? 180000 : prefs.timeoutMs
      row = {sessionId:session.id,seq,turn,preset:access.preset,
        workspace,original,...(paths.length ? {inputDigest:inputDigest(await snapshots(task,paths))} : {}),contract:frozen,contractDigest:digest(frozen),budget:{maxRounds:policy.maxRounds,patience:prefs.patience ?? 1,timeoutMs},
        deadline:timeoutMs===null?null:Date.now()+timeoutMs,revisions:[],bestRevision:null,misses:0}
      save()
    }
    const expired = () => row.deadline!==null && Date.now()>=row.deadline
    if (delivering && pendingReview(row) && !expired()) {
      watchRefinement(service,agent)
      return receipt(row)
    }
    if (delivering) row.stop = expired() ? 'timeout' : 'delivered'
    if (!row.stop && !row.restorePending && service.refinementTimers.get(session.id)?.seq!==seq)
      watchRefinement(service,agent)
    const expireIfDue = () => {
      if (row.stop || row.restorePending || !expired()) return false
      service.refinementTimers.get(session.id)?.expire()
      const stored = service.store.state.taskRefinements[key]
      if (stored.seq===seq && stored.stop==='timeout') { row=clone(stored);return true }
      if (stored.seq===seq && stored.stop==='review-interrupted') row=clone(stored)
      row.stop='timeout'
      save()
      return true
    }
    if (expireIfDue() || begin || args.action==='inspect' || (row.stop && !row.best) ||
        (row.stop==='timeout' && args.action==='verify')) return receipt(row)
    if (args.action==='verify') {
      ensure(!row.stop && !row.restorePending,'Refinement stopped. Use deliver to recover the best revision.')
      ensure(args.round===row.revisions.length,'Use the next round from inspect. Do not replay a revision.')
      const review = args.review
      if (pendingReview(row)) {
        if (!review) return receipt(row)
        keys(review,['checked','correction'])
        ensure(['checked',...('correction' in review?['correction']:[])].every(k=>
          typeof review[k]==='string' && review[k].trim() && review[k].length<=reviewNote.maxLength),
          'Supply a brief review outcome and, for edits, a correction summary')
      } else ensure(review===undefined,'Review only a passing first draft')
      const inputs = await snapshots(task,paths)
      if (paths.length) ensure(inputDigest(inputs)===row.inputDigest,'Frozen calculation inputs changed')
      const text = args.text ?? (review ? row.best.text : '')
      ensure(typeof text==='string' && text.length<=64000 && (frozen.answer || !text),'Invalid answer text')
      const files = await snapshots(task,frozen.files.map(f=>f.path))
      if (expireIfDue()) return receipt(row)
      if (review && !review.correction) ensure(files.every((file,i)=>file.sha256===row.best.files[i].sha256),
        'File changed outside the reviewed draft. Check the edit before submitting a correction.')
      const outputs = frozen.answer ? [{rule:frozen.answer,text,source:'answer'}] : []
      files.forEach((f,i)=>outputs.push({rule:frozen.files[i],text:f.text,source:f.path}))
      const checks = outputs.flatMap(o=>measure(o.rule,o.text,o.source))
      checks.push(...await calculationChecks(outputs,inputs,exec.signal),...sourceChecks(outputs,session,seq))
      check()
      if (expireIfDue()) return receipt(row)
      if (frozen.reviewCriteria) {
        let reviews = reviewChecks(frozen.reviewCriteria,'deterministic-checks-incomplete')
        if (checks.every(c=>c.passed)) {
          // Reuse the verdict for byte-identical writing. Repeating a draft cannot resample the judge.
          const candidate = revisionDigest(text,files)
          const prior = row.revisions.find(r=>r.digest===candidate &&
            r.checks.some(c=>c.dimension==='independentReview' && !c.unverified))
          reviews = prior ? prior.checks.filter(c=>c.dimension==='independentReview') :
            await reviewWriting(service,exec,row,outputs,checkRequest,()=>{
              // A lost model response must never cause automatic replay, even after restart.
              const interrupted = clone(row)
              record(interrupted,text,files,[...checks,...reviewChecks(frozen.reviewCriteria,'review-interrupted')])
              interrupted.stop = 'review-interrupted'
              save(interrupted)
            })
          if (expireIfDue()) return receipt(row)
          if (reviews.some(c=>c.unverified)) row.stop = 'review-unavailable'
        }
        checks.push(...reviews)
      }
      record(row,text,files,checks,review)
      save() // Journal the observed bytes before any native rollback.
    } else {
      ensure(row.best,'No measured revision. Verify round 0 before delivery. Do not repeat deliver.')
      row.stop ??= 'delivered'
      save()
    }
    if (row.restorePending || row.stop) {
      await reconcileFiles(task,row,checkRequest)
      if (row.restorePending) {
        row.restorePending=false
        save() // Clearing this flag also revokes recovery-only access.
        if (!row.stop) watchRefinement(service,agent)
        return receipt(row)
      }
    }
    checkRequest()
    return receipt(row)
  }).catch(error=>{
    // DSH propagates the identical hook object through the tool signal. Never
    // translate unrelated caller cancellations or storage failures to success.
    const row = service.store.state.taskRefinements?.[key]
    if (deadlineCauses.has(error) && error===exec.signal?.reason && row?.seq===seq &&
        row.stop==='timeout' && row.sessionId===session.id && row.preset===access.preset &&
        scope(service,agent)?.preset===access.preset && refiningCurrentTurn(service,session) &&
        requestDigest(session,seq)===row.original) return receipt(row)
    throw error
  })
}

export function taskRefinementTool(service,execution,createTaskContext) {
  return {
    name:'med_task_refine',
    description:'Refine the current deliverable only. Optional begin rules per output: calculations for numeric JSON fields (operation on original inputs or inputFile and column), verifySources for identifiers in successful current-turn tool results, requiredIds only for user-specified IDs (PMID:<digits>, never bare numbers). For open searches begin before lookup with verifySources:true and omit requiredIds. Use reviewCriteria only for open-ended writing gaps with separate user approval. Before drafting, begin with answer and/or files, requiredFields for JSON and requiredText for literal requirements. Then verify round 0 with text and existing UTF-8 output files. On review-and-verify, review the draft against the request and evidence. Call verify round 1 with review.checked (brief factual outcome). Omit text to retain the draft, or provide corrected text/files and review.correction. On repair-and-verify, repair the indicated issues and verify the next round. For JSON use only the raw JSON object in verify.text and return bestText verbatim without fences or commentary. Otherwise disclose incomplete checks. On stop-without-revision stop immediately, never retry or deliver. Use {"action":"deliver"} only for irreparable checks, an already reviewed result or file recovery. For a prior pending rollback, deliver restores eligible files. To keep current files unchanged, use {"action":"dismiss_recovery"} with separate user approval. Never interpret refusal as dismissal or retry an approval automatically. After restored or recovery-dismissed, begin the new task. With optimization off, use only deliver to finish a pending rollback in this same turn. Never submit secrets, patient data or scores.',
    parameters:{type:'object',additionalProperties:false,required:['action'],properties:{
      action:{type:'string',enum:['begin','verify','inspect','deliver','dismiss_recovery']},answer:rule,reviewCriteria:reviewSchema,
      files:{type:'array',items:fileRule,maxItems:8},review:reviewSchemaForTurn,round:{type:'integer',minimum:0},text:{type:'string'}}},
    output:{schema:{type:'object'},render:(_,value)=>[{type:'text',text:JSON.stringify(value)}]},
    presentCall:args=>({card:'generic',label:'med_task_refine · '+args.action}),
    isConcurrencySafe:()=>false,
    execute:(args,exec)=>execute(service,createTaskContext,args,execution(exec)),
  }
}

export function registerTaskRefinement(tools,service,execution,createTaskContext,owner) {
  return registerTool(tools,taskRefinementTool(service,execution,createTaskContext),{
    when:({agent})=>(!owner || agent===owner) && Boolean(scope(service,agent)),
  })
}
