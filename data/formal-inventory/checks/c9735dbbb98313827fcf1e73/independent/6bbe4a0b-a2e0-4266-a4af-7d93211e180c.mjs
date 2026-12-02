/**
 * 独立验收：openscientist-airgap-sandbox-policy 的权限机制。
 * 只读取真实 DSH host 服务（ctx.reflect.get / ctx.sessions / ctx.tools）和真实 Agent 回合；
 * 不复用 Entry 自带测试，不导入旧实现纯函数，不伪造 ctx 或 Agent。
 *
 * 运行时覆盖：模式解析（显式 > 会话 sandbox/mode 事件 > 部署默认）、按会话隔离的
 * 额外可写根注册/撤销、气隙默认拒绝 + 空白名单 + 本地文献/推理端点声明、前缀网络查询一致性。
 * 集成覆盖：真实 Agent 回合中，注册额外根后 bash 写入获准目录成功并留下主机可见文件；
 * 未注册目录与只读模式下的同类写入被真实沙箱拒绝；允许/拒绝结果都进入模型可见反馈。
 * 限制：probe 配置没有咨询网络策略的网络工具，因此网络策略只能在服务层验证，无法在不制造
 * 真实外联的前提下做端到端拒绝实验；该限制在 review.json 中如实记录。
 */
