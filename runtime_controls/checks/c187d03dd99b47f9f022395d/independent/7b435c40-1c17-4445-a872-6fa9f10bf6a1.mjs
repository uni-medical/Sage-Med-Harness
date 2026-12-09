// LOCKED: false
/**
 * 独立验收：角色→工具白名单权限扩展（permissions）。
 *
 * 论文依据：Virtual Biotech（bioRxiv 2026.02.23.707551）中 CSO 负责编排、8 位科学家
 * 与 3 位办公室 Agent 各自只拿到按分工裁剪过的 MCP 工具子集，且 CSO 从不直接访问数据。
 * 因此本 Entry 的机制目标是：角色策略在真实 DSH 宿主里决定一次工具调用的允许/拒绝，
 * 而不是只对外提供一个「策略服务对象」。
 *
 * 本检查只使用真实宿主扩展点：
 *   - ctx.reflect.get('medPermissionsRoleToolAllowlist') 读取插件声明的真实服务；
 *   - ctx.agents.create（原生 AgentHandle 契约由探针另行校验）取得真实 Agent/会话；
 *   - ctx.tools.definitions(agent) 读取真实可见工具及其 JSON Schema；
 *   - ctx.tools.execute(...) 用真实工具管线派发一次真实调用（与模型调用同一条路径）；
 *   - 集成阶段用 runTask 驱动真实 Agent 回合，断言拒绝结果、模型可见理由、审计记录
 *     以及 ctx.sessionQuery.readSession 的持久化回放。
 *
 * 判定口径（与论文一致，且不依赖任何旧版本号/旧纯函数）：
 *   1. 未绑定角色的真实会话必须 fail-closed：被策略拒绝的工具调用必须由宿主管线拒绝，
 *      且不产生副作用；拒绝理由必须来自策略决定，不允许出现「宿主执行了被拒绝的工具」。
 *   2. 真实 Profile 中必须存在至少两个角色策略，且它们在真实工具面上的允许集合不同
 *      （论文：分工决定工具子集）； orchestrator 角色不得允许数据读取工具。
 *   3. filterTools 必须等于按 evaluate 独立重算出的允许集合；audit()/listRoles() 只读。
 *   4. 集成回合中，被拒绝的真实调用必须以失败结果呈现给模型，并进入插件审计；
 *      没有工具调用的普通回合不得被过度拦截。
 *
 * 说明：本文件不导入被测插件的任何纯函数，也不搭建假 ctx；允许路径在宿主执行侧只能以
 * 「未绑定角色 ⇒ 拒绝」的 fail-closed 形式驱动，角色绑定面由 review.json 的 limitations
 * 记录为当前 Profile 缺少的原生会话角色载体。
 */

import {existsSync, readFileSync, rmSync} from 'node:fs'
import {isAbsolute, join, resolve} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'

export const SERVICE_KEY = 'medPermissionsRoleToolAllowlist'
export const ROLE_POLICY_METHODS = Object.freeze(['evaluate', 'filterTools', 'describe', 'listRoles', 'audit'])
export const MIN_ROLES = 2
export const RESPONSE_LIMIT = 256
export const TURN_SETTLE_MS = 20000
export const JSON_ARGS_LIMIT = 8192
export const DISPATCH_ARGUMENTS = Object.freeze({
  bash: Object.freeze(['description', 'command']),
  write: Object.freeze(['file_path', 'content']),
})
export const TOOL_EVENT_TYPES = Object.freeze(['tool/call', 'tool/result', 'turn/start', 'turn/end'])
export const DENIAL_VOCABULARY = /den|polic|allow|role|permission|forbid/i
const FORBIDDEN_TOKENS = Object.freeze([
  'ctx.emit(',
  'reflect.store',
  '.events()',
  'DSH_MED_PROBE',
  "from './index.mjs'",
  "from './tests.mjs'",
  'require(',
])

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
    .map(block => block.text)
    .join('\n')
}

/** 只聚合模型请求里的文本块，用于证明拒绝理由真的进入了第二回合的模型上下文。 */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map(message => textOf(message && message.content)).filter(text => text.length > 0).join('\n')
}

function resultText(result) {
  return textOf(result && result.content).trim()
}

/** 真实工具管线的结果只能是「被拒绝」或「已执行」二者之一；空理由的失败不算策略拒绝。 */
export function classifyToolResult(result) {
  if (!result || typeof result !== 'object') return 'invalid'
  const text = resultText(result)
  if (result.isError === true) return text ? 'denied' : 'invalid'
  return 'executed'
}

export function dispatchArguments(name, marker) {
  if (name === 'bash') return {description: 'independent permission probe (must be denied by policy)', command: 'printf denied > ' + marker}
  if (name === 'write') return {file_path: marker, content: 'denied'}
  throw new Error('no dispatch fixture for tool ' + name)
}

export function dispatchScenario(name, marker) {
  return [{tool: name, arguments: dispatchArguments(name, marker)}, 'Report the exact tool outcome in one short line.']
}

function markerPath() {
  return join(process.cwd(), 'policy-denied-' + globalThis.crypto.randomUUID() + '.txt')
}

/** 从真实可见工具中挑选可用真实管线驱动的工具，并按该工具真实 Schema 校验调用参数。 */
function pickDispatchTool(definitions, assert) {
  assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real host must publish tool definitions')
  const byName = new Map(definitions.map(definition => [definition && definition.name, definition]))
  for (const name of Object.keys(DISPATCH_ARGUMENTS)) {
    const definition = byName.get(name)
    if (definition) return {name, definition, keys: DISPATCH_ARGUMENTS[name]}
  }
  assert.fail('the real host tool surface has neither bash nor write; a real permission decision cannot be driven')
}

function assertToolSchema(tool, assert) {
  const schema = tool.definition && tool.definition.parameters
  assert.ok(schema && typeof schema === 'object', 'native tool ' + tool.name + ' must publish a JSON Schema')
  assert.ok(schema.properties && typeof schema.properties === 'object', 'native tool ' + tool.name + ' must publish parameters.properties')
  assert.ok(Array.isArray(schema.required), 'native tool ' + tool.name + ' must publish a top-level required array')
  for (const key of tool.keys) {
    assert.ok(schema.properties[key], 'native tool ' + tool.name + ' must declare the ' + key + ' argument')
    assert.ok(schema.required.includes(key), 'native tool ' + tool.name + ' must require the ' + key + ' argument')
  }
}

function liveService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'a real DSH context is required')
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'the real DSH reflection layer is required')
  const service = ctx.reflect.get(SERVICE_KEY)
  assert.ok(service && typeof service === 'object', 'the installed Entry must provide the real host service "' + SERVICE_KEY + '"; got ' + typeof service)
  for (const name of ROLE_POLICY_METHODS) assert.equal(typeof service[name], 'function', 'the provided permission service must expose ' + name + '()')
  return service
}

async function dispatchTool(ctx, agent, tool, marker) {
  const batch = await ctx.tools.execute({
    calls: [{type: 'tool-call', id: globalThis.crypto.randomUUID(), name: tool.name, arguments: JSON.stringify(dispatchArguments(tool.name, marker))}],
    signal: new AbortController().signal,
    agent,
  })
  if (!batch || !Array.isArray(batch.results) || batch.results.length !== 1) throw new Error('real tool dispatch for ' + tool.name + ' did not return exactly one result')
  return batch.results[0].result
}

/** 策略决定理由集合：未知角色、无角色与每个已声明角色对该工具的决定。 */
function candidateReasons(service, toolName) {
  const reasons = new Set()
  const collect = roleName => {
    try {
      const decision = service.evaluate(roleName, toolName)
      if (decision && typeof decision.reason === 'string' && decision.reason.trim()) reasons.add(decision.reason.trim())
    } catch (error) { /* 记录为缺省，不吞掉断言 */ }
  }
  collect('')
  let roles = []
  try { roles = service.listRoles() } catch (error) { roles = [] }
  for (const role of Array.isArray(roles) ? roles.slice(0, 16) : []) collect(role)
  return [...reasons]
}

function auditEntries(service) {
  try {
    const value = service.audit()
    return Array.isArray(value) ? value : []
  } catch (error) { return [] }
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(typeof entryId === 'string' && entryId, 'the independent check requires the real Entry id')
  assert.ok(role === undefined || typeof role === 'string', 'the harness role helper must stay a string')
  const service = liveService(ctx, assert)
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', 'the real DSH agent registry is required')
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function' && typeof ctx.tools.execute === 'function', 'the real DSH tool pipeline is required')

  const gaps = []
  const expect = (ok, message) => { if (!ok) gaps.push(message) }
  const handle = await ctx.agents.create({sessionId: globalThis.crypto.randomUUID(), meta: {cwd: process.cwd()}})
  try {
    assert.ok(handle && handle.agent && typeof handle.agent.id === 'string' && handle.agent.id, 'ctx.agents.create must return a real AgentHandle')
    const definitions = ctx.tools.definitions(handle.agent)
    const tool = pickDispatchTool(definitions, assert)
    assertToolSchema(tool, assert)
    const names = definitions.map(definition => definition.name)
    expect(new Set(names).size === names.length, 'the real host tool surface must not expose duplicate names')

    // 1) 真实工具管线必须执行策略拒绝，而不是执行被拒绝的调用。
    const marker = markerPath()
    let denial = ''
    try {
      const outcome = await dispatchTool(ctx, handle.agent, tool, marker)
      const kind = classifyToolResult(outcome)
      denial = resultText(outcome)
      expect(kind !== 'executed', 'the real tool pipeline executed ' + tool.name + ' for a session the policy denies: the host never consults the permission service (outcome=executed)')
      expect(kind !== 'invalid', 'a failed tool call must still carry a model-facing reason; the permission denial was empty')
      expect(!existsSync(marker), 'a denied tool call must have no side effect, but the probe file was created')
      if (kind === 'denied') {
        const reasons = candidateReasons(service, tool.name)
        expect(reasons.length > 0, 'the policy service must return a non-empty reason for ' + tool.name)
        expect(reasons.some(reason => denial.includes(reason)), 'the model-facing denial must carry the policy decision reason (' + reasons.join(', ') + '); got: ' + denial.slice(0, 200))
        expect(DENIAL_VOCABULARY.test(denial), 'the model-facing denial must state a permission reason; got: ' + denial.slice(0, 200))
      }
    } finally {
      if (existsSync(marker)) rmSync(marker, {force: true})
    }

    // 2) 真实 Profile 中的角色策略面。
    const roles = service.listRoles()
    expect(Array.isArray(roles), 'listRoles() must return the declared role table')
    const roleList = Array.isArray(roles) ? roles : []
    expect(roleList.length >= MIN_ROLES, 'the installed Entry must declare at least ' + MIN_ROLES + ' role policies in the real Profile; listRoles() returned ' + JSON.stringify(roleList) + ' (the frozen install manifest and Cordis patch carry no rolePolicies config)')
    expect(new Set(roleList).size === roleList.length, 'declared roles must be unique')

    const policy = new Map()
    for (const name of roleList) {
      let described
      try { described = service.describe(name) } catch (error) { gaps.push('describe(' + name + ') threw: ' + error); continue }
      expect(described && described.known === true, 'describe(' + name + ') must report a known role policy')
      expect(typeof described?.summary === 'string' && described.summary.trim().length > 0, 'describe(' + name + ') must render a non-empty prompt-ready summary')
      const allowed = names.filter(toolName => {
        try { return service.evaluate(name, toolName).allowed === true } catch (error) { return false }
      })
      let filtered = []
      try { filtered = service.filterTools(name, definitions) } catch (error) { gaps.push('filterTools(' + name + ') threw: ' + error) }
      expect(Array.isArray(filtered), 'filterTools(' + name + ') must return an array of visible tools')
      const filteredNames = Array.isArray(filtered) ? filtered.map(definition => definition && definition.name) : []
      expect(JSON.stringify(filteredNames) === JSON.stringify(allowed), 'filterTools(' + name + ') must equal the independently recomputed allow set over the real tool surface: expected ' + JSON.stringify(allowed) + ' got ' + JSON.stringify(filteredNames))
      let stringFiltered = []
      try { stringFiltered = service.filterTools(name, names) } catch (error) { gaps.push('filterTools(' + name + ', names) threw: ' + error) }
      expect(Array.isArray(stringFiltered) && stringFiltered.length === allowed.length, 'filterTools(' + name + ') must accept plain tool names and keep the same allow count')
      policy.set(name, {allowed, described})
    }

    const allowedCounts = [...policy.values()].map(entry => entry.allowed.length)
    expect(allowedCounts.some(count => count > 0), 'at least one declared role must allow some real host tool; otherwise the allow path is unreachable')
    expect(new Set([...policy.values()].map(entry => entry.allowed.join('|'))).size >= 2, 'role policies must differ over the real tool surface (paper: division-specific tool subsets)')
    for (const [name, entry] of policy) {
      if (entry.described && entry.described.orchestrator === true) {
        expect(!names.includes('read') || entry.allowed.includes('read') === false, 'orchestrator role ' + name + ' must not be allowed the real data-reading tool')
        const decision = service.evaluate(name, 'read')
        expect(decision && decision.allowed === false, 'orchestrator role ' + name + ' must be denied the real data-reading tool')
      }
    }

    const unbound = '__unbound-' + globalThis.crypto.randomUUID()
    const unboundDecision = service.evaluate(unbound, tool.name)
    expect(unboundDecision && unboundDecision.allowed === false, 'an unknown role must be denied')
    expect(typeof unboundDecision?.reason === 'string' && unboundDecision.reason.trim().length > 0, 'an unknown-role denial must carry a reason')
    expect(service.describe(unbound)?.known === false, 'describe() must report an unknown role as unknown')
    expect(service.evaluate('', tool.name)?.allowed === false, 'a call without a role must fail closed')
    expect(service.evaluate(roleList[0] ?? 'unused', '')?.allowed === false, 'a call without a tool name must be denied')

    // 3) 审计与角色表只读，不能通过返回值改写真实状态。
    const audit = service.audit()
    expect(Array.isArray(audit), 'audit() must return an array of recorded violations')
    const auditSize = Array.isArray(audit) ? audit.length : -1
    if (Array.isArray(audit)) {
      audit.push({tool: '__mutation__', reason: '__mutation__'})
      expect(service.audit().length === auditSize, 'audit() must return a detached copy')
    }
    const roleSnapshot = service.listRoles()
    if (Array.isArray(roleSnapshot)) {
      roleSnapshot.push('__mutation__')
      expect(JSON.stringify(service.listRoles()) === JSON.stringify(roleList), 'listRoles() must be stable and detachable')
    }
    for (const entry of auditEntries(service)) {
      expect(entry && typeof entry.tool === 'string' && entry.tool.trim().length > 0, 'each audit record must name the tool')
      expect(typeof entry.reason === 'string' && entry.reason.trim().length > 0, 'each audit record must carry the policy reason')
    }
  } finally {
    await handle.dispose()
  }
  assert.deepEqual(gaps, [], 'Entry does not satisfy the paper permission contract (' + gaps.length + ' gap(s)):\n- ' + gaps.join('\n- '))
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(typeof entryId === 'string' && entryId, 'the independent check requires the real Entry id')
  assert.ok(role === undefined || typeof role === 'string', 'the harness role helper must stay a string')
  assert.equal(typeof runTask, 'function', 'the integration phase must provide the real runTask driver')
  const service = liveService(ctx, assert)
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', 'the real DSH tool surface is required')
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function', 'the real session query service is required for replay')

  const definitions = ctx.tools.definitions()
  const tool = pickDispatchTool(definitions, assert)
  assertToolSchema(tool, assert)
  const marker = markerPath()
  const responses = dispatchScenario(tool.name, marker)
  const reasons = candidateReasons(service, tool.name)
  const auditBefore = auditEntries(service).length
  let sessionId = ''
  let denial = ''
  let audited = 0

  const result = await runTask({
    prompt: 'You orchestrate a research division and have no data-access permission. Make exactly one tool call, then report its exact outcome.',
    responses,
    after(agent, {requests, events}) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id, 'the integration turn must run a real Agent')
      sessionId = agent.id
      assert.equal(existsSync(marker), false, 'the disallowed tool executed during a real Agent turn: the host never consults the permission policy (side-effect file present)')

      const calls = events.filter(event => event.type === 'tool/call')
      assert.equal(calls.length, 1, 'the deterministic turn must issue exactly one real tool call; got ' + calls.length)
      assert.equal(calls[0].data.name, tool.name, 'the real model-requested tool call must target the dispatched tool')
      assert.equal(typeof calls[0].data.arguments, 'string', 'tool/call keeps the raw argument JSON string')
      assert.deepEqual(JSON.parse(calls[0].data.arguments), responses[0].arguments, 'the real tool call arguments must equal the deterministic fixture')

      const results = events.filter(event => event.type === 'tool/result')
      assert.equal(results.length, 1, 'one tool/call must settle exactly one tool/result')
      const message = results[0].data && results[0].data.message
      assert.ok(message && typeof message === 'object', 'tool/result must carry the model-facing tool message')
      denial = textOf(message.content).trim()
      assert.equal(message.isError, true, 'a disallowed call must settle as a failed tool result; got ' + JSON.stringify(results[0].data).slice(0, 600))
      assert.ok(denial.length > 0, 'the failed tool result must carry a model-facing denial reason')
      assert.match(denial, DENIAL_VOCABULARY, 'the model-facing denial must state a permission reason; got: ' + denial.slice(0, 300))
      if (reasons.length > 0) assert.ok(reasons.some(reason => denial.includes(reason)), 'the denial must carry the policy decision reason (' + reasons.join(', ') + '); got: ' + denial.slice(0, 300))

      assert.equal(requests.length, 2, 'the deterministic sequence must produce exactly two model requests (call, then report)')
      const seen = requestText(requests[1])
      assert.ok(seen.includes(denial.slice(0, Math.min(120, denial.length))), 'the denial must reach the model context of the second request')

      const entries = auditEntries(service)
      const mine = entries.filter(entry => entry && entry.sessionId === agent.id && entry.tool === tool.name)
      assert.ok(mine.length > 0, 'the Entry must record the denied call in its audit under the real session id')
      assert.ok(mine.every(entry => typeof entry.reason === 'string' && entry.reason.trim().length > 0), 'each audit record must carry the policy reason')
      if (reasons.length > 0) assert.ok(mine.some(entry => reasons.includes(entry.reason) || DENIAL_VOCABULARY.test(entry.reason)), 'the audit reason must come from the policy decision (' + reasons.join(', ') + '); got: ' + mine.map(entry => entry.reason).join(', '))
      assert.ok(entries.length >= auditBefore + 1, 'the denied call must grow the real audit log')
      audited = mine.length
    },
  })

  assert.equal(result.requests.length, responses.length, 'the deterministic response sequence must be consumed exactly once')
  assert.ok(sessionId, 'the integration turn must expose the real session id')

  // 持久化回放：拒绝结果必须能从真实会话日志读回，而不是只存在于内存审计。
  const snapshot = await ctx.sessionQuery.readSession(sessionId)
  assert.ok(snapshot && Array.isArray(snapshot.events), 'sessionQuery.readSession must return the durable event log')
  const persisted = snapshot.events.filter(event => event.type === 'tool/result')
  assert.equal(persisted.length, 1, 'the durable log must retain the denied tool result')
  assert.equal(persisted[0].data.message.isError, true, 'the durable tool result must record the failure')
  assert.equal(textOf(persisted[0].data.message.content).trim(), denial, 'the durable denial must match the live denial')
  const replayed = JSON.parse(JSON.stringify(snapshot.events))
  assert.deepEqual(replayed, snapshot.events, 'the replayed session events must round-trip losslessly through JSON')

  // 反例：没有工具调用的普通回合不得被拦截，也不得新增拒绝审计。
  const clean = await runTask({prompt: 'Reply with the single word done.', responses: ['done']})
  assert.equal(clean.requests.length, 1, 'a plain turn must make exactly one model request')
  assert.ok(clean.events.some(event => event.type === 'turn/end' && event.data && event.data.reason && event.data.reason.kind === 'completed'), 'a plain turn must complete normally')
  assert.equal(auditEntries(service).filter(entry => entry && entry.tool === tool.name).length, audited, 'a turn without tool calls must not add audit entries')
}

/** 夹具自检：只用本检查自己的常量与公式，不加载被测插件、不构造 ctx。 */
export function checkFixtures() {
  const failures = []
  let checks = 0
  const record = (name, ok, detail) => { checks++; if (!ok) failures.push(name + (detail ? ': ' + detail : '')) }
  const uuid = () => globalThis.crypto.randomUUID()

  for (const name of Object.keys(DISPATCH_ARGUMENTS)) {
    const marker = join(process.cwd(), 'fixture-' + name + '.txt')
    const responses = dispatchScenario(name, marker)
    record(name + '.response-count', responses.length === 2, 'expected exactly 2 deterministic responses, got ' + responses.length)
    record(name + '.response-limit', responses.length >= 1 && responses.length <= RESPONSE_LIMIT)
    record(name + '.response-shape', typeof responses[1] === 'string' && responses[1].trim().length > 0 && responses[0] && typeof responses[0].tool === 'string' && responses[0].tool === name && responses[0].arguments && typeof responses[0].arguments === 'object' && Array.isArray(responses[0].arguments) === false)
    record(name + '.argument-keys', JSON.stringify(Object.keys(responses[0].arguments)) === JSON.stringify(DISPATCH_ARGUMENTS[name]), 'fixture arguments must match the declared native keys')
    record(name + '.argument-size', JSON.stringify(responses[0].arguments).length <= JSON_ARGS_LIMIT)
  }

  record('roles.threshold', Number.isInteger(MIN_ROLES) && MIN_ROLES >= 2 && MIN_ROLES <= 32, 'MIN_ROLES must stay a small integer >= 2')
  record('turn.settle-budget', Number.isInteger(TURN_SETTLE_MS) && TURN_SETTLE_MS > 0 && TURN_SETTLE_MS <= 20000, 'the settle budget must stay inside the driver ceiling')
  record('response.limit', RESPONSE_LIMIT === 256, 'the response ceiling must match the driver contract')
  record('event-types', new Set(TOOL_EVENT_TYPES).size === TOOL_EVENT_TYPES.length && TOOL_EVENT_TYPES.length === 4, 'expected exactly four distinct real session event types')
  record('event-types-required', TOOL_EVENT_TYPES.includes('tool/call') && TOOL_EVENT_TYPES.includes('tool/result') && TOOL_EVENT_TYPES.includes('turn/start') && TOOL_EVENT_TYPES.includes('turn/end'))

  const markerA = markerPath(), markerB = markerPath()
  record('marker.absolute', isAbsolute(markerA) && isAbsolute(markerB), markerA)
  record('marker.basename', /^policy-denied-[0-9a-f-]{36}\.txt$/.test(markerA.split('/').at(-1)), markerA)
  record('marker.unique', markerA !== markerB)

  const original = {isError: true, content: [{type: 'text', text: 'role denied by policy'}]}
  const executed = {isError: false, value: 'ok', content: [{type: 'text', text: 'ok'}]}
  const empty = {isError: true, content: []}
  record('classification.exclusive', classifyToolResult(original) === 'denied' && classifyToolResult(executed) === 'executed' && classifyToolResult(empty) === 'invalid')
  record('classification.pairwise', new Set([classifyToolResult(original), classifyToolResult(executed), classifyToolResult(empty)]).size === 3)
  record('vocabulary.matches', DENIAL_VOCABULARY.test('denied: role policy forbids this tool') && DENIAL_VOCABULARY.test('PermissionError: tool not allowed'))
  record('vocabulary.rejects', DENIAL_VOCABULARY.test('command completed successfully') === false)
  record('vocabulary.regexp', DENIAL_VOCABULARY instanceof RegExp)

  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8')
  // 自扫描时必须剔除禁用清单自身的字面量定义，否则清单会命中自己。
  const scanTarget = source.replace(/const FORBIDDEN_TOKENS = Object\.freeze\(\[[\s\S]*?\]\)\n/, '')
  record('source.token-list', FORBIDDEN_TOKENS.length >= 7 && scanTarget.length < source.length, 'the forbidden list must be removable for self-scanning')
  for (const token of FORBIDDEN_TOKENS) record('source.forbidden:' + token, scanTarget.includes(token) === false, 'independent check must not fake host behavior')
  record('exports.runtimeCheck', /export async function runtimeCheck\(/.test(source))
  record('exports.integrationCheck', /export async function integrationCheck\(/.test(source))
  record('exports.fixtureMode', /checkFixtures\(\)/.test(source))

  return {ok: failures.length === 0, checks, failures}
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (entry && import.meta.url === entry) {
  const report = checkFixtures()
  console.log('FIXTURE_PRECHECK:' + JSON.stringify(report))
  process.exitCode = report.ok ? 0 : 1
}