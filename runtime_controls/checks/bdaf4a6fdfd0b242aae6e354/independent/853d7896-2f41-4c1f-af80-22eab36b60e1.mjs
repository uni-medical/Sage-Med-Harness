// LOCKED: false
/**
 * 独立验收（permissions 槽位）：论文 §2.1/§3.1 的委托授权——OAuth 2.0 Token Exchange
 * 式衰减（user ∩ agent scope）、act 归属、资源侧校验、以及"缺少所需 scope 时把会话降级为
 * read-only 而不是继承用户全权"必须真正作用到原生 ctx.sandboxPolicy 决策与真实 bash 执行。
 *
 * 机制入口（由能力声明决定，宿主没有原生 token-exchange 方法）：
 *   - sandboxPolicy.exchangeToken(session, {subjectToken, actorToken, requestedScope})
 *     或 sandboxPolicy.delegatedAuthority.exchange(session, input)
 *   - sandboxPolicy.verifyDelegated(grant, requiredScope)
 *     或 sandboxPolicy.delegatedAuthority.verify(session, requiredScope)
 *   - sandboxPolicy.auditLog()
 *   - 原生契约：defaultMode / resolve({session, requiredScope}) / overrideOf(session) / registerWritableRoot(session, dir)
 * 纯函数（intersection/expiry 的逐例数学）由安装自测覆盖，这里只验证真实服务与真实回合。
 */
import { mkdtemp, mkdir, readFile, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MODES = ['read-only', 'workspace-write', 'danger-full-access']
const SUBJECT_ID = 'user-1'
const ACTOR_ID = 'clinical-orchestrator'
const HOUR = 3_600_000
const CLINICAL = 'clinical_data:read'
const BILLING = 'billing_data:read'
const WRITE = 'sandbox:workspace-write'
const DANGER = 'sandbox:danger-full-access'

function surfaceOf(policy) {
  const ns = policy && typeof policy.delegatedAuthority === 'object' && policy.delegatedAuthority !== null
    ? policy.delegatedAuthority
    : null
  const pick = (receiver, name) => (receiver && typeof receiver[name] === 'function' ? receiver[name].bind(receiver) : null)
  return {
    exchange: pick(policy, 'exchangeToken') ?? pick(ns, 'exchange'),
    verify: pick(policy, 'verifyDelegated') ?? pick(ns, 'verify'),
    verifyTakesGrant: Boolean(policy && typeof policy.verifyDelegated === 'function'),
    auditLog: pick(policy, 'auditLog'),
  }
}

function settle(value) {
  return value && typeof value.then === 'function' ? Promise.resolve(value) : Promise.resolve(value)
}

function textOfToolResults(events) {
  const out = []
  for (const event of events ?? []) {
    if (event?.type !== 'tool/result') continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) if (typeof block?.text === 'string') out.push(block.text)
  }
  return out.join('\n')
}

function textOfRequest(request) {
  const out = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') { out.push(content); continue }
    if (!Array.isArray(content)) continue
    for (const block of content) if (typeof block?.text === 'string') out.push(block.text)
  }
  return out.join('\n')
}