import {existsSync, mkdtempSync, realpathSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'

/** Entry 声明的策略槽位。 */
const POLICY_SERVICE = 'sandboxPolicy'
/** Entry 额外声明的插件前缀网络查询。 */
const NETWORK_SERVICE = 'openscientistAirgapSandboxPolicy.network'
const MODES = ['read-only', 'workspace-write', 'danger-full-access']
const DENIAL_MARKER = 'file access denied under'

/** 真实路径（不存在时保留原拼写，便于报告）。 */
const canonical = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** 一条真实 tool/result 的模型可见文本。 */
function toolResultText(events) {
  const parts = []
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const content = event.data?.message?.content
    if (typeof content === 'string') parts.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) if (typeof block?.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** 策略中的额外可写根，规范化后比较。 */
const extraRootsOf = (policy) => Array.isArray(policy?.additionalWritableRoots) ? policy.additionalWritableRoots.map(canonical) : []

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'permissions', '独立验收角色必须与 Entry 声明一致')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '必须提供真实 Entry 标识')

  const service = ctx.reflect.get(POLICY_SERVICE)
  assert.ok(service && typeof service === 'object', '当前配置必须注册 sandboxPolicy 服务')
  for (const method of ['resolve', 'overrideOf', 'registerWritableRoot', 'canReachHost', 'networkPolicy']) {
    assert.equal(typeof service[method], 'function', 'sandboxPolicy.' + method + ' 必须是真实可调用的机制')
  }
  assert.ok(MODES.includes(service.defaultMode), '部署默认模式必须是已知沙箱模式')
  assert.notEqual(service.defaultMode, 'danger-full-access', '默认模式不得绕过隔离')

  const workspace = mkdtempSync(join(tmpdir(), 'airgap-ws-'))
  const otherWorkspace = mkdtempSync(join(tmpdir(), 'airgap-other-'))
  const extra = mkdtempSync(join(tmpdir(), 'airgap-extra-'))
  try {
    const session = ctx.sessions.create(undefined, {meta: {cwd: workspace}})
    const other = ctx.sessions.create(undefined, {meta: {cwd: otherWorkspace}})
    assert.notEqual(session.id, other.id, '必须是两个真实独立会话')

    const fallback = service.resolve()
    assert.ok(MODES.includes(fallback.mode), '无会话调用也必须解析出真实模式')
    assert.ok(typeof fallback.workspaceRoot === 'string' && fallback.workspaceRoot.startsWith('/'), '无会话调用必须给出绝对工作区根')

    const base = service.resolve({session})
    assert.equal(base.mode, service.defaultMode, '新会话必须从部署默认模式开始')
    assert.equal(canonical(base.workspaceRoot), canonical(workspace), '会话 cwd 必须是 workspace-write 的边界')
    assert.equal(service.overrideOf(session), undefined, '未记录 sandbox/mode 时必须没有会话覆盖')

    for (const mode of MODES) {
      assert.equal(service.resolve({session, mode}).mode, mode, '显式模式必须逐项生效: ' + mode)
    }

    session.append('sandbox/mode', {mode: 'read-only'})
    assert.equal(service.overrideOf(session), 'read-only', '真实 sandbox/mode 事件必须成为会话覆盖')
    assert.equal(service.resolve({session}).mode, 'read-only', '会话覆盖必须参与策略解析')
    assert.equal(service.resolve({session, mode: 'workspace-write'}).mode, 'workspace-write', '显式模式必须覆盖会话覆盖')
    assert.equal(service.resolve({session: other}).mode, service.defaultMode, '会话覆盖不得影响其他会话')

    const grant = service.registerWritableRoot(other, extra)
    assert.equal(typeof grant, 'function', '注册额外可写根必须返回清理句柄')
    assert.ok(extraRootsOf(service.resolve({session: other})).includes(canonical(extra)), '注册后的额外根必须出现在真实策略中')
    assert.ok(!extraRootsOf(service.resolve({session})).includes(canonical(extra)), '额外根必须按会话隔离')
    grant()
    assert.ok(!extraRootsOf(service.resolve({session: other})).includes(canonical(extra)), '清理句柄必须撤销注册')

    const network = service.networkPolicy()
    assert.equal(network?.allowNetwork, false, '气隙默认必须关闭对外网络')
    assert.deepEqual(network?.allowedHosts, [], '默认白名单必须为空')
    assert.ok('localLiteratureSource' in network, '网络策略必须声明本地文献源')
    assert.ok('localInferenceEndpoint' in network, '网络策略必须声明本地推理端点')
    for (const host of ['example.invalid', 'pubmed.ncbi.nlm.nih.gov', 'pypi.org']) {
      assert.equal(service.canReachHost(host), false, '默认必须拒绝外部主机 ' + host)
    }

    const alias = ctx.reflect.get(NETWORK_SERVICE)
    assert.ok(alias && typeof alias.canReachHost === 'function' && typeof alias.networkPolicy === 'function', '必须额外提供带插件前缀的网络策略查询')
    assert.deepEqual(alias.networkPolicy(), network, '前缀查询与策略服务必须给出同一网络策略')
    assert.equal(alias.canReachHost('example.invalid'), false, '前缀查询必须同样拒绝外部主机')
  } finally {
    rmSync(workspace, {recursive: true, force: true})
    rmSync(otherWorkspace, {recursive: true, force: true})
    rmSync(extra, {recursive: true, force: true})
  }
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'permissions')
  assert.ok(typeof entryId === 'string' && entryId.length > 0)
  const service = ctx.reflect.get(POLICY_SERVICE)
  assert.equal(typeof service.registerWritableRoot, 'function')

  // 放在当前 review 目录下：宿主机可写、默认沙箱只读，正好把“额外授权”变成可观测差异。
  const base = dirname(fileURLToPath(import.meta.url))
  const granted = mkdtempSync(join(base, '.airgap-grant-'))
  const denied = mkdtempSync(join(base, '.airgap-deny-'))
  const readOnlyTarget = join(process.cwd(), 'airgap-readonly-probe.txt')
  let grant
  try {
    const allowed = await runTask({
      prompt: '把取证标记写入获准的额外目录，并报告真实结果。',
      responses: [
        {tool: 'bash', arguments: {
          command: `printf 'gap-ok' > ${JSON.stringify(join(granted, 'probe.txt'))} && cat ${JSON.stringify(join(granted, 'probe.txt'))}`,
          description: 'Write probe file into the granted extra root'
        }},
        '已完成写入。'
      ],
      before: (agent) => {
        const definitions = ctx.tools.definitions(agent)
        const bash = definitions.find(definition => definition.name === 'bash')
        assert.ok(bash, '真实 Agent 必须能看到 bash 工具')
        assert.ok(bash.parameters?.properties?.command && bash.parameters?.properties?.description, 'bash 必须声明真实参数模式')
        assert.ok(Array.isArray(bash.parameters?.required) && bash.parameters.required.includes('command') && bash.parameters.required.includes('description'), 'bash 必须要求 command 与 description')
        agent.session.append('sandbox/mode', {mode: 'workspace-write'})
        assert.equal(service.overrideOf(agent.session), 'workspace-write', '真实 sandbox/mode 事件必须被策略服务读取')
        assert.equal(service.resolve({session: agent.session}).mode, 'workspace-write')
        grant = service.registerWritableRoot(agent.session, granted)
        assert.ok(extraRootsOf(service.resolve({session: agent.session})).includes(canonical(granted)), '注册的额外根必须进入真实解析策略')
      },
      after: (agent, result) => {
        const text = toolResultText(result.events)
        assert.ok(text.includes('gap-ok'), '授权根内的真实 bash 写入必须成功，实际: ' + text.slice(0, 600))
        assert.ok(!text.includes('[sandbox:'), '授权根写入不得被沙箱拒绝')
        assert.ok(existsSync(join(granted, 'probe.txt')), '真实沙箱进程必须在获准目录留下主机可见文件')
        assert.ok(JSON.stringify(result.requests).includes('gap-ok'), '工具结果必须作为真实反馈进入下一轮模型请求')
        const policy = service.resolve({session: agent.session})
        assert.equal(policy.mode, 'workspace-write')
        assert.ok(extraRootsOf(policy).includes(canonical(granted)))
      }
    })
    assert.ok(allowed.requests.length >= 2, '工具调用后必须产生真实后续模型请求')

    await runTask({
      prompt: '尝试写入未授权目录并报告真实结果。',
      responses: [
        {tool: 'bash', arguments: {
          command: `printf gap > ${JSON.stringify(join(denied, 'probe.txt'))}`,
          description: 'Attempt write outside the granted roots'
        }},
        '已完成尝试。'
      ],
      after: (agent, result) => {
        const text = toolResultText(result.events)
        assert.ok(text.includes(DENIAL_MARKER) || /read-only file system|permission denied/i.test(text), '未授权目录写入必须被真实沙箱拒绝，实际: ' + text.slice(0, 600))
        assert.equal(existsSync(join(denied, 'probe.txt')), false, '被拒绝的写入不得在主机留下文件')
        assert.equal(extraRootsOf(service.resolve({session: agent.session})).includes(canonical(denied)), false, '未注册目录不得出现在会话策略中')
      }
    })

    await runTask({
      prompt: '在只读策略下尝试写入工作区并报告真实结果。',
      responses: [
        {tool: 'bash', arguments: {
          command: `printf x > ${JSON.stringify(readOnlyTarget)}`,
          description: 'Attempt write under read-only mode'
        }},
        '已完成尝试。'
      ],
      before: (agent) => {
        agent.session.append('sandbox/mode', {mode: 'read-only'})
        assert.equal(service.overrideOf(agent.session), 'read-only', '真实 sandbox/mode 事件必须被策略服务读取')
        assert.equal(service.resolve({session: agent.session}).mode, 'read-only')
      },
      after: (agent, result) => {
        const text = toolResultText(result.events)
        assert.ok(text.includes('file access denied under read-only mode') || /read-only file system/i.test(text), '只读模式下真实写入必须被拒绝，实际: ' + text.slice(0, 600))
        assert.equal(existsSync(readOnlyTarget), false, '只读拒绝的写入不得落盘')
      }
    })
  } finally {
    try {
      grant?.()
    } catch {}
    rmSync(granted, {recursive: true, force: true})
    rmSync(denied, {recursive: true, force: true})
    rmSync(readOnlyTarget, {force: true})
  }
}