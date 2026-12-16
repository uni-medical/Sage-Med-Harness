// LOCKED: false
import {paperPrompts} from './prompt-text.js'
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
import {identifier, text} from '../../metaharness/manifest.js'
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
  const tryParse = (candidate: string): Record<string, unknown> | undefined => {
    for (const variant of [candidate, escapeRawControlCharsInJsonStrings(candidate)]) {
      try {
        const parsed: unknown = JSON.parse(variant)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
      } catch { /* try next */ }
    }
    return undefined
  }
  const direct = tryParse(trimmed)
  if (direct) return direct
  for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (m[1]) {
      const parsed = tryParse(m[1].trim())
      if (parsed) return parsed
    }
  }
  for (let start = trimmed.indexOf('{'); start >= 0; start = trimmed.indexOf('{', start + 1)) {
    let depth = 0, inString = false, escaped = false
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i]!
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
      } else {
        if (ch === '"') inString = true
        else if (ch === '{') depth++
        else if (ch === '}') {
          depth--
          if (depth === 0) {
            const parsed = tryParse(trimmed.slice(start, i + 1))
            if (parsed) return parsed
            break
          }
        }
      }
    }
  }
  throw new Error('model response did not contain a valid JSON object')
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
  const badPlugin = scan(pluginCode).filter(spec => !spec.startsWith('node:'))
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
  constructor(message: string, fatal: boolean) {
    super(message)
    this.name = 'PluginPrecheckError'
    this.fatal = fatal
  }
}

