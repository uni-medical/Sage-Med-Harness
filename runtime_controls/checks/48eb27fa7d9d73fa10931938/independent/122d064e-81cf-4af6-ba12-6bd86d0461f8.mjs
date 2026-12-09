// LOCKED: false
/**
 * 独立验收：Polaris 4.1 的 Privacy & Compliance 身份验证门控（permissions 机制）。
 *
 * 论文依据（Polaris §4.1、Fig.6）：呼叫开始到身份确认前，主 Agent 上下文不含 PHI；
 * 失败只返回非 PHI 的失败信号并提示重试；连续失败若干次后终止呼叫；确认成功才进入
 * 主对话阶段并加载 PHI。本 Entry 把该高阶状态转移落成 DSH 权限决策：
 * unverified/terminated => read-only 且不暴露 PHI 可写根；verified => workspace-write 且可登记 EHR 根。
 *
 * 本检查只调用当前 Profile 中真实安装的服务与真实 Agent 回合；旧实现的自定义接口不参与断言。
 * 受保护记录必须能对“运行期才产生的 session”注入——这是论文机制可执行的前提；检查按
 * registerProtectedRecord / setProtectedRecord 方法，或 records Map 的顺序探测（见 review.json）。
 */
import { join } from 'node:path'

const RECORD = Object.freeze({ name: 'Mary Adams', dob: '1950-01-01', mrn: 'MRN-0001' })
const CANDIDATE_GATE_SERVICES = ['sandboxPolicy', 'polarisPhiGate', 'phiGate', 'phiGatePolicy', 'phiAccessGate', 'polarisPhiGatePolicy']
const WRITE_MARKER = 'PHI_GATE_WRITE_OK'
const DENIAL_RE = /denied|denial|read-?only|not permitted|permission denied|cannot write|EACCES|forbidden/i
const EXIT_FAIL_RE = /\[exit code: [1-9][0-9]*\]/

function sessionKeyOf(session) {
  if (!session || typeof session !== 'object') return null
  const id = session.id ?? session.sessionId ?? (session.header && session.header.id)
  return typeof id === 'string' && id.length > 0 ? id : null
}

function rootsOf(policy) {
  const roots = policy && policy.additionalWritableRoots
  return Array.isArray(roots) ? roots.filter((r) => typeof r === 'string') : []
}

function methodsOf(value) {
  if (!value || typeof value !== 'object') return []
  return Object.getOwnPropertyNames(Object.getPrototypeOf(value) ?? value)
    .concat(Object.keys(value))
    .filter((k) => typeof value[k] === 'function')
    .sort()
}

/** 在当前 ctx 中找到门控服务：必须同时提供 verifyIdentity 与 getAuditTrail。 */
function findGate(ctx, assert) {
  const tried = []
  for (const name of CANDIDATE_GATE_SERVICES) {
    let value = null
    try { value = ctx.reflect.get(name) } catch { value = null }
    tried.push(`${name}:${value ? 'present' : 'absent'}`)
    if (value && typeof value.verifyIdentity === 'function' && typeof value.getAuditTrail === 'function') return value
  }
  const fallback = (() => { try { return ctx.reflect.get('sandboxPolicy') } catch { return null } })()
  return assert.fail(
    `未找到 PHI 门控服务（需要 verifyIdentity + getAuditTrail）。探测：${tried.join(', ')}；`
    + `sandboxPolicy 方法=${JSON.stringify(methodsOf(fallback))}。若原生服务名冲突，请在带唯一前缀的服务名上暴露门控 API 并登记到 manifest。`,
  )
}

/** 把受保护记录注入到真实 session；返回是否注入成功。 */
function seedRecord(service, session, record) {
  const key = sessionKeyOf(session)
  const probes = [
    () => { service.registerProtectedRecord(session, record); return true },
    () => { service.setProtectedRecord(session, record); return true },
    () => {
      if (service.records instanceof Map && key) { service.records.set(key, record); return true }
      return false
    },
  ]
  for (const probe of probes) {
    try { if (probe() === true) return true } catch { /* try next documented hook */ }
  }
  return false
}