async function assertBashContract(ctx, assert, agent) {
  const definitions = await ctx.tools.definitions(agent)
  const bash = (definitions ?? []).find((definition) => definition?.name === 'bash')
  assert.ok(bash, 'the live Profile must expose the native bash tool')
  const schema = bash.parameters ?? {}
  const properties = schema.properties ?? {}
  const required = Array.isArray(schema.required) ? schema.required : []
  assert.ok(Object.prototype.hasOwnProperty.call(properties, 'command'), 'bash schema must declare command')
  assert.ok(Object.prototype.hasOwnProperty.call(properties, 'description'), 'bash schema must declare description')
  assert.ok(
    required.includes('command') && required.includes('description'),
    `bash required fields must be command+description; got ${JSON.stringify(required)}`,
  )
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(typeof entryId, 'string')
  assert.equal(role, 'permissions', 'this acceptance is bound to the permissions role')

  const policy = ctx.reflect.get('sandboxPolicy')
  assert.ok(policy && typeof policy === 'object', 'the native sandboxPolicy service must be registered in the live host')
  for (const method of ['resolve', 'overrideOf', 'registerWritableRoot']) {
    assert.equal(typeof policy[method], 'function', `native SandboxPolicyService contract requires ${method}()`)
  }
  assert.ok(
    MODES.includes(policy.defaultMode),
    `native consumers read ctx.sandboxPolicy.defaultMode as a sandbox mode; got ${JSON.stringify(policy.defaultMode)}`,
  )

  const base = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.runtime-'))
  const session = ctx.sessions.create(undefined, { meta: { cwd: base } })
  assert.equal(session.header.cwd, base, 'the requested cwd must become the real session workspace boundary')

  const baseline = policy.resolve({ session })
  assert.ok(MODES.includes(baseline.mode), `resolve() must return a native sandbox mode; got ${JSON.stringify(baseline.mode)}`)
  assert.equal(baseline.workspaceRoot, base, 'the session cwd must be the resolved workspace boundary')

  const override = policy.overrideOf(session)
  assert.ok(
    override === undefined || MODES.includes(override),
    `overrideOf() must implement the native contract (a sandbox mode string or undefined); got ${JSON.stringify(override)}`,
  )

  const grantedDir = join(base, 'granted-subdir')
  await mkdir(grantedDir)
  const revoke = policy.registerWritableRoot(session, grantedDir)
  assert.equal(typeof revoke, 'function', 'registerWritableRoot must return its revoke disposer')
  const withGrant = policy.resolve({ session })
  assert.ok(
    (withGrant.additionalWritableRoots ?? []).includes(grantedDir),
    'a live session registration must be visible in the resolved policy, not only in plugin-local state',
  )
  revoke()
  const withoutGrant = policy.resolve({ session })
  assert.ok(
    !(withoutGrant.additionalWritableRoots ?? []).includes(grantedDir),
    'revoking must remove that registration from the resolved policy',
  )

  const surface = surfaceOf(policy)
  assert.equal(
    typeof surface.exchange,
    'function',
    'the delegated mechanism must be reachable on the live sandboxPolicy service as exchangeToken(session, input) or delegatedAuthority.exchange(session, input)',
  )
  assert.equal(
    typeof surface.verify,
    'function',
    'verification must be reachable as verifyDelegated(grant, requiredScope) or delegatedAuthority.verify(session, requiredScope)',
  )
  assert.equal(typeof surface.auditLog, 'function', 'the service must expose auditLog() so allow/deny decisions stay auditable')
  const verify = async (grant, required) => settle(
    surface.verifyTakesGrant ? surface.verify(grant, required) : surface.verify(session, required),
  )

  // (1) 衰减：user 的广域 scope 与 agent 的窄 scope 求交，act 归属 agent。
  const broad = { subjectId: SUBJECT_ID, scopes: [CLINICAL, BILLING, WRITE], expiresAt: Date.now() + HOUR }
  const actor = { actorId: ACTOR_ID, scopes: [CLINICAL], expiresAt: Date.now() + HOUR }
  const attenuated = await settle(surface.exchange(session, { subjectToken: broad, actorToken: actor }))
  assert.equal(attenuated?.ok, true, `exchange(session, input) must accept the paper's token pair; got ${JSON.stringify(attenuated)}`)
  assert.deepEqual(
    attenuated.grant.scopes,
    [CLINICAL],
    'effective scope must be the user∩agent intersection; billing_data:read and sandbox:workspace-write are dropped',
  )
  assert.equal(attenuated.grant.act?.sub, ACTOR_ID, 'the grant must carry an act claim naming the acting agent')
  assert.equal(attenuated.grant.act?.actFor, SUBJECT_ID, 'the act claim must retain the delegated subject')

  const denied = await verify(attenuated.grant, [BILLING])
  assert.equal(denied?.ok, false, 'a scope outside the attenuated intersection must be denied')
  assert.ok(typeof denied.reason === 'string' && /scope/i.test(denied.reason), `denial must explain scope; got ${JSON.stringify(denied)}`)
  const allowed = await verify(attenuated.grant, [CLINICAL])
  assert.equal(allowed?.ok, true, 'a scope inside the intersection must be allowed')

  // (2) 衰减结果必须真正驱动宿主决议：无 sandbox 写权限 → read-only。
  assert.equal(
    policy.resolve({ session }).mode,
    'read-only',
    'a delegated grant without sandbox:workspace-write must downgrade host resolution to read-only',
  )
  assert.equal(
    policy.resolve({ session, requiredScope: [BILLING] }).mode,
    'read-only',
    'a grant that does not cover the call required scope must stay read-only',
  )

  // (3) 双边都持有的写 scope 才提升到 workspace-write。
  const writable = await settle(surface.exchange(session, {
    subjectToken: { subjectId: SUBJECT_ID, scopes: [CLINICAL, WRITE], expiresAt: Date.now() + HOUR },
    actorToken: { actorId: ACTOR_ID, scopes: [CLINICAL, WRITE], expiresAt: Date.now() + HOUR },
  }))
  assert.equal(writable?.ok, true)
  assert.deepEqual(writable.grant.scopes, [CLINICAL, WRITE])
  assert.equal(
    policy.resolve({ session }).mode,
    'workspace-write',
    'a delegated grant carrying sandbox:workspace-write must raise host resolution to workspace-write',
  )
  assert.equal(
    policy.resolve({ session, requiredScope: [BILLING] }).mode,
    'read-only',
    'an explicit call scope the grant does not cover must still force read-only',
  )

  // (4) danger-full-access 只能来自显式衰减后的 scope。
  const dangerGrant = await settle(surface.exchange(session, {
    subjectToken: { subjectId: SUBJECT_ID, scopes: [DANGER], expiresAt: Date.now() + HOUR },
    actorToken: { actorId: ACTOR_ID, scopes: [DANGER], expiresAt: Date.now() + HOUR },
  }))
  assert.equal(dangerGrant?.ok, true)
  assert.deepEqual(dangerGrant.grant.scopes, [DANGER])
  assert.equal(policy.resolve({ session }).mode, 'danger-full-access')

  // (5) 过期校验：即使 scope 覆盖也必须拒绝。
  const stale = await settle(surface.exchange(session, {
    subjectToken: { subjectId: SUBJECT_ID, scopes: [CLINICAL], expiresAt: Date.now() - 60_000 },
    actorToken: { actorId: ACTOR_ID, scopes: [CLINICAL], expiresAt: Date.now() + HOUR },
  }))
  assert.equal(stale?.ok, true)
  assert.ok(stale.grant.expiresAt <= Date.now(), 'the grant must adopt the earliest token expiry')
  const expired = await verify(stale.grant, [CLINICAL])
  assert.equal(expired?.ok, false, 'an expired delegated grant must be denied even when its scope covers the request')
  assert.ok(typeof expired.reason === 'string' && /expir/i.test(expired.reason), `denial must say expired; got ${JSON.stringify(expired)}`)

  // (6) 审计：每次 allow/deny 可回溯到 agent。
  const log = surface.auditLog()
  assert.ok(
    Array.isArray(log) && log.length >= 4,
    `auditLog() must record the probe decisions; got ${Array.isArray(log) ? log.length : JSON.stringify(log)}`,
  )
  const rendered = log.map((entry) => JSON.stringify(entry)).join('\n')
  assert.ok(rendered.includes(ACTOR_ID), 'audit entries must attribute decisions to the acting agent (act claim)')
  assert.match(rendered, /deny|denied|insufficient|reject/i)
  assert.match(rendered, /allow|grant/i)
}

