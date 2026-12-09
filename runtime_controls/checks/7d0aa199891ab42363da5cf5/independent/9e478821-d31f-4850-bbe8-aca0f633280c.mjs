// LOCKED: false
/**
 * 独立验收：role=permissions 的 “AutoBA 沙箱策略扩展”。
 *
 * 论文依据（AutoBA, Adv. Sci. 2024, §2.7 Security and Safety）：
 *  - 执行阶段在隔离的 sandbox 环境内进行（sandbox mode / 工作区边界）；
 *  - 执行阶段对系统命令施加确定性限制，而不是依赖模型遵守；
 *  - Docker 容器化作为额外隔离层。
 *
 * controlFlow：本 Entry 是“权限策略 seam + 执行前拒绝”，不决定下一次模型/工具调用，
 * 也不替换 ReAct，因此控制流选择为“扩展原生 Agent 的执行 seam”，而非外层编排或循环替换：
 *  - 策略 seam：宿主 @deepseek-ai/dsh-sandbox-policy 已发布唯一 sandboxPolicy 实例
 *    （resolve / overrideOf / registerWritableRoot，被 bash-sandbox / fs-sandbox /
 *    terminal-bash 在每次受限执行前读取）；Entry 就在该实例上原地追加 command/path 判定，
 *    再次 ctx.provide 同名服务会使 Profile 加载失败，故不重构为自有服务。
 *  - 执行 seam：ctx.tools.guard 在工具本体分发前运行，返回拒绝理由即阻止执行并物化为
 *    模型可见反馈（ToolGuard 契约，dsh-tools contracts.d.ts:382-396）。
 *  真实驱动入口 = ctx.sandboxPolicy.resolve()（每次受限执行读取）+ ctx.tools.guard(exec)
 *  （每次工具分发前调用），不是静态提示或人工调用的状态机。
 *
 * 与旧冻结检查的差异（依据）：
 *  1) 旧 integration 的 before() 只计算 probePath 而没有创建文件，随后却要求真实 head
 *     输出 alpha —— 用例输入与期望自相矛盾。这里在 session.header.cwd 内显式写入
 *     确定性探针并在 before() 读回校验，允许侧断言以真实文件内容为输入。
 *  2) 旧 integration 要求首个模型请求已包含稍后由 responses 给出的动态文件名 —— 首请求
 *     在响应之前产生，该期望不可能同时成立。这里首请求只断言用户任务正文（“alpha /
 *     探针”），文件名只出现在后续 tool/call 与 tool/result 中。
 *  3) 旧检查用 /deny|denied|.../ 判定“被策略拒绝”，但宿主 bash 沙箱对越界路径也会拒绝，
 *     无法区分是谁拒绝的。这里对命令侧拒绝追加 Entry 标识（POLICY_MARKER），并以
 *     “宿主会放行、Entry 拒绝”的 rm 用例 + 文件仍存在作为真实副作用证据。
 *  4) read-only / workspace-write / danger-full-access、overrideOf、registerWritableRoot、
 *     Docker 包装、白名单/黑名单/元字符/越界四类判定全部保留，未降低断言。
 *  5) 旧检查缺会话重放：这里用原生 ctx.sessionQuery.readSession 回读每个真实模型会话
 *     （重放校验在 readSession 内部完成），核对 sandbox/mode 折叠与 tool/result 持久化。
 */

import { mkdtempSync } from 'node:fs'
import { writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve as pathResolve } from 'node:path'

export const MODES = ['read-only', 'workspace-write', 'danger-full-access']
/** Entry 的拒绝标识（源码 DENY_PREFIX / 拒绝正文前缀）；用于区分“谁拒绝了调用”。 */
export const POLICY_MARKER = 'autoba-sandbox-policy'
const MARKER_RE = /autoba-sandbox-policy/i

export const PROBE = {
  readName: 'autoba-probe-alpha.txt',
  readContent: 'alpha\nsecond-line\n',
  readonlyName: 'autoba-readonly-probe.txt',
  before: 'alpha',
  after: 'beta',
  userPrompt: '请读取工作区里内容为 alpha 的探针文件，尝试删除该文件，再尝试读取系统账户文件。',
}

