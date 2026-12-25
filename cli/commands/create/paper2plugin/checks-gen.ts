// LOCKED: false
import {paperPrompts} from './prompt-text.js'
import {section} from './prompt-section.js'
import assert from 'node:assert/strict'
import {caseAuthorBatchActive,type CheckAuthorPhase} from './case-author-batch.js'
import {createHash} from 'node:crypto'
import {mkdir} from 'node:fs/promises'
import {redactInstallDiagnostic} from '../../../core/installer/engine/install-execution.js'
import {dirname, resolve} from 'node:path'
import {atomicWrite} from '../../metaharness/store.js'
import {assertIntakePath, readIntakeFile} from '../../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {loadSettings, type ModelUsage} from '../../metaharness/settings.js'
import type {EntryAddDraft} from '../entry-add-draft.js'
import {mechanismNames, type MechanismName} from '../entry-harness.js'
import {readGeneratedSkillManifest} from '../../../core/installer/engine/skill-manifest.js'
import {callDshAuthor,createReasoningEffort,type AuthorSession} from './dsh-session.js'
import {promptMaterials, type PaperMaterial} from './index.js'
import type {checkDraft} from '../entry-auto-admission.js'
import {object,parseUnambiguousJson,text} from '../../metaharness/manifest.js'
import {jsonObjectResponse} from '../../metaharness/runtime.js'
import {applyModuleEdits,checkSourceLines,EditAnchorError,resolveLineEdits,type EditRange} from './plugin-edits.js'
import {eventPredicateHints,methodCaseHints,fixtureFieldHints,resultBindingHints,moduleReferenceIssues,invocationDelta,resultFieldReview,type InvocationRepair} from './module-references.js'
import {checkModuleSyntax, ReferenceFailure, definitionsUsedAsArray, hostCallIssues, emitsSessionEvent, syntheticSessionEvent, toolResultIssue} from './tool-contract.js'
import {checkFeedbackDiagnostics,checkFeedbackSummary,loadCheckFeedback,saveCheckFeedback,type CheckFeedbackRound,type CheckFeedbackScope} from './check-feedback.js'
import {collectBatches,mapBatches} from './planning-batches.js'
import {withCheckReviewCheckpoint,maxCheckSourceBytes,type PendingCheckScript} from './check-preparation.js'

// Only malformed model-generated checks are local to a target. Runtime,
// input, and filesystem errors must still fail the command.
export class InvalidGeneratedChecks extends Error {
  preparation?:{scope:CheckFeedbackScope;sessions:AuthorSession[];priorFeedback:CheckFeedbackRound[];feedback:CheckFeedbackRound[]}
}
class NoCheckEdits extends InvalidGeneratedChecks {}
class CheckEditFormat extends assert.AssertionError {
  constructor(){
    super({message:'checks.mjs: return a single valid JSON object with edits, without extra text or duplicate keys'})
  }
}

const editLimits={maxEdits:24,maxFragmentChars:1024,maxTotalChars:4096}
type EditSize={edit:number;beforeChars:number;afterChars:number}

// Count resolved refs as well as literal fragments. Report all excesses
// together, without echoing a rejected (possibly very large) payload.
class CheckEditLimit extends assert.AssertionError {
  readonly usage
  readonly summary
  constructor(sizes:EditSize[],totalChars:number) {
    const {maxFragmentChars,maxTotalChars}=editLimits
    const over=sizes.flatMap(({edit,beforeChars,afterChars})=>
      (['before','after'] as const).flatMap(field=>{
        const length=field==='before'?beforeChars:afterChars
        return length>maxFragmentChars?[{edit,field,length,excess:length-maxFragmentChars}]:[]
      }))
    const first=over[0]
    super({message:first?'checks.mjs edit '+first.edit+': '+(first.field==='before'?'previous':'replacement')+
      ' fragment ('+first.field+') length '+first.length+' exceeds '+maxFragmentChars+
      '. Keep unchanged context outside the edit. Submit all edits against the same previousChecksMjs.':
      'checks.mjs: use short exact edits, at most '+maxTotalChars+' characters total. Received '+totalChars+
      ' for before and after combined. No edits applied. Retain the original assertions and change only the necessary expressions.'})
    const totalExcess=Math.max(0,totalChars-maxTotalChars)
    this.usage={totalChars,totalExcess,over,sizes}
    this.summary='Rejected edit lengths: '+totalChars+'/'+maxTotalChars+' total'+
      (over.length?', excess by fragment: '+over.map(x=>x.edit+'.'+x.field+' +'+x.excess).join(', '):'')
  }
}

export function reviseCheckSource(previous:string,answer:string,{retainDraft=false,originalLines,removalLine,ranges}:
    {retainDraft?:boolean;originalLines?:number[];removalLine?:number;ranges?:EditRange[]}={}) {
  const json=jsonObjectResponse(answer.trim(),['edits'])
  if(!json)throw new CheckEditFormat()
  const proposal=object(parseUnambiguousJson(json))
  if(Object.keys(proposal).length!==1||!Array.isArray(proposal.edits))throw new CheckEditFormat()
  const raw=proposal.edits
  assert(raw.length<=editLimits.maxEdits,'return only {"edits":[{"before":"...","after":"..."}]} with at most 24 exact edits')
  const edits=resolveLineEdits(previous,raw,'checks.mjs')
  if (retainDraft && !raw.length) return previous
  if (!edits.length) throw new NoCheckEdits('独立复核未提出检查脚本改动，沿用原文件等待核对。')
  const fragments=edits.map(value=>object(value,['line','before','after']))
  const sizes=fragments.map(({before,after},index)=>{
    return {edit:index+1,beforeChars:typeof before==='string'?before.length:0,afterChars:typeof after==='string'?after.length:0}
  })
  const chars=sizes.reduce((total,row)=>total+row.beforeChars+row.afterChars,0)
  if(chars>editLimits.maxTotalChars||sizes.some(row=>Math.max(row.beforeChars,row.afterChars)>editLimits.maxFragmentChars))
    throw new CheckEditLimit(sizes,chars)
  for (const [index,{line,before,after}] of fragments.entries()) {
    const label='checks.mjs edit '+(index+1)+': '
    const limit=' must be a nonempty string of at most 1024 characters without control codes. Use line and a short exact expression.'
    const anchor=text(before,label+'previous fragment (before)'+limit,editLimits.maxFragmentChars)
    if(removalLine!==undefined && after===''){
      const offset=previous.indexOf(anchor)
      const start=typeof line==='number'?line:offset<0?undefined:previous.slice(0,offset).split('\n').length
      assert(start!==undefined && start<=removalLine && removalLine<start+anchor.split('\n').length,
        label+'empty replacement must include the diagnosed syntax line '+removalLine)
    }else text(after,label+'replacement fragment (after)'+limit,editLimits.maxFragmentChars)
  }
  const resolved:EditRange[]=[]
  const result=applyModuleEdits(previous,edits,'checks.mjs',editLimits.maxEdits,resolved)
  assert(result!==previous,'checks.mjs: no change')
  // Only report the author's exact, resolved anchors. Line numbers in the
  // rejected replacement can shift when an edit inserts newlines.
  ranges?.push(...resolved)
  if(originalLines){
    for(const {originalLine} of resolved.sort((a,b)=>a.edit-b.edit))
      if(!originalLines.includes(originalLine))originalLines.push(originalLine)
  }
  return result
}

const VALID_ROLES = new Set<string>([...mechanismNames, 'environment'])

/** 数据：按角色提供的多个独立检查模块源码；算法：确定性拼装为单个按 role 分派的独立检查模块，避免多文件校验漂移。 */
export function combineRoleChecksBuffers(items: Array<{role: string; source: string}>): Buffer {
  assert(items.length > 0, 'provide at least one role check module')
  const seen = new Set<string>()
  const blocks: string[] = [
    '// LOCKED: false',
    '// Combined role-dispatching independent checks generated from explicit role=FILE mappings.',
    'const __roleHandlers = Object.create(null);',
  ]
  for (const item of items) {
    assert(VALID_ROLES.has(item.role), 'invalid role in --checks role=FILE: ' + item.role)
    assert(!seen.has(item.role), 'duplicate role in --checks: ' + item.role)
    seen.add(item.role)
    assert(!/^\s*import\s+/m.test(item.source), 'per-role checks module must not contain top-level import statements: ' + item.role)
    const stripped = item.source
      .replace(/^\s*export\s+(async\s+)?function\s+(runtimeCheck|integrationCheck)\b/gm, '$1function $2')
      .replace(/^\s*export\s+\{[^}]*\};?\s*$/gm, '')
    blocks.push(
      `__roleHandlers[${JSON.stringify(item.role)}] = (() => {\n${stripped}\n  return { runtimeCheck, integrationCheck };\n})();`,
    )
  }
  blocks.push(
    'export async function runtimeCheck(ctx, assert, meta) {',
    '  const handler = __roleHandlers[meta?.role];',
    '  assert.ok(handler && typeof handler.runtimeCheck === "function", "missing runtimeCheck for role: " + meta?.role);',
    '  return handler.runtimeCheck(ctx, assert, meta);',
    '}',
    'export async function integrationCheck(ctx, assert, meta) {',
    '  const handler = __roleHandlers[meta?.role];',
    '  assert.ok(handler && typeof handler.integrationCheck === "function", "missing integrationCheck for role: " + meta?.role);',
    '  return handler.integrationCheck(ctx, assert, meta);',
    '}',
  )
  return Buffer.from(blocks.join('\n') + '\n', 'utf8')
}

