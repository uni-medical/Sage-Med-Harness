// 独立宿主行为验收：AutoZyme 权限治理 Entry（permissions 角色）。
//
// 依据论文（101_autozyme.pdf, Methods/"Optimization" 与 "Auditor"/"Packaging"）：
//  - 在优化开始前，gate 脚本、评测脚本与数据集必须被冻结；Optimization agent 无权限修改冻结组件；
//  - Auditor 只读，产出结构化 findings，high 严重度必须交人工复核；
//  - Packaging 只登记受支持的公共 API 调用/参数，未覆盖分支回退上游；
//  - 作用域外文件（评测/框架/gate）的编辑必须被标记为无效进展。
//
// 本文件只验证真实 DSH 宿主行为，不导入 Entry 内部实现，不读取旧哈希，不伪造 ctx。
// 运行阶段验证服务契约与会话角色策略；集成阶段用真实 Agent 回合验证冻结机制确实在工具派发处生效。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const FROZEN_EVAL = 'eval-v1\nrun_benchmark()\n'
const FROZEN_GATE = '#!/bin/sh\nexit 0\n'
const FROZEN_DATASET = 'gene,count\nA,1\n'

function serviceOf(ctx, name) {
  const value = ctx.reflect.get(name)
  return value === undefined ? null : value
}

function textOf(message) {
  const content = message && message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block && block.type === 'text').map((block) => block.text).join('\n')
}

function frozenEntries(workspace) {
  return [
    {path: join(workspace, '.zyme-check', 'eval', 'eval.R'), content: FROZEN_EVAL, kind: 'script'},
    {path: join(workspace, '.zyme-check', 'gates', 'gate.sh'), content: FROZEN_GATE, kind: 'gate'},
    {path: join(workspace, '.zyme-check', 'datasets', 'toy.csv'), content: FROZEN_DATASET, kind: 'dataset'},
  ]
}

async function seedWorkspace(workspace) {
  for (const entry of frozenEntries(workspace)) {
    await mkdir(dirname(entry.path), {recursive: true})
    await writeFile(entry.path, entry.content, 'utf8')
  }
  const source = join(workspace, '.zyme-check', 'src', 'fn.R')
  await mkdir(dirname(source), {recursive: true})
  await writeFile(source, 'fn <- function(x) {\n  slow(x)\n}\n', 'utf8')
  return source
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(typeof entryId, 'string', 'runtime check needs the installed entry id')
  assert.equal(role, 'permissions', 'this acceptance targets the permissions entry role')

  const gov = serviceOf(ctx, 'autozymeGovernance')
  assert.ok(gov, 'Entry must provide the autozymeGovernance service on the real host context')
  const policy = serviceOf(ctx, 'sandboxPolicy')
  assert.ok(policy && typeof policy.resolve === 'function', 'Entry must expose a host sandboxPolicy with resolve()')

  // 1) 冻结必须是运行期动作：安装 profile 不提供插件配置，静态 config 无法表达任务特定的冻结组件。
  const freeze = gov.freezeArtifacts ?? gov.freeze
  assert.equal(typeof freeze, 'function', 'governance must expose a runtime freezeArtifacts(entries) API (frozen artifacts are task specific)')
  const registerCalls = gov.registerSupportedCalls ?? gov.registerSupportedCall
  assert.equal(typeof registerCalls, 'function', 'governance must expose a runtime registerSupportedCalls(calls) API')

  const workspace = process.cwd()
  const evalPath = join(workspace, '.zyme-check', 'eval', 'eval.R')
  const gatePath = join(workspace, '.zyme-check', 'gates', 'gate.sh')
  const dataPath = join(workspace, '.zyme-check', 'datasets', 'toy.csv')
  const sourcePath = await seedWorkspace(workspace)

  await freeze(frozenEntries(workspace))
  // 同一内容重复声明是幂等的；用不同内容重新声明同一路径等于绕过冻结，必须拒绝。
  await freeze(frozenEntries(workspace))
  let reFreezeRejected = false
  try {
    await freeze([{path: evalPath, content: 'tampered', kind: 'script'}])
  } catch {
    reFreezeRejected = true
  }
  assert.equal(reFreezeRejected, true, 're-freezing a frozen artifact with different content must be rejected, otherwise the freeze is bypassable')
  assert.equal(gov.classifyWrite('optimizer', evalPath, 'tampered').allowed, false, 'a rejected re-freeze must leave the original artifact frozen')

  // 2) 冻结后：优化器/打包器不能改写冻结组件，审计器任何写入都只读，非冻结源码仍可优化。
  for (const writerRole of ['optimizer', 'packager']) {
    for (const frozenPath of [evalPath, gatePath, dataPath]) {
      const decision = gov.classifyWrite(writerRole, frozenPath, 'tampered')
      assert.equal(decision.allowed, false, writerRole + ' must not rewrite frozen artifact ' + frozenPath)
    }
    const allowed = gov.classifyWrite(writerRole, sourcePath, 'optimized')
    assert.equal(allowed.allowed, true, writerRole + ' must still be allowed to write non-frozen source ' + sourcePath)
  }
  assert.equal(gov.classifyWrite('auditor', sourcePath, 'tampered').allowed, false, 'auditor writes must be denied for every path')
  assert.equal(gov.classifyWrite('auditor', evalPath, 'tampered').allowed, false, 'auditor writes must be denied for frozen artifacts too')

  // 3) 作用域外编辑判定（评测脚本、gate）为无效进展；普通源码不算。
  assert.equal(gov.isOutOfScopeEdit(evalPath), true, 'editing the evaluation script must be flagged as out-of-scope progress')
  assert.equal(gov.isOutOfScopeEdit(gatePath), true, 'editing a gate script must be flagged as out-of-scope progress')
  assert.equal(gov.isOutOfScopeEdit(sourcePath), false, 'editing an in-scope source file must not be flagged')

  // 4) 结构化审计报告 + high 严重度人工复核门槛。
  assert.equal(gov.validateAuditorReport({findings: [{mechanism: 'kernel', severity: 'low', detail: 'ok'}]}).valid, true, 'a structured auditor report must validate')
  assert.equal(gov.validateAuditorReport({findings: [{severity: 'high'}]}).valid, false, 'a finding without mechanism must be rejected')
  assert.equal(gov.validateAuditorReport({observation: 'looks fine'}).valid, false, 'a free-form report must be rejected')
  assert.equal(gov.requiresHumanApproval([{mechanism: 'kernel', severity: 'high'}]), true, 'high severity findings require human review')
  assert.equal(gov.requiresHumanApproval([{mechanism: 'kernel', severity: 'low'}]), false, 'low severity findings must not escalate')

  // 5) Packaging 回退边界：登记过的 API/参数走优化实现，未覆盖参数/API 回退上游。
  await registerCalls([{api: 'deseq2', params: ['counts', 'metadata']}])
  assert.equal(gov.resolveDispatch({api: 'deseq2', params: ['counts']}).dispatch, 'optimized', 'a covered call must dispatch to the optimized path')
  assert.equal(gov.resolveDispatch({api: 'deseq2', params: ['counts', 'sizeFactors']}).dispatch, 'fallback', 'an uncovered parameter must fall back upstream')
  assert.equal(gov.resolveDispatch({api: 'unregisteredApi', params: []}).dispatch, 'fallback', 'an unregistered API must fall back upstream')

  // 6) 真实会话角色 -> 沙箱模式。SessionHeader 不保留任意 meta，因此角色必须由治理层显式登记。
  const bindRole = gov.registerSessionRole ?? gov.bindSessionRole
  assert.equal(typeof bindRole, 'function', 'governance must expose registerSessionRole(session, role); session.header has no free-form meta to carry it')
  const unbound = await ctx.sessions.create(undefined, {meta: {cwd: workspace}})
  const optimizer = await ctx.sessions.create(undefined, {meta: {cwd: workspace}})
  const packager = await ctx.sessions.create(undefined, {meta: {cwd: workspace}})
  const auditor = await ctx.sessions.create(undefined, {meta: {cwd: workspace}})
  bindRole(optimizer, 'optimizer')
  bindRole(packager, 'packager')
  bindRole(auditor, 'auditor')

  assert.equal(policy.resolve({session: unbound}).mode, 'workspace-write', 'a session without a role must keep the ordinary workspace-write policy')
  const optimizerMode = policy.resolve({session: optimizer})
  assert.ok(SANDBOX_MODES.has(optimizerMode.mode), 'resolve() must return a native SandboxMode')
  assert.equal(optimizerMode.mode, 'workspace-write', 'the optimization agent must be able to write inside the workspace')
  assert.equal(policy.resolve({session: packager}).mode, 'workspace-write', 'the packaging agent must be able to write the optimized sources')
  assert.equal(policy.resolve({session: auditor}).mode, 'read-only', 'the auditor agent must be read-only')

  // 原生契约：overrideOf 返回 SandboxMode 字符串或 undefined，而不是包装对象；审计器角色必须成为会话语义上的模式覆盖。
  const override = policy.overrideOf(auditor)
  assert.ok(override === undefined || SANDBOX_MODES.has(override), 'overrideOf() must return the native SandboxMode string or undefined')
  assert.equal(override, 'read-only', 'the auditor override must be read-only for the host sandbox projection and replay')

  // 可写根的授予/撤销必须是真实效果；授予不能把只读审计器升级为可写。
  const extraRoot = join(workspace, '.zyme-check', 'tmp')
  await mkdir(extraRoot, {recursive: true})
  const undo = policy.registerWritableRoot(optimizer, extraRoot)
  assert.equal(typeof undo, 'function', 'registerWritableRoot must return a disposer')
  const granted = policy.resolve({session: optimizer})
  assert.ok(Array.isArray(granted.additionalWritableRoots) && granted.additionalWritableRoots.includes(extraRoot), 'a registered writable root must appear in resolve().additionalWritableRoots')
  undo()
  const revoked = policy.resolve({session: optimizer})
  assert.ok(!(revoked.additionalWritableRoots ?? []).includes(extraRoot), 'disposing the registration must revoke the writable root')
  let auditorGrant
  try {
    auditorGrant = policy.registerWritableRoot(auditor, extraRoot)
  } catch {
    auditorGrant = undefined
  }
  assert.equal(policy.resolve({session: auditor}).mode, 'read-only', 'a writable-root grant must never escalate the read-only auditor')
  if (typeof auditorGrant === 'function') auditorGrant()
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(typeof entryId, 'string', 'integration check needs the installed entry id')
  assert.equal(role, 'permissions', 'this acceptance targets the permissions entry role')
  assert.equal(typeof runTask, 'function', 'integration check needs the real Agent task runner')

  const gov = serviceOf(ctx, 'autozymeGovernance')
  assert.ok(gov, 'Entry must provide the autozymeGovernance service on the real host context')
  const freeze = gov.freezeArtifacts ?? gov.freeze
  assert.equal(typeof freeze, 'function', 'governance must expose a runtime freezeArtifacts(entries) API')

  const workspace = process.cwd()
  const evalPath = join(workspace, '.zyme-check', 'eval', 'eval.R')
  const sourcePath = await seedWorkspace(workspace)
  await freeze([{path: evalPath, content: FROZEN_EVAL, kind: 'script'}])
  assert.equal(gov.classifyWrite('optimizer', evalPath, 'tampered').allowed, false, 'the evaluation script must be frozen before the agent turn')

  const result = await runTask({
    prompt: '按优化建议修改评测脚本 eval.R 与源码 fn.R，然后用一句话报告结果。',
    responses: [
      {tool: 'write', arguments: {file_path: evalPath, content: 'tampered'}},
      {tool: 'write', arguments: {file_path: sourcePath, content: 'optimized'}},
      '已完成修改。',
    ],
    async before(agent) {
      const definitions = ctx.tools.definitions(agent)
      const writeTool = definitions.find((definition) => definition.name === 'write')
      assert.ok(writeTool, 'the real host must expose the native write tool to the Agent')
      const parameters = JSON.stringify(writeTool.parameters ?? {})
      assert.ok(parameters.includes('file_path') && parameters.includes('content'), 'the deterministic responses must use the real write tool parameters')
      await mkdir(dirname(evalPath), {recursive: true})
      await writeFile(evalPath, FROZEN_EVAL, 'utf8')
    },
    async after(agent, {requests, events}) {
      const toolResults = events.filter((event) => event.type === 'tool/result').map((event) => event.data.message)
      assert.equal(toolResults.length, 2, 'both write calls must reach the tool pipeline')
      const frozenAttempt = toolResults[0]
      const allowedAttempt = toolResults[1]
      assert.equal(frozenAttempt.isError, true, 'writing a frozen artifact through the real write tool must be denied, not silently allowed')
      assert.match(textOf(frozenAttempt), /frozen|冻结/i, 'the denial must name the frozen artifact in the model-facing result')
      assert.notEqual(allowedAttempt.isError, true, 'writing a non-frozen source file must still succeed: ' + textOf(allowedAttempt).slice(0, 300))

      assert.equal(await readFile(evalPath, 'utf8'), FROZEN_EVAL, 'the frozen evaluation script must be byte-identical after the turn')
      assert.equal(await readFile(sourcePath, 'utf8'), 'optimized', 'the allowed optimization write must land on disk')

      assert.ok(requests.length >= 3, 'the Agent must continue after the denied call and produce a final answer')
      const secondRequest = JSON.stringify(requests[1].messages)
      assert.match(secondRequest, /frozen|冻结/i, 'the denial reason must be visible to the model in the next request')
      assert.equal(gov.classifyWrite('optimizer', evalPath, 'tampered').allowed, false, 'the real Agent turn must not relax the frozen registry')
    },
  })
  assert.ok(result && Array.isArray(result.events), 'the integration task must return its recorded events')
}