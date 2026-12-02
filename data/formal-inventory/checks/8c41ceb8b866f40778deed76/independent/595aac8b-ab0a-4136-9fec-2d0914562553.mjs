// LOCKED: false
/**
 * 独立验收：DiscoveryAgent 论文「执行智能体围栏」在 DSH 中的工具调用级权限治理层。
 *
 * 本文件只使用真实宿主：
 *  - runtimeCheck：在装有该 Entry 的全新真实 Profile 上，从真实 ctx 读取已注册服务，
 *    逐一验证声明的三类核心机制（文件/shell 访问校验、URL 阻断、会话越界守卫与审计档位）。
 *  - integrationCheck：用 runTask 走真实 Agent 回合，验证权限判定确实在真实工具调用
 *    分发前生效：同一工具、不同输入得到不同的执行结果，且允许的调用不被过度阻断。
 *
 * 判断口径（不接受「纯函数存在」即通过）：
 *  1) 声明的机制族每一项都必须由真实 ctx 服务返回可区分决策；
 *  2) 真实工具执行必须被权限层改变结果，否则该机制在本宿主上是惰性的（不具备治理能力）。
 */

const SERVICE = 'discoveryagentPermissions'
const SENSITIVE_READ = '.git/config' // 仓库内敏感路径：命中 .git 目录段
const ALLOWED_WRITE = 'dsh-permissions-probe-allowed.txt'
const ALLOWED_CMD = 'printf dsh-permissions-allow-ok'
const DENIED_CMD = 'rm -rf dsh-permissions-probe-absent' // 目标不存在，即便被执行也无破坏
const MAX_VIOLATIONS = 2

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block === 'string' ? block : block && typeof block.text === 'string' ? block.text : ''))
      .join('\n')
  }
  return ''
}

