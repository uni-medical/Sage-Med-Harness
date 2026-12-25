// LOCKED: false
import assert from 'node:assert/strict'
import {moduleReferenceIssues,constantControls,singleEdit,similarMethods,nativeTestFailure,nonJsonPropertyHints} from './module-references.js'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {run} from '../../../core/shared/process.js'

// Like a syntax error, an unresolved name is a correctable defect in
// generated source. Keep process and filesystem exceptions outside retries.
export class ReferenceFailure extends assert.AssertionError {
  constructor(name:string,readonly issues:ReadonlyMap<string,string>,readonly counts:ReadonlyMap<string,number>) {
    const total=[...counts.values()].reduce((n,k)=>n+k,0)
    super({message:name+' unresolved references: '+[...issues.values()].join(' ')+
      (total>issues.size?' Showing '+issues.size+' of '+total+' unresolved uses. More may appear after a fix.':'')})
  }
}

/** Resolve names only after the host parser accepts the module. Never execute it here. */
export async function checkModuleSyntax(name:'index.mjs'|'tests.mjs'|'checks.mjs',code:string,expectedRoles:readonly string[]=[]) {
  const temp = await mkdtemp(join(tmpdir(), 'med-checks-syntax-'))
  try {
    const file = join(temp, name)
    await writeFile(file, code, {flag:'wx',mode:0o600})
    const res = await run([process.execPath, '--check', file], {cwd:temp,env:{PATH:process.env.PATH,LANG:'C.UTF-8',
      ...('electron' in process.versions ? {ELECTRON_RUN_AS_NODE:'1'} : {})},timeoutMs:15000,maxOutputBytes:128*1024})
    const label=name==='checks.mjs' ? 'generated checks' : name
    if (res.exitCode!==0) {
      const diagnostic=moduleDiagnostic(res.stderr || res.stdout,temp).trim()
      const [at,source,caret]=diagnostic.split(/\r?\n/,3)
      const column=caret?.indexOf('^') ?? -1
      // Do not echo an accidental response delimiter into the next prompt.
      // Only diagnose the token the JS parser rejected. Valid literals stay intact.
      if (at?.startsWith(name+':') && column>=0 && /^<\/?[A-Za-z_][\w:.-]{0,63}\s*>/.test(source?.slice(column) ?? '') &&
          /\nSyntaxError: Unexpected token ['"]<['"]/.test(diagnostic)) {
        assert.fail(label+' syntax/load error: '+at+' SyntaxError: 输出含非 JavaScript 标签。请重新返回完整模块，以最后一条语句结束。省略会话标签、代码围栏和解释，保留所有导出和断言。')
      }
      assert.fail(label+' syntax/load error: '+diagnostic.slice(0,500))
    }
    const counts=new Map<string,number>()
    const issues=moduleReferenceIssues(code,name==='checks.mjs' ? 'checks' : 'module',counts,expectedRoles)
    if (issues.size) throw new ReferenceFailure(name,issues,counts)
  } finally {await rm(temp,{recursive:true,force:true})}
}

// The loader reports only the first bad module. Check the two modules
// independently so DSH can repair both within one proposal.
async function syntaxIssues(plugin?:string,tests?:string) {
  const checks=await Promise.allSettled([
    plugin===undefined ? undefined : checkModuleSyntax('index.mjs',plugin),
    tests===undefined ? undefined : checkModuleSyntax('tests.mjs',tests),
  ])
  return checks.flatMap((check,index)=>{
    if (check.status==='fulfilled') return []
    const error:unknown=check.reason
    const message=error instanceof Error ? error.message : String(error)
    const names=error instanceof ReferenceFailure ? error.counts : undefined
    return [{index,message,names}]
  })
}

// A parse failure masks name resolution. Resolving it can expose the next
// problem. For names, require a smaller set, not just changed line numbers.
type StaticIssues=Awaited<ReturnType<typeof syntaxIssues>>
function advances(before:StaticIssues,after:StaticIssues) {
  let improvement=after.length<before.length
  for (const issue of after) {
    const old=before.find(p=>p.index===issue.index)
    if (!old) return false
    if (old.names) {
      if (!issue.names) return false
      for(const [name,uses] of issue.names) {
        const prior=old.names.get(name)
        if (prior===undefined || uses>prior) return false
        improvement ||= uses<prior
      }
      improvement ||= issue.names.size<old.names.size
    } else {
      if (!old.message.includes('SyntaxError:') || !issue.names && !issue.message.includes('SyntaxError:')) return false
      improvement ||= issue.message!==old.message
    }
  }
  return improvement && before.every(i=>i.names || i.message.includes('SyntaxError:'))
}

export async function checkPluginSyntax(plugin?:string,tests?:string) {
  const issues=await syntaxIssues(plugin,tests)
  if (issues.length) throw new Error(issues.map(i=>i.message).join('\n'))
}

// Node reports only the first syntax error in each module. Carry an exact
// DSH edit to the next proposal only within this round and only if it
// advances the diagnostics without breaking another module. Nothing in
// this scratch copy is eligible for execution until both modules pass.
type StaticGate=(plugin:string,tests:string)=>void|Promise<void>
export function pluginSyntaxDraft(plugin:string,tests:string,allowTestsRepair=true,gates:StaticGate[]=[]) {
  type GateFailure={index:number;message:string}
  async function contract(code:string,suite:string) {
    for (const [index,gate] of gates.entries()) {
      try {await gate(code,suite)}
      catch (error) {return {index,message:error instanceof Error ? error.message : String(error)}}
    }
  }
  let pending:{plugin:string;tests:string;issues:StaticIssues;failure?:GateFailure}|undefined
  let firstFailure:Promise<GateFailure|undefined>|undefined
  const first=()=>firstFailure??=contract(plugin,tests)
  let initial:Promise<StaticIssues>|undefined
  const original=()=>initial??=syntaxIssues(plugin,allowTestsRepair ? tests : undefined)
  return {
    async diagnostics() {
      const issues=pending?.issues ?? await original()
      return issues.length ? issues.map(i=>i.message) : undefined
    },
    async contractIssue() {
      if ((pending?.issues ?? await original()).length) return
      return (pending ? pending.failure : await first())?.message
    },
    get current() {return pending ?? {plugin,tests}},
    get remaining() {return pending?.issues.map(i=>i.message)},
    async check(nextPlugin:string,nextTests:string) {
      // Once independent verification starts the original self-test is read-only.
      assert(allowTestsRepair || nextTests===tests,'tests.mjs is frozen')
      const issues=await syntaxIssues(nextPlugin,allowTestsRepair ? nextTests : undefined)
      const before=pending?.issues ?? await original()
      if (!issues.length) {
        const failure=await contract(nextPlugin,nextTests)
        if (!failure) return
        // Keep the author's exact scratch copy only on forward progress.
        // A missing export after a syntax fix must not reintroduce the syntax
        // error. Run every gate again before installation, including imports.
        const prior=before.length ? undefined : pending ? pending.failure : await first()
        if (before.length || (prior && failure.index>prior.index)) {
          pending={plugin:nextPlugin,tests:nextTests,issues,failure}
        }
        throw new Error(failure.message)
      }
      if (advances(before,issues)) {
        pending={plugin:nextPlugin,tests:nextTests,issues}
      }
      throw new Error(issues.map(i=>i.message).join('\n'))
    },
  }
}

// node --test also emits a successful synthetic file-level subtest for
// modules that never registered an actual test. Share the same gate at both stages.
export function hasTestCases(tap:string) {
  return /# tests [1-9]/.test(tap) && /^# Subtest: (?!.*\.(?:mjs|js|ts)\s*$).+/m.test(tap)
}
export const missingTestCases = 'tests.mjs ran without a named node:test case. Import test from node:test, register positive and negative at module scope, and keep runtimeCheck as a separate export. A file-level success is not a test.'

export async function pairedControlIssue(code:string) {
  let invalid:string[]
  try {invalid=constantControls(code)}
  catch (error) {
    // Preserve the host parser's diagnostics and test file positions for invalid syntax.
    if (error instanceof SyntaxError) return
    throw error
  }
  if (invalid.length) return 'tests.mjs: '+invalid.join(', ')+
    ' only contains empty statements or constant assertions. Exercise the plugin and assert an observed result for each case. Change the trigger for the negative case.'
}

function missingControls(tap:string,includeFailed=false) {
  return ['positive','negative'].filter(label=>
    !new RegExp('^'+(includeFailed?'(?:not )?':'')+'ok [0-9]+ - '+label+'\\r?$','m').test(tap))
}

export function passingControls(tap:string) {
  return !missingControls(tap).length
}

/** Successful tests may still be missing the exact control names required by the host. */
export function controlFailure(tap:string) {
  const missing=missingControls(tap)
  if (!missing.length) return
  return 'tests.mjs requires passing top-level node:test cases named positive and negative. Missing: '+missing.join(', ')+
    '. Use exactly '+missing.map(label=>"test('"+label+"', ...)").join(' and ')+
    '. Move descriptions to comments. Preserve the original inputs, assertions and expected results. Do not nest, skip or use TODO.'
}
/** 数据：源码；算法：仅当未调用的 ctx.tools.definitions 被当成数组使用（赋值后结束语句、紧跟数组方法或下标）时判为误用；typeof/比较/.call 等合法写法不误报。 */
export function definitionsUsedAsArray(code: string): boolean {
  return /=\s*(?:await\s+)?ctx\.tools\.definitions\s*(?:;|\r?\n|$)/m.test(code)
    || /\bctx\.tools\.definitions\s*(?:\.\s*(?:map|find|filter|some|every|forEach|length|includes)\b|\[)/.test(code)
    || /\bof\s+ctx\.tools\.definitions\s*\)/.test(code)
}

// Public methods on the ToolsService of the supported DSH host. As in the
// other source diagnostics, check only direct calls, never execute a module.
const toolMethods = new Set(['register','restrict','get','executable','resolve','definitions',
  'schemas','setExecutor','execute','guard','checkGuards'])

export function hostCallIssues(code:string) {
  const source=code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,' ')
  const issues=new Set<string>()
  // The host API lint also accepts incomplete fragments. Syntax errors
  // belong to the full module check where Node can show the source line.
  if (/\b(?:Math|JSON|Reflect|crypto|Intl|Date|runTask)\b/.test(code)) {
    try {for (const issue of moduleReferenceIssues(code,'native').values()) issues.add(issue)}
    catch (err) {if (!(err instanceof SyntaxError)) throw err}
  }
  const calls=/(?<![\w$.])ctx\s*\??\.\s*tools\s*\??\.\s*([a-zA-Z_$][\w$]*)\s*(?:\?\.)?\s*\(/g
  for (const [,name] of source.matchAll(calls)) {
    if (!toolMethods.has(name!)) {
      issues.add('ctx.tools.'+name+' is not in the DSH ToolsService contract. Use definitions() for discovery, register(def) to expose a tool, execute({calls,signal}) for calls or guard(fn) for a synchronous policy check.')
    }
    if (issues.size>=3) break
  }
  // Only flag bare Web Crypto calls when the source has no possible
  // declaration or alias of that name. Imports and named helpers are valid.
  for (const method of ['randomUUID','getRandomValues']) {
    const references=[...source.matchAll(new RegExp('(?<![\\w$.])'+method+'\\b','g'))]
    if (references.length && references.every(m=>/^\s*\(/.test(source.slice(m.index!+method.length)) &&
      !/\bfunction\s*$/.test(source.slice(Math.max(0,m.index!-40),m.index))))
      issues.add(method+' is not a global function. Use globalThis.crypto.'+method+'(...) or declare the helper explicitly.')
  }
  return [...issues]
}

// Native Context notifications are distinct from the event types carried
// inside session/event. These names come from the supported DSH host's
// Cordis Events declarations. Additional plugin notifications can have
// their own producers, so this is a repair diagnostic, not an admission rule.
const nativeNotifications={
  agent:['agent/created','agent/disposed','agent/status','agent/inbox/inserted','agent/inbox/claimed',
    'agent/inbox/discarded','agent/pre-step','agent/request','agent/request-error','agent/assistant-stream',
    'agent/turn-stopping','agent/error'],
  session:['session/created','session/disposed','session/event','session/flush'],
  tools:['tools/change','tools/execute','tools/post-execute','tools/pre-execute','tools/ptc-dispatch-log','tools/result'],
  tool:[],
  model:[],
} as const
export function hostNotificationIssues(code:string) {
  const subscriptions=new Map<string,number[]>(),producers=new Set<string>()
  const tokens=/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|(?<![\w$.])ctx\s*\??\.\s*(on|once|emit)\s*(?:\?\.)?\s*\(\s*(['"])([^'"\n]+)\2\s*[,)]/g
  for(const match of code.matchAll(tokens)){
    const [,method,,name]=match
    if(!method||!name)continue
    if(method==='emit'){producers.add(name);continue}
    const namespace=name.split('/')[0]
    if(!namespace||!name.includes('/')||!Object.hasOwn(nativeNotifications,namespace))continue
    const declared:readonly string[]=nativeNotifications[namespace as keyof typeof nativeNotifications]
    if(declared.includes(name))continue
    const lines=subscriptions.get(name)??[]
    lines.push(code.slice(0,match.index).split('\n').length)
    subscriptions.set(name,lines)
  }
  return [...subscriptions].filter(([name])=>!producers.has(name)).slice(0,12).map(([name,lines])=>{
    const namespace=name.split('/')[0] as keyof typeof nativeNotifications
    const declared:readonly string[]=nativeNotifications[namespace]
    return 'index.mjs lines '+lines.slice(0,16).join(', ')+' subscribe to '+name+
      ', which is not a declared native DSH Context notification. '+
      (declared.length?'Declared notifications in this namespace: '+declared.join(', ')+'. ':'Use the actual host contract, including session/event for session event types. ')+
      'Verify the intended lifecycle and actual signal producer before revising. A plugin-defined notification requires its real emitter.'
  })
}

export const syntheticSessionEvent = "ctx.emit('session/event') 不能创建真实会话日志。session/event 是宿主通知名，不能写入 session.append。用 ctx.on 订阅，在 runtimeCheck 中核对已注册的服务或工具，在 integrationCheck 中用 runTask 驱动真实回合并断言效果。不要伪造 session、event 或日志偏移。"

// Template and string literals can document the event name. Match only a
// direct call on ctx or session outside them. Replay checks dynamic writes.
export function emitsSessionEvent(code: string) {
  const token = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(ctx\s*\??\.\s*emit|session\s*\??\.\s*append)\s*(?:\?\.)?\s*\(\s*(['"`])session\/event\2\s*[,)]/g
  for (const match of code.matchAll(token)) if (match[1]) return true
  return false
}

// The live tool batch and durable result event expose different fields.
// A malformed host assertion cannot be fixed by changing the plugin.
export function toolResultIssue(code: string, stage?: string) {
  const body = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
  if (/\bunwrap\s*\(\s*await\s+ctx\.tools\.execute\s*\(/.test(body) &&
    !/\braw\s*\??\.\s*results\b/.test(body)) {
    return 'ctx.tools.execute 返回批量结果。不能把整个批次传给只处理单项的 unwrap。先按 callId 找 results 中对应的 result，确认 isError，再读取成功结果的 value。保留异常和原有业务断言。'
  }
  if ((!stage || stage === 'independent-behavior') && /\bctx\.tools\.execute\s*\(/.test(body) &&
      /\b\w+\.value(?:\.\w+)*\.sort\s*\(/.test(body)) {
    return '宿主工具返回值为只读对象。直接调用 sort() 会原地修改数组。需要比较无序集合时先复制，例如 [...item.value.files].sort()，保留原断言和期望值。'
  }
  // Content decoding throws away the protocol envelope. A success assertion
  // on the decoded business value cannot tell whether the host call succeeded.
  if ((!stage || stage === 'independent-behavior') && /\bctx\.tools\.execute\s*\(/.test(body) &&
      /\bfunction\s+unwrap\s*\(/.test(body) && /\b(?:raw\??\.content|item\.value)\b/.test(body)) {
    const decoded = new Set<string>()
    const tokens = /\b(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*unwrap\s*\(|\b([a-zA-Z_$][\w$]*)\s*\??\.\s*isError\b/g
    for (const [, binding, name] of body.matchAll(tokens)) {
      if (binding) decoded.add(binding)
      else if (name && decoded.has(name)) {
        return '对 ' + name + ' 解包后检查 isError 会丢失调用状态。runtimeCheck 先在匹配到的 hit.result 上检查 isError，成功后核对 hit.result.value，失败时核对 hit.result.error。integrationCheck 只解码 message.content。保留正反例和业务断言。'
      }
    }
  }
  if ((!stage || stage === 'independent-integration') && /['"]tool\/result['"]/.test(body) &&
    /\bdata\s*\??\.\s*message\s*\??\.\s*(?:name|toolName)\b/.test(body)) {
    return 'tool/result 的 data.message 没有 name 或 toolName。先按 tool/call 的 data.name 找目标调用，再按 data.callId 匹配 tool/result 的 data.message.toolCallId，核验对应结果及 isError。保留原有业务断言。'
  }
}

// Preserve the original verification report. Return only a portable
// description of where the module failed for review and DSH feedback.
export function moduleDiagnostic(text:string, root?:string):string {
  // TAP locations use native paths, while ESM stacks encode the same directory
  // as a file URL. Strip only the scratch directory, including its separator.
  const directory=root?.replace(/[\\/]+$/,'')
  const windows=Boolean(directory && /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(directory))
  const prefixes=directory ? [
    pathToFileURL(directory,{windows}).href+'/',
    ...(windows ? [directory.replaceAll('\\','/')+'/',directory.replaceAll('\\','\\\\')+'\\\\'] : []),
    directory+'/',directory+'\\',
  ] : []
  return prefixes.reduce((value,prefix)=>value.replaceAll(prefix,''),text)
    .replace(/file:\/\/(?=(?:index|tests|checks)\.mjs:)/g,'')
    .replace(/(?:sk-|gh[pousr]_|github_pat_)[a-z0-9_-]{16,}/gi,'[redacted]')
}

// Only accept a single bounded sequence produced by missingToolArguments.
// Never turn arbitrary host error strings into names or replacement values.
function requiredPositionsFromFailure(failure:string) {
  const matches=[...failure.matchAll(/\[missing top-level parameters\.required positions \(1-based\): ([1-9]\d{0,3}(?:,[1-9]\d{0,3}){0,7})\]/g)]
  if(matches.length!==1)return
  const positions=matches[0]![1]!.split(',').map(Number)
  if(positions.every((n,i)=>n<=1024 && n>(positions[i-1]??0)))return positions
}

export function nativeToolInputHint(failure:string) {
  if(!/\bINVALID_ARGS\b/.test(failure)||/\bINVALID_TOOL_OUTPUT\b/.test(failure))return
  const requiredPositions=requiredPositionsFromFailure(failure)
  return {stage:'tool-arguments',...(requiredPositions?{requiredPositions}:{}),
    guidance:'先按 callId 核对调用、当前可执行工具的 parameters 和实际失败的断言。requiredPositions 从 1 起对应 required 顺序。缺项可能是负例，不能据此改动输入或放宽断言。区分插件构造参数、自测和独立检查。独立检查只能提交争议并指出调用行、断言行和接口依据。'}
}

// DSH snapshots the execute value before validating the tool schema or
// invoking output.render. Keep that distinction in the next repair request.
export function nativeToolOutputHint(failure:string,plugin='') {
  if(!/INVALID_TOOL_OUTPUT|returned invalid output/i.test(failure))return
  const requiredPositions=requiredPositionsFromFailure(failure)
  const input=requiredPositions ? {inputReview:{
    requiredPositions,
    guidance:'先核对同一 callId 的入参。位置从 1 起按 parameters.required 排列。注册声明本身不能证明工具执行前已拦截缺项。沿守卫、execute 与状态变化核实。负例可能有意省略字段，保留原输入和断言。'
  }} : {}
  if(/value is not lossless JSON|value snapshot failed/i.test(failure))return {
    stage:'execute-result',...input,
    reviewSites:nonJsonPropertyHints(plugin),
    guidance:'宿主在 output.render 前无法无损保存 execute 返回值。先核对 reviewSites 中的属性是否真的进入返回值。沿工具 execute 的返回语句检查 undefined、非有限数、负零、BigInt、函数、Symbol、循环引用、非普通对象、稀疏数组或额外数组属性、不可枚举键。按原契约处理缺失值并返回纯 JSON 数据。保留原业务值、独立断言与渲染契约。'
  }
  const projection=/output\.(render|presentationMeta) (?:returned non-lossless JSON|failed)/.exec(failure)?.[1]
  if(projection)return {stage:'output-'+projection,...input,
    guidance:'宿主已进入输出投影。核对指定投影的返回值和参数，不把错误归因于 execute 的业务分支。检查所有嵌套值能否无损保存，保持真实工具结果和原检查。'}
}

/** Keep the first failing test and its assertion, even with a long passing tail. */
// Keep failures stable across temporary installations. Only the local module
// and line number are useful to the author. Raw TAP stays in verification.json.
const relatedFailures = 'Other failed tests: '

// Only summarize TAP assertion blocks. A later stack must not be
// attributed to the first test. Limit the bytes that enter repair feedback.
export function testFailureDetail({stdout,stderr}: {stdout:string; stderr:string}, root?:string, paired=false): string {
  const clean=(text:string)=> moduleDiagnostic(text,root)
    .replace(/^\s*(?:duration_ms|type|failureType):[^\r\n]*$/gm,'')
    .replace(/\n{2,}/g,'\n').trim().slice(0,1200)

  // A loader/compiler error precedes the synthetic "not ok tests.mjs" line.
  const load = stdout.search(/^# (?:file:|\/|[a-zA-Z]:\\).*\.mjs:\d+/m)
  if (load >= 0 && /^# (?:SyntaxError|ReferenceError|TypeError|Error \[ERR_)/m.test(stdout.slice(load,load+1600))) {
    return clean(stdout.slice(load,load+3200).replace(/^# /gm,''))
  }
  const start = stdout.search(/^\s*not ok \d+ - /m)
  const detail = start < 0 ? (stderr.trim() || stdout.trim()) : stdout.slice(start).split(/^\s*# Subtest:/m, 1)[0]!.trim()
  const first=clean(detail)
  if (start<0) return first
  const other:string[]=[]
  let seenFirst=false
  for (const match of stdout.matchAll(/^[ \t]*not ok [0-9]+ - ([^\r\n]+)/gm)) {
    if (!seenFirst) {seenFirst=true;continue}
    if (other.length>=4) break
    const name=match[1]!
    if (/ # (?:SKIP|TODO)\b/i.test(name)) continue
    const block=stdout.slice(match.index!+match[0].length,match.index!+8192)
      .split(/^[ \t]*(?:# Subtest:|(?:not )?ok \d+ - |\.\.\.[ \t]*$)/m,1)[0]!
    const text=clean(block)
    const error=/\berror:\s+([\s\S]+?)(?=\s+(?:code|name|stack|operator|expected):|$)/.exec(text)?.[1]
    if (!error) continue
    const line=(raw:string)=>/\b(?:tests|checks)\.mjs:[1-9]\d{0,6}\b/.exec(raw)?.[0]
    const where=line(text.split('stack:')[1] ?? '') ?? line(text)
    const label=clean(name).trim().slice(0,52)
    other.push([label,where, error.replace(/^[|>][-+]?\s*/,'').replace(/\s+/g,' ').slice(0,108)].filter(Boolean).join(' '))
  }
  const missing=paired ? missingControls(stdout,true) : []
  if (missing.length) other.push('Missing top-level node:test controls: '+missing.join(', ')+'. Preserve the assertions.')
  return first+(other.length?'\n'+relatedFailures+other.join(' | '):'')
}

/** Read only lines from the submitted modules, never a path from a stack. */
export function failingSourceLines(diagnostic:string,plugin:string,tests:string,headerLines=0) {
  assert(Number.isSafeInteger(headerLines) && headerLines>=0,'invalid module header length')
  const locations=new Map<string,string>()
  const lines={'index.mjs':plugin.split('\n'),'tests.mjs':tests.split('\n')}
  for(const m of diagnostic.matchAll(/(?:^|[/\\(\s'"])(index\.mjs|tests\.mjs):([1-9]\d{0,6})\b/g)) {
    const key=m[1] as keyof typeof lines,n=Number(m[2])-headerLines
    const line=lines[key][n-1]?.trim()
    if(line) locations.set(key+':'+n,line.slice(0,300))
    if(locations.size>=5) break
  }
  return Object.fromEntries(locations)
}

// Compiler diagnostics refer to the current scratch copy. Do not look up
// these positions in the installed version, which can have a writer header.
export function currentSourceLines(issues:readonly string[] | undefined,plugin:string,tests:string) {
  if (!issues?.length) return
  const locations=new Set<string>()
  for (const issue of issues) {
    const file=/^(index|tests)\.mjs\b/.exec(issue)?.[0]
    if (!file) continue
    for (const m of issue.matchAll(/\b(?:line |(?:index|tests)\.mjs:)([1-9]\d{0,6})\b/g)) {
      if (m[0].startsWith(file) || m[0].startsWith('line ')) locations.add(file+':'+m[1])
    }
  }
  return failingSourceLines([...locations].join(' '),plugin,tests)
}

// Only compare names from the two current author-controlled modules. Line
// numbers here refer to the unwrapped artifacts, never to installed files.
// A spelling resemblance is evidence to inspect, not an authorization to edit.
const builtins=new Map<string,object>(Object.entries({JSON,Number,Array,Object,String,Math}))
export function spellingHints(plugin:string,tests:string) {
  const calls:{file:string;artifactLine:number;call:string;similar:string[]}[]=[]
  function fields(code:string,file:string) {
    const names=new Map<string,number>()
    const source=code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,
      literal=>literal.replace(/[^\n]/g,' '))
    const locals=new Set<string>()
    // A misspelled receiver can be hidden behind a parse failure elsewhere. Only suggest
    // a global if the current name has no other uses and the exact static method exists.
    for (const [,key] of source.matchAll(/(?<![\w$.])([A-Z][A-Za-z]{2,6})\b(?!\s*[.(])/g)) locals.add(key!)
    for (const [n,line] of source.split('\n').entries()) {
      for (const [,key] of line.matchAll(/(?:\.\s*|(?:^|[{,])\s*(?=[\w$]+\s*:))([A-Za-z][\w$]{5,47})\b/g)) {
        if (names.size<192 && !names.has(key!)) names.set(key!,n+1)
      }
      for (const [,name,key] of line.matchAll(/(?<![\w$.])([A-Z][A-Za-z]{2,6})\.([a-zA-Z][\w$]{0,47})\s*\(/g)) {
        if (calls.length>=4 || locals.has(name!)) continue
        const obj=builtins.get(name!)
        if (obj && key! in obj) continue
        const similar=obj
          ? similarMethods(obj,key!)
          : [...builtins].filter(([candidate,value])=>!locals.has(candidate) && singleEdit(name!,candidate) &&
              typeof Object.getOwnPropertyDescriptor(value,key!)?.value==='function').map(([candidate])=>candidate+'.'+key)
        if (obj || similar.length) calls.push({file,artifactLine:n+1,call:name+'.'+key,similar:similar.slice(0,2)})
      }
    }
    return names
  }
  const impl=fields(plugin,'index.mjs'), spec=fields(tests,'tests.mjs')
  const pairs=[]
  for (const [testField,testLine] of spec) for (const [pluginField,pluginLine] of impl) {
    if (pairs.length>=4 || testField.slice(0,2)!==pluginField.slice(0,2) ||
        impl.has(testField) && spec.has(pluginField) || testField+'s'===pluginField || pluginField+'s'===testField ||
        !singleEdit(testField,pluginField)) continue
    pairs.push({testField,testLine,pluginField,pluginLine})
  }
  return calls.length || pairs.length ? {calls,pairs} : undefined
}

/** Tie a failure to the actual test call, not the later native probe output.
 * Stacks are untrusted. Never resolve a named path or execute source here. */
export function firstTestFailure(failure: string, tests: string, history: readonly {failure?:string;stage?:string}[], plugin='') {
  const primary = (text:string) => text.split('native contract (exit ',1)[0]!.split(relatedFailures,1)[0]!
  const testName = (text:string) => /(?:^|\s)not ok \d+ - (.+?)(?=\s+---|\r?\n|$)/.exec(text)?.[1]?.trim()
  const unit = primary(failure)
  const name = testName(unit)
  if (!name) return nativeTestFailure(failure,tests,plugin,history)
  const error = (text:string) => /\berror:\s+(.+?)(?=\s+(?:code|name|stack|operator|expected):|$)/s
    .exec(text)?.[1]?.replace(/\s+/g,' ').trim().slice(0,140)
  const reported = error(unit)
  const repeated = reported ? history.filter(h => {
    if (!h.failure || h.stage && h.stage!=='plugin-verification') return false
    const previous=primary(h.failure)
    return testName(previous)===name && error(previous)===reported
  }).length : 0
  // TAP location points to test(...), the stack to the failing invocation.
  const stack = unit.slice(unit.indexOf('stack:')<0 ? unit.length : unit.indexOf('stack:'))
  const line = Number(/(?:^|[/\\(\s'"])tests\.mjs:([1-9]\d{0,6})\b/.exec(stack)?.[1])
  const lines = tests.split('\n')
  const beforeAssertion = line>0 && line<=lines.length
    ? lines.slice(Math.max(0,line-5),line).map(s=>s.slice(0,280)).join('\n')
    : undefined
  return {name:name.slice(0,120),error:reported,previousMatches:repeated,
    ...(beforeAssertion ? {installedLine:line,beforeAssertion} : {})}
}