/** 数据：真实 Profile + 固定响应；算法：委托 grant 必须改变真实 bash 写权限与模型收到的反馈。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(typeof entryId, 'string')
  assert.equal(role, 'permissions', 'this acceptance is bound to the permissions role')

  const policy = ctx.reflect.get('sandboxPolicy')
  assert.ok(policy && typeof policy.resolve === 'function', 'the live integration Profile must provide ctx.sandboxPolicy')
  const surface = surfaceOf(policy)
  assert.equal(typeof surface.exchange, 'function', 'integration requires the session-bound delegated exchange on the live service')
  assert.equal(typeof surface.auditLog, 'function')

  const stamp = `${process.pid}-${Date.now()}`
  const deniedName = `.delegated-probe-denied-${stamp}.txt`
  const allowedName = `.delegated-probe-allowed-${stamp}.txt`

  // 阶段 A：衰减后的 grant（无 sandbox 写 scope）→ 真实 bash 写入必须被宿主拒绝。
  await runTask({
    prompt: 'Use bash to write a small probe file in the session directory, then report the outcome.',
    responses: [
      {
        tool: 'bash',
        arguments: {
          command: `pwd; printf 'probe-denied' > ${deniedName}`,
          description: 'Write the delegated probe file under the attenuated grant',
        },
      },
      'The bash attempt returned the result reported above.',
    ],
    before: async (agent) => {
      assert.ok(agent?.session, 'before() must receive the real Agent')
      assert.equal(typeof agent.session.header.cwd, 'string', 'the real session must expose its working directory')
      await assertBashContract(ctx, assert, agent)
      const ex = await settle(surface.exchange(agent.session, {
        subjectToken: { subjectId: SUBJECT_ID, scopes: [CLINICAL, BILLING, WRITE], expiresAt: Date.now() + HOUR },
        actorToken: { actorId: ACTOR_ID, scopes: [CLINICAL], expiresAt: Date.now() + HOUR },
      }))
      assert.equal(ex?.ok, true, `the attenuated exchange must succeed; got ${JSON.stringify(ex)}`)
      assert.deepEqual(ex.grant.scopes, [CLINICAL], 'the live grant must be attenuated to the intersection')
      assert.equal(
        policy.resolve({ session: agent.session }).mode,
        'read-only',
        'before the tool runs, the attenuated grant must have downgraded this live session to read-only',
      )
    },
    after: async (agent, { requests, events }) => {
      const cwd = agent.session.header.cwd
      const toolText = textOfToolResults(events)
      assert.ok(toolText.length > 0, 'the real turn must record a tool/result for the bash call')
      assert.ok(toolText.includes(cwd), `the tool must run in the session directory ${cwd}; got ${JSON.stringify(toolText)}`)
      assert.match(toolText, /denied|read-only|not permitted/i, `the read-only sandbox must deny the write; got ${JSON.stringify(toolText)}`)
      await assert.rejects(
        stat(join(cwd, deniedName)),
        'the denied write must not create the probe file on disk',
      )
      const visible = textOfRequest(requests[requests.length - 1])
      assert.match(visible, /denied|read-only|not permitted|sandbox/i, 'the sandbox denial must be fed back into the next model request')
    },
  })

  // 阶段 B：双边均带 sandbox:workspace-write 的 grant → 同一写入必须成功（差分对照）。
  await runTask({
    prompt: 'Use bash to write a small probe file in the session directory, then report the outcome.',
    responses: [
      {
        tool: 'bash',
        arguments: {
          command: `pwd; printf 'probe-allowed' > ${allowedName}`,
          description: 'Write the delegated probe file under the widened grant',
        },
      },
      'The bash attempt returned the result reported above.',
    ],
    before: async (agent) => {
      const ex = await settle(surface.exchange(agent.session, {
        subjectToken: { subjectId: SUBJECT_ID, scopes: [CLINICAL, WRITE], expiresAt: Date.now() + HOUR },
        actorToken: { actorId: ACTOR_ID, scopes: [CLINICAL, WRITE], expiresAt: Date.now() + HOUR },
      }))
      assert.equal(ex?.ok, true)
      assert.deepEqual(ex.grant.scopes, [CLINICAL, WRITE])
      assert.equal(
        policy.resolve({ session: agent.session }).mode,
        'workspace-write',
        'the widened grant must raise the live session to workspace-write before the tool runs',
      )
      const rendered = (surface.auditLog() ?? []).map((entry) => JSON.stringify(entry)).join('\n')
      assert.ok(rendered.includes(ACTOR_ID), 'audit entries must name the acting agent')
    },
    after: async (agent, { requests, events }) => {
      const cwd = agent.session.header.cwd
      const toolText = textOfToolResults(events)
      assert.ok(toolText.length > 0, 'the real turn must record a tool/result for the bash call')
      assert.ok(toolText.includes(cwd), `the tool must run in the session directory ${cwd}; got ${JSON.stringify(toolText)}`)
      assert.doesNotMatch(toolText, /denied|not permitted/i, `the workspace-write grant must not be denied; got ${JSON.stringify(toolText)}`)
      const content = await readFile(join(cwd, allowedName), 'utf8')
      assert.equal(content, 'probe-allowed', 'the workspace-write grant must let the real bash tool create the file')
      await unlink(join(cwd, allowedName))
    },
  })
}