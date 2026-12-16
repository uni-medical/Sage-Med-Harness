// LOCKED: false
import {paperPrompts} from './prompt-text.js'
import {section} from './prompt-section.js'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {atomicWrite} from '../../metaharness/store.js'
import {assertIntakePath, readIntakeFile} from '../../../core/shared/fs-lock.js'
import {run} from '../../../core/shared/process.js'
import {loadSettings, type ModelUsage} from '../../metaharness/settings.js'
import type {EntryAddDraft} from '../entry-add-draft.js'
import {mechanismNames, type MechanismName} from '../entry-harness.js'
import {skillBody} from './route-skill.js'
import {callHarnessModelResilient, definitionsUsedAsArray, promptMaterials} from './index.js'

// Only malformed model-generated checks are local to a target. Runtime,
// input, and filesystem errors must still fail the command.
export class InvalidGeneratedChecks extends Error {}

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

/** 数据：生成的独立检查源码；算法：拦截已观测到的 DSH 宿主接口误用（未调用 definitions()、不存在的 agent.run、自行 apply 或 mock ctx）。 */
export function lintChecksHostApi(code: string): string[] {
  const body = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
  const issues: string[] = []
  const issue = toolResultIssue(code)
  if (issue) issues.push(issue)
  if (definitionsUsedAsArray(body)) issues.push('ctx.tools.definitions is a method; use ctx.tools.definitions() which returns a ToolDefinition array')
  if (/\bagent\.run\s*\(/.test(body)) issues.push('DSH Agent has no run(); drive turns through runTask({prompt, responses}) in integrationCheck')
  if (/\bctx\.agents\.createAgent\s*\(/.test(body)) issues.push('ctx.agents.createAgent is the internal factory hook; use await ctx.agents.create({sessionId}) which returns {agent, dispose}')
  // 只检查 runTask 实参对象的顶层键：第一个键是 input，或整个调用头部没有 prompt。工具参数里的 input 字段合法。
  if (/\brunTask\s*\(\s*\{\s*input\s*:/.test(body)) issues.push('runTask takes {prompt, responses}; the field is prompt, not input')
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

export async function verifyChecksSyntax(code: string, expectedRoles: string[] = []): Promise<void> {
  assert(/\bexport\s+async\s+function\s+runtimeCheck\b/.test(code), 'generated checks must export async function runtimeCheck')
  assert(/\bexport\s+async\s+function\s+integrationCheck\b/.test(code), 'generated checks must export async function integrationCheck')
  assert(!/^\s*import\s/m.test(code), 'generated checks must not contain import statements; use the provided assert')
  const issues = lintChecksHostApi(code)
  assert(!issues.length, 'generated checks misuse DSH host APIs: ' + issues.join('; '))
  if (expectedRoles.length > 1) {
    const missingRoles = expectedRoles.filter(r => !code.includes(`'${r}'`) && !code.includes(`"${r}"`))
    assert(!missingRoles.length, 'generated checks omitted role branch(es): ' + missingRoles.join(', '))
  }
  const temp = await mkdtemp(join(tmpdir(), 'med-checks-syntax-'))
  try {
    const file = join(temp, 'checks.mjs')
    await writeFile(file, code, 'utf8')
    const res = await run([process.execPath, '--check', file], {cwd: temp, timeoutMs: 15000, maxOutputBytes: 128 * 1024})
    assert(res.exitCode === 0, 'generated checks syntax/load error: ' + (res.stderr || res.stdout).trim().slice(0, 500))
  } finally {
    await rm(temp, {recursive: true, force: true})
  }
}

function sliceHeadAndTail(source: string, maxChars: number): string {
  if (source.length <= maxChars) return source
  const half = Math.floor(maxChars / 2)
  return source.slice(0, half) + '\n/* ... middle helper lines omitted for prompt budget ... */\n' + source.slice(-half)
}

function buildDeterministicSkillChecks(skillNames: string[], files: unknown): string {
  assert(skillNames.length === 1 && Array.isArray(files), 'expected one reviewed Skill per check')
  const manifest = files.find(file => file?.filename === 'SKILL.md')?.content
  assert(typeof manifest === 'string', 'missing reviewed SKILL.md')
  const body = skillBody(manifest)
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

/**
 * 数据：已产出的论文插件草稿；算法：按单/多角色读取公开契约，生成并语法校验独立 checks.mjs 供审阅冻结。
 * revision 提供上一版检查与实现方申报的 checksDefect 时，独立生成者逐条核对，只修正确属检查自身的错误。
 */
export async function generateChecksForDraft(draft: EntryAddDraft, outPath: string, revision?: {previous: string; feedback: string[]}): Promise<{
  draftId: string; out: string; sha256: string; roles: string[]; usage: ModelUsage | null; revised: boolean
}> {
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
    return {draftId: draft.draftId, out: target, sha256, roles: ['skill'], usage: null, revised: false}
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
  const materials = draft.paper?.materials ?? []
  const targetSpecs = entries.map(({harness,description}) => ({harness,description}))
  const basePrompt = [
    section('request',{query:draft.query,expectedRoles:roles,multiRoleDispatchRequired:roles.length>1}),
    section('target_and_materials',{targetSpecs,materials:promptMaterials(materials,24000)}),
    section('plugin_artifacts',pluginArtifacts),
    section('dispute_revision',revision ? {previousChecksMjs:revision.previous.slice(0,24000),
      reportedDefects:revision.feedback.map(item=>item.slice(0,2000))} : null),
    paperPrompts['5-02'],
  ].join('\n')

  const settings = await loadSettings()
  let prompt = basePrompt, code = '', usage: ModelUsage | null = null
  for (let attempt = 0; attempt < 3; attempt++) {
    const reply = await callHarnessModelResilient(prompt, {...settings, maxTokens: Math.max(settings.maxTokens, 65536)})
    usage = reply.usage
    code = stripCodeFence(reply.content)
    try {
      await verifyChecksSyntax(code, roles)
      break
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error
      if (attempt === 2) throw new InvalidGeneratedChecks(error.message, {cause:error})
      prompt = [basePrompt,section('validation',{error:String(error)}),paperPrompts['5-02-retry']].join('\n')
    }
  }

  const target = resolve(outPath)
  await assertIntakePath(target)
  await mkdir(dirname(target), {recursive: true})
  await atomicWrite(target, code)
  const sha256 = createHash('sha256').update(code, 'utf8').digest('hex')
  return {draftId: draft.draftId, out: target, sha256, roles, usage, revised: Boolean(revision)}
}