function stripCodeFence(raw: string): string {
  return raw.trim().replace(/^```(?:javascript|js|mjs)?\s*/i, '').replace(/\s*```$/, '').trim() + '\n'
}

/** 数据：生成的独立检查源码；算法：拦截已观测到的 DSH 宿主接口误用（未调用 definitions()、不存在的 agent.run、自行 apply 或 mock ctx）。 */
export function lintChecksHostApi(code: string): string[] {
  const body = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
  const issues = hostCallIssues(code)
  if (emitsSessionEvent(code)) issues.push(syntheticSessionEvent)
  if (/\bctx(?:\?\.|\.)plugin(?:\?\.|\.)load\s*(?:\?\.)?\s*\(/.test(body))
    issues.push('The host has already activated this plugin. Do not load it in a check. Call its actual registered tool or injected service on the supplied ctx and assert the observed result. A local reimplementation cannot stand in for the plugin.')
  const issue = toolResultIssue(code)
  if (issue) issues.push(issue)
  if (definitionsUsedAsArray(body)) issues.push('ctx.tools.definitions is a method; use ctx.tools.definitions() which returns a ToolDefinition array')
  if (/\bagent\.run\s*\(/.test(body)) issues.push('DSH Agent has no run(); drive turns through runTask({prompt, responses}) in integrationCheck')
  if (/\bctx\.agents\.createAgent\s*\(/.test(body)) issues.push('ctx.agents.createAgent is the internal factory hook; use await ctx.agents.create({sessionId}) which returns {agent, dispose}')
  // 只拦截对插件入口的重新 apply 或显式 mock ctx，Reflect.apply / Function.prototype.apply 等正常用法不误报。
  if (/\b(?:plugin|mod|pluginModule)\.apply\s*\(\s*(?:ctx|fake|mock)/i.test(body) || /\b(?:const|let|var)\s+(?:fake|mock)Ctx\b/i.test(body)) issues.push('independent checks must use the real injected ctx; never call apply() or build a mock ctx')
  if (/\.session\.events\s*\(/.test(body)) issues.push('DSH Session has no events() method; read session events via await ctx.sessionQuery.readSession(sessionId) or inspect runTask result.events')
  if (/ctx\.reflect\.get\s*\(\s*['"`]sandboxPolicy['"`]\s*\)\s*,\s*undefined|undefined\s*,\s*ctx\.reflect\.get\s*\(\s*['"`]sandboxPolicy['"`]\s*\)/.test(body)) {
    issues.push('never assert ctx.reflect.get("sandboxPolicy") is undefined; uninjected reflect access throws in Cordis and the host mounts native sandboxPolicy')
  }
  if (/\bfunction\s+unwrap\s*\(/.test(body) && !/Array\.isArray\s*\(\s*raw\s*\)/.test(body)) {
    issues.push('unwrap(raw) must also handle top-level Array.isArray(raw) because tool/result message.content is already a ContentBlock[] array')
  }
  return issues
}

// Scope an API erratum to the exact offending tokens. Scripts with no
// proven sites (including syntax errors) still require separate review.
export function invocationReview(previous:string,roles:readonly string[]) {
  const sites:InvocationRepair[]=[]
  try {
    const issues=moduleReferenceIssues(previous,'checks',new Map(),roles,sites)
    if(!sites.length)return
    const locations=sites.slice(0,24).map(s=>({line:s.line,...(s.callLine?{callLine:s.callLine}:{}),
      ...(s.assertionLine?{assertionLine:s.assertionLine}:{}),
      kind:s.kind,token:previous.slice(s.start,s.end).slice(0,120)}))
    return {
      diagnostics:{locations,issues:[...issues.values()]},
      verify:(next:string,line?:number)=>invocationDelta(previous,next,sites,line),
    }
  }catch(error) {
    if(!(error instanceof SyntaxError))throw error
  }
}

export async function verifyChecksSyntax(code: string, expectedRoles: string[] = []): Promise<void> {
  assert(Buffer.byteLength(code)<=maxCheckSourceBytes,'checks.mjs exceeds its source size limit')
  assert(/\bexport\s+async\s+function\s+runtimeCheck\b/.test(code), 'generated checks must export async function runtimeCheck')
  assert(/\bexport\s+async\s+function\s+integrationCheck\b/.test(code), 'generated checks must export async function integrationCheck')
  assert(!/^\s*import\s/m.test(code), 'generated checks must not contain import statements; use the provided assert')
  const issues = lintChecksHostApi(code)
  try {await checkModuleSyntax('checks.mjs',code,expectedRoles)}
  catch (error) {
    // The same script can have a host API typo and a missing parameter in
    // a helper. Send both in one correction without duplicating diagnostics.
    if (!issues.length || !(error instanceof ReferenceFailure)) throw error
    for (const issue of error.issues.values()) if (!issues.includes(issue)) issues.push(issue)
  }
  assert(!issues.length, 'generated checks misuse DSH host APIs: ' + issues.join('; '))
  if (expectedRoles.length > 1) {
    const missingRoles = expectedRoles.filter(r => !code.includes(`'${r}'`) && !code.includes(`"${r}"`))
    assert(!missingRoles.length, 'generated checks omitted role branch(es): ' + missingRoles.join(', '))
  }
}

function sliceHeadAndTail(source: string, maxChars: number): string {
  if (source.length <= maxChars) return source
  const half = Math.floor(maxChars / 2)
  return source.slice(0, half) + '\n/* ... middle helper lines omitted for prompt budget ... */\n' + source.slice(-half)
}

export function buildDeterministicSkillChecks(skillNames: string[], files: unknown): string {
  assert(skillNames.length === 1 && Array.isArray(files), 'expected one reviewed Skill per check')
  const manifest = files.find(file => file?.filename === 'SKILL.md')?.content
  assert(typeof manifest === 'string', 'missing reviewed SKILL.md')
  const {body} = readGeneratedSkillManifest(manifest,{name:skillNames[0]!})
  const digest = createHash('sha256').update(body).digest('hex')
  return `// LOCKED: false
const name = ${JSON.stringify(skillNames[0])};
const expectedDigest = ${JSON.stringify(digest)};

async function instructions(ctx, assert) {
  const loaded = await ctx.skills.get(name, {});
  assert.ok(loaded && loaded.name === name && typeof loaded.content === 'string', 'expected the reviewed Skill');
  const bytes = new TextEncoder().encode(loaded.content.trim());
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  assert.equal(Array.from(hash, n => n.toString(16).padStart(2,'0')).join(''), expectedDigest, 'Skill instructions differ from reviewed draft');
  return loaded.content.trim();
}

export async function runtimeCheck(ctx, assert) {
  const listed = await ctx.skills.list({});
  assert.ok(listed.some(s => s.name === name), 'Skill not discoverable');
  await instructions(ctx, assert);
}

export async function integrationCheck(ctx, assert, {runTask}) {
  const body = await instructions(ctx, assert);
  const turn = await runTask({prompt:'Load the instructions of ' + name,
    responses:[{tool:'skill', arguments:{name}}, 'Done']});
  const call = turn.events.find(e => e.type === 'tool/call' && e.data.name === 'skill');
  assert.ok(call && call.data.callId, 'agent did not call the skill tool');
  const result = turn.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data.message;
  assert.ok(result && !result.isError && result.content.some(b => b.type === 'text' && b.text.includes(body)), 'agent did not receive the reviewed instructions');
}
`
}

type CheckRevision={previous:string;feedback:string[];replaceUnapproved?:true}

// Only the location and a bounded observation category flow back to the
// script author. Neither reader can supply an expected value or an edit.
const effectGuidance={
  dispatch:'在触发前保存接收端调用数，触发后只核对新增请求的目标、参数和顺序。测试桩只记录收到的请求，不代替组件发起调用。',
  guard:'先在同一入口证明未拦截时动作可以发生，再核对命中条件后该动作确实没有执行。从接收端核对执行记录，不能只看拒绝标志或由测试自行跳过动作。',
  state:'先读取初态，触发真实写入，再从同一作用域的下一次读取核对变化。写入和读取沿用同一对象标识。测试桩不能预填目标状态。',
  delivery:'在最终接收位置核对交付内容及其去向。按契约从指定接收处辨认本次结果，不能只检查内部缓存、拟交付内容或自报完成。',
  decision:'用不同的输入条件独立推导并核对返回的决策。不能让输入或测试桩直接给出预期决策。',
} as const

// A syntax check cannot tell whether an earlier fixture already changed the
// state used by a negative example. Review the script and source contract
// without the implementation, its self-tests or an execution result.
type CheckRequirement={id:number;text:string}
type ScenarioFinding={line:number;relatedLine?:number;kind:'state-overlap'|'wrong-order'|'wrong-scope'|'wrong-condition'|'unobserved-effect';
  effect?:keyof typeof effectGuidance;uncovered?:{id:number;quote:string}[];condition?:{id:number;quote:string}}

export function hasConfirmedScenarioDefect(findings:readonly string[]) {
  return findings.some(finding=>/^冻结前复核 (?:state-overlap|wrong-order|wrong-scope|wrong-condition|unobserved-effect)。对照第 \d+ 行(?:与第 \d+ 行)?，复核确认，相关行 /.test(finding))
}

export async function scenarioReview(context:string[],code:string,ask:(prompt:string,phase:CheckAuthorPhase,preferReasoning?:boolean)=>Promise<string>,
    requirements:readonly CheckRequirement[]=[]){
  const lines=code.split('\n')
  const numbered=lines.flatMap((source,index)=>source.trim()?[{line:index+1,source}]:[])
  const requiredIds=requirements.map(row=>row.id)
  const hints=eventPredicateHints(code)
  const methods=methodCaseHints(code)
  const fields=fixtureFieldHints(code)
  const bindings=resultBindingHints(code)
  assert(new Set(requiredIds).size===requiredIds.length,'duplicate effect requirement')
  const reviewContext=(scope:readonly CheckRequirement[])=>[...context,paperPrompts['5-02-probe-tool'],
    ...(hints.length?[section('event_contract_hints',hints)]:[]),
    ...(fields.length?[section('fixture_field_hints',fields)]:[]),
    ...(bindings.length?[section('result_binding_hints',bindings)]:[]),
    ...(methods.length?[section('method_case_hints',methods)]:[]),...(requirements.length?[
    section('required_effects',scope)]:[]),section('check_scenarios',numbered)]
  const base=reviewContext(requirements)
  const readId=(value:unknown):number|undefined=>{
    const n=typeof value==='string' && /^[1-9]\d*$/.test(value)?Number(value):value
    return typeof n==='number' && Number.isSafeInteger(n) && n>0?n:undefined
  }
  const readLine=(value:unknown):number|undefined=>{
    const n=readId(value)
    return n!==undefined && !!lines[n-1]?.trim()?n:undefined
  }
  // Only local constraints and validated line numbers may be returned to
  // the reader. Never forward an unknown key, answer or parser exception.
  const lineRule='请复制 check_scenarios 中对应对象的 line 字段。source 是该行原文，数组位置不是行号。'
  class ReviewFormat extends Error {}
  function requireField(ok:unknown,detail:string):asserts ok {
    if (!ok) throw new ReviewFormat(detail)
  }
  const lineList=(value:unknown,path:string,min:number,max:number,subject:string):number[]=>{
    requireField(Array.isArray(value),path+' 必须为整数行号数组。'+lineRule)
    requireField(value.length>=min && value.length<=max,
      path+' 须列出 '+min+' 到 '+max+' 个行号，本次有 '+value.length+' 项。')
    const numbers=value.map(readLine)
    const invalid=numbers.flatMap((line,index)=>line===undefined?[index]:[])
    const unique=new Set<number>(),duplicates=new Set<number>()
    for(const line of numbers){
      if(line===undefined)continue
      if(unique.has(line))duplicates.add(line)
      unique.add(line)
    }
    if(invalid.length||duplicates.size){
      const blank=invalid.filter(index=>{
        const n=readId(value[index])
        return n!==undefined&&n<=lines.length
      })
      // A location can be valid even if its relevance is still unverified.
      // Never repair the list by silently removing or moving a citation.
      const brief=(refs:number[])=>refs.slice(0,8).join('、')+(refs.length>8?' 等 '+refs.length+' 项':'')
      throw new ReviewFormat(subject+'，'+path+' 的'+[
        ...(invalid.length?['无效数组下标：'+brief(invalid)]:[]),
        ...(blank.length?['其中指向空行的下标：'+brief(blank)]:[]),
        ...(invalid.length>blank.length?['其余无效项的格式或范围有误']:[]),
        ...(duplicates.size?['重复行号：'+brief([...duplicates])]:[]),
        ...(unique.size?['上轮可定位的行号：'+brief([...unique])]:[]),
      ].join('。')+'。重新核对证据并完整提交该项，每行只列一次。'+lineRule)
    }
    return numbers as number[]
  }
  const rowObject=(value:unknown,keys:string[],path:string)=>{
    try {return object(value,keys)}
    catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error
      throw new ReviewFormat(path+' 只接受 JSON 对象，可用键为 '+keys.join('、')+'。')
    }
  }
  async function read<T>(stage:'coverage'|'counterevidence',prompt:()=>string[],parse:(raw:unknown)=>T,preferReasoning=false,initialConstraint?:string):Promise<T> {
    let constraint=initialConstraint
    for (let attempt=0;;attempt++) {
      const current=prompt()
      if(constraint)current.push(section('review_validation',{stage,constraint}),
        '只补交本轮仍需核对的行。已校验的行由程序保留。不要删除实际疑点或改变原判断。')
      const answer=await ask(current.join('\n'),stage,preferReasoning||Boolean(constraint))
      try {
        const json=jsonObjectResponse(answer.trim())
        requireField(json,'只返回一个完整的合法 JSON 对象，不能有重复键或附加说明。')
        return parse(parseUnambiguousJson(json))
      }
      catch(error) {
        if (!(error instanceof ReviewFormat || error instanceof assert.AssertionError || error instanceof SyntaxError)) throw error
        constraint=error instanceof ReviewFormat ? error.message : '只返回一个合法 JSON 对象，不能有重复键或代码围栏。'
        if (attempt) throw new InvalidGeneratedChecks('验收场景复核没有返回有效的结论或行号。'+
          (stage==='coverage'?'场景覆盖':'独立反证')+'：'+constraint)
      }
    }
  }
  // A negative observation is not evidence of coverage. When its location
  // is valid but its text is not a literal excerpt, discard the text and
  // challenge the entire frozen requirement in a separate review.
  type Gap={quote:string;line:number;expanded:boolean}
  const reported=new Map<number,Map<string,Gap>>()
  const missingQuote=(requirement:CheckRequirement,quote:unknown,whole:unknown)=>{
    if(whole===true && quote===undefined)return {quote:requirement.text,expanded:false}
    if(whole!==undefined||typeof quote!=='string'||!quote.trim()||quote.length>400)return
    if(quote.trim().length>=Math.min(6,requirement.text.trim().length)&&requirement.text.includes(quote))
      return {quote,expanded:false}
    return {quote:requirement.text,expanded:true}
  }
  const covered=new Set<number>()
  let checkedIssues:ScenarioFinding[]|undefined
  const remainingRequirements=()=>requirements.filter(requirement=>!covered.has(requirement.id))
  function readIssues(issues:unknown):ScenarioFinding[] {
    requireField(Array.isArray(issues) && issues.length<=8,'issues 必须是数组，最多 8 项。')
    const seen=new Set<string>()
    return issues.map((row,i)=>{
      const path='issues['+i+']'
      const {line:rawLine,relatedLine:rawRelatedLine,kind,effect:rawEffect,condition:rawCondition}=rowObject(row,['line','relatedLine','kind','effect','condition'],path)
      const effect=rawEffect??undefined,condition=rawCondition??undefined
      const line=readLine(rawLine),relatedLine=readLine(rawRelatedLine)
      requireField(line!==undefined,path+'.line 无效。'+lineRule)
      requireField(relatedLine!==undefined || kind==='unobserved-effect' && rawRelatedLine==null,
        path+'.relatedLine 无效。'+lineRule+' 缺失动作没有对应触发行时，仅 unobserved-effect 可省略 relatedLine。')
      requireField(line!==relatedLine,path+'.relatedLine 不能与主行号相同。请另引相关输入或状态变化所在行。')
      requireField(kind==='state-overlap' || kind==='wrong-order' || kind==='wrong-scope' || kind==='wrong-condition' || kind==='unobserved-effect',
        path+'.kind 只能是 state-overlap、wrong-order、wrong-scope、wrong-condition 或 unobserved-effect。')
      if(kind==='unobserved-effect'){
        requireField((requirements.length>0 && effect===undefined) ||
          (typeof effect==='string' && Object.hasOwn(effectGuidance,effect)),
          path+'.effect 取值为 '+Object.keys(effectGuidance).join('、')+
          (requirements.length?'，也可用 coverage.missing 中的逐字要求定位缺失动作并省略此字段。':'，须填写。'))
      } else requireField(effect===undefined,path+'.effect 只适用于 unobserved-effect，其他类别请省略此键。')
      let rule:ScenarioFinding['condition']
      if(kind==='wrong-condition' && requirements.length){
        const {id,quote}=rowObject(condition,['id','quote'],path+'.condition')
        const requirement=requirements.find(r=>r.id===readId(id))
        requireField(requirement && typeof quote==='string' && quote.trim().length>=Math.min(6,requirement.text.trim().length) &&
          quote.length<=400 && requirement.text.includes(quote),
          path+'.condition 必须引用 required_effects 中的 id 和该项限定适用条件的逐字短句。')
        rule={id:requirement.id,quote}
      } else requireField(condition===undefined,path+'.condition 仅适用于有 required_effects 的 wrong-condition 疑点。')
      const finding={line,...(relatedLine===undefined?{}:{relatedLine}),kind,...(effect===undefined?{}:{effect:effect as keyof typeof effectGuidance}),
        ...(rule?{condition:rule}:{})} satisfies ScenarioFinding
      const identity=snapshotDigest(finding)
      requireField(!seen.has(identity),path+' 重复。相同场景疑点只列一次。')
      seen.add(identity)
      return finding
    })
  }
  function readCoverageRow(value:unknown,requirement:CheckRequirement,path:string) {
    const {assertions,missing}=rowObject(value,['id','assertions','missing'],path)
    const verifiedAssertions=lineList(assertions,path+'.assertions',0,numbered.length,'要求 '+requirement.id)
    requireField(Array.isArray(missing) && missing.length<=16 &&
      (verifiedAssertions.length>0 || missing.length>0),path+' 须列出已核验的行或尚未核验的具体要求。')
    for(const [j,rawMissing] of missing.entries()){
      const {quote:rawQuote,whole,line:rawLine}=rowObject(rawMissing,['quote','whole','line'],path+'.missing['+j+']')
      const line=readLine(rawLine)
      const quote=missingQuote(requirement,rawQuote,whole)
      requireField(quote!==undefined,
        path+'.missing 对应要求 '+requirement.id+'，使用 {"whole":true,"line":实际非空行号} 保留缺口，省略 quote。')
      requireField(line!==undefined,path+'.missing.line 须引用实际脚本中最相关的位置。'+lineRule)
    }
  }
  function rememberMissing(value:unknown,requirement:CheckRequirement) {
    if(!value||typeof value!=='object')return
    const row=value as {missing?:unknown}
    if(!Array.isArray(row.missing)||row.missing.length>16)return
    const locations=reported.get(requirement.id)??new Map<string,Gap>()
    for(const missing of row.missing){
      const ref=missingQuote(requirement,missing?.quote,missing?.whole),line=readLine(missing?.line)
      // Repeated identical evidence is one observation. Keep distinct
      // verified locations of the same unmet requirement for counterevidence.
      if(ref&&line!==undefined){
        const key=JSON.stringify([ref.quote,line])
        if(!locations.get(key)?.expanded)locations.set(key,{...ref,line})
      }
    }
    if(locations.size)reported.set(requirement.id,locations)
  }
  function mergeIssues(issues:unknown) {
    const details=readIssues(issues)
    for(const finding of details){
      if(finding.kind==='unobserved-effect'&&!finding.effect)
        requireField([...reported.values()].some(locations=>[...locations.values()].some(location=>location.line===finding.line)),
          '第 '+finding.line+' 行的 issues 项缺少 effect，且同一行没有 coverage.missing。'+
          '若此缺口已在 coverage.missing 中逐字登记，可去掉重复的 issues 项；否则为该 issues 项选择 effect。保留实际缺口。')
    }
    // A reader can repeat a valid issue during format correction. Retain
    // that evidence once and retain newly grounded, distinct locations.
    const kept=new Map((checkedIssues??[]).map(row=>[snapshotDigest(row),row]))
    for(const finding of details)kept.set(snapshotDigest(finding),finding)
    checkedIssues=[...kept.values()]
  }
  const coveragePrompt=()=>{
    const pending=remainingRequirements().map(row=>row.id)
    // Once the local scenario issues have been checked, present only the
    // outstanding requirement rows. Earlier decisions remain in the parser
    // and the complete requirements still reach the counterevidence reader.
    return [...(checkedIssues===undefined?base:reviewContext(remainingRequirements())),...(requirements.length?
      [section('coverage_contract',{rowIds:pending,rowCount:pending.length})]:[]),
      ...(checkedIssues!==undefined?[section('review_progress',{issuesReviewed:true})]:[]),
      paperPrompts['5-02-scenarios'],paperPrompts['5-02-report-issues'],
      ...(requirements.length?[paperPrompts['5-02-report-coverage']]:[])]
  }
  // Keep only the parser's diagnosis for the row that will be re-read.
  // The independent reader must not see the other reader's proposed answer.
  const rowErrors=new Map<number,string>()
  let issuesError:string|undefined
  const parseCoverage=(raw:unknown)=>{
    const {issues,coverage}=rowObject(raw,requirements.length?['issues','coverage']:['issues'],'复核结果')
    const errors:string[]=[]
    if(requirements.length){
      if(!Array.isArray(coverage))errors.push('coverage 须为逐项对应 coverage_contract.rowIds 的数组。')
      else {
        const ids=new Set(requirements.map(row=>row.id))
        if(coverage.some(row=>!ids.has(readId(row?.id)??0)))
          errors.push('coverage 只能返回本轮 coverage_contract.rowIds 中的编号。')
        for(const requirement of requirements){
          const matches=coverage.filter(row=>readId(row?.id)===requirement.id)
          if(!matches.length&&covered.has(requirement.id))continue
          if(matches.length!==1){
            const reason=(matches.length?'重复 id ':'缺少 id ')+requirement.id
            errors.push(reason)
            rowErrors.set(requirement.id,reason)
            continue
          }
          const row=matches[0]
          rememberMissing(row,requirement)
          try{
            readCoverageRow(row,requirement,'coverage['+coverage.indexOf(row)+']')
            covered.add(requirement.id)
            rowErrors.delete(requirement.id)
          }catch(error){
            if(!(error instanceof ReviewFormat))throw error
            errors.push(error.message)
            rowErrors.set(requirement.id,error.message.replace(/coverage\[\d+\]/,'coverage[0]'))
          }
        }
      }
    }
    try{
      mergeIssues(issues)
      issuesError=undefined
    }catch(error){
      if(!(error instanceof ReviewFormat))throw error
      issuesError=error.message
      errors.push(error.message)
    }
    requireField(!errors.length,errors.slice(0,12).join('。'))
    requireField(checkedIssues!==undefined&&!remainingRequirements().length,'本轮仍有未核对的要求或场景疑点。')
  }
  try{await read('coverage',coveragePrompt,parseCoverage)}catch(error){
    if(!(error instanceof InvalidGeneratedChecks)||!requirements.length||
      !remainingRequirements().length&&!issuesError)throw error
    // After an incomplete combined review, ask independent readers for each
    // outstanding requirement. Do not resubmit validated rows. The original
    // script and its complete public contract remain the basis for review.
    await mapBatches(remainingRequirements(),requirement=>read('coverage',()=>[
      ...reviewContext([requirement]),section('coverage_contract',{rowIds:[requirement.id],rowCount:1}),
      paperPrompts['5-02-scenarios'],paperPrompts['5-02-coverage-row']],raw=>{
        const {coverage}=rowObject(raw,['coverage'],'单项覆盖结果')
        requireField(Array.isArray(coverage)&&coverage.length===1&&readId(coverage[0]?.id)===requirement.id,
          '只返回本次要求 '+requirement.id+' 的 coverage 行。')
        rememberMissing(coverage[0],requirement)
        readCoverageRow(coverage[0],requirement,'coverage[0]')
        covered.add(requirement.id)
      },true,rowErrors.get(requirement.id)))
    if(checkedIssues===undefined||issuesError)await read('coverage',()=>[...base,
      paperPrompts['5-02-scenarios'],paperPrompts['5-02-report-issues'],paperPrompts['5-02-issues-only']],raw=>{
        const {issues}=rowObject(raw,['issues'],'场景疑点结果')
        mergeIssues(issues)
      },true,issuesError)
  }
  requireField(checkedIssues!==undefined&&!remainingRequirements().length,'本轮仍有未核对的要求或场景疑点。')
  const findings=(()=>{
    // Keep a gap even through a subsequent correction of other fields.
    // A refutation about another issue on the same line cannot clear an
    // expanded requirement. The existing batch splitter separates them.
    const details=checkedIssues!.map(finding=>({...finding}))
    const expandedGaps:ScenarioFinding[]=[]
    for(const [id,locations] of reported){
      for(const {quote,line,expanded} of locations.values()){
        if(expanded){
          expandedGaps.push({line,kind:'unobserved-effect',uncovered:[{id,quote}]})
          continue
        }
        let finding=details.find(f=>f.line===line&&f.kind==='unobserved-effect')??details.find(f=>f.line===line)
        if(!finding){
          finding={line,kind:'unobserved-effect'}
          details.push(finding)
        }
        finding.uncovered??=[]
        finding.uncovered.push({id,quote})
      }
    }
    return [...details,...expandedGaps]
  })()
  if (!findings.length) return []
  const sourceLines=checkSourceLines(code)
  const location=(n:number)=>sourceLines[n-1]?.[2] ?? n
  // A later assertion or a reset can disprove a local finding. Require a
  // fresh reader to cite the counterevidence, without disclosing any run.
  // One assertion can expose several independent defects. Keep every
  // distinct finding, while each counterevidence request has unique line
  // IDs so its existing response contract remains unambiguous.
  const batches:ScenarioFinding[][]=[]
  for(const finding of findings){
    const batch=batches.find(rows=>rows.length<8&&!rows.some(row=>row.line===finding.line))
    if(batch)batch.push(finding)
    else batches.push([finding])
  }
  return collectBatches(batches,async batch=>{
    const verified=new Map<number,string[]>()
    const lineErrors=new Map<number,string>()
    const remaining=()=>batch.filter(f=>!verified.has(f.line))
    function readFinding({line,relatedLine,kind,effect,uncovered,condition}:ScenarioFinding,value:unknown,path:string) {
      const row=rowObject(value,['line','verdict','evidence'],path)
      const {verdict,evidence}=row
      requireField(verdict==='defect' || verdict==='refuted' || verdict==='uncertain',
        path+'.verdict 必须为 defect、refuted 或 uncertain。')
      const cited=lineList(evidence,path+'.evidence',1,numbered.length,'疑点主行 '+line)
      if (verdict==='refuted') {
        requireField(cited.some(n=>n!==line && n!==relatedLine),
          path+'.evidence 需要引用 '+(relatedLine===undefined?line:line+'、'+relatedLine)+' 之外能推翻疑点的直接证据。')
        return []
      }
      // Derive edit anchors only from the current unapproved script.
      // Row numbers without an anchor still require an exact fragment.
      const pathRefs={...(relatedLine===undefined?{}:{trigger:location(relatedLine)}),
        assertion:location(line),evidence:cited.map(location)}
      return ['冻结前复核 '+kind+'。对照第 '+line+' 行'+(relatedLine===undefined?'':'与第 '+relatedLine+' 行')+'，'+
        (verdict==='defect'?'复核确认':'仍须核实')+'，相关行 '+cited.join('、')+
        '。'+(effect?effectGuidance[effect]:kind==='wrong-condition'?
          '还原实际执行的分支，核对该断言使用的判据是否适用于当前输入。保留有效分支的全部检查。':
          '核对同一调用的输入、前置状态和实际效果。')+
        (condition?' 判据适用条件 '+JSON.stringify(condition)+'。':'')+
        (uncovered?.length?' 未核验要求编号 '+[...new Set(uncovered.map(item=>item.id))].join('、')+
          '。未覆盖的公开要求 '+JSON.stringify(uncovered)+'。':'')+
        '保留验收目标、正反对照与原文判据。核对位置 '+JSON.stringify(pathRefs)]
    }
    const reviewBatch=(scope:ScenarioFinding[],initialConstraint?:string)=>read('counterevidence',()=>{
      const pending=scope.filter(f=>!verified.has(f.line))
      return [...base,section('check_findings',pending),
        section('counterevidence_contract',{lines:pending.map(row=>row.line),rowCount:pending.length}),
        paperPrompts['5-02-counterevidence']]
    },raw=>{
      const {reviews}=rowObject(raw,['reviews'],'复核结果')
      requireField(Array.isArray(reviews),'reviews 必须逐项对应 check_findings 的主行号。')
      const pending=scope.filter(f=>!verified.has(f.line)),errors:string[]=[]
      const ids=new Set(pending.map(f=>f.line))
      if(reviews.some(row=>!ids.has(readLine(row?.line)??0)))
        errors.push('reviews 只能返回本轮 counterevidence_contract.lines 的主行号。')
      for(const finding of pending){
        const rows=reviews.filter(row=>readLine(row?.line)===finding.line)
        if(rows.length!==1){
          const reason=(rows.length?'重复行号 ':'缺少行号 ')+finding.line
          errors.push(reason)
          lineErrors.set(finding.line,reason)
          continue
        }
        try{verified.set(finding.line,readFinding(finding,rows[0],'reviews['+reviews.indexOf(rows[0])+']'))}
        catch(error){
          if(!(error instanceof ReviewFormat))throw error
          errors.push(error.message)
          lineErrors.set(finding.line,error.message.replace(/reviews\[\d+\]/,'reviews[0]'))
        }
      }
      requireField(!errors.length,errors.slice(0,8).join('。'))
      requireField(scope.every(f=>verified.has(f.line)),'仍有未核对的场景疑点。')
    },Boolean(initialConstraint),initialConstraint)
    try {await reviewBatch(batch)}
    catch(error) {
      if(!(error instanceof InvalidGeneratedChecks)||batch.length<2||!remaining().length)throw error
      // Exhausting a combined response does not invalidate its accepted
      // rows. Smaller independent requests must still review every gap.
      await mapBatches(remaining(),finding=>reviewBatch([finding],lineErrors.get(finding.line)??error.message))
    }
    return batch.flatMap(f=>verified.get(f.line)!)
  })
}

// A parser diagnostic with a real source line can locate a small syntax
// error in an otherwise complete draft. Do not retain response delimiters,
// incomplete modules or an invalid revision as an editing baseline.
function syntaxAnchor(error:Error,code:string) {
  const at=/^generated checks syntax\/load error: checks\.mjs:(\d+)\r?\n/.exec(error.message)
  if (!at || !/\bSyntaxError: (?:Unexpected (?:identifier|token|string|number)|missing |Invalid or unexpected token)/i.test(error.message) ||
      !/\bexport\s+async\s+function\s+runtimeCheck\b/.test(code) ||
      !/\bexport\s+async\s+function\s+integrationCheck\b/.test(code) || !/}\s*;?\s*$/.test(code)) return
  const line=Number(at[1]),source=code.split('\n')[line-1]
  if (!source?.trim() || source.length>1024 || /^\s*(?:<\/?\w+|`{3,}|~{3,})/.test(source)) return
  return {line,source}
}

// A syntax error can fall inside an inserted block or on an unchanged
// line after it. A location is evidence of where parsing stopped only.
function describeRejectedLine(line:number,ranges:EditRange[]) {
  if(!ranges.length)return
  const touching=ranges.filter(r=>r.proposedLine<=line&&line<=r.proposedEnd)
  const preceding=ranges.filter(r=>r.proposedEnd<line).at(-1)
  if(touching.length)return {touching}
  return {unchangedLine:preceding?line-preceding.proposedEnd+preceding.originalEnd:line,
    ...(preceding?{preceding}:{})}
}

function rejectedLineSummary(line:number,position:NonNullable<ReturnType<typeof describeRejectedLine>>) {
  const range=(r:EditRange)=>r.edit+'@'+r.originalLine+(r.originalEnd===r.originalLine?'':'-'+r.originalEnd)
  return 'Rejected parser line '+line+' in the discarded proposal. '+(position.touching?
    'Overlapping edits (edit@original lines): '+position.touching.map(range).join(', '):
    'Unchanged original line '+position.unchangedLine+(position.preceding?', preceding edit@original lines '+range(position.preceding):''))
}

// A valid pair of handlers with a local API error is a useful first draft.
// Reuse the same exact-edit workflow as an explicit --previous review. A
// rejected edit never becomes the basis of the next request.
export async function authorCheckScript(context:string[],roles:string[],ask:(prompt:string,phase:CheckAuthorPhase,preferReasoning?:boolean)=>Promise<string>,
    revision?:CheckRevision,scenarioContext?:string[],artifacts?:{index:string;tests:string},requirements:readonly CheckRequirement[]=[],
    feedback?:{prior:readonly CheckFeedbackRound[];record:(round:CheckFeedbackRound)=>Promise<void>},
    review?:{pending?:PendingCheckScript;save:(script:PendingCheckScript)=>Promise<void>;close:()=>Promise<void>
      readOriginal?:(code:string,run:()=>Promise<string[]>)=>Promise<string[]>
      read?:(run:()=>Promise<string[]>)=>Promise<string[]>}) {
  let basis:(CheckRevision & {invalidSyntaxLine?:number})|undefined=revision
  if(basis && Buffer.byteLength(basis.previous)>maxCheckSourceBytes)
    throw new InvalidGeneratedChecks('独立检查超出验收文件支持的大小，已保留原件。不能截断后修订。')
  const replaceUnapproved=revision?.replaceUnapproved===true && scenarioContext!==undefined
  let apiReview=basis && invocationReview(basis.previous,roles)
  // A proven invocation erratum preserves the already reviewed behavior by
  // enforcing an exact token delta. A semantic revision needs the same
  // independent scenario review as a newly authored script.
  const reviewScenarios=!revision || replaceUnapproved || !apiReview
  const reviewedRequirements=reviewScenarios?requirements:[]
  const pending=review?.pending
  assert(!pending||reviewScenarios&&scenarioContext!==undefined&&pending.attempt>=1&&pending.attempt<=3,
    'pending script is outside the independent review scope')
  // An explicitly disputed frozen check can reuse the same exact spelling
  // review as a newly authored one. Its previous assertions stay immutable.
  const fieldCandidate=revision && !replaceUnapproved && !apiReview && artifacts && roles.length===1 ?
    resultFieldReview(revision.previous,artifacts.index,artifacts.tests) : undefined
  const frozenFieldReview=fieldCandidate && revision?.feedback.some(reason=>
    fieldCandidate.diagnostics.locations.some(site=>reason.includes(site.token))) ? fieldCandidate : undefined
  const reviewFrozenScenarios=revision && !replaceUnapproved && scenarioContext!==undefined &&
    requirements.length>0 && !apiReview && !frozenFieldReview
  let fieldReview=frozenFieldReview
  let checkedFields=Boolean(frozenFieldReview)
  let needsScenarioRevision=false
  let forceRegeneration=false
  let retry:string[]=[]
  const history:CheckFeedbackRound[]=[]
  const remember=async(attempt:number,stage:CheckFeedbackRound['stage'],code:string,diagnostics:readonly string[])=>{
    const round={attempt:attempt+1,stage,scriptSha256:createHash('sha256').update(code).digest('hex'),
      diagnostics:[...new Set(diagnostics)].slice(0,12).map(reason=>redactInstallDiagnostic(reason).slice(0,600))}
    history.push(round)
    await feedback?.record(round)
  }
  const priorAuthorFeedback=feedback?.prior.filter(round=>round.stage!=='review')??[]
  let originalFindings:string[]|undefined
  // The existing approved file remains read-only. A failed exact edit can
  // open a new complete proposal only after an independent reader confirms
  // a defect in the original scenario, against its full public contract.
  const confirmOriginalScenarios=async(attempt:number)=>{
    if(!reviewFrozenScenarios)return false
    if(originalFindings===undefined){
      try{
        const read=()=>scenarioReview([...scenarioContext!,
          section('reported_runtime_dispute',{reportedDefects:revision!.feedback})],
          revision!.previous,ask,requirements)
        originalFindings=await (review?.readOriginal?review.readOriginal(revision!.previous,read):read())
      }catch(error){
        if(error instanceof InvalidGeneratedChecks)await remember(attempt,'review',revision!.previous,[error.message])
        throw error
      }
      if(originalFindings.length)await remember(attempt,'scenarios',revision!.previous,originalFindings)
    }
    return hasConfirmedScenarioDefect(originalFindings)
  }
  if(!pending && priorAuthorFeedback.some(round=>['syntax','edits','scenarios'].includes(round.stage)) &&
      await confirmOriginalScenarios(0))forceRegeneration=true
  // A reply without the required module exports is not an editable script.
  // Use the same structured full-source representation as regeneration on
  // the next request, including when a preparation journal is resumed.
  const missingModule=(diagnostic:string)=>diagnostic.startsWith('generated checks must export async function ')
  let structuredSource=!basis&&priorAuthorFeedback.some(round=>round.stage==='syntax'&&round.diagnostics.some(missingModule))
  for(let attempt=pending?pending.attempt-1:0;attempt<3;attempt++){
    const restored=pending?.attempt===attempt+1?pending.code:undefined
    // A fresh script with a confirmed syntax error can contain unwanted
    // response text. Exact removal is safe to propose before independent
    // scenario review. An approved check or interface-only correction
    // continues to require a nonempty replacement.
    const removalLine=!revision && scenarioContext && !apiReview && !fieldReview?basis?.invalidSyntaxLine:undefined
    const allowRegeneration=!!basis&&(replaceUnapproved || !revision && scenarioContext!==undefined ||
      hasConfirmedScenarioDefect(originalFindings??[])) && !apiReview && !fieldReview
    const currentSha=basis?createHash('sha256').update(basis.previous).digest('hex'):undefined
    const prompt=[...context,...(reviewedRequirements.length?[section('required_effects',reviewedRequirements)]:[]),
      section('dispute_revision',basis ? {
        ...(forceRegeneration?{requiredOutput:'checksMjs' as const}:
          {editLimits}),
        previousChecksMjs:checkSourceLines(basis.previous),
        reportedDefects:[...new Set([...checkFeedbackDiagnostics(revision?.feedback??[],revision?.previous===basis.previous),
          ...checkFeedbackDiagnostics(originalFindings??[],revision?.previous===basis.previous),...basis.feedback])].map(item=>item.slice(0,4000)),
        ...(allowRegeneration?{allowRegeneration:true}:{}),
        ...(removalLine===undefined?{}:{allowRemoval:true}),
        ...(apiReview?{apiReview:apiReview.diagnostics,
          scope:'只修正列出的接口调用位置。保留原输入、断言与预期，其他字符包括格式不变。无确切依据时返回空 edits。'}:{})} : null),
      paperPrompts['5-02'],
      paperPrompts['5-02-host-identity'],
      paperPrompts['5-02-probe-tool'],
      paperPrompts['4-05-signals'],
      ...(priorAuthorFeedback.length?[section('prior_validation_history',checkFeedbackSummary(priorAuthorFeedback,currentSha))]:[]),
      ...(history.length?[section('validation_history',checkFeedbackSummary(history,currentSha))]:[]),
      ...(fieldReview?[section('field_review',fieldReview.diagnostics),paperPrompts['5-02-fields']]:[]),...retry,
      paperPrompts[basis?(forceRegeneration?'5-02-output-regeneration':'5-02-output-edits'):structuredSource?'5-02-output-source-json':'5-02-output-source'],
    ].join('\n')
    const reply=restored===undefined?await ask(prompt,basis?'edits':'source',!basis&&structuredSource||needsScenarioRevision||forceRegeneration):undefined
    let code=''
    const originalLines:number[]=[]
    const ranges:EditRange[]=[]
    try {
      if(restored!==undefined)code=restored
      else {
        const replacement=(!basis&&structuredSource||allowRegeneration&&basis)?jsonObjectResponse(reply!.trim(),['checksMjs']):undefined
        if(replacement) {
          code=text(object(parseUnambiguousJson(replacement),['checksMjs']).checksMjs,'checksMjs',maxCheckSourceBytes).trim()+'\n'
          assert(Buffer.byteLength(code)<=maxCheckSourceBytes,'checks.mjs exceeds its source size limit')
          if(basis)assert(code.trim()!==basis.previous.trim(),'checks.mjs: regenerated script must differ from the previous script')
        }else{
          assert(basis||!structuredSource,'checks.mjs: return a single JSON object containing the complete checksMjs source')
          assert(!forceRegeneration,'checks.mjs: return a complete checksMjs source after the rejected scenario edits')
          code=basis?reviseCheckSource(basis.previous,reply!,{retainDraft:!!fieldReview&&!frozenFieldReview,originalLines,ranges,
          ...(removalLine===undefined?{}:{removalLine})}):stripCodeFence(reply!)
        }
      }
      if(revision)assert(code.trim()!==revision.previous.trim(),'checks.mjs: revised script must differ from the original script')
      await verifyChecksSyntax(code,roles)
      apiReview?.verify(code)
      if(frozenFieldReview)frozenFieldReview.verify(code)
      else if(fieldReview && code!==basis!.previous)fieldReview.verify(code)
    }catch(error){
      if(error instanceof NoCheckEdits && basis){
        // An unapproved script or an independently confirmed scenario
        // defect can use the remaining proposal opportunities.
        const diagnostics=basis.feedback.slice(0,8).map(reason=>redactInstallDiagnostic(reason).slice(0,400))
        await remember(attempt,'edits',basis.previous,[error.message,...diagnostics])
        if(revision && !replaceUnapproved &&
          (attempt===2 || !await confirmOriginalScenarios(attempt)))throw error
        if(attempt===2)throw new InvalidGeneratedChecks([error.message,...diagnostics].join('\n'),{cause:error})
        if(allowRegeneration || hasConfirmedScenarioDefect(originalFindings??[]))forceRegeneration=true
        retry=[section('validation',{error:error.message,noEdits:true}),paperPrompts['5-02-retry']]
        continue
      }
      if(!(error instanceof assert.AssertionError || error instanceof EditAnchorError))throw error
      // No edit was even parsed. Correct the response format before paying
      // for any additional reading of the original. Keep the existing limit
      // on author attempts and the independent review of the final script.
      if(error instanceof CheckEditFormat&&basis&&reviewFrozenScenarios&&!allowRegeneration){
        await remember(attempt,'format',basis.previous,[error.message])
        if(attempt===2)throw new InvalidGeneratedChecks(error.message,{cause:error})
        retry=[section('validation',{error:error.message,requiredOutput:'edits',applied:false}),paperPrompts['5-02-retry']]
        continue
      }
      if(restored!==undefined)await review?.close()
      const locations=error instanceof EditAnchorError?error.excerpts:[]
      const failed=Buffer.byteLength(code)<=maxCheckSourceBytes ? syntaxAnchor(error,code) : undefined
      const position=failed&&basis?describeRejectedLine(failed.line,ranges):undefined
      await remember(attempt,error instanceof CheckEditLimit?'edits':'syntax',code||basis?.previous||'',[error.message,
        ...(error instanceof CheckEditLimit?[error.summary]:[]),
        ...(position&&failed?[rejectedLineSummary(failed.line,position)]:[]),
        ...locations.map(loc=>'Edit '+loc.edit+' anchor, line '+loc.line+': '+loc.source)])
      if(attempt===2)throw new InvalidGeneratedChecks(error.message,{cause:error})
      if(!basis&&missingModule(error.message))structuredSource=true
      if(allowRegeneration || await confirmOriginalScenarios(attempt))forceRegeneration=true
      const syntax=basis?undefined:failed
      const rejectedSyntax=failed && basis ? {...failed,originalLines,...position}:undefined
      if(!basis && Buffer.byteLength(code)<=maxCheckSourceBytes &&
          (syntax || error instanceof ReferenceFailure || error.message.startsWith('generated checks misuse DSH host APIs:'))){
        basis={previous:code,feedback:[error.message],...(syntax?{invalidSyntaxLine:syntax.line}:{})}
        apiReview=syntax?undefined:invocationReview(code,roles)
      }
      const validation={error:String(error),...(syntax?{syntax}:{}),...(rejectedSyntax?{rejectedSyntax}:{}),
        ...(error instanceof CheckEditLimit?{editUsage:error.usage}:
          !code&&reply?{previousReplyExcerpt:redactInstallDiagnostic(reply)}:{}),
        ...(error instanceof EditAnchorError?{locations:error.excerpts}:{})}
      retry=[section('validation',validation),paperPrompts['5-02-retry']]
      continue
    }
    forceRegeneration=false
    // A failed reader session is not a defect in a script. Keep profile and
    // transport errors out of both the author's feedback and proposal budget.
    if (reviewScenarios && scenarioContext) {
      if((!revision || replaceUnapproved) && !checkedFields && artifacts && roles.length===1 && attempt<2) {
        checkedFields=true
        fieldReview=resultFieldReview(code,artifacts.index,artifacts.tests)
        if(fieldReview) {
          await review?.close()
          basis={previous:code,feedback:fieldReview.diagnostics.issues}
          apiReview=undefined
          await remember(attempt,'fields',code,fieldReview.diagnostics.issues)
          retry=[]
          continue
        }
      }
      fieldReview=undefined
      const script={attempt:attempt+1,code}
      await review?.save(script)
      const currentScriptSha=createHash('sha256').update(code).digest('hex')
      const previousReview=feedback?.prior.filter(round=>round.stage==='review'&&
        round.scriptSha256===currentScriptSha)??[]
      // A repaired script has new line numbers, but the previously
      // identified operation still needs evidence. Keep the actual gap
      // summary visible to the next independent reader.
      const previousFindings=[...priorAuthorFeedback,...history].filter(round=>round.stage==='scenarios').slice(-3)
      const reviewContext=[...scenarioContext,...(previousReview.length?[section('prior_review_validation',checkFeedbackSummary(previousReview,currentScriptSha))]:[]),
        ...(previousFindings.length?[section('prior_scenario_findings',checkFeedbackSummary(previousFindings,currentScriptSha))]:[]),
        ...(replaceUnapproved&&revision?[section('reported_review_defects',revision.feedback)]:[])]
      let findings:string[]
      const read=()=>scenarioReview(reviewContext,code,ask,reviewedRequirements)
      try {findings=await (review?.read?review.read(read):read())}
      catch(error){
        if(error instanceof InvalidGeneratedChecks)await remember(attempt,'review',code,[error.message])
        // Preserve both the source author's script and the actual reviewer
        // sessions if the review itself could not reach a valid conclusion.
        await review?.save(script)
        throw error
      }
      await review?.close()
      if (findings.length) {
        await remember(attempt,'scenarios',code,findings)
        if (frozenFieldReview || attempt===2)
          throw new InvalidGeneratedChecks(findings.join('\n'))
        if(await confirmOriginalScenarios(attempt))forceRegeneration=true
        basis={previous:code,feedback:findings}
        needsScenarioRevision=true
        apiReview=undefined
        retry=[]
        continue
      }
    }
    return code
  }
  throw new InvalidGeneratedChecks('未获得可验收的独立检查脚本。')
}

type SelectedDraft=ReturnType<typeof checkDraft>
type PluginEntry={harness?:{role?:string};description?:string}

// The query describes the user's goal. The selected contract and source
// passages are data, kept separate from it and from implementation files.
export function checkContext(materials:PaperMaterial[],entries:PluginEntry[],scope?:SelectedDraft['selectedChecksTarget']) {
  const limit=24000
  const specs=entries.map(({harness,description})=>({harness,description}))
  if (!scope) return {targetSpecs:specs,materials:promptMaterials(materials,limit)}
  const {item,needs}=scope
  assert(item.type==='dsh-plugin' && specs.length===1 && item.role===specs[0]!.harness?.role &&
    needs.length===item.functionIds.length && item.functionIds.every(id=>needs.some(n=>n.id===id)),
    'plugin check target does not match its role or requirements')
  const parts=needs.flatMap(n=>n.parts ?? [n])
  const evidence=[...item.evidence,...parts.flatMap(n=>[n.evidence,...n.supplementaryEvidence??[]])]
  const targetSpecs=[{...specs[0],item,needs}]
  return {targetSpecs,materials:promptMaterials(materials,limit,evidence,'review')}
}

/**
 * 数据：已产出的论文插件草稿；算法：按单/多角色读取公开契约，生成并语法校验独立 checks.mjs 供审阅冻结。
 * revision 提供上一版检查与实现方申报的 checksDefect 时，独立生成者逐条核对，只修正确属检查自身的错误。
 */
export interface GeneratedChecks {
  draftId: string; out: string; sha256: string; roles: string[]; usage: ModelUsage | null; sessions: AuthorSession[]; revised: boolean
}

// The prepared script and its final output receipt must depend on the
// same set of author and reviewer instructions.
export const checkGenerationPrompts=Object.freeze(Object.fromEntries(([
  '5-02','5-02-host-identity','5-02-probe-tool','4-05-signals','5-02-fields','5-02-retry',
  '5-02-output-source','5-02-output-source-json','5-02-output-edits','5-02-output-regeneration',
  '5-02-scenarios','5-02-report-issues','5-02-report-coverage','5-02-coverage-row',
  '5-02-issues-only','5-02-counterevidence'
] as const).map(key=>[key,paperPrompts[key]])))

export async function generateChecksForDraft(draft: EntryAddDraft|SelectedDraft, outPath: string, revision?: CheckRevision): Promise<GeneratedChecks> {
  assert(draft.status === 'produced', 'create checks requires a produced paper Plugin or Skill draft')
  const receipt = draft.receipt as {entries?: Array<{type?: string; name?: string; harness?: {role?: string}; description?: string}>} | undefined
  const skillEntries = (receipt?.entries ?? []).filter(e => e?.type === 'skill' && typeof e.name === 'string')
  const entries = (receipt?.entries ?? []).filter(e => e?.type === 'dsh-plugin')
  if (!entries.length && skillEntries.length) {
    const skillNames = skillEntries.map(e => e.name!.trim()).filter(Boolean)
    const code = buildDeterministicSkillChecks(skillNames, draft.input)
    await verifyChecksSyntax(code)
    const target = resolve(outPath)
    await assertIntakePath(target)
    await mkdir(dirname(target), {recursive: true})
    await atomicWrite(target, code)
    const sha256 = createHash('sha256').update(code, 'utf8').digest('hex')
    return {draftId: draft.draftId, out: target, sha256, roles: ['skill'], usage: null, sessions:[], revised: false}
  }
  assert(entries.length > 0, 'draft has no generated dsh-plugin or skill entries')

  const roleSources = new Map<string, {index: string; tests: string}>()
  const files = draft.materialFiles ?? []
  if ('selectedChecksTarget' in draft) {
    const frozen = draft.input as Array<{filename: string; content: string}>
    const role = entries[0]!.harness?.role ?? 'environment'
    roleSources.set(role, {index: frozen.find(f => f.filename === 'index.mjs')!.content, tests: frozen.find(f => f.filename === 'tests.mjs')!.content})
  }
  const singleRole = (entries.length === 1 ? (entries[0]?.harness?.role ?? 'environment') : undefined) as MechanismName | 'environment' | undefined

  for (const file of files) {
    const name = file.path.split(/[\\/]/).at(-1) ?? ''
    const multi = /^(orchestration|contextMemory|permissions|evaluationFeedback|environment)\.(index|tests)\.mjs$/.exec(name)
    if (multi) {
      const content = (await readIntakeFile(file.path, false, 1024 * 1024))!.toString('utf8')
      const slot = roleSources.get(multi[1]!) ?? {index: '', tests: ''}
      slot[multi[2] as 'index' | 'tests'] = content
      roleSources.set(multi[1]!, slot)
    } else if (singleRole && (name === 'index.mjs' || name === 'tests.mjs')) {
      const content = (await readIntakeFile(file.path, false, 1024 * 1024))!.toString('utf8')
      const slot = roleSources.get(singleRole) ?? {index: '', tests: ''}
      slot[name === 'index.mjs' ? 'index' : 'tests'] = content
      roleSources.set(singleRole, slot)
    }
  }
  const roles = [...roleSources.keys()].sort()
  assert(roles.length > 0, 'could not locate generated index.mjs / tests.mjs in draft materialFiles')

  const pluginArtifacts = roles.map(role => {
    const src = roleSources.get(role)!
    return {role,indexMjs:sliceHeadAndTail(src.index,48000),testsMjs:sliceHeadAndTail(src.tests,20000)}
  })
  const materials=draft.paper?.ruleSupplement?
    (await import('./case-source.js')).mechanismMaterials(draft.paper.materials,draft.paper.ruleSupplement):
    draft.paper?.materials ?? []
  const scope='selectedChecksTarget' in draft?draft.selectedChecksTarget:undefined
  const mechanism=scope?.item.mechanism
  // The reviewed routing plan owns the criteria. No implementation-specific
  // helper or new requirement is inferred from the generated module.
  const requirements=scope && mechanism?[...new Set([...scope.item.expected,mechanism.intervention,
    mechanism.observableEffect,mechanism.negativeControl])].map((text,i)=>({id:i+1,text})):[]
  const scenarioContext=[
    section('request',{query:draft.query,expectedRoles:roles,multiRoleDispatchRequired:roles.length>1}),
    section('target_and_materials',checkContext(materials,entries,scope)),
  ]
  const context=[...scenarioContext,section('plugin_artifacts',pluginArtifacts)]
  const feedbackScope={draftId:draft.draftId,targetId:scope?.item.id??'whole-draft',
    contextSha256:snapshotDigest({context,receipt:draft.receipt,input:draft.input,
      approvedDigest:draft.approvedDigest,materialPins:draft.materialPins,
      sources:materials.map(m=>m.sha256),artifacts:roles.map(role=>roleSources.get(role))}),
    ...(revision?{previousSha256:createHash('sha256').update(revision.previous).digest('hex')}:{})}
  caseAuthorBatchActive('5-02',dirname(resolve(outPath)))
  const previousFeedback=await loadCheckFeedback(feedbackScope)
  const settings=await loadSettings()
  const sessions:AuthorSession[]=[]
  const feedback:CheckFeedbackRound[]=[]
  let usage:ModelUsage|null=null
  const authorSha256=snapshotDigest({settings,reasoning:createReasoningEffort(settings.model,process.env.DSH_MED_CREATE_REASONING),
    revision:revision??null,roles,sourcePrompts:Object.values(checkGenerationPrompts)})
  let code:string
  try {
    code=await withCheckReviewCheckpoint(feedbackScope,settings.profile,settings.model,authorSha256,dirname(resolve(outPath)),async checkpoint=>{
      if(checkpoint.pending){
        sessions.push(...checkpoint.pending.sessions)
        usage=checkpoint.pending.usage
      }
      const resumed:string[]=[]
      return authorCheckScript(context,roles,async (prompt,phase,preferReasoning)=>{
        const reply=await callDshAuthor('5-02',prompt,settings,undefined,phase,preferReasoning)
        const prior=sessions.find(s=>s.sessionId===reply.session.sessionId)
        if(prior){
          // A graceful pause already charged this reader. After an abrupt
          // exit its durable reply may instead be newer than the session log.
          assert(resumed.includes(prior.sessionId)&&checkpoint.pending?.sessions.includes(prior),
            'DSH reused an authoring session')
          assert.deepEqual(prior,reply.session,'resumed scenario review session changed')
          return reply.content
        }
        sessions.push(reply.session)
        const u=reply.usage
        usage=usage ? {inputTokens:usage.inputTokens+u.inputTokens,outputTokens:usage.outputTokens+u.outputTokens,
          totalTokens:usage.totalTokens+u.totalTokens,cachedInputTokens:usage.cachedInputTokens===null || u.cachedInputTokens===null
            ? null : usage.cachedInputTokens+u.cachedInputTokens} : u
        return reply.content
      },revision,scenarioContext,singleRole?roleSources.get(singleRole):undefined,requirements,
        {prior:previousFeedback,record:async round=>{feedback.push(await saveCheckFeedback(feedbackScope,round))}},
        {...(checkpoint.pending?{pending:checkpoint.pending}:{}),save:script=>checkpoint.save(script,sessions,usage),
          readOriginal:(code,run)=>checkpoint.original(code,run,resumed),
          read:run=>checkpoint.review(run,resumed),close:()=>checkpoint.close()})
    })
  } catch(error) {
    if(error instanceof InvalidGeneratedChecks)error.preparation={scope:feedbackScope,sessions,priorFeedback:previousFeedback,feedback}
    throw error
  }

  const target = resolve(outPath)
  await assertIntakePath(target)
  await mkdir(dirname(target), {recursive: true})
  await atomicWrite(target, code)
  const sha256 = createHash('sha256').update(code, 'utf8').digest('hex')
  return {draftId: draft.draftId, out: target, sha256, roles, usage, sessions, revised: Boolean(revision)}
}
