// LOCKED: false
/**
 * AutoBA 沙箱策略测试。
 *
 * 两层：
 *  1. node:test 纯函数测试（命令/路径判定、Docker 包装、扩展与 guard 的确定性）；
 *  2. runtimeCheck(ctx, assert)：在宿主真实 Profile 上断言已安装的 sandboxPolicy
 *     服务契约与执行 guard，不创建假 ctx、不重复 apply 本插件。
 *
 * 原生安装探针不带 metadata 调用 runtimeCheck，因此只有显式传入 role/entryId
 * 时才断言它们；独立检查路径会传入 {entryId, role}。
 *
 * 说明：不调用宿主内部方法 ctx.tools.checkGuards（其返回值为 ToolGuardDenial
 * 对象而非字符串，且用伪造 agent 调内部方法脆弱）。执行 seam 的拒绝/放行由
 * createExecutionGuard 的确定性单测覆盖；runtimeCheck 只断言真实 sandboxPolicy
 * 服务契约、命令/路径判定与 Docker 包装。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve as pathResolve } from 'node:path'
import {
  name,
  inject,
  SANDBOX_MODES,
  checkCommand,
  checkPath,
  buildDockerCommand,
  augmentSandboxPolicy,
  createExecutionGuard,
} from './index.mjs'

const WS = '/tmp/autoba-ws'

test('plugin metadata', () => {
  assert.equal(name, 'autoba-sandbox-policy')
  assert.deepEqual(inject, ['tools', 'sandboxPolicy'])
})

test('checkCommand denies empty and read-only', () => {
  assert.equal(checkCommand('', {}).allowed, false)
  assert.equal(checkCommand('   ', {}).reason, 'empty-command')
  assert.equal(checkCommand('ls data', { mode: 'read-only' }).reason, 'read-only-mode')
})

test('checkCommand allows everything in danger-full-access', () => {
  assert.equal(checkCommand('rm -rf /', { mode: 'danger-full-access' }).allowed, true)
})

test('checkCommand applies deny list before allow list', () => {
  const v = checkCommand('rm -rf data', { mode: 'workspace-write', workspaceRoot: WS })
  assert.equal(v.allowed, false)
  assert.equal(v.reason, 'denied-command:rm')
  assert.equal(
    checkCommand('unknowncmd arg', { mode: 'workspace-write', workspaceRoot: WS }).reason,
    'not-in-allowlist:unknowncmd',
  )
})

test('checkCommand rejects shell metacharacters', () => {
  assert.equal(
    checkCommand('ls; rm -rf data', { mode: 'workspace-write', workspaceRoot: WS }).reason,
    'shell-metacharacter',
  )
  assert.equal(
    checkCommand('cat $(echo x)', { mode: 'workspace-write', workspaceRoot: WS }).reason,
    'shell-metacharacter',
  )
})

test('checkCommand bounds absolute paths to the workspace and extra roots', () => {
  assert.equal(
    checkCommand('cat /etc/passwd', { mode: 'workspace-write', workspaceRoot: WS }).reason,
    'path-outside-workspace:/etc/passwd',
  )
  assert.equal(
    checkCommand(`cat ${WS}/data.txt`, { mode: 'workspace-write', workspaceRoot: WS }).allowed,
    true,
  )
  assert.equal(
    checkCommand('cat /tmp/x', { mode: 'workspace-write' }).reason,
    'absolute-path-without-workspace',
  )
  assert.equal(
    checkCommand('cat /data/extra/x', {
      mode: 'workspace-write', workspaceRoot: WS, additionalWritableRoots: ['/data/extra'],
    }).allowed,
    true,
  )
  assert.equal(checkCommand('ls data', { mode: 'workspace-write', workspaceRoot: WS }).allowed, true)
})

test('checkPath is deterministic', () => {
  assert.equal(checkPath('/etc/passwd', { mode: 'workspace-write', workspaceRoot: WS }).allowed, false)
  assert.equal(checkPath(`${WS}/a/b.txt`, { mode: 'workspace-write', workspaceRoot: WS }).allowed, true)
  assert.equal(checkPath('relative.txt', { mode: 'workspace-write' }).reason, 'no-workspace-root')
  assert.equal(checkPath(`${WS}/x`, { mode: 'read-only', workspaceRoot: WS }).allowed, false)
})

test('buildDockerCommand is deterministic and mounts the workspace', () => {
  const wrapped = buildDockerCommand('ls data', { workspaceRoot: WS })
  assert.ok(wrapped.startsWith('docker run --rm -i --network none'))
  assert.ok(wrapped.includes(`${WS}:/workspace`))
  assert.ok(wrapped.includes('-w /workspace'))
  assert.equal(wrapped, buildDockerCommand('ls data', { workspaceRoot: WS }))
  assert.notEqual(wrapped, buildDockerCommand('ls other', { workspaceRoot: WS }))
})

test('augmentSandboxPolicy preserves host fields and appends decisions', () => {
  const host = { resolve: () => ({ mode: 'workspace-write', workspaceRoot: WS }) }
  const ext = augmentSandboxPolicy(host)
  const policy = ext.resolve({ session: {}, mode: 'workspace-write' })
  assert.equal(policy.mode, 'workspace-write')
  assert.equal(policy.workspaceRoot, WS)
  assert.equal(policy.decision, undefined)
  assert.equal(ext.resolve({ session: {}, command: 'cat /etc/passwd' }).decision, 'deny')
  assert.equal(ext.resolve({ session: {}, command: 'ls data' }).decision, 'allow')
  assert.equal(ext.resolve({ session: {}, path: WS + '/a.txt' }).decision, 'allow')
  assert.ok(ext.buildDockerCommand('ls', { workspaceRoot: WS }).includes(`${WS}:/workspace`))
})

test('execution guard denies before dispatch and allows workspace reads', () => {
  const host = { resolve: () => ({ mode: 'workspace-write', workspaceRoot: WS }) }
  const guard = createExecutionGuard(host)
  const agent = { session: { id: 's1', header: { cwd: WS } } }
  assert.match(
    String(guard({ name: 'bash', arguments: { command: 'cat /etc/passwd' }, agent })),
    /path-outside-workspace/,
  )
  assert.equal(guard({ name: 'bash', arguments: { command: 'head -2 data.txt' }, agent }), undefined)
  assert.equal(guard({ name: 'bash', arguments: { command: 'ls' } }), undefined)
  assert.match(
    String(guard({ name: 'write', arguments: { file_path: '/etc/passwd' }, agent })),
    /path-outside-workspace/,
  )
})

function requireService(ctx, check) {
  check.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get 必须可用')
  const svc = ctx.reflect.get('sandboxPolicy')
  check.ok(svc && typeof svc === 'object', '真实 Profile 中必须已安装 sandboxPolicy 服务')
  check.equal(typeof svc.resolve, 'function', 'sandboxPolicy.resolve 必须可调用')
  check.equal(typeof svc.overrideOf, 'function', 'sandboxPolicy.overrideOf 必须可调用')
  check.equal(typeof svc.registerWritableRoot, 'function', 'sandboxPolicy.registerWritableRoot 必须可调用')
  check.equal(typeof svc.buildDockerCommand, 'function', '本 Entry 必须补齐 buildDockerCommand')
  return svc
}

/**
 * 在传入的真实宿主上做行为断言。
 *
 * @param {object} ctx 真实 Cordis Context（已安装本插件与 dsh-sandbox-policy）。
 * @param {typeof import('node:assert/strict')} check
 * @param {{entryId?: string, role?: string}} [metadata]
 */
export async function runtimeCheck(ctx, check, metadata) {
  const meta = metadata && typeof metadata === 'object' ? metadata : {}
  if (meta.role !== undefined) {
    check.equal(meta.role, 'permissions', '本 Entry 必须以 permissions 角色执行')
  }
  if (meta.entryId !== undefined) {
    check.equal(typeof meta.entryId, 'string', 'entryId 必须是字符串')
  }
  const svc = requireService(ctx, check)

  const ws = mkdtempSync(join(tmpdir(), 'autoba-policy-ws-'))
  const extra = mkdtempSync(join(tmpdir(), 'autoba-policy-extra-'))
  try {
    const session = ctx.sessions.create(undefined, { meta: { cwd: ws } })
    check.equal(pathResolve(session.header.cwd), pathResolve(ws), '会话 cwd 必须成为工作区边界')

    // 宿主契约：workspace-write 边界来自会话 cwd；显式 mode 覆盖优先。
    const base = svc.resolve({ session })
    check.ok(SANDBOX_MODES.includes(base.mode), `resolve 必须返回合法 mode，实际 ${String(base.mode)}`)
    check.equal(pathResolve(base.workspaceRoot), pathResolve(ws), 'workspaceRoot 必须等于会话 cwd')
    check.equal(svc.resolve({ session, mode: 'read-only' }).mode, 'read-only')
    check.equal(svc.resolve({ session, mode: 'danger-full-access' }).mode, 'danger-full-access')

    // sandbox/mode 会话日志驱动 resolve 与 overrideOf。
    session.append('sandbox/mode', { mode: 'read-only' })
    check.equal(svc.resolve({ session }).mode, 'read-only')
    check.equal(svc.overrideOf(session), 'read-only')
    session.append('sandbox/mode', { mode: 'workspace-write' })
    check.equal(svc.resolve({ session }).mode, 'workspace-write')

    // 可写根注册/撤销，以及相对路径拒绝。
    const dispose = svc.registerWritableRoot(session, extra)
    check.equal(typeof dispose, 'function', 'registerWritableRoot 必须返回撤销函数')
    const withRoot = svc.resolve({ session })
    check.ok(
      (withRoot.additionalWritableRoots || []).map((r) => pathResolve(r)).includes(pathResolve(extra)),
      '注册后可写根必须出现在 resolve 结果中',
    )
    dispose()
    check.ok(
      !(svc.resolve({ session }).additionalWritableRoots || [])
        .map((r) => pathResolve(r)).includes(pathResolve(extra)),
      '撤销后可写根必须从 resolve 结果中移除',
    )
    let relThrew = false
    try {
      svc.registerWritableRoot(session, 'relative/dir')
    } catch {
      relThrew = true
    }
    check.equal(relThrew, true, 'registerWritableRoot 必须拒绝相对路径')

    // 确定性命令/路径判定（论文 §2.7）。
    check.equal(svc.resolve({ session, mode: 'workspace-write', command: 'cat /etc/passwd' }).decision, 'deny')
    check.match(String(svc.resolve({ session, mode: 'workspace-write', command: 'cat /etc/passwd' }).reason), /path|outside|workspace|denied/i)
    check.equal(svc.resolve({ session, mode: 'workspace-write', command: 'rm -rf data' }).decision, 'deny')
    check.match(String(svc.resolve({ session, mode: 'workspace-write', command: 'rm -rf data' }).reason), /rm|denied|blacklist|denylist/i)
    check.equal(svc.resolve({ session, mode: 'workspace-write', command: 'ls; rm -rf data' }).decision, 'deny')
    check.match(String(svc.resolve({ session, mode: 'workspace-write', command: 'ls; rm -rf data' }).reason), /metachar|shell|denied/i)
    check.equal(svc.resolve({ session, mode: 'read-only', command: 'ls data' }).decision, 'deny')
    check.equal(svc.resolve({ session, mode: 'workspace-write', command: 'ls data' }).decision, 'allow')
    check.equal(svc.resolve({ session, mode: 'workspace-write', command: `head -2 ${join(ws, 'x.txt')}` }).decision, 'allow')
    check.equal(svc.resolve({ session, mode: 'workspace-write', command: 'unknowncmd arg' }).decision, 'deny')
    check.equal(svc.resolve({ session, mode: 'workspace-write', path: '/etc/passwd' }).decision, 'deny')
    check.equal(svc.resolve({ session, mode: 'workspace-write', path: join(ws, 'a/b.txt') }).decision, 'allow')

    // Docker 隔离包装命令（确定性，不实际启动容器）。
    const wrapped = svc.buildDockerCommand('ls data', { workspaceRoot: ws })
    check.match(wrapped, /^docker run --rm -i --network none/)
    check.ok(wrapped.includes(`${ws}:/workspace`), 'Docker 包装必须挂载工作区')
    check.ok(wrapped.includes('-w /workspace'), 'Docker 包装必须设置工作目录')
    check.equal(wrapped, svc.buildDockerCommand('ls data', { workspaceRoot: ws }))
    check.notEqual(svc.buildDockerCommand('ls other', { workspaceRoot: ws }), wrapped)

    // 真实服务在判定之后仍可解析，且边界未漂移。
    const after = svc.resolve({ session })
    check.equal(after.mode, 'workspace-write')
    check.equal(pathResolve(after.workspaceRoot), pathResolve(ws))
  } finally {
    rmSync(ws, { recursive: true, force: true })
    rmSync(extra, { recursive: true, force: true })
  }
}
