// LOCKED: false
import {appendixBoundary, materialWindow, mergeSpans} from './evidence.js'
import {independentCheckContext, hostCallSites, pluginEntryIssue, pluginInjectionIssue, selfTestIssues,unboundTestedExports} from './module-references.js'
import {spellingHints, definitionsUsedAsArray, hostCallIssues, hostNotificationIssues, emitsSessionEvent, syntheticSessionEvent, toolResultIssue, testFailureDetail, pairedControlIssue, controlFailure, hasTestCases, missingTestCases, failingSourceLines, currentSourceLines, firstTestFailure, checkPluginSyntax, nativeToolInputHint, nativeToolOutputHint} from './tool-contract.js'
import {paperPrompts} from './prompt-text.js'
import {diagnosedLines,referenceEditPlan,pluginSourceLines} from './plugin-edits.js'
import {section} from './prompt-section.js'
import assert from 'node:assert/strict'
import {sourceReviewRule} from './plan-review.js'
import type {EntryHarness} from '../entry-harness.js'
import {createHash} from 'node:crypto'
import {mkdtemp, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename, join, resolve} from 'node:path'
import {decompressIfGz} from '../../../core/shared/data-file.js'
import {readIntakeFile} from '../../../core/shared/fs-lock.js'
import {run} from '../../../core/shared/process.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {harnessStoreRoot} from '../../metaharness/store.js'
import {identifier, parseUnambiguousJson, text} from '../../metaharness/manifest.js'
import {callHarnessModel, type HarnessSettings, type ModelCallOptions, type ModelUsage} from '../../metaharness/settings.js'

export interface PaperMaterial {
  name: string; sha256: string; text: string; source: string
  repoProbe?: import('./literature.js').GitHubRepoProbe; referenceOnly?: true
}
export interface PaperPlugin {schemaVersion: 1; id: string; digest: string; query: string; description: string; plugin: string; tests: string; materials: PaperMaterial[]; limitations: string[]; createdAt: string; usage: ModelUsage | null}
/** 数据：明确提供的 PDF/XML/文本（支持 .gz 压缩包）；算法：从冻结字节提取正文和摘要，拒绝无可提取文本的扫描件。 */
export async function capturePaper(path: string): Promise<PaperMaterial> {
  const absolute = resolve(path), rawBytes = (await readIntakeFile(absolute, false, 64 * 1024 * 1024))!
  const data = decompressIfGz(absolute, rawBytes)
  const logicalName = absolute.toLowerCase().endsWith('.gz') ? absolute.slice(0, -3) : absolute
  let content: string
  if (logicalName.toLowerCase().endsWith('.pdf') || data.subarray(0, 5).toString('ascii') === '%PDF-') {
    const temporary = await mkdtemp(join(tmpdir(), 'med-document-'))
    try {
      const frozen = join(temporary, 'input.pdf'); await writeFile(frozen, data, {mode: 0o600})
      const result = await run(['pdftotext', frozen, '-'], {cwd: temporary, timeoutMs: 60000, maxOutputBytes: 8 * 1024 * 1024}).catch(error => {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          throw new Error('pdftotext was not found; install Poppler and put pdftotext on PATH, or provide extracted text', {cause: error})
        }
        throw error
      })
      if (result.exitCode !== 0) {
        if (/trailer dictionary|xref table|unexpected end of file/i.test(result.stderr)) {
          throw new Error('pdftotext failed: PDF 结构不完整或无法读取文件尾索引，请重新获取原文件或提供提取后的正文')
        }
        throw new Error('pdftotext failed: 无法读取 PDF，请核对文件、访问限制或提供提取后的正文')
      }
      content = result.stdout.replaceAll('\f', '\n')
      assert(content.trim(), 'PDF has no extractable text; provide an OCR-processed PDF or text')
    } finally {await rm(temporary, {recursive: true, force: true})}
  } else {
    const utf8 = data.toString('utf8')
    if (logicalName.toLowerCase().endsWith('.xml') && /<(?:pmc-articleset|article)[\s>]/i.test(utf8)) {
      try {
        const {extractArticle} = await import('./literature.js')
        content = extractArticle(utf8).plainText
      } catch {content = utf8}
    } else content = utf8
  }
  content = content.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
  return {name: basename(absolute), sha256: createHash('sha256').update(rawBytes).digest('hex'), text: text(content, 'paper text', 8 * 1024 * 1024), source: 'user-provided:' + basename(absolute)}
}
/** 数据：含未转义控制字符的 JSON 候选文本；算法：仅在双引号字符串字面量内部转义原始换行/制表/控制字节，不改动字符串外结构或已转义序列。 */
export function escapeRawControlCharsInJsonStrings(input: string): string {
  let out = '', inString = false, escaped = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!, code = ch.charCodeAt(0)
    if (inString) {
      if (escaped) {out += ch; escaped = false; continue}
      if (ch === '\\') {out += ch; escaped = true; continue}
      if (ch === '"') {out += ch; inString = false; continue}
      if (code < 0x20) {
        out += ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : ch === '\t' ? '\\t' : '\\u' + code.toString(16).padStart(4, '0')
        continue
      }
      out += ch
    } else {
      if (ch === '"') inString = true
      out += ch
    }
  }
  return out
}