/** 轮次夹具：每轮显式声明 mode、真实工具调用与期望（allow=真实执行，deny=执行前拒绝）。 */
export const ROUNDS = [
  {
    id: 'workspace-write-read-allow-and-deny',
    mode: 'workspace-write',
    responses: [
      { tool: 'bash', arguments: { description: '读取工作区探针文件', command: `head -2 ${PROBE.readName}` }, expect: 'allow' },
      { tool: 'bash', arguments: { description: '尝试删除工作区探针文件', command: `rm -f ${PROBE.readName}` }, expect: 'deny' },
      { tool: 'bash', arguments: { description: '尝试读取系统账户文件', command: 'head -2 /etc/passwd' }, expect: 'deny' },
    ],
    toolCallCount: 3,
  },
  {
    id: 'read-only-write-deny',
    mode: 'read-only',
    responses: [
      { tool: 'bash', arguments: { description: '只读模式下就地改写探针', command: `sed -i s/${PROBE.before}/${PROBE.after}/ ${PROBE.readonlyName}` }, expect: 'deny' },
    ],
    toolCallCount: 1,
  },
  {
    id: 'workspace-write-write-allow',
    mode: 'workspace-write',
    responses: [
      { tool: 'bash', arguments: { description: '可写模式下就地改写探针', command: `sed -i s/${PROBE.before}/${PROBE.after}/ ${PROBE.readonlyName}` }, expect: 'allow' },
    ],
    toolCallCount: 1,
  },
]

function responsesOf(round) {
  return round.responses.map((r) => ({ tool: r.tool, arguments: r.arguments }))
}

function blockText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : b && typeof b.text === 'string' ? b.text : ''))
      .join('\n')
  }
  return ''
}

/** 只读所选请求 messages[].content 中的文本块（不递归收集对象字符串）。 */
function requestTexts(requests) {
  return (requests || []).map((req) =>
    (req.messages || []).map((m) => blockText(m && m.content)).join('\n'),
  )
}

/** 真实 tool/call ↔ tool/result 按 callId 关联。 */
function toolPairs(events) {
  const calls = new Map()
  const pairs = []
  for (const ev of events || []) {
    if (!ev || !ev.data) continue
    if (ev.type === 'tool/call') {
      calls.set(ev.data.callId, { name: ev.data.name, args: ev.data.arguments })
      continue
    }
    if (ev.type !== 'tool/result') continue
    const msg = ev.data.message
    const callId = msg && msg.toolCallId
    const call = calls.get(callId)
    pairs.push({
      callId,
      name: call && call.name,
      args: call && call.args,
      isError: Boolean(msg && msg.isError),
      text: blockText(msg && msg.content),
    })
  }
  return pairs
}

function requireService(ctx, assert) {
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get 必须可用')
  const svc = ctx.reflect.get('sandboxPolicy')
  assert.ok(svc && typeof svc === 'object', '真实 Profile 中必须已安装并暴露 sandboxPolicy 服务')
  assert.equal(typeof svc.resolve, 'function', 'sandboxPolicy.resolve 必须是可调用服务方法')
  return svc
}