/** 数据：插件源码与声明角色；算法：静态核对宿主服务所有权，未声明 replaces 时不得注册原生 sandboxPolicy 或第二个 AgentFactory。 */
export function lintGeneratedPluginHostContract(pluginCode: string, harness?: EntryHarness): void {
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
  const issues: string[] = []
  if (definitionsUsedAsArray(testsCode)) issues.push('ctx.tools.definitions is a method: call ctx.tools.definitions() to get the ToolDefinition array')
  if (/\bagent\.run\s*\(/.test(testsCode)) issues.push('DSH Agent has no run(); use agent.followup({...}) then await agent.whenIdle()')
  if (/\bctx\.agents\.createAgent\s*\(/.test(testsCode)) issues.push('use await ctx.agents.create({sessionId,...}) which returns {agent, dispose}; createAgent is the internal factory hook')
  if (/\.session\.events\s*\(/.test(testsCode)) issues.push('DSH Session has no events() method; read session history via await ctx.sessionQuery.readSession(sessionId)')
  if (/ctx\.reflect\.get\s*\(\s*['"`]sandboxPolicy['"`]\s*\)\s*,\s*undefined|undefined\s*,\s*ctx\.reflect\.get\s*\(\s*['"`]sandboxPolicy['"`]\s*\)/.test(testsCode)) {
    issues.push('never assert ctx.reflect.get("sandboxPolicy") is undefined; uninjected reflect access throws in Cordis and the host mounts native sandboxPolicy')
  }
  return issues
}

/** 数据：源码；算法：仅当未调用的 ctx.tools.definitions 被当成数组使用（赋值后结束语句、紧跟数组方法或下标）时判为误用；typeof/比较/.call 等合法写法不误报。 */
export function definitionsUsedAsArray(code: string): boolean {
  return /=\s*(?:await\s+)?ctx\.tools\.definitions\s*(?:;|\r?\n|$)/m.test(code)
    || /\bctx\.tools\.definitions\s*(?:\.\s*(?:map|find|filter|some|every|forEach|length|includes)\b|\[)/.test(code)
    || /\bof\s+ctx\.tools\.definitions\s*\)/.test(code)
}

/** 数据：生成的插件与自测源码；算法：冻结草稿前在隔离临时目录先验证导入、宿主契约、runtimeCheck 导出与本地 node:test 单元测试，并按 fatal 分级抛出。 */
export async function precheckGeneratedPlugin(pluginCode: string, testsCode: string, harness?: EntryHarness, paired = false): Promise<void> {
  try {validateGeneratedPluginImports(pluginCode, testsCode)}
  catch (error) {throw new PluginPrecheckError(error instanceof Error ? error.message : String(error), true)}
  lintGeneratedPluginHostContract(pluginCode, harness)
  if (!/\bexport\s+(?:async\s+)?function\s+runtimeCheck\b|\bexport\s+(?:const|let|var)\s+runtimeCheck\b/.test(testsCode)) {
    throw new PluginPrecheckError('tests.mjs must export async function runtimeCheck(ctx, assert)', false)
  }
  if (!/\btest\s*\(/.test(testsCode)) throw new PluginPrecheckError('tests.mjs must include at least one node:test unit test', false)
  const apiIssues = lintRuntimeCheckApi(testsCode)
  if (apiIssues.length) throw new PluginPrecheckError('tests.mjs runtimeCheck misuses DSH host APIs: ' + apiIssues.join('; '), false)
  const temporary = await mkdtemp(join(tmpdir(), 'med-prefreeze-'))
  try {
    await writeFile(join(temporary, 'package.json'), JSON.stringify({name: 'prefreeze-check', private: true, type: 'module'}))
    await writeFile(join(temporary, 'index.mjs'), '// LOCKED: false\n' + pluginCode + '\n')
    await writeFile(join(temporary, 'tests.mjs'), '// LOCKED: false\n' + testsCode + '\n')
    const cleanEnv = {PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: temporary, TMPDIR: temporary,
      ...('electron' in process.versions ? {ELECTRON_RUN_AS_NODE: '1'} : {})}
    const result = await run([process.execPath, '--test', ...(paired ? ['--test-reporter=tap'] : []), join(temporary, 'tests.mjs')], {
      cwd: temporary,
      env: cleanEnv,
      timeoutMs: 20000,
      maxOutputBytes: 512 * 1024,
    })
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout || '').trim().slice(-1200)
      // A module that cannot link will also prevent the host from loading the plugin.
      const linkFailure = /SyntaxError: The requested module .* does not provide an export named|ERR_UNKNOWN_BUILTIN_MODULE/.test(result.stdout + result.stderr)
      throw new PluginPrecheckError(`pre-freeze unit test failed (exit ${result.exitCode}): ${detail}`, linkFailure)
    }
    if (paired && !['positive', 'negative'].every(label => new RegExp('^ok [0-9]+ - ' + label + '(?:$| [^#\\n][^#\\n]*$)', 'm').test(result.stdout))) {
      throw new PluginPrecheckError('expected passing top-level node:test cases named positive and negative', false)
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
  let trimmed = source.replace(/<ref-list\b[\s\S]*?<\/ref-list>/gi, '\n[references omitted for prompt budget]\n')
  if (trimmed.length > maxChars) {
    const refIdx = trimmed.search(/\n(?:References|REFERENCES|Bibliography|BIBLIOGRAPHY)\s*\n/)
    if (refIdx > 12000) trimmed = trimmed.slice(0, refIdx) + '\n[references omitted for prompt budget]\n'
  }
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars) + '\n[truncated for prompt budget]\n'
}

export interface RepairHistoryEntry {round: number; stage: string; reason?: string; failure?: string}

export function promptMaterials(materials: PaperMaterial[], limit?: number) {
  return materials.map(({name,sha256,text}) => {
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
}

interface RepairPrompt {
  plugin:string; tests:string; failure:string; stage?:string
  allowTestsRepair?:boolean; allowChecksDispute?:boolean; checks?:string
  history?:RepairHistoryEntry[]; rejections?:string[]
}

/** Generation and repair use the same host contract, with different permissions and return shapes. */
export function paperPluginPrompt(query:string, materials:PaperMaterial[], harness?:EntryHarness,
  repair?:RepairPrompt, context:PluginPromptContext = {}): string {
  const role = harness?.role ?? 'environment'
  const replaces = harness?.replaces ?? []
  const target = section('harness_target',{role,replaces})
  const sources = section('materials',promptMaterials(materials))
  const contract = [
    paperPrompts['4-05-shared'], role === 'environment' ? paperPrompts['4-05-environment'] : paperPrompts['4-05-host'],
    ...(replaces.includes('@deepseek-ai/dsh-session-persistence-jsonl') ? [paperPrompts['4-05-persistence']] : []),
    paperPrompts['4-05-tests'],
  ]
  if (!repair) {
    const {feedback=[], documentType=null, pairedTestsRequired=false, targetSpec=null, bindings=[], peers=[],
      priorDraft=null, reuseCandidates=[]} = context
    return [
      section('request',{query,feedback,documentType,pairedTestsRequired,targetSpec,bindings,peers,priorDraft,reuseCandidates}),
      target, sources, sourceReviewRule, paperPrompts['4-05'],
      ...(reuseCandidates.length ? [section('existing_plugin_candidates',reuseCandidates),paperPrompts['2-02']] : []),
      ...contract, paperPrompts['4-05-output'],
    ].join('\n\n')
  }
  const {plugin,tests,failure,allowTestsRepair=false,allowChecksDispute=false,history=[],rejections=[]} = repair
  const output = allowTestsRepair ? paperPrompts['5-05-tests']
    : allowChecksDispute ? paperPrompts['5-05-dispute'] : paperPrompts['5-05-frozen']
  const numberedFrozenIndependentChecks = allowChecksDispute && repair.checks
    ? repair.checks.split('\n').map((line,i) => (i+1)+': '+line).join('\n') : null
  return [
    section('repair_request',{capabilityDescription:query, failedStage:repair.stage ?? null, allowTestsRepair, allowChecksDispute,
      failureDiagnostic:failure, priorFailedAttempts:history, sameRoundRejections:rejections}),
    target, section('current_artifacts',{pluginMjs:plugin, testsMjs:tests, numberedFrozenIndependentChecks}),
    sources, sourceReviewRule, paperPrompts['5-05'], output, paperPrompts['5-05-contract'], ...contract, paperPrompts['5-05-final'],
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