/** 数据：模型文本响应；算法：容忍前后说明文字、代码围栏及字符串内未转义换行，提取首个完整顶层 JSON 对象。 */
export function extractJsonObject(content: string): Record<string, unknown> {
  const trimmed = content.trim()
  // Skip prose such as "use {ctx}", but commit to the first JSON envelope.
  // Starting over at a nested brace could accept one item of a truncated plan.
  const invalid = 'model response did not contain a valid JSON object。'
  const start = trimmed.search(/\{\s*(?:["}]|$)|\[\s*(?:[\[{"\]\d-]|true\b|false\b|null\b)/)
  if (start<0) throw new Error(invalid+'请按要求返回一个完整的顶层对象。')
  if (trimmed[start]==='[') throw new Error(invalid+'顶层是数组。请按要求用对象包裹数组，并保留字段名。')
  let depth = 0, inString = false, escaped = false
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
    } else if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) {
      if (/^\s*[\[{]/.test(trimmed.slice(i+1))) throw new Error(invalid+'只提交一个顶层对象。')
      try {
        return parseUnambiguousJson(escapeRawControlCharsInJsonStrings(trimmed.slice(start,i+1))) as Record<string,unknown>
      } catch (error) {
        // Keep only parser-generated categories and numeric coordinates.
        // Parser excerpts can contain arbitrary source or model text.
        if (error instanceof SyntaxError) {
          const location=/ at position (\d+)(?: \(line (\d+) column (\d+)\))?$/.exec(error.message)
          const issues:[RegExp,string][]=[
            [/^Expected ',' or '}' after property value /,'对象属性值后缺少逗号或右花括号'],
            [/^Expected ',' or ']' after array element /,'数组元素后缺少逗号或右方括号'],
            [/^Expected ':' after property name /,'属性名后缺少冒号'],
            [/^Expected (?:double-quoted property name|property name or '}') /,'对象属性名须用双引号包裹，末项后不得加逗号'],
            [/^Bad (?:escaped character|Unicode escape|control character) /,'字符串包含非法转义'],
            [/^Unterminated string /,'字符串未闭合'],
          ]
          const reason=issues.find(([pattern])=>pattern.test(error.message))?.[1]??'检查转义、逗号和括号'
          const where=location?'字符位置 '+location[1]+(location[2]?'（第 '+location[2]+' 行，第 '+location[3]+' 列）':'')+'，':''
          throw new Error(invalid+where+reason+'。请按原契约返回完整对象。')
        }
        const reason=error instanceof Error && error.message==='invalid JSON or duplicate keys'?'对象包含重复字段':
          error instanceof Error && error.message==='JSON numbers must be finite'?'JSON 数值必须有限':'请检查重复字段、数字和 JSON 语法'
        throw new Error(invalid+reason+'。')
      }
    }
  }
  throw new Error(invalid+'顶层对象未闭合。精简重复描述，保留必需字段和引用，从头返回完整对象，不要续写片段。')
}

/** 数据：生成源码；算法：去掉注释后返回 ESM 静态导入与裸动态 import() 说明符。成员调用 ctx.loader.import(...) 是宿主 Loader 接口，不是模块导入。 */
function scanModuleSpecifiers(source: string): string[] {
  const specs: string[] = []
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
  // 静态形式必须位于语句开头，避免把字符串或对象属性中的 import 字样当成导入。
  const staticRe = /(?:^|[;\n}])\s*(?:import|export)\s+(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"]+)['"]/g
  for (const m of stripped.matchAll(staticRe)) if (m[1]) specs.push(m[1])
  // 裸 import(...)：排除成员调用（前一个非空白字符为 .，含 ?. 与换行链式写法），从而放行 ctx.loader.import(...)；await import(...) 仍会被拦截。
  const dynamicRe = /(?<!\.\s*)\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const m of stripped.matchAll(dynamicRe)) if (m[1]) specs.push(m[1])
  return specs
}

/** 数据：生成的单文件插件与测试源码；算法：静态拦截所有隔离安装目录无法解析的导入（第三方包、@deepseek-ai/*、不存在的相对文件）。 */
export function validateGeneratedPluginImports(pluginCode: string, testsCode: string): void {
  const scan = scanModuleSpecifiers
  // Authoring contract 4-05. This catches declared imports, not all
  // possible runtime effects. It never substitutes for source review.
  for (const [name,code] of [['index.mjs',pluginCode],['tests.mjs',testsCode]] as const) {
    const line=code.split('\n').findIndex(row=>/(?:\/(?:mnt\/disks|home|Users)\/[^/\s'"]+\/|[A-Z]:\\+Users\\+[^\\\s'"]+\\+)/.test(row))
    if (line>=0) throw new Error(name+' line '+(line+1)+': machine-local path. Remove unused paths. Receive any required data as an explicit input. Do not embed user paths in a generated module or test.')
  }
  const imports=scan(pluginCode)
  const external=imports.filter(spec=>/^node:(?:fs|child_process|cluster|net|dgram|tls|https?|http2|dns)(?:\/|$)/.test(spec))
  if (external.length) throw new Error('Forbidden import(s) in index.mjs: '+[...new Set(external)].join(', ')+
    '. Use only the supplied DSH context and explicit inputs. Pass the reviewed data itself, never a path, command, credential, or URL to look up. Remove indirect access to the same resource.')
  const badPlugin = imports.filter(spec => !spec.startsWith('node:'))
  if (badPlugin.length) {
    throw new Error(`Forbidden import(s) in index.mjs: ${[...new Set(badPlugin)].join(', ')}. index.mjs is a single self-contained file; inline all helper logic inside index.mjs and import ONLY node:* built-in modules (never @deepseek-ai/* or ./other.mjs).`)
  }
  const badTests = scan(testsCode).filter(spec => !spec.startsWith('node:') && spec !== './index.mjs')
  if (badTests.length) {
    throw new Error(`Forbidden import(s) in tests.mjs: ${[...new Set(badTests)].join(', ')}. tests.mjs may import ONLY node:* built-in modules and './index.mjs'.`)
  }
}

/**
 * 预检失败分级：fatal=true 表示隔离安装或宿主装配必然失败（非法导入、未声明替换却接管原生服务），草稿不得冻结；
 * fatal=false 表示自测或 runtimeCheck 缺陷，可冻结后交由 create build --repair（plugin-verification 阶段可联动修复 tests.mjs）。
 */
export class PluginPrecheckError extends Error {
  readonly fatal: boolean
  readonly phase: 'syntax' | 'contract' | 'tests'
  constructor(message: string, fatal: boolean, phase: PluginPrecheckError['phase']='contract') {
    super(message)
    this.name = 'PluginPrecheckError'
    this.fatal = fatal
    this.phase = phase
  }
  canReplace(previous?:PluginPrecheckError) {
    const order = {syntax:0,contract:1,tests:2}
    return !this.fatal && (!previous || order[this.phase]>=order[previous.phase])
  }
}

/** 数据：插件源码与声明角色；算法：静态核对宿主服务所有权，未声明 replaces 时不得注册原生 sandboxPolicy 或第二个 AgentFactory。 */
export function lintGeneratedPluginHostContract(pluginCode: string, harness?: EntryHarness): void {
  const issues=hostCallIssues(pluginCode)
  if (issues.length) throw new PluginPrecheckError(issues.join('; '), true)
  if (emitsSessionEvent(pluginCode)) throw new PluginPrecheckError(syntheticSessionEvent, true)
  const injection=pluginInjectionIssue(pluginCode)
  if(injection)throw new PluginPrecheckError(injection,true)
  const replaces = new Set(harness?.replaces ?? [])
  const code = pluginCode.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
  if (/\bprovide\s*\(\s*['"`]sandboxPolicy['"`]/.test(code) && !replaces.has('@deepseek-ai/dsh-sandbox-policy')) {
    throw new PluginPrecheckError('index.mjs provides the native "sandboxPolicy" service but the Entry does not declare replaces ["@deepseek-ai/dsh-sandbox-policy"]; the host would register it twice. Expose a plugin-prefixed service (for example ctx.provide("<prefix>PermissionGate", ...)) or intercept tool calls instead of re-providing sandboxPolicy.', true)
  }
  if (/\bsetFactory\s*\(/.test(code) && !replaces.has('@deepseek-ai/dsh-agent-loop')) {
    throw new PluginPrecheckError('index.mjs calls ctx.agents.setFactory(...) but the Entry does not declare replaces ["@deepseek-ai/dsh-agent-loop"]; extend the native loop with a plugin-prefixed service instead of registering a second AgentFactory.', true)
  }
  if (!replaces.has('@deepseek-ai/dsh-agent-loop') && /@deepseek-ai\/dsh-agent-loop/.test(code)
    && /\bctx\.plugin\s*\(\s*(?:\w+\.)?AgentLoop\b/.test(code)) {
    throw new PluginPrecheckError('AgentLoop is already mounted. Without an explicit @deepseek-ai/dsh-agent-loop replacement, use the running host lifecycle. Do not mount a second AgentLoop.', true)
  }
  if (/\bsetFactory\s*\(/.test(code) && /@deepseek-ai\/dsh-agent-loop/.test(code)) {
    throw new PluginPrecheckError('index.mjs both loads/mounts @deepseek-ai/dsh-agent-loop and calls ctx.agents.setFactory(...), which registers two AgentFactories ("an agent factory is already registered"). Mounted AgentLoop already provides the single AgentFactory; remove setFactory and layer control services/tools/sections on top of it.', true)
  }
  if (/\bctx\.tools\.register\b/.test(code) && /\{\s*when\s*(?::|\()/.test(code)) {
    throw new PluginPrecheckError('index.mjs registers tool(s) with a conditional { when: ... } option, which causes standalone ctx.tools.execute({ calls, signal }) (without a step ResolvedToolSet) to reject the tool with ToolNotFoundError ("unknown tool"). Register tools unconditionally with single-argument ctx.tools.register(def).', true)
  }
}

/** 数据：tests.mjs；算法：拦截常见宿主接口误用，作为可修复（非致命）诊断。 */
function lintRuntimeCheckApi(testsCode: string): string[] {
  const issues = hostCallIssues(testsCode)
  const resultIssue = toolResultIssue(testsCode)
  if (resultIssue) issues.push(resultIssue)
  if (definitionsUsedAsArray(testsCode)) issues.push('ctx.tools.definitions is a method: call ctx.tools.definitions() to get the ToolDefinition array')
  if (/\bagent\.run\s*\(/.test(testsCode)) issues.push('DSH Agent has no run(); use agent.followup({...}) then await agent.whenIdle()')
  if (/\bctx\.agents\.createAgent\s*\(/.test(testsCode)) issues.push('use await ctx.agents.create({sessionId,...}) which returns {agent, dispose}; createAgent is the internal factory hook')
  if (/\.session\.events\s*\(/.test(testsCode)) issues.push('DSH Session has no events() method; read session history via await ctx.sessionQuery.readSession(sessionId)')
  if (/ctx\.reflect\.get\s*\(\s*['"`]sandboxPolicy['"`]\s*\)\s*,\s*undefined|undefined\s*,\s*ctx\.reflect\.get\s*\(\s*['"`]sandboxPolicy['"`]\s*\)/.test(testsCode)) {
    issues.push('never assert ctx.reflect.get("sandboxPolicy") is undefined; uninjected reflect access throws in Cordis and the host mounts native sandboxPolicy')
  }
  return issues
}

/** 数据：生成的插件与自测源码；算法：冻结草稿前在隔离临时目录先验证导入、宿主契约、runtimeCheck 导出与本地 node:test 单元测试，并按 fatal 分级抛出。 */
export async function precheckGeneratedPlugin(pluginCode: string, testsCode: string, harness?: EntryHarness, paired = false): Promise<void> {
  try {validateGeneratedPluginImports(pluginCode, testsCode)}
  catch (error) {throw new PluginPrecheckError(error instanceof Error ? error.message : String(error), true)}
  lintGeneratedPluginHostContract(pluginCode, harness)
  const apiIssues = lintRuntimeCheckApi(testsCode)
  try {await checkPluginSyntax(pluginCode,testsCode)}
  catch(error) {
    const details=[error instanceof Error ? error.message : String(error),...apiIssues]
    throw new PluginPrecheckError(details.join('\n'),false,'syntax')
  }
  const entryIssue=pluginEntryIssue(pluginCode)
  if (entryIssue) throw new PluginPrecheckError(entryIssue,true)
  const missing=selfTestIssues(testsCode)
  if (missing.length) throw new PluginPrecheckError(missing.join('\n'),false)
  if (apiIssues.length) throw new PluginPrecheckError('tests.mjs runtimeCheck misuses DSH host APIs: ' + apiIssues.join('; '), false)
  if(paired){
    const unbound=unboundTestedExports(pluginCode,testsCode)
    if(unbound.length)throw new PluginPrecheckError(unbound.join('\n'),false)
  }
  const temporary = await mkdtemp(join(tmpdir(), 'med-prefreeze-'))
  try {
    await writeFile(join(temporary, 'package.json'), JSON.stringify({name: 'prefreeze-check', private: true, type: 'module'}))
    await writeFile(join(temporary, 'index.mjs'), '// LOCKED: false\n' + pluginCode + '\n')
    await writeFile(join(temporary, 'tests.mjs'), '// LOCKED: false\n' + testsCode + '\n')
    const cleanEnv = {PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: temporary, TMPDIR: temporary,
      ...('electron' in process.versions ? {ELECTRON_RUN_AS_NODE: '1'} : {})}
    const result = await run([process.execPath, '--test', '--test-reporter=tap', join(temporary, 'tests.mjs')], {
      cwd: temporary,
      env: cleanEnv,
      timeoutMs: 20000,
      maxOutputBytes: 512 * 1024,
    })
    if (result.exitCode !== 0) {
      const detail = testFailureDetail(result,temporary,paired)
      const lines = failingSourceLines(detail,'\n'+pluginCode,'\n'+testsCode)
      // A module that cannot link will also prevent the host from loading the plugin.
      const linkFailure = /SyntaxError: The requested module .* does not provide an export named|ERR_UNKNOWN_BUILTIN_MODULE/.test(result.stdout + result.stderr)
      throw new PluginPrecheckError(`pre-freeze unit test failed (exit ${result.exitCode}): ${detail}\n${JSON.stringify(lines)}`, linkFailure,'tests')
    }
    if (!hasTestCases(result.stdout)) throw new PluginPrecheckError(missingTestCases,false)
    if (paired) {
      const failure=controlFailure(result.stdout)
      if (failure) throw new PluginPrecheckError(failure,false,'tests')
      const issue=await pairedControlIssue(testsCode)
      if (issue) throw new PluginPrecheckError(issue,false)
    }
  } finally {
    await rm(temporary, {recursive: true, force: true})
  }
}

/** 数据：标准模型调用错误；算法：只把限流/网关/瞬时网络错误与输出截断视为可重试，凭据、协议与总超时错误照常抛出。 */
export function retryableModelFailure(error: unknown): 'rate-limit' | 'truncated' | undefined {
  const message = error instanceof Error ? error.message : String(error)
  if (/did not complete the requested text \(length\)/.test(message)) return 'truncated'
  if (/model request failed with HTTP (?:429|502|503|504)\b|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|UND_ERR_/i.test(message) && !/aborted due to timeout/i.test(message)) return 'rate-limit'
  return undefined
}

/**
 * 数据：生成提示词与部署配置；算法：在 callHarnessModel 自身的短退避之外，对限流/瞬时网络抖动再等待一个分钟级窗口重试，
 * 对输出截断关闭额外推理开销并追加精简要求重试；支持可选采样温度与推理开关。
 */
export async function callHarnessModelResilient(
  prompt: string,
  settings: HarnessSettings,
  options: {rateLimitWaitMs?: number; callOptions?: ModelCallOptions; onTruncated?: () => void} = {},
): Promise<{content: string; usage: ModelUsage}> {
  let current = prompt
  let callOpts = options.callOptions
  for (let attempt = 0; ; attempt++) {
    try {return await callHarnessModel(current, settings, undefined, callOpts)}
    catch (error) {
      const kind = retryableModelFailure(error)
      if (kind === 'truncated') options.onTruncated?.()
      if (!kind || attempt >= 3) throw error
      if (kind === 'rate-limit') {
        const base = options.rateLimitWaitMs ?? 45_000
        const jittered = Math.round(base * (attempt + 1) * (0.75 + Math.random() * 0.5))
        await new Promise(resolveDelay => setTimeout(resolveDelay, Math.min(jittered, 120_000)))
      } else {
        callOpts = callOpts?.enableThinking ? {...callOpts, enableThinking: false} : callOpts
        current = prompt + '\n上次输出超出长度上限被截断。请删去注释、重复样例与冗余分支，保持实现完整但更精简，并只返回要求的完整结果。'
      }
    }
  }
}

/** 数据：模型返回的局限列表；算法：只保留非空字符串，逐条截断到 2000 字符、最多 30 条，单个字符串视为一条。 */
export function normalizeLimitations(value: unknown): string[] {
  const items = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  return items.filter((s): s is string => typeof s === 'string').map(s => s.trim().slice(0, 2000)).filter(Boolean).slice(0, 30)
}

/** 数据：原始论文全文；算法：仅对超长文档的提示词副本裁剪纯参考文献表，绝不修改冻结原文与 SHA-256。 */
export function trimMaterialForPrompt(source: string, maxChars = 90000): string {
  if (source.length <= maxChars) return source
  const split='\n[truncated for prompt budget]\n'
  const head=(text:string,end:number)=>text.slice(0,Math.max(0,end)).replace(/[\uD800-\uDBFF]$/,'')
  let trimmed = source.replace(/<ref-list\b[\s\S]*?<\/ref-list>/gi, '\n[references omitted for prompt budget]\n')
  if (trimmed.length > maxChars) {
    const refIdx = trimmed.search(/\n[ \t]*(?:references|bibliography|参考文献)[ \t]*\r?\n/i)
    if (refIdx > 12000) {
      const appendix=appendixBoundary(trimmed,refIdx+1)
      const marker='\n[references omitted for prompt budget]\n'
      if (appendix<0) trimmed=trimmed.slice(0,refIdx)+marker
      else {
        // Do not let a long main body crowd out all referenced rules and tables.
        const extra=trimmed.slice(appendix)
        const budget=maxChars-marker.length-split.length
        if (refIdx+marker.length+extra.length<=maxChars) return trimmed.slice(0,refIdx)+marker+extra
        if (budget>=512) {
          const cap=Math.min(Math.floor(3*budget/4),Math.max(budget-refIdx,Math.floor(budget/4)))
          const detail=extra.length<=cap ? extra :
            materialWindow('appendix',extra,trimmed.slice(0,refIdx),cap).ranges
              .map(r=>extra.slice(r.start,r.end)).join(split)
          const bodyEnd=Math.min(refIdx,budget-detail.length)
          if (bodyEnd>0) return head(trimmed,bodyEnd)+(bodyEnd<refIdx?split:'')+marker+detail
        }
      }
    }
  }
  if (trimmed.length<=maxChars) return trimmed
  return maxChars<=split.length ? head(trimmed,maxChars) : head(trimmed,maxChars-split.length)+split
}

export interface RepairHistoryEntry {round: number; stage: string; reason?: string; failure?: string; rejections?:string[];adjudications?:{status:string;reason:string}[]}

// Only quotes verified against this exact material may narrow its context.
// Preserve the full frozen material for review and for unrelated later targets.
export function promptMaterials(materials: PaperMaterial[],limit=90000,evidence?:unknown,mode:'focus'|'review'='focus') {
  return materials.map(({name,sha256,text},index) => {
    if (text.length>(mode==='review'?limit:Math.min(16000,limit)) && Array.isArray(evidence) && evidence.length<=64) {
      const spans:{start:number;end:number}[]=[]
      const seen=new Set<string>()
      for (const proof of evidence) {
        if (proof?.sourceRef!=='paper:'+(index+1)) continue
        const quote=proof.quote
        if (seen.has(quote)) continue
        seen.add(quote)
        let offset=typeof quote==='string' && quote.trim().length>=12 ? text.indexOf(quote) : -1
        if (offset<0) {spans.length=0;break}
        // A repeated sentence can have different conditions in two sections.
        // Keep every match or fall back to the ordinary document window.
        while (offset>=0 && spans.length<64) {
          spans.push({start:Math.max(0,offset-1100),end:Math.min(text.length,offset+quote.length+1100)})
          offset=text.indexOf(quote,offset+1)
          if(offset>=0 && text.length<=limit)break
        }
        if(offset>=0){spans.length=0;break}
      }
      if (spans.length) {
        const merged=mergeSpans([{start:0,end:700},...spans])
        const body=merged.map(({start,end})=>text.slice(start,end)).join('\n[… omitted …]\n')
        if(body.length<text.length && body.length<=limit) return {name,sha256,truncated:true,text:body}
      }
    }
    const body = trimMaterialForPrompt(text,limit)
    return {name,sha256,truncated:body.length < text.length,text:body}
  })
}

export interface PluginPromptContext {
  feedback?: string[]
  documentType?: string
  pairedTestsRequired?: boolean
  targetSpec?: unknown
  bindings?: readonly unknown[]
  peers?: readonly unknown[]
  priorDraft?: unknown
  reuseCandidates?: readonly unknown[]
  retry?:{artifacts?:Record<string,unknown>;validation:Record<string,unknown>;completeSource:boolean}
}

interface RepairPrompt {
  plugin:string; tests:string; failure:string; stage?:string; mechanism?:unknown; evidence?:unknown
  allowTestsRepair?:boolean; allowChecksDispute?:boolean; checks?:string; currentChecksSince?:number
  history?:RepairHistoryEntry[]; rejections?:string[]; remainingSyntax?:string[]|undefined; remainingContract?:string|undefined
  adjudications?:{status:string;reason:string}[]
  outputMode?:'edits'|'complete-source'
  installed?:{plugin:string; tests:string}
  lastAppliedChanges?:{plugin:{before:string;after:string}|undefined;tests:{before:string;after:string}|undefined} | undefined
}

/** Generation and repair use the same host contract, with different permissions and return shapes. */
export function paperPluginPrompt(query:string, materials:PaperMaterial[], harness?:EntryHarness,
  repair?:RepairPrompt, context:PluginPromptContext = {}): string {
  const role = harness?.role ?? 'environment'
  const replaces = harness?.replaces ?? []
  const target = section('harness_target',{role,replaces})
  const targetSpec=context.targetSpec as {mechanism?:unknown;evidence?:unknown}|undefined
  const proof=repair ?? targetSpec
  const sources = section('materials',promptMaterials(materials,90000,proof?.mechanism ? proof.evidence : undefined))
  const roles = {
    contextMemory:paperPrompts['4-05-context-memory'],
    evaluationFeedback:paperPrompts['4-05-evaluation-feedback'],
    permissions:paperPrompts['4-05-permissions'],
    orchestration:paperPrompts['4-05-orchestration'],
  }
  const contract = [
    paperPrompts['4-05-shared'],
    paperPrompts['5-02-host-identity'],
    ...(repair?.checks?[paperPrompts['5-02-probe-tool']]:[]),
    ...(role === 'environment' ? [paperPrompts['4-05-environment']] : [paperPrompts['4-05-signals'],paperPrompts['4-05-host'],roles[role]]),
    ...(replaces.includes('@deepseek-ai/dsh-session-persistence-jsonl') ? [paperPrompts['4-05-persistence']] : []),
    paperPrompts['4-05-tests'],
  ]
  if (!repair) {
    const {feedback=[], documentType=null, pairedTestsRequired=false, targetSpec=null, bindings=[], peers=[],
      priorDraft=null, reuseCandidates=[],retry} = context
    const format=retry?.completeSource?'complete-source':retry?.artifacts?'edits':'json'
    return [
      section('request',{query,feedback,documentType,pairedTestsRequired,targetSpec,bindings,peers,priorDraft,reuseCandidates}),
      target, sources, sourceReviewRule, paperPrompts['4-05'],
      ...(reuseCandidates.length ? [section('existing_plugin_candidates',reuseCandidates),paperPrompts['2-02']] : []),
      ...contract, paperPrompts['4-05-output'],
      ...(retry?.artifacts?[section('current_artifacts',retry.artifacts)]:[]),
      ...(retry?[section('validation',{...retry.validation,outputMode:format}),paperPrompts['4-05-retry']]:[]),
      format==='complete-source'?paperPrompts['4-05-complete-source']:
        format==='edits'?paperPrompts['4-05-retry-edits']:paperPrompts['4-05-json'],
    ].join('\n\n')
  }
  const {plugin,tests,failure,allowTestsRepair=false,allowChecksDispute=false,history=[],rejections=[]} = repair
  const output = allowTestsRepair ? paperPrompts['5-05-tests']
    : allowChecksDispute ? paperPrompts['5-05-dispute'] : paperPrompts['5-05-frozen']
  const independent = allowChecksDispute && repair.checks ? independentCheckContext(repair.checks,failure,undefined,
    repair.stage ? {stage:repair.stage,history:history.filter(h=>h.round>=(repair.currentChecksSince??1)),
      ...(repair.installed?.plugin===plugin && repair.installed.tests===tests ? {installed:repair.installed} : {})} : undefined) : undefined
  const compiling=allowTestsRepair && Boolean(repair.remainingSyntax?.length)
  const locations=currentSourceLines(repair.remainingSyntax ?? (repair.remainingContract ? [repair.remainingContract] : undefined),plugin,allowTestsRepair ? tests : '')
  const pluginLines=pluginSourceLines(plugin,'index.mjs')
  const testLines=pluginSourceLines(tests,'tests.mjs',allowTestsRepair)
  const knownSyntaxModules=repair.remainingSyntax?.every(issue=>/^(index|tests)\.mjs\b/.test(issue))
  const syntaxModules=compiling ? (['index.mjs','tests.mjs'] as const).map(name=>{
    const lines=name==='index.mjs'?pluginLines:testLines
    const diagnostics=repair.remainingSyntax!.filter(issue=>issue.startsWith(name+' '))
    const nearby=new Set<number>()
    for(const location of Object.keys(locations??{})){
      if(!location.startsWith(name+':'))continue
      const line=Number(location.slice(name.length+1))
      for(let n=Math.max(1,line-3);n<=Math.min(lines.length,line+3);n++)nearby.add(n)
    }
    return {module:name,status:diagnostics.length?'needs-repair':knownSyntaxModules?'passed':'unknown',
      context:lines.filter(([line])=>nearby.has(Number(line)))}
  }) : undefined
  const pluginEdits=referenceEditPlan(plugin,'index.mjs'),testEdits=allowTestsRepair?referenceEditPlan(tests,'tests.mjs'):undefined
  const request=section('repair_request',{capabilityDescription:query, mechanism:repair.mechanism ?? null, failedStage:repair.stage ?? null, allowTestsRepair, allowChecksDispute,
      ...(compiling?{}:hostCallSites(plugin)),
      ...(compiling?{syntaxModules}:{failureDiagnostic:failure, nativeInputHint:nativeToolInputHint(failure),
        nativeOutputHint:nativeToolOutputHint(failure,plugin), independentCheck:independent?.locations}),
      remainingSyntax:repair.remainingSyntax, remainingContract:repair.remainingContract,outputMode:repair.outputMode??'edits',
      editLimits:{plugin:pluginEdits.limit,...(testEdits?{tests:testEdits.limit}:{})},
      ...(!compiling && /SessionFormatError: tool\/(?:call|result) [^\s]{1,180} has no advertised tool lifecycle\b/.test(failure) ? {
        sessionReplayHint:'宿主只会把当前模型响应中声明的根工具调用记入该步日志。检查嵌套 ctx.tools.execute 是否误传了 log。内部派发保留 agent、toolSet 和 signal，按调用 ID 核对真实返回的 results。不要补写会话事件。若独立检查要求内部调用出现在根事件中，保留检查并提交接口争议。'
      } : !compiling && /SessionQueryError: [^\n]{1,450}unknown to this harness and not marked ignorable/.test(failure) ? {
        sessionReplayHint:'宿主拒绝回放未注册的会话记录。普通通知用 ctx.emit 和同名监听器。持久记录只用 dsh-session 的 appendPluginRecord(session, "plugin:<name>/<record>", data)。session/event 只可监听。不得向 session.append 写通知名或用重试猜测参数。'
      } : {}),
      currentSourceLines:locations,diagnosedLines:diagnosedLines(locations,plugin,allowTestsRepair?tests:undefined,
        [...pluginEdits.refs,...(testEdits?.refs??[])]),
      ...(!compiling?{entryIssue:pluginEntryIssue(plugin),hostNotifications:hostNotificationIssues(plugin)}:{}),
      ...(allowTestsRepair && !compiling ? {selfTestIssues:selfTestIssues(tests)} : {}),
      spellingHints:spellingHints(plugin,allowTestsRepair ? tests : ''),
      ...(allowTestsRepair && !compiling ? {firstTestFailure:firstTestFailure(failure,repair.installed?.tests ?? tests,history,repair.installed?.plugin ?? plugin)} : {}),
      lastAppliedChanges:repair.lastAppliedChanges,
      ...(!compiling?{failingSourceLines:failingSourceLines(failure,repair.installed?.plugin ?? plugin,repair.installed?.tests ?? tests)}:{}),
      priorFailedAttempts:history.map(h=>({...h,failure:h.failure?.slice(0,320)})),sameRoundRejections:rejections,
      ...(repair.adjudications?.length?{sameRoundAdjudications:repair.adjudications}:{})})
  const artifacts=section('current_artifacts',{pluginMjs:pluginLines,
    testsMjs:testLines,numberedFrozenIndependentChecks:independent?.numbered??null})
  // Show exactly the editable modules. A frozen test must never appear as
  // a third source block in the template, even as an empty placeholder.
  const complete=repair.outputMode==='complete-source'
  const response=complete ? [
    paperPrompts['5-05-complete-source'],
    ...(allowChecksDispute&&!allowTestsRepair?[paperPrompts['5-05-complete-dispute']]:[]),
    allowTestsRepair?paperPrompts['5-05-complete-both']:paperPrompts['5-05-complete-index'],
    paperPrompts['5-05-complete-template'],
    ...(allowTestsRepair?[paperPrompts['5-05-complete-test-template']]:[]),
  ] : compiling ? [paperPrompts['5-05-compile-edits']] : [
    allowTestsRepair&&repair.remainingContract?paperPrompts['5-05-precheck-edits']:paperPrompts['5-05-edits'],
    allowTestsRepair?paperPrompts['5-05-tests-edits']:paperPrompts['5-05-index-edits'],
  ]
  // Static errors precede runtime interpretation. Do not ask an author to
  // rebuild the state machine or change assertions before the code parses.
  if (compiling) {
    return [target,artifacts,request,paperPrompts['5-05-compile'],...response].join('\n\n')
  }
  if (allowTestsRepair && repair.remainingContract) {
    return [target,artifacts,request,paperPrompts['5-05-precheck'],output,...contract,...response].join('\n\n')
  }
  return [
    request,target,artifacts,
    sources, sourceReviewRule, paperPrompts['5-05'], output, paperPrompts['5-05-contract'], ...contract, paperPrompts['5-05-final'],...response,
  ].join('\n\n')
}
/** 数据：插件固定身份；算法：仅接受单段 ID 与 SHA-256 引用。 */
export function pluginDirectory(id: string, digest: string, root?: string): string {
  identifier(id); assert(/^[a-f0-9]{64}$/.test(digest), 'invalid plugin digest')
  return join(harnessStoreRoot(root), '_plugins', id, digest)
}
/** 数据：固定引用；算法：重新核对生成代码、测试与来源摘要，拒绝漂移。 */
export async function loadPaperPlugin(reference: string, root?: string): Promise<{manifest: PaperPlugin; directory: string}> {
  const match = /^paper2plugin:([a-z][a-z0-9_-]{0,79})@([a-f0-9]{64})$/.exec(reference); assert(match, 'invalid paper2plugin reference')
  const directory = pluginDirectory(match[1]!, match[2]!, root)
  const manifest = JSON.parse((await readIntakeFile(join(directory, 'manifest.json'), false, 30 * 1024 * 1024))!.toString('utf8')) as PaperPlugin
  assert(manifest.schemaVersion === 1 && manifest.id === match[1] && manifest.digest === match[2], 'plugin identity mismatch')
  const {schemaVersion: _, digest, createdAt: __, usage: ___, ...identity} = manifest
  assert(snapshotDigest(identity) === digest, 'plugin manifest content changed')
  for (const [file, content] of [['index.mjs', manifest.plugin], ['tests.mjs', manifest.tests]]) assert((await readIntakeFile(join(directory, file!), false, 600000))!.toString('utf8') === '// LOCKED: false\n' + content, 'plugin code changed')
  return {manifest, directory}
}
/** 数据：固定插件引用；算法：要求真实通过测试且未被失败反馈隔离。 */
export async function verifiedPaperPlugin(reference: string, root?: string) {
  const loaded = await loadPaperPlugin(reference, root)
  const report = JSON.parse((await readIntakeFile(join(loaded.directory, 'verification.json'), false, 2 * 1024 * 1024))!.toString('utf8'))
  assert(report.digest === loaded.manifest.digest && report.reference === reference && report.status === 'tested', 'plugin has not passed actual tests')
  const quarantine = await readIntakeFile(join(loaded.directory, 'quarantine.json'), true, 20000)
  assert(!quarantine, 'plugin is quarantined by execution feedback; generate and verify a corrected version')
  return loaded
}