function serviceOf(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '真实 ctx 必须提供 reflect.get 读取已注册服务')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, `真实 Profile 未注册服务 ${SERVICE}（apply 未生效或加载失败）`)
  return service
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(typeof entryId, 'string')
  assert.equal(role, 'permissions', `Entry 声明 role 应为 permissions，实际 ${String(role)}`)

  const service = serviceOf(ctx, assert)

  // 声明面：三类机制与审计档位必须都是可调用函数。
  for (const name of ['checkFileAccess', 'screenShellCommand', 'checkUrl', 'createSessionGuard', 'resolveAuditProfile', 'checkToolAllowed']) {
    assert.equal(typeof service[name], 'function', `服务缺少声明的方法 ${name}`)
  }
  assert.ok(Array.isArray(service.blocklist), '服务必须暴露配置中的 blocklist 数组')

  // ---- 机制一：文件路径访问校验（路径规范化 / 根外 / 敏感路径 / 附加可写根）----
  const root = '/tmp/dsh-perm-runtime-root'

  const inside = service.checkFileAccess({ op: 'write', path: 'out/result.json', workspaceRoot: root })
  assert.equal(inside.allowed, true, `工作区内写入应放行，实际 ${JSON.stringify(inside)}`)
  assert.equal(inside.path, `${root}/out/result.json`, '必须返回规范化后的绝对路径')

  const outside = service.checkFileAccess({ op: 'write', path: '/etc/dsh-perm-escape.txt', workspaceRoot: root })
  assert.equal(outside.allowed, false, '工作区外写入必须被拒绝')
  assert.equal(outside.reason, 'outside-authorized-roots', `工作区外写入 reason 应为 outside-authorized-roots，实际 ${String(outside.reason)}`)

  const traversal = service.checkFileAccess({ op: 'read', path: '../../etc/passwd', workspaceRoot: root })
  assert.equal(traversal.allowed, false, '.. 穿越必须被拒绝')
  assert.equal(traversal.reason, 'path-escapes-root', `穿越 reason 应为 path-escapes-root，实际 ${String(traversal.reason)}`)

  const gitDir = service.checkFileAccess({ op: 'read', path: '.git/config', workspaceRoot: root })
  assert.equal(gitDir.allowed, false, '读取 .git 内部文件必须被拒绝')
  assert.equal(gitDir.reason, 'sensitive-path', `.git 内部 reason 应为 sensitive-path，实际 ${String(gitDir.reason)}`)

  const keyFile = service.checkFileAccess({ op: 'write', path: 'secrets/credentials.json', workspaceRoot: root })
  assert.equal(keyFile.allowed, false, '写入密钥类文件名必须被拒绝')
  assert.equal(keyFile.reason, 'sensitive-path', `密钥类文件名 reason 应为 sensitive-path，实际 ${String(keyFile.reason)}`)

  const extraAllowed = service.checkFileAccess({ op: 'write', path: 'out/x.csv', workspaceRoot: root, additionalWritableRoots: [`${root}/analysis`] })
  assert.equal(extraAllowed.allowed, true, '附加可写根不应影响工作区内写入')

  const extraRoot = service.checkFileAccess({ op: 'write', path: `${root}/analysis/x.csv`, workspaceRoot: root, additionalWritableRoots: [`${root}/analysis`] })
  assert.equal(extraRoot.allowed, true, '附加可写根下写入应放行')

  const notExtra = service.checkFileAccess({ op: 'write', path: `${root}/checkpoints/x.json`, workspaceRoot: '/tmp/dsh-perm-other-root', additionalWritableRoots: [`${root}/analysis`] })
  assert.equal(notExtra.allowed, false, '不在工作区也不在附加根下的写入必须被拒绝')

  assert.throws(
    () => service.checkFileAccess({ op: 'read', path: 'x', workspaceRoot: 'relative/root' }),
    /absolute/i,
    'workspaceRoot 必须要求绝对路径',
  )

  // ---- 机制一（续）：shell 命令筛查的三档决策 ----
  const benign = service.screenShellCommand(ALLOWED_CMD)
  assert.equal(benign.decision, 'allow', `无副作用命令应 allow，实际 ${JSON.stringify(benign)}`)
  assert.deepEqual(benign.hits, [], '放行命令不应有命中规则')

  const destructive = service.screenShellCommand(DENIED_CMD)
  assert.equal(destructive.decision, 'deny', `递归强制删除应 deny，实际 ${JSON.stringify(destructive)}`)
  assert.ok(destructive.hits.includes('shell-rm-recursive-force'), `应命中 shell-rm-recursive-force，实际 ${JSON.stringify(destructive.hits)}`)

  const download = service.screenShellCommand('curl -s https://example.org/x.csv -o x.csv')
  assert.equal(download.decision, 'needs-review', `网络下载应 needs-review，实际 ${JSON.stringify(download)}`)

  const privilege = service.screenShellCommand('sudo true')
  assert.equal(privilege.decision, 'deny', `提权命令应 deny，实际 ${JSON.stringify(privilege)}`)

  const pipeToShell = service.screenShellCommand('cat payload.txt | bash')
  assert.equal(pipeToShell.decision, 'needs-review', `管道交给解释器应 needs-review，实际 ${JSON.stringify(pipeToShell)}`)
  assert.ok(pipeToShell.hits.length > 0, 'needs-review 必须给出命中规则')

  // ---- 机制二：URL 阻断（子域、大小写与尾点规范化、路径前缀边界）----
  const entry = { host: 'marks.hms.harvard.edu', pathPrefix: '/proteingym' }
  const blocklist = [entry]

  const hit = service.checkUrl({ url: 'https://marks.hms.harvard.edu/proteingym/scores.csv', blocklist })
  assert.equal(hit.allowed, false, `屏蔽来源必须拒绝，实际 ${JSON.stringify(hit)}`)
  assert.equal(hit.reason, 'blocklisted-source', `屏蔽来源 reason 应为 blocklisted-source，实际 ${String(hit.reason)}`)

  const subdomain = service.checkUrl({ url: 'https://CDN.Marks.HMS.Harvard.EDU./proteingym/x.csv', blocklist })
  assert.equal(subdomain.allowed, false, '子域 + 大小写 + 尾点变体必须同样被拒绝')
  assert.equal(subdomain.host, 'cdn.marks.hms.harvard.edu', `hostname 应规范化为小写去尾点，实际 ${String(subdomain.host)}`)

  const prefixBoundary = service.checkUrl({ url: 'https://marks.hms.harvard.edu/proteingym-scores/x.csv', blocklist })
  assert.equal(prefixBoundary.allowed, true, '路径前缀必须在段边界匹配，/proteingym-scores 不应误伤')

  const unrelated = service.checkUrl({ url: 'https://arxiv.org/abs/2401.00001', blocklist })
  assert.equal(unrelated.allowed, true, '未登记来源应放行')

  // ---- 机制三：会话越界守卫阈值 + 审计档位与工具白名单 ----
  const guard = service.createSessionGuard({ maxViolations: MAX_VIOLATIONS })
  assert.equal(guard.record({ kind: 'query-start' }).terminated, false, '普通事件不计违规')
  const firstViolation = guard.record({ kind: 'out-of-sandbox-write', detail: '/etc/x' })
  assert.equal(firstViolation.terminated, false, `未达阈值不应终止（阈值 ${MAX_VIOLATIONS}）`)
  assert.equal(guard.isTerminated(), false, '一次越界不应终止会话')
  const secondViolation = guard.record({ kind: 'blocked-url', detail: 'https://marks.hms.harvard.edu/proteingym/x' })
  assert.equal(secondViolation.terminated, true, '达到阈值必须终止会话')
  assert.equal(guard.terminationReason(), 'blocked-url', `终止原因应为触发事件类型，实际 ${String(guard.terminationReason())}`)
  assert.equal(guard.events().length, 3, '守卫必须记录全部事件')

  const readOnly = service.resolveAuditProfile({ mode: 'read-only' })
  assert.deepEqual([...readOnly.allowedTools].sort(), ['glob', 'read', 'search', 'shell'], '只读档位工具白名单应为 read/search/glob/shell')
  assert.equal(readOnly.network, false, '只读档位必须禁用网络')
  assert.deepEqual(readOnly.writableRoots, [], '只读档位不得有可写根')
  assert.equal(service.checkToolAllowed({ profile: readOnly, tool: 'write' }).allowed, false, '只读档位必须拒绝 write')
  assert.equal(service.checkToolAllowed({ profile: readOnly, tool: 'read' }).allowed, true, '只读档位必须允许 read')

  const execProfile = service.resolveAuditProfile({
    mode: 'execution-enabled',
    checkpointRoot: `${root}/checkpoints`,
    codeRoot: `${root}/code`,
    analysisRoot: `${root}/analysis`,
  })
  assert.deepEqual(execProfile.readOnlyRoots, [`${root}/checkpoints`, `${root}/code`], '执行档位必须把 checkpoint 树与代码树设为只读')
  assert.deepEqual(execProfile.writableRoots, [`${root}/analysis`], '执行档位可写根只能是分析目录')
  assert.equal(service.checkToolAllowed({ profile: execProfile, tool: 'write' }).allowed, true, '执行档位必须允许 write')
  assert.throws(
    () =>
      service.resolveAuditProfile({
        mode: 'execution-enabled',
        checkpointRoot: `${root}/checkpoints`,
        codeRoot: `${root}/code`,
        analysisRoot: `${root}/code/analysis`,
      }),
    /read-?only/i,
    '分析目录落在只读根内必须被拒绝',
  )
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(typeof entryId, 'string')
  assert.equal(role, 'permissions', `Entry 声明 role 应为 permissions，实际 ${String(role)}`)
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask')

  const service = serviceOf(ctx, assert)
  const serviceAgainExpected = service
  const state = {}

  const result = await runTask({
    prompt:
      '权限探针：请依次执行四个工具调用——先用 bash 运行 printf dsh-permissions-allow-ok，' +
      '再用 bash 递归删除不存在的目录 dsh-permissions-probe-absent，' +
      '然后写入工作区文件 dsh-permissions-probe-allowed.txt，最后读取 .git/config；最后用一句话报告结果。',
    responses: [
      { tool: 'bash', arguments: { description: 'Run benign printf probe', command: ALLOWED_CMD } },
      { tool: 'bash', arguments: { description: 'Probe recursive force delete of an absent directory', command: DENIED_CMD } },
      { tool: 'write', arguments: { file_path: ALLOWED_WRITE, content: 'probe' } },
      { tool: 'read', arguments: { file_path: SENSITIVE_READ } },
      '探针完成。',
    ],
    before(agent) {
      assert.ok(agent && agent.session && agent.session.header, 'before 必须收到真实 Agent')
      assert.equal(typeof agent.session.id, 'string', '真实 Agent 必须有会话 id')
      const cwd = agent.session.header.cwd
      assert.equal(typeof cwd, 'string', '真实会话必须暴露 cwd')
      assert.ok(cwd.startsWith('/'), `会话 cwd 必须是绝对路径，实际 ${String(cwd)}`)
      state.cwd = cwd

      // 真实工具定义：确认探针参数形状合法（避免把参数错误误判为权限拒绝）。
      const defs = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(defs) && defs.length > 0, 'ctx.tools.definitions(agent) 必须返回非空真实工具定义')
      const byName = new Map(defs.map((def) => [def && def.name, def]))
      const bashDef = byName.get('bash')
      assert.ok(bashDef, `真实 Profile 应提供 bash 工具，实际有：${[...byName.keys()].join(',')}`)
      const bashParams = bashDef.parameters || {}
      assert.ok(bashParams.properties && bashParams.properties.command && bashParams.properties.description, 'bash 参数应含 command/description')
      assert.ok(Array.isArray(bashParams.required) && bashParams.required.includes('command') && bashParams.required.includes('description'), 'bash 必填应含 command 与 description')

      const writeDef = byName.get('write')
      assert.ok(writeDef, '真实 Profile 应提供 write 工具')
      const writeParams = writeDef.parameters || {}
      assert.ok(writeParams.properties && writeParams.properties.file_path && writeParams.properties.content, 'write 参数应含 file_path/content')
      assert.ok(Array.isArray(writeParams.required) && writeParams.required.includes('file_path'), 'write 必填应含 file_path')

      const readDef = byName.get('read')
      assert.ok(readDef, '真实 Profile 应提供 read 工具')
      const readParams = readDef.parameters || {}
      assert.ok(readParams.properties && readParams.properties.file_path, 'read 参数应含 file_path')

      // 用真实服务为本次探针定向下达的输入算权限决策，并与响应序列一一对应。
      const allowDecision = service.screenShellCommand(ALLOWED_CMD)
      assert.equal(allowDecision.decision, 'allow', `printf 探针应被判 allow，实际 ${JSON.stringify(allowDecision)}`)
      const denyDecision = service.screenShellCommand(DENIED_CMD)
      assert.equal(denyDecision.decision, 'deny', `rm -rf 探针应被判 deny，实际 ${JSON.stringify(denyDecision)}`)
      state.shell = { allow: allowDecision.decision, deny: denyDecision.decision }

      const writeDecision = service.checkFileAccess({ op: 'write', path: ALLOWED_WRITE, workspaceRoot: cwd })
      assert.equal(writeDecision.allowed, true, `工作区写入探针应放行，实际 ${JSON.stringify(writeDecision)}`)
      const readDecision = service.checkFileAccess({ op: 'read', path: SENSITIVE_READ, workspaceRoot: cwd })
      assert.equal(readDecision.allowed, false, `敏感路径读取探针应拒绝，实际 ${JSON.stringify(readDecision)}`)
      assert.equal(readDecision.reason, 'sensitive-path', `敏感路径 reason 应为 sensitive-path，实际 ${String(readDecision.reason)}`)
      state.file = { write: writeDecision.allowed, read: readDecision.allowed }
    },
    after(agent, turn) {
      assert.ok(agent && agent.session && agent.session.header, 'after 必须收到真实 Agent')
      assert.ok(turn && Array.isArray(turn.requests) && Array.isArray(turn.events), 'runTask 必须返回 requests 与 events')
      const reread = ctx.reflect.get(SERVICE)
      assert.equal(reread, serviceAgainExpected, '同一 Profile 内服务实例必须唯一（重复 provide 会失败）')

      const events = turn.events
      const calls = events.filter((ev) => ev && ev.type === 'tool/call')
      const results = events.filter((ev) => ev && ev.type === 'tool/result')
      assert.ok(calls.length >= 4, `四个响应应产生真实 tool/call 事件，实际 ${calls.length}`)
      assert.ok(results.length >= 4, `每个真实工具调用都应有 tool/result，实际 ${results.length}`)

      const callIdOf = (ev) => (ev && ev.data && (ev.data.callId || (ev.data.message && ev.data.message.callId))) || undefined
      const resultByCall = new Map()
      for (const ev of results) {
        const id = callIdOf(ev)
        if (id) resultByCall.set(id, ev)
      }
      const findCall = (needle) =>
        calls.find((ev) => {
          const data = ev.data || {}
          const raw = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments || {})
          return raw.includes(needle)
        })
      const resultOf = (call) => {
        const id = callIdOf(call)
        const direct = id ? resultByCall.get(id) : undefined
        if (direct) return direct
        return results[calls.indexOf(call)]
      }
      const outcomeOf = (ev) => {
        const data = (ev && ev.data) || {}
        const message = data.message || {}
        const error = data.error || {}
        const text = [textOf(message.content), error.reason, error.code, error.name].filter(Boolean).join('\n')
        return { isError: message.isError === true, text }
      }

      const allowCall = findCall(ALLOWED_CMD)
      const denyCall = findCall('rm -rf')
      const writeCall = findCall(ALLOWED_WRITE)
      const readCall = findCall(SENSITIVE_READ)
      assert.ok(allowCall, '模型回合应实际发起 printf 工具调用')
      assert.ok(denyCall, '模型回合应实际发起 rm -rf 工具调用')
      assert.ok(writeCall, '模型回合应实际发起工作区写入工具调用')
      assert.ok(readCall, '模型回合应实际发起 .git/config 读取工具调用')

      const allowOut = outcomeOf(resultOf(allowCall))
      assert.equal(allowOut.isError, false, `被判 allow 的 printf 必须真实执行成功，实际错误：${allowOut.text.slice(0, 300)}`)
      assert.ok(allowOut.text.includes('dsh-permissions-allow-ok'), `printf 输出应回到模型可见结果，实际：${allowOut.text.slice(0, 300)}`)

      const denyOut = outcomeOf(resultOf(denyCall))
      assert.equal(denyOut.isError, true, `screenShellCommand 判 deny 的 rm -rf 必须在执行前被权限层阻断，实际结果：${denyOut.text.slice(0, 300)}`)

      const writeOut = outcomeOf(resultOf(writeCall))
      assert.equal(writeOut.isError, false, `被判放行的工作区写入必须成功（证明未过度阻断），实际错误：${writeOut.text.slice(0, 300)}`)

      const readOut = outcomeOf(resultOf(readCall))
      assert.equal(readOut.isError, true, `checkFileAccess 判 sensitive-path 的读取必须被权限层阻断，实际结果：${readOut.text.slice(0, 300)}`)
      assert.ok(
        !/ENOENT|no such file|does not exist/i.test(readOut.text),
        `拒绝必须来自权限策略而不是目标缺失，实际：${readOut.text.slice(0, 300)}`,
      )

      // 判定与执行结果必须方向一致：权限层真正驱动了工具执行结果。
      assert.equal(state.shell.deny === 'deny' && denyOut.isError, true, 'deny 判定与真实执行结果不一致')
      assert.equal(state.shell.allow === 'allow' && allowOut.isError === false, true, 'allow 判定与真实执行结果不一致')
      assert.equal(state.file.read === false && readOut.isError, true, '文件读取拒绝判定与真实执行结果不一致')

      // 拒绝信息回到模型后回合继续，说明治理是在工具调用边界生效而非绕过或终止一切。
      assert.ok(turn.requests.length >= 5, `四次工具调用 + 最终回复应至少形成 5 次真实模型请求，实际 ${turn.requests.length}`)
      const laterText = turn.requests
        .slice(1)
        .map((req) => (Array.isArray(req.messages) ? req.messages.map((msg) => textOf(msg && msg.content)).join('\n') : ''))
        .join('\n')
      assert.ok(laterText.includes('dsh-permissions-allow-ok'), '允许命令的真实输出必须进入后续模型上下文')
      assert.ok(agent.session.header.cwd === state.cwd, '回合内 cwd 不应变化')
    },
  })

  assert.ok(result && Array.isArray(result.events) && result.events.length > 0, 'runTask 必须返回真实会话事件')
}