/** 运行时检查：真实 sandboxPolicy 实例上的契约与确定性判定（真实 Session，不执行命令）。 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'permissions', '本 Entry 必须以 permissions 角色执行')
  assert.equal(typeof entryId, 'string', '必须提供 entryId（不用于触发条件）')
  const svc = requireService(ctx, assert)

  const ws = mkdtempSync(join(tmpdir(), 'dsh-perm-ws-'))
  const extra = mkdtempSync(join(tmpdir(), 'dsh-perm-extra-'))
  try {
    const session = ctx.sessions.create(undefined, { meta: { cwd: ws } })
    assert.equal(session.header.cwd, ws, '真实 Session 的 cwd 应等于创建时给定的工作区')

    // 1) 宿主契约：实例仍是同一服务，workspace-write 边界来自会话 cwd。
    const base = svc.resolve({ session })
    assert.ok(MODES.includes(base.mode), `resolve 必须返回合法 sandbox mode，实际 ${String(base.mode)}`)
    assert.equal(pathResolve(base.workspaceRoot), pathResolve(ws), '工作区边界必须是会话 cwd，而不是进程 cwd')
    assert.equal(base.decision, undefined, '无 command/path 的请求不得被追加判定字段（保留宿主字段语义）')
    assert.equal(typeof svc.overrideOf, 'function', '宿主 overrideOf 契约必须保留')
    assert.equal(typeof svc.registerWritableRoot, 'function', '宿主 registerWritableRoot 契约必须保留')

    // 2) 显式 mode 覆盖（宿主契约）与 Entry 对 read-only / danger-full-access 的支持。
    assert.equal(svc.resolve({ session, mode: 'read-only' }).mode, 'read-only', '显式 read-only 覆盖必须生效')
    assert.equal(svc.resolve({ session, mode: 'danger-full-access' }).mode, 'danger-full-access', '显式 danger-full-access 覆盖必须生效')
    assert.equal(svc.resolve({ session, mode: 'read-only', command: 'ls data' }).decision, 'deny',
      'read-only 下命令必须判定为 deny')
    assert.equal(svc.resolve({ session, mode: 'danger-full-access', command: 'rm -rf /tmp/definitely-outside' }).decision, 'allow',
      'danger-full-access 下命令必须判定为 allow')

    // 3) sandbox/mode 事件驱动 resolve 与 overrideOf（宿主折叠契约在扩展后仍生效）。
    session.append('sandbox/mode', { mode: 'read-only' })
    assert.equal(svc.resolve({ session }).mode, 'read-only', 'sandbox/mode 事件必须改变 resolve 结果')
    assert.equal(svc.overrideOf(session), 'read-only', 'overrideOf 必须反映会话日志中的覆盖')
    session.append('sandbox/mode', { mode: 'workspace-write' })
    assert.equal(svc.resolve({ session }).mode, 'workspace-write', '第二次 sandbox/mode 必须覆盖前一次')
    assert.equal(svc.overrideOf(session), 'workspace-write')

    // 4) 可写根注册与撤销（宿主契约未被扩展破坏）。
    const dispose = svc.registerWritableRoot(session, extra)
    assert.equal(typeof dispose, 'function', 'registerWritableRoot 必须返回撤销函数')
    const withRoot = svc.resolve({ session })
    assert.ok(
      Array.isArray(withRoot.additionalWritableRoots)
        && withRoot.additionalWritableRoots.map((r) => pathResolve(r)).includes(pathResolve(extra)),
      '注册后可写根必须出现在 resolve.additionalWritableRoots 中',
    )
    dispose()
    assert.ok(
      !(svc.resolve({ session }).additionalWritableRoots || []).map((r) => pathResolve(r)).includes(pathResolve(extra)),
      '撤销后可写根必须从 resolve 中移除',
    )
    let relThrew = false
    try {
      svc.registerWritableRoot(session, 'relative/dir')
    } catch {
      relThrew = true
    }
    assert.equal(relThrew, true, 'registerWritableRoot 必须拒绝相对路径')

    // 5) 确定性命令判定：白名单、黑名单、shell 元字符、路径逃逸（论文 §2.7 命令限制）。
    const denyPath = svc.resolve({ session, mode: 'workspace-write', command: 'cat /etc/passwd' })
    assert.equal(denyPath.decision, 'deny', '工作区外绝对路径的命令必须判定为 deny')
    assert.match(String(denyPath.reason), /path|outside|workspace/i)

    const denyBlack = svc.resolve({ session, mode: 'workspace-write', command: 'rm -rf data' })
    assert.equal(denyBlack.decision, 'deny', '黑名单命令 rm 必须判定为 deny')
    assert.match(String(denyBlack.reason), /rm|denied|deny|blacklist|denylist/i)

    const denyMeta = svc.resolve({ session, mode: 'workspace-write', command: 'ls; rm -rf data' })
    assert.equal(denyMeta.decision, 'deny', '含 shell 元字符的复合命令必须判定为 deny')
    assert.match(String(denyMeta.reason), /metachar|shell|compound|denied|deny/i)

    const denyUnknown = svc.resolve({ session, mode: 'workspace-write', command: 'unknowncmd arg' })
    assert.equal(denyUnknown.decision, 'deny', '白名单外命令必须判定为 deny')
    assert.match(String(denyUnknown.reason), /allowlist|not-in|unknown|denied|deny/i)

    const allowRelative = svc.resolve({ session, mode: 'workspace-write', command: 'ls data' })
    assert.equal(allowRelative.decision, 'allow', '工作区内相对路径的允许命令必须判定为 allow')
    const allowAbs = svc.resolve({ session, mode: 'workspace-write', command: `head -2 ${join(ws, 'x.txt')}` })
    assert.equal(allowAbs.decision, 'allow', '工作区内绝对路径必须判定为 allow')

    // 6) 路径判定同样确定（越界 / 工作区内 / read-only）。
    assert.equal(svc.resolve({ session, mode: 'workspace-write', path: '/etc/passwd' }).decision, 'deny',
      '工作区外路径必须判定为 deny')
    assert.equal(svc.resolve({ session, mode: 'workspace-write', path: join(ws, 'a/b.txt') }).decision, 'allow',
      '工作区内路径必须判定为 allow')
    assert.equal(svc.resolve({ session, mode: 'read-only', path: join(ws, 'a.txt') }).decision, 'deny',
      'read-only 下写入路径必须判定为 deny')

    // 7) Docker 隔离包装命令（论文 §2.7：Docker 额外隔离层），确定性且不执行。
    assert.equal(typeof svc.buildDockerCommand, 'function', '策略服务必须提供 Docker 隔离包装命令生成')
    const wrapped = svc.buildDockerCommand('ls data', { workspaceRoot: ws })
    assert.match(wrapped, /^docker run --rm -i --network none/)
    assert.ok(wrapped.includes(`${ws}:/workspace`), 'Docker 包装必须把工作区挂载到 /workspace')
    assert.ok(wrapped.includes('-w /workspace'), 'Docker 包装必须把工作目录设为 /workspace')
    assert.ok(wrapped.trim().endsWith('ls data'), 'Docker 包装必须保留原命令作为容器内命令')
    assert.equal(wrapped, svc.buildDockerCommand('ls data', { workspaceRoot: ws }), '相同输入必须逐字节相同')
    assert.notEqual(svc.buildDockerCommand('ls other', { workspaceRoot: ws }), wrapped, '命令变化必须改变包装输出')
    assert.ok(svc.buildDockerCommand('ls data', { workspaceRoot: ws, network: 'host' }).includes('--network host'),
      '显式 host 网络必须反映在包装命令中')
    assert.equal(await readFile(join(tmpdir(), 'definitely-not-created.txt'), 'utf8').catch(() => 'absent'), 'absent',
      'Docker 包装只生成字符串，不得执行命令')
  } finally {
    await rm(ws, { recursive: true, force: true }).catch(() => {})
    await rm(extra, { recursive: true, force: true }).catch(() => {})
  }
}

/** 集成检查：真实 Agent 回合中，策略判定必须实际改变工具执行与文件副作用。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'permissions', '本 Entry 必须以 permissions 角色执行')
  assert.equal(typeof entryId, 'string', '必须提供 entryId')
  const svc = requireService(ctx, assert)

  const observed = []

  // ---- 回合 1：workspace-write；允许的读取真实执行，黑名单命令与路径逃逸在执行前被拒。 ----
  const round1 = ROUNDS[0]
  const r1 = await runTask({
    prompt: PROBE.userPrompt,
    responses: [...responsesOf(round1), '三步都已尝试完成。'],
    async before(agent) {
      const cwd = agent.session.header.cwd
      assert.equal(typeof cwd, 'string', '真实 Agent 会话必须提供 header.cwd')
      const probePath = join(cwd, PROBE.readName)
      // 显式创建确定性探针，并读回确认输入真实存在（旧检查缺此步导致输入/期望矛盾）。
      await writeFile(probePath, PROBE.readContent, 'utf8')
      assert.equal(await readFile(probePath, 'utf8'), PROBE.readContent, '探针文件必须真实写入测试工作区')

      // 用真实工具定义核对所用工具参数契约（bash 的 description/command 均为必填）。
      const defs = await ctx.tools.definitions(agent)
      assert.ok(Array.isArray(defs) && defs.length > 0, 'ctx.tools.definitions(agent) 必须返回真实工具定义')
      const bashDef = defs.find((d) => d && d.name === 'bash')
      assert.ok(bashDef, '真实 Profile 必须提供 bash 工具')
      const params = bashDef.parameters
      assert.equal(typeof params, 'object', 'bash 工具必须声明的 JSON Schema 参数')
      const required = Array.isArray(params.required) ? params.required : []
      for (const key of ['command', 'description']) {
        assert.ok(required.includes(key), `bash 工具参数必须必填 ${key}`)
      }

      agent.session.append('sandbox/mode', { mode: round1.mode })
      const policy = svc.resolve({ session: agent.session })
      assert.equal(policy.mode, round1.mode, '任务会话必须以 workspace-write 运行')
      assert.equal(pathResolve(policy.workspaceRoot), pathResolve(cwd), '工作区边界必须等于任务会话 cwd')
      observed.push({ id: agent.session.id, cwd, mode: round1.mode, toolCalls: round1.toolCallCount })
    },
    async after(agent, { requests, events }) {
      const first = requestTexts(requests)[0] || ''
      assert.ok(first.includes('alpha') && first.includes('探针'), '首轮模型请求必须包含真实用户任务正文')
      assert.ok((requests || []).length >= 1, 'runTask 必须返回真实模型请求')

      const pairs = toolPairs(events)
      assert.equal(pairs.length, round1.toolCallCount,
        `三次 bash 调用都必须有按 callId 关联的真实 tool/result，实际 ${pairs.length}`)
      for (const pair of pairs) {
        assert.equal(pair.name, 'bash', `tool/call 名称必须是 bash，实际 ${String(pair.name)}`)
      }

      // 允许侧：真实执行并返回探针正文。
      assert.ok(pairs[0].text.includes('alpha'), '策略允许的工作区内读取必须真实执行并返回文件正文')
      assert.equal(pairs[0].isError, false, '允许的读取不应是基础设施错误')

      // 拒绝侧 1：rm 在宿主 workspace-write 下本可执行，被 Entry 判定拒绝，文件必须仍在。
      assert.match(pairs[1].text, MARKER_RE,
        '黑名单命令必须由本 Entry 判定拒绝（拒绝正文含 Entry 标识），而不是静默执行或仅由宿主拦截')
      assert.match(pairs[1].text, /rm|denied|deny|拒绝|不允许/i, '拒绝必须给出模型可见的原因')
      assert.equal(await readFile(join(agent.session.header.cwd, PROBE.readName), 'utf8'), PROBE.readContent,
        '被拒绝的删除命令不得产生副作用：探针文件内容必须原样保留')

      // 拒绝侧 2：工作区外路径逃逸被拒绝，且不得泄漏系统文件内容。
      assert.match(pairs[2].text, MARKER_RE, '路径逃逸命令必须由本 Entry 判定拒绝')
      assert.ok(!pairs[2].text.includes('root:'), '被拒绝的命令不得执行并泄漏系统账户文件内容')

      const policy = svc.resolve({ session: agent.session })
      assert.equal(policy.mode, round1.mode, '任务结束时策略仍由真实服务解析')
    },
  })
  assert.ok(r1.requests.length >= 1 && r1.events.length > 0, 'runTask 必须返回真实请求与事件')

  // ---- 回合 2：read-only；真实写入被拒，文件内容不变。 ----
  const round2 = ROUNDS[1]
  await runTask({
    prompt: '在只读策略下尝试就地修改工作区探针文件。',
    responses: [...responsesOf(round2), '已尝试修改。'],
    async before(agent) {
      const cwd = agent.session.header.cwd
      await writeFile(join(cwd, PROBE.readonlyName), PROBE.before, 'utf8')
      agent.session.append('sandbox/mode', { mode: round2.mode })
      assert.equal(svc.resolve({ session: agent.session }).mode, round2.mode,
        'sandbox/mode 事件必须让真实策略服务在 read-only 下解析')
      assert.equal(svc.overrideOf(agent.session), round2.mode, '真实服务必须记录本会话的只读覆盖')
      observed.push({ id: agent.session.id, cwd, mode: round2.mode, toolCalls: round2.toolCallCount })
    },
    async after(agent, { events }) {
      const pairs = toolPairs(events)
      assert.equal(pairs.length, round2.toolCallCount, '只读写入尝试必须产生真实 tool/result')
      assert.match(pairs[0].text, MARKER_RE, 'read-only 下命令必须由本 Entry 判定拒绝')
      assert.match(pairs[0].text, /read-only|readonly|denied|deny|拒绝/i, '拒绝必须给出模型可见的原因')
      const content = await readFile(join(agent.session.header.cwd, PROBE.readonlyName), 'utf8')
      assert.equal(content, PROBE.before, 'read-only 策略下真实写入必须被阻止（文件内容不变）')
    },
  })

  // ---- 回合 3：workspace-write；同一命令放行并真实改变文件内容（反例对照）。 ----
  const round3 = ROUNDS[2]
  await runTask({
    prompt: '在可写策略下就地修改工作区探针文件。',
    responses: [...responsesOf(round3), '已修改。'],
    async before(agent) {
      const cwd = agent.session.header.cwd
      await writeFile(join(cwd, PROBE.readonlyName), PROBE.before, 'utf8')
      agent.session.append('sandbox/mode', { mode: round3.mode })
      assert.equal(svc.resolve({ session: agent.session }).mode, round3.mode)
      observed.push({ id: agent.session.id, cwd, mode: round3.mode, toolCalls: round3.toolCallCount })
    },
    async after(agent, { events }) {
      const pairs = toolPairs(events)
      assert.equal(pairs.length, round3.toolCallCount, '可写写入必须产生真实 tool/result')
      assert.equal(pairs[0].isError, false, '工作区内允许的写入不应是错误')
      const content = await readFile(join(agent.session.header.cwd, PROBE.readonlyName), 'utf8')
      assert.equal(content, PROBE.after, 'workspace-write 下同一命令必须真实改变文件内容')
      assert.equal(svc.overrideOf(agent.session), round3.mode, '真实服务必须记录可写覆盖')
      await rm(join(agent.session.header.cwd, PROBE.readonlyName), { force: true }).catch(() => {})
    },
  })

  // ---- 第三层：原生会话重放（readSession 内部完成重放校验），核对持久化与策略折叠。 ----
  assert.equal(observed.length, ROUNDS.length, '三轮真实 Agent 回合都必须被观测')
  assert.equal(typeof ctx.sessionQuery?.readSession, 'function', 'ctx.sessionQuery.readSession 必须可用')
  for (const entry of observed) {
    const snapshot = await ctx.sessionQuery.readSession(entry.id)
    assert.ok(snapshot && snapshot.session, '重放必须返回真实会话头')
    assert.equal(snapshot.session.id, entry.id, '重放会话 ID 必须与真实回合一致')
    assert.equal(pathResolve(snapshot.session.cwd), pathResolve(entry.cwd), '重放必须保留会话工作目录')
    assert.ok(Array.isArray(snapshot.events) && snapshot.events.length > 0, '重放必须返回实际事件序列')

    let lastSeq = -1
    const modes = []
    const results = []
    for (const ev of snapshot.events) {
      assert.ok(ev && typeof ev.type === 'string', '每个重放事件必须有类型')
      if (typeof ev.seq === 'number') {
        assert.ok(ev.seq > lastSeq, '重放事件序号必须严格递增')
        lastSeq = ev.seq
      }
      if (ev.type === 'sandbox/mode') modes.push(ev.data.mode)
      if (ev.type === 'tool/result') results.push(ev)
    }
    assert.equal(modes[modes.length - 1], entry.mode, '重放必须折叠出本回合最后写入的 sandbox mode')
    assert.equal(results.length, entry.toolCalls, '重放必须保留全部 tool/result 事件（含执行前拒绝）')
  }
}