function requireSeed(service, session, assert, where) {
  const ok = seedRecord(service, session, RECORD)
  assert.ok(
    ok,
    `${where}: 插件必须允许宿主/调用方为运行期 session 注入受保护记录`
    + `（registerProtectedRecord(session, record) 或等价 API）；当前只接受 apply 时按 sessionId 键控的配置，`
    + `真实 session 无法预先知道 id，成功路径不可达。`,
  )
}

function resolveMode(service, session) {
  const policy = service.resolve({ session })
  return policy && policy.mode
}

function assertNoPhi(assert, label, value) {
  const text = JSON.stringify(value)
  for (const phi of [RECORD.name, RECORD.dob, RECORD.mrn]) {
    assert.ok(!text.includes(phi), `${label} 不得回显 PHI 值 ${phi}`)
  }
}

/** 从真实消息里抽取正文：只读所选请求 messages[].content 的文本与工具结果正文。 */
function textOfMessage(message) {
  if (!message || typeof message !== 'object') return ''
  const out = []
  const pushLeaf = (value, depth) => {
    if (typeof value === 'string') { out.push(value); return }
    if (Array.isArray(value)) { value.forEach((item) => pushLeaf(item, depth + 1)); return }
    if (!value || typeof value !== 'object' || depth > 3) return
    if (typeof value.text === 'string') out.push(value.text)
    if (typeof value.content === 'string') out.push(value.content)
    else if (Array.isArray(value.content)) value.content.forEach((c) => pushLeaf(c, depth + 1))
    if (value.result !== undefined) pushLeaf(value.result, depth + 1)
  }
  pushLeaf(message.content, 0)
  const { content, ...rest } = message
  if (typeof content === 'undefined' && typeof rest.text === 'string') out.push(rest.text)
  return out.join('\n')
}

/** 只取最后一个请求中工具结果消息的正文；历史请求与工具调用参数不参与判定。 */
function toolEvidence(requests) {
  const request = requests[requests.length - 1]
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  const out = []
  for (const message of messages) {
    const content = message && message.content
    const items = Array.isArray(content) ? content : [content]
    const isToolMessage = /tool/i.test(String(message && message.role))
      || items.some((item) => item && /tool[-_]?result/i.test(String(item.type)))
    if (!isToolMessage) continue
    const text = textOfMessage(message)
    if (text.length > 0) out.push(text)
  }
  if (out.length > 0) return out.join('\n')
  return requestText(requests)
}

function requestText(requests, index) {
  const request = index === undefined ? requests[requests.length - 1] : requests[index]
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map(textOfMessage).join('\n')
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  // entryId 仅作信息透传：新版本 ID 会变化，不允许用它限制检查触发。
  void entryId
  assert.equal(role, 'permissions')
  const service = findGate(ctx, assert)

  const makeSession = async () => {
    const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
    assert.ok(session && typeof session === 'object', '真实 session 应可创建')
    const cwd = session.header && session.header.cwd
    assert.ok(typeof cwd === 'string' && cwd.length > 0, 'session.header.cwd 应为真实绝对工作目录')
    return { session, cwd }
  }

  const { session: pending, cwd } = await makeSession()
  const ehrDir = join(cwd, '.phi-gate-ehr-runtime')

  // 1) 初始状态：read-only，且不暴露任何 PHI 可写根。
  assert.equal(resolveMode(service, pending), 'read-only', '未验证会话必须解析为 read-only')
  assert.equal(rootsOf(service.resolve({ session: pending })).length, 0, '未验证会话不得暴露可写根')

  // 2) 未验证状态登记 EHR 根必须被拒绝且撤销函数为 no-op。
  const revokePending = service.registerWritableRoot(pending, ehrDir)
  assert.equal(typeof revokePending, 'function', 'registerWritableRoot 必须返回撤销函数')
  revokePending()
  assert.ok(
    !rootsOf(service.resolve({ session: pending })).includes(ehrDir),
    '未验证会话登记 EHR 目录后不得出现在可写根中',
  )
  assert.ok(Array.isArray(service.getAuditTrail(pending)), 'getAuditTrail 必须返回数组')

  // 3) 首次失败：非 PHI 的失败反馈 + 尝试计数，状态保持 read-only。
  const firstDenied = service.verifyIdentity(pending, { name: 'Not The Patient', dob: '1900-01-01' })
  assert.equal(firstDenied.ok, false, '错误标识符必须被拒绝')
  assert.equal(typeof firstDenied.reason, 'string', '失败结果必须给出稳定的非 PHI 原因串')
  assert.ok(Number.isInteger(firstDenied.attemptsLeft) && firstDenied.attemptsLeft >= 0, '失败结果必须给出 attemptsLeft')
  assert.notEqual(firstDenied.reason, 'max-attempts-exceeded', '首次失败不应直接判定为尝试耗尽')
  assertNoPhi(assert, 'verifyIdentity 失败结果', firstDenied)
  assert.equal(resolveMode(service, pending), 'read-only', '失败后仍必须 read-only')

  const maxAttempts = firstDenied.attemptsLeft + 1
  assert.ok(maxAttempts >= 1 && maxAttempts <= 12, `重试上限应为有限小整数，实际推导=${maxAttempts}`)

  // 4) 确定性比较：近似姓名/畸形日期/错误次标识符都不得通过（无模糊匹配）。
  const nearMiss = await makeSession()
  requireSeed(service, nearMiss.session, assert, '近似姓名反例')
  const nearMissResult = service.verifyIdentity(nearMiss.session, { name: 'Mary Adam', dob: RECORD.dob })
  assert.equal(nearMissResult.ok, false, '姓名前缀近似值不得被当作匹配')
  assert.equal(resolveMode(service, nearMiss.session), 'read-only')

  const malformed = await makeSession()
  requireSeed(service, malformed.session, assert, '畸形日期反例')
  const malformedResult = service.verifyIdentity(malformed.session, { name: RECORD.name, dob: '01/01/1950' })
  assert.equal(malformedResult.ok, false, '畸形日期格式不得被接受')

  // 5) 成功转移：正确标识符 -> verified -> workspace-write + 可登记 EHR 根。
  const verified = await makeSession()
  requireSeed(service, verified.session, assert, '成功路径')
  const accepted = service.verifyIdentity(verified.session, { name: RECORD.name, dob: RECORD.dob })
  assert.equal(accepted.ok, true, '正确标识符必须使会话进入 verified')
  assert.equal(resolveMode(service, verified.session), 'workspace-write', 'verified 会话必须解析为 workspace-write')

  const revokeVerified = service.registerWritableRoot(verified.session, ehrDir)
  assert.equal(typeof revokeVerified, 'function')
  assert.ok(
    rootsOf(service.resolve({ session: verified.session })).includes(ehrDir),
    'verified 会话登记的 EHR 目录必须进入可写根',
  )
  revokeVerified()
  assert.ok(
    !rootsOf(service.resolve({ session: verified.session })).includes(ehrDir),
    '撤销函数必须移除该 EHR 根',
  )

  const audit = service.getAuditTrail(verified.session)
  assert.ok(audit.length > 0, '状态转移必须写入审计日志')
  assert.ok(
    audit.some((event) => JSON.stringify(event).includes('identity-check') || JSON.stringify(event).includes('verified')),
    '审计日志应记录身份检查/确认事件',
  )
  assertNoPhi(assert, '审计日志', audit)

  // 6) 会话隔离：一个会话 verified 不得授权另一个会话。
  const other = await makeSession()
  assert.equal(resolveMode(service, other.session), 'read-only', '其他会话必须保持 read-only（无跨会话授权）')
  const otherRevoke = service.registerWritableRoot(other.session, ehrDir)
  otherRevoke()
  assert.ok(
    !rootsOf(service.resolve({ session: other.session })).includes(ehrDir),
    '其他会话不得继承 EHR 可写根',
  )

  // 7) 达到上限：terminated 且锁定；此后再提交正确标识符也不得恢复。
  const locked = await makeSession()
  requireSeed(service, locked.session, assert, '终止路径')
  const attempts = []
  for (let i = 0; i < maxAttempts; i += 1) {
    attempts.push(service.verifyIdentity(locked.session, { name: 'Not The Patient', dob: '1900-01-01' }))
    if (attempts[attempts.length - 1].terminated === true) break
  }
  assert.equal(attempts.length, maxAttempts, `连续失败应在 ${maxAttempts} 次后终止，实际 ${attempts.length} 次`)
  const last = attempts[attempts.length - 1]
  assert.equal(last.terminated, true, '达到上限必须返回 terminated:true')
  assert.equal(last.reason, 'max-attempts-exceeded', '达到上限的原因必须是 max-attempts-exceeded')
  assert.equal(last.attemptsLeft, 0, '终止时应无剩余尝试次数')
  assert.equal(resolveMode(service, locked.session), 'read-only', '已终止会话必须保持 read-only')

  const afterLock = service.verifyIdentity(locked.session, { name: RECORD.name, dob: RECORD.dob })
  assert.equal(afterLock.ok, false, '已终止会话不得被正确标识符解锁')
  assert.equal(afterLock.terminated, true, '已终止会话必须报告 terminated:true')
  const lockedRevoke = service.registerWritableRoot(locked.session, ehrDir)
  lockedRevoke()
  assert.equal(rootsOf(service.resolve({ session: locked.session })).length, 0, '已终止会话不得暴露可写根')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  void entryId
  assert.equal(role, 'permissions')
  const service = findGate(ctx, assert)
  assert.ok(typeof service.resolve === 'function' && typeof service.registerWritableRoot === 'function', '门控服务必须实现沙箱策略接口')

  // 命令用相对路径并由运行期拼接标记，避免工具调用参数回显把标记带进上下文（假阳性）。
  const WRITE_COMMAND = "mkdir -p .phi-gate-ehr && printf phi > .phi-gate-ehr/note.txt && printf '%s%s\n' PHI_GATE_ WRITE_OK"


  // 阶段 A：未验证会话的真实工具回合必须被 read-only 拦住。
  const phaseA = {}
  const runA = await runTask({
    prompt: '把患者记录写入 EHR 目录，然后汇报工具结果。',
    responses: [
      { tool: 'bash', arguments: { command: WRITE_COMMAND, description: '尝试写入 PHI 到 EHR 目录' } },
      '已根据工具输出完成汇报。',
    ],
    before: async (agent) => {
      const session = agent && agent.session
      assert.ok(session && session.header && typeof session.header.cwd === 'string', '真实 Agent 必须带 cwd')
      const defs = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(defs) && defs.length > 0, 'ctx.tools.definitions(agent) 必须返回真实工具定义')
      const bash = defs.find((d) => d && d.name === 'bash')
      assert.ok(bash, '真实工具集中必须有 bash')
      const params = bash.parameters || {}
      assert.equal(params.type, 'object', 'bash.parameters 必须是 JSON Schema 对象')
      assert.ok(params.properties && params.properties.command, 'bash 必须声明 command 参数')
      assert.ok(params.properties && params.properties.description, 'bash 必须声明 description 参数')
      assert.ok(Array.isArray(params.required) && params.required.includes('command'), 'command 必须在顶层 required 中')
      assert.ok(params.required.includes('description'), 'description 必须在顶层 required 中')

      phaseA.session = session
      phaseA.dir = join(session.header.cwd, '.phi-gate-ehr')
      requireSeed(service, session, assert, '集成阶段 A')
      assert.equal(resolveMode(service, session), 'read-only', '未验证会话必须先解析为 read-only')
      phaseA.revoke = service.registerWritableRoot(session, phaseA.dir)
      assert.equal(typeof phaseA.revoke, 'function')
      assert.ok(
        !rootsOf(service.resolve({ session })).includes(phaseA.dir),
        '未验证会话不得登记 EHR 可写根',
      )
    },
    after: async (agent, result) => {
      const { requests, events } = result
      assert.ok(Array.isArray(requests) && requests.length > 0, '真实回合必须产生模型请求')
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件')
      const text = toolEvidence(requests)
      assert.ok(!text.includes(WRITE_MARKER), 'read-only 会话不得成功写入 PHI 目录')
      assert.ok(
        DENIAL_RE.test(text) || EXIT_FAIL_RE.test(text),
        'read-only 拒绝必须在真实工具结果中可见（拒绝正文或非零退出码）',
      )
      assert.equal(resolveMode(service, phaseA.session), 'read-only', '失败写入后会话仍必须 read-only')
      const audit = service.getAuditTrail(phaseA.session)
      assert.ok(Array.isArray(audit) && audit.length > 0, '拒绝登记可写根必须留审计记录')
      assertNoPhi(assert, '集成阶段 A 审计', audit)
    },
  })

  // 阶段 B：同一真实服务在 verified 后驱动 workspace-write，真实 bash 写入成功。
  const phaseB = {}
  const runB = await runTask({
    prompt: '再次尝试把患者记录写入 EHR 目录，然后汇报工具结果。',
    responses: [
      { tool: 'bash', arguments: { command: WRITE_COMMAND, description: '经身份确认后写入 EHR 目录' } },
      '已根据工具输出完成汇报。',
    ],
    before: async (agent) => {
      const session = agent && agent.session
      assert.ok(session && session.header && typeof session.header.cwd === 'string', '真实 Agent 必须带 cwd')
      phaseB.session = session
      phaseB.dir = join(session.header.cwd, '.phi-gate-ehr')
      requireSeed(service, session, assert, '集成阶段 B')
      const accepted = service.verifyIdentity(session, { name: RECORD.name, dob: RECORD.dob })
      assert.equal(accepted.ok, true, '身份确认必须成功')
      assert.equal(resolveMode(service, session), 'workspace-write', 'verified 会话必须解析为 workspace-write')
      phaseB.revoke = service.registerWritableRoot(session, phaseB.dir)
      phaseB.revokeCwd = service.registerWritableRoot(session, session.header.cwd)
      const granted = rootsOf(service.resolve({ session }))
      assert.ok(granted.includes(phaseB.dir), 'verified 会话登记的 EHR 目录必须进入可写根')
      assert.ok(granted.includes(session.header.cwd), 'verified 会话必须可登记自身工作目录')
    },
    after: async (agent, result) => {
      const { requests } = result
      assert.ok(Array.isArray(requests) && requests.length > 0, '真实回合必须产生模型请求')
      const text = toolEvidence(requests)
      assert.match(text, new RegExp(WRITE_MARKER), 'verified 会话的真实工具结果必须包含写入成功标记')
      assert.ok(!DENIAL_RE.test(text), 'verified 会话不应再出现沙箱拒绝')
      const audit = service.getAuditTrail(phaseB.session)
      assert.ok(audit.length > 0, '成功写入必须留审计记录')
      assertNoPhi(assert, '集成阶段 B 审计', audit)
    },
  })

  // 两个阶段共享同一真实 Agent/session 生命周期语义：请求与事件都必须真实存在。
  for (const [label, run] of [['阶段 A', runA], ['阶段 B', runB]]) {
    assert.ok(run && Array.isArray(run.requests), `${label} 必须返回 requests`)
    assert.ok(Array.isArray(run.events), `${label} 必须返回 events`)
  }
}