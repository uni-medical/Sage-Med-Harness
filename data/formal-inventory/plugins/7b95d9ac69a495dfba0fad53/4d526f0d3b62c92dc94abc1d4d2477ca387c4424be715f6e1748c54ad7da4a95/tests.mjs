// LOCKED: false
// LOCKED: false
/**
 * phdsrcpolicy 自测。
 *
 * 两部分：
 * 1. `node:test` 纯函数/服务单测：确定性裁决、原生契约形状、可写根与模式覆盖。
 * 2. `runtimeCheck(ctx, assert)`：在真实 DSH 宿主上下文中读取已安装的
 *    `sandboxPolicy` 服务（`ctx.reflect.get`），用真实 session 验证原生契约与
 *    来源策略落地；**不再次 apply 插件**（重复注册会破坏宿主服务）。
 */
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  decideSourceRole,
  decideAccess,
  decideMode,
  sandboxModeTransition,
} from './index.mjs';

const MODES = ['read-only', 'workspace-write', 'danger-full-access'];

test('exports expected metadata', () => {
  assert.equal(name, 'phdsrcpolicy');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
  assert.equal(typeof sandboxModeTransition, 'function');
});

test('decideSourceRole: default role when no advisory', () => {
  const out = decideSourceRole({}, { sourceKey: 'a' });
  assert.equal(out.role, 'collection');
  assert.equal(out.advisoryApplied, false);
});

test('decideSourceRole: advisory below threshold ignored', () => {
  const out = decideSourceRole({ advisoryMinConfidence: 0.8 }, {
    sourceKey: 'a',
    declaredRole: 'collection',
    advisory: { role: 'excluded', confidence: 0.3 },
  });
  assert.equal(out.role, 'collection');
  assert.equal(out.advisoryApplied, false);
});

test('decideSourceRole: advisory downgrade applied', () => {
  const out = decideSourceRole({}, {
    sourceKey: 'a',
    declaredRole: 'collection',
    advisory: { role: 'context', confidence: 0.9 },
  });
  assert.equal(out.role, 'context');
  assert.equal(out.advisoryApplied, true);
  assert.equal(out.decidedBy, 'advisory-downgrade');
});

test('decideSourceRole: advisory upgrade blocked by default', () => {
  const out = decideSourceRole({}, {
    sourceKey: 'a',
    declaredRole: 'context',
    advisory: { role: 'collection', confidence: 0.99 },
  });
  assert.equal(out.role, 'context');
  assert.equal(out.advisoryApplied, false);
});

test('decideSourceRole: advisory upgrade allowed when policy permits', () => {
  const out = decideSourceRole({ advisoryCanUpgrade: true }, {
    sourceKey: 'a',
    declaredRole: 'context',
    advisory: { role: 'collection', confidence: 0.99 },
  });
  assert.equal(out.role, 'collection');
  assert.equal(out.advisoryApplied, true);
});

test('decideSourceRole: invalid advisory role ignored', () => {
  const out = decideSourceRole({}, {
    sourceKey: 'a',
    declaredRole: 'supporting',
    advisory: { role: 'nonsense', confidence: 0.9 },
  });
  assert.equal(out.role, 'supporting');
  assert.equal(out.advisoryApplied, false);
});

test('decideSourceRole: threshold is inclusive', () => {
  const out = decideSourceRole({ advisoryMinConfidence: 0.5 }, {
    sourceKey: 'a',
    declaredRole: 'collection',
    advisory: { role: 'excluded', confidence: 0.5 },
  });
  assert.equal(out.role, 'excluded');
  assert.equal(out.advisoryApplied, true);
});

test('decideAccess: reserved-external blocked from collection', () => {
  const out = decideAccess({}, 'reserved-external', 'collect');
  assert.equal(out.allowed, false);
  assert.equal(out.reason, 'reserved-external-blocked');
});

test('decideAccess: reserved-external allowed for external compare', () => {
  const out = decideAccess({}, 'reserved-external', 'external-compare');
  assert.equal(out.allowed, true);
});

test('decideAccess: context role blocked from collection by default', () => {
  const out = decideAccess({}, 'context', 'collect');
  assert.equal(out.allowed, false);
});

test('decideAccess: context role allowed for context access', () => {
  const out = decideAccess({}, 'context', 'context');
  assert.equal(out.allowed, true);
});

test('decideAccess: excluded blocked for read', () => {
  const out = decideAccess({}, 'excluded', 'read');
  assert.equal(out.allowed, false);
});

test('decideAccess: collection and supporting may collect and read', () => {
  for (const role of ['collection', 'supporting']) {
    assert.equal(decideAccess({}, role, 'collect').allowed, true, `${role} collect`);
    assert.equal(decideAccess({}, role, 'context').allowed, true, `${role} context`);
    assert.equal(decideAccess({}, role, 'read').allowed, true, `${role} read`);
  }
});

test('decideAccess: invalid role rejected', () => {
  const out = decideAccess({}, 'bogus', 'read');
  assert.equal(out.allowed, false);
  assert.equal(out.reason, 'invalid-role');
});

test('decideAccess: invalid access rejected', () => {
  const out = decideAccess({}, 'collection', 'bogus');
  assert.equal(out.allowed, false);
  assert.equal(out.reason, 'invalid-access');
});

test('decideMode: collect by collection/supporting is workspace-write', () => {
  assert.equal(decideMode({}, { access: 'collect', role: 'collection' }).mode, 'workspace-write');
  assert.equal(decideMode({}, { access: 'collect', role: 'supporting' }).mode, 'workspace-write');
});

test('decideMode: collect by non-collecting roles is read-only', () => {
  for (const role of ['context', 'reserved-external', 'excluded']) {
    assert.equal(decideMode({}, { access: 'collect', role }).mode, 'read-only', role);
  }
});

test('decideMode: read-class access is read-only', () => {
  assert.equal(decideMode({}, { access: 'read' }).mode, 'read-only');
  assert.equal(decideMode({}, { access: 'context', role: 'collection' }).mode, 'read-only');
  assert.equal(decideMode({}, { access: 'external-compare', role: 'reserved-external' }).mode, 'read-only');
});

test('decideMode: danger-full-access is never granted', () => {
  assert.equal(decideMode({}, { access: 'collect', role: 'collection', mode: 'danger-full-access' }).mode, 'read-only');
  assert.equal(decideMode({}, { mode: 'danger-full-access' }).mode, 'read-only');
});

test('sandboxModeTransition: unrelated events keep the same reference', () => {
  const state = 'read-only';
  assert.equal(sandboxModeTransition(state, { type: 'tool/result', data: {} }), state);
  assert.equal(sandboxModeTransition(state, null), state);
  assert.equal(sandboxModeTransition(state, 'not-an-event'), state);
});

test('sandboxModeTransition: sandbox/mode sets the latest mode', () => {
  assert.equal(sandboxModeTransition(null, { type: 'sandbox/mode', data: { mode: 'workspace-write' } }), 'workspace-write');
  assert.equal(sandboxModeTransition('workspace-write', { type: 'sandbox/mode', data: { mode: 'read-only' } }), 'read-only');
});

test('sandboxModeTransition: invalid mode keeps previous state', () => {
  assert.equal(sandboxModeTransition('read-only', { type: 'sandbox/mode', data: { mode: 'root' } }), 'read-only');
});

/** 最小插件上下文替身：只提供 apply 需要的 provide/inject，不伪造宿主服务。 */
function createPlugContext() {
  const provided = [];
  return {
    provided,
    provide(serviceName, value) {
      provided.push({ serviceName, value });
    },
    inject() {
      return () => {};
    },
    effect() {
      return () => {};
    },
  };
}

function install(config) {
  const ctx = createPlugContext();
  const service = apply(ctx, config);
  return { ctx, service };
}

function createFakeSession(cwd) {
  return { id: 'session-' + Math.random().toString(16).slice(2), header: { cwd }, append() {} };
}

test('service: exposes the native sandboxPolicy surface', () => {
  const { ctx, service } = install({});
  assert.equal(ctx.provided.length, 1);
  assert.equal(ctx.provided[0].serviceName, 'sandboxPolicy');
  assert.equal(ctx.provided[0].value, service);
  assert.ok(MODES.includes(service.defaultMode), `defaultMode ${service.defaultMode}`);
  assert.equal(service.defaultMode, 'read-only', '部署默认必须是最小权限 read-only');
  assert.equal(typeof service.resolve, 'function');
  assert.equal(typeof service.overrideOf, 'function');
  assert.equal(typeof service.registerWritableRoot, 'function');
  assert.equal(typeof service.evaluateSource, 'function');
  assert.equal(typeof service.checkAccess, 'function');
});

test('service: standing policy without source context stays read-only', () => {
  const { service } = install({});
  const session = createFakeSession(path.resolve('/tmp/phdsrcpolicy-unit-standing'));
  assert.equal(service.resolve({ session }).mode, 'read-only');
  assert.equal(service.resolve({ session }).workspaceRoot, session.header.cwd);
});

test('service: explicit source decision is not clamped by the deployment default', () => {
  const { service } = install({});
  const session = createFakeSession(path.resolve('/tmp/phdsrcpolicy-unit-legit'));
  assert.equal(service.resolve({ session, access: 'collect', role: 'collection' }).mode, 'workspace-write');
  assert.equal(service.resolve({ session, access: 'collect', role: 'supporting' }).mode, 'workspace-write');
});

test('service: source decisions govern mode, explicit request mode only tightens', () => {
  const { service } = install({});
  const session = createFakeSession(path.resolve('/tmp/phdsrcpolicy-unit-cap'));
  session.append = () => {};
  service.setOverride(session, 'read-only');
  // 来源判定是本次操作的模式依据，粗粒度会话覆盖不构成下限。
  assert.equal(service.resolve({ session, access: 'collect', role: 'collection' }).mode, 'workspace-write');
  // 显式请求（审批结果）可以收紧，绝不放大。
  assert.equal(service.resolve({ session, access: 'collect', role: 'collection', mode: 'read-only' }).mode, 'read-only');
  assert.equal(service.resolve({ session, access: 'collect', role: 'reserved-external' }).mode, 'read-only');
  // 无来源判定时，会话覆盖仍然生效。
  assert.equal(service.resolve({ session }).mode, 'read-only');
  assert.equal(service.resolve({ session, mode: 'workspace-write' }).mode, 'workspace-write');
});

test('service: agentless resolve stays absolute and uses the deployment mode', () => {
  const { service } = install({});
  const result = service.resolve();
  assert.equal(path.isAbsolute(result.workspaceRoot), true);
  assert.ok(MODES.includes(result.mode));
  assert.equal(result.mode, service.defaultMode);
  assert.equal(result.additionalWritableRoots, undefined);
});

test('service: resolve uses the session cwd as workspace root', () => {
  const { service } = install({});
  const session = createFakeSession(path.resolve('/tmp/phdsrcpolicy-unit-session'));
  const read = service.resolve({ session, access: 'read' });
  assert.equal(read.mode, 'read-only');
  assert.equal(read.workspaceRoot, session.header.cwd);
  const collect = service.resolve({ session, access: 'collect', role: 'collection' });
  assert.equal(collect.mode, 'workspace-write');
  const reserved = service.resolve({ session, access: 'collect', role: 'reserved-external', mode: 'danger-full-access' });
  assert.equal(reserved.mode, 'read-only');
});

test('service: overrideOf follows explicit mode overrides and resolve honours them', () => {
  const { service } = install({});
  const session = createFakeSession(path.resolve('/tmp/phdsrcpolicy-unit-override'));
  assert.equal(service.overrideOf(session), undefined);
  service.setOverride(session, 'workspace-write');
  assert.equal(service.overrideOf(session), 'workspace-write');
  assert.equal(service.resolve({ session }).mode, 'workspace-write');
  service.setOverride(session, 'read-only');
  assert.equal(service.overrideOf(session), 'read-only');
  assert.equal(service.resolve({ session }).mode, 'read-only');
  service.clearOverride(session);
  assert.equal(service.overrideOf(session), undefined);
  assert.equal(service.resolve({ session }).mode, service.defaultMode);
});

test('service: registerWritableRoot grants, ignores the default workspace, and revokes', () => {
  const { service } = install({});
  const cwd = path.resolve('/tmp/phdsrcpolicy-unit-roots/work');
  const session = createFakeSession(cwd);
  const outside1 = path.resolve('/tmp/phdsrcpolicy-unit-roots/one');
  const outside2 = path.resolve('/tmp/phdsrcpolicy-unit-roots/two');

  const revoke1 = service.registerWritableRoot(session, outside1);
  assert.equal(typeof revoke1, 'function');
  assert.deepEqual(service.resolve({ session, access: 'read' }).additionalWritableRoots, [outside1]);

  const revoke2 = service.registerWritableRoot(session, outside2);
  assert.deepEqual(service.resolve({ session, access: 'read' }).additionalWritableRoots, [outside1, outside2]);

  const revokeInside = service.registerWritableRoot(session, path.join(cwd, 'inside'));
  assert.equal(typeof revokeInside, 'function');
  assert.deepEqual(service.resolve({ session, access: 'read' }).additionalWritableRoots, [outside1, outside2]);

  revoke1();
  revoke2();
  assert.equal(service.resolve({ session, access: 'read' }).additionalWritableRoots, undefined);

  assert.throws(() => service.registerWritableRoot(session, ''), TypeError);
  assert.throws(() => service.registerWritableRoot(session, 'relative/probe'), TypeError);
  assert.throws(() => service.registerWritableRoot(null, outside1), TypeError);
});

test('service: registrations are per session', () => {
  const { service } = install({});
  const a = createFakeSession(path.resolve('/tmp/phdsrcpolicy-unit-scope/a'));
  const b = createFakeSession(path.resolve('/tmp/phdsrcpolicy-unit-scope/b'));
  const outside = path.resolve('/tmp/phdsrcpolicy-unit-scope/outside');
  service.registerWritableRoot(a, outside);
  assert.deepEqual(service.resolve({ session: a, access: 'read' }).additionalWritableRoots, [outside]);
  assert.equal(service.resolve({ session: b, access: 'read' }).additionalWritableRoots, undefined);
});

test('service: policy default role is configured through config.policy', () => {
  const { service } = install({
    policy: { defaultRole: 'excluded', advisoryMinConfidence: 0.9 },
  });
  assert.equal(service.getPolicy().defaultRole, 'excluded');
  assert.equal(service.getPolicy().advisoryMinConfidence, 0.9);
  const decision = service.evaluateSource({ sourceKey: 'b' });
  assert.equal(decision.role, 'excluded');
});

test('service: audit log records real decisions', () => {
  const { service } = install({});
  const session = createFakeSession(path.resolve('/tmp/phdsrcpolicy-unit-audit'));
  service.resolve({ session, access: 'read' });
  service.registerWritableRoot(session, path.resolve('/tmp/phdsrcpolicy-unit-audit-outside'));
  const log = service.getAuditLog();
  assert.ok(log.length > 0);
  assert.ok(log.some((entry) => entry.kind === 'resolve'));
  assert.ok(log.some((entry) => entry.kind === 'register-writable-root'));
});

test('apply: rejects invalid contexts and roots', () => {
  assert.throws(() => apply(null, {}), TypeError);
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(createPlugContext(), { workspaceRoot: 'relative' }), TypeError);
});

/**
 * 真实宿主自测：在已安装插件的 DSH 上下文中验证契约，不重新 apply。
 * @param {object} ctx - 真实 DSH 上下文。
 * @param {object} assert - 宿主注入的断言实现（node:assert 兼容）。
 * @param {object} [meta] - 检查上下文元数据。
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 需要真实 DSH 上下文');
  assert.equal(typeof ctx.sessions, 'object', '真实宿主必须提供 ctx.sessions');
  assert.equal(typeof ctx.reflect, 'object', '真实宿主必须提供 ctx.reflect');

  const service = ctx.reflect.get('sandboxPolicy');
  assert.ok(service && typeof service === 'object', 'ctx.reflect.get("sandboxPolicy") 必须返回已安装服务');

  assert.equal(typeof service.resolve, 'function', 'resolve 必须是函数');
  assert.equal(typeof service.overrideOf, 'function', 'overrideOf 必须是函数');
  assert.equal(typeof service.registerWritableRoot, 'function', 'registerWritableRoot 必须是函数');
  assert.equal(typeof service.evaluateSource, 'function', 'evaluateSource 必须是函数');
  assert.equal(typeof service.checkAccess, 'function', 'checkAccess 必须是函数');
  assert.ok(MODES.includes(service.defaultMode), `defaultMode 必须是原生 SandboxMode；实际 ${String(service.defaultMode)}`);

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && session.header, 'ctx.sessions.create 必须返回真实 session');
  assert.equal(session.header.cwd, process.cwd(), 'session cwd 必须是真实工作目录');

  // 原生契约：read 类访问只读、采集类在工作区内可写。
  assert.deepEqual(
    { mode: service.resolve({ session, access: 'read' }).mode, root: service.resolve({ session, access: 'read' }).workspaceRoot },
    { mode: 'read-only', root: session.header.cwd },
    'read 访问必须是 read-only 且边界为 session cwd',
  );
  assert.equal(service.resolve({ session, access: 'collect', role: 'collection' }).mode, 'workspace-write');
  assert.equal(service.resolve({ session, access: 'collect', role: 'supporting' }).mode, 'workspace-write');
  for (const role of ['context', 'reserved-external', 'excluded']) {
    assert.equal(service.resolve({ session, access: 'collect', role }).mode, 'read-only', `${role} 不得采集`);
  }
  assert.equal(
    service.resolve({ session, access: 'collect', role: 'reserved-external', mode: 'danger-full-access' }).mode,
    'read-only',
    '显式 danger-full-access 不得绕过来源策略',
  );

  // 来源裁决：只降不升。
  const downgraded = service.evaluateSource({
    sourceKey: 'self:chain',
    declaredRole: 'collection',
    advisory: { role: 'excluded', confidence: 0.9 },
  });
  assert.equal(downgraded.role, 'excluded');
  assert.equal(downgraded.advisoryApplied, true);
  assert.equal(service.checkAccess(downgraded.role, 'collect').allowed, false);
  assert.equal(service.resolve({ session, access: 'collect', role: downgraded.role }).mode, 'read-only');
  const blocked = service.evaluateSource({
    sourceKey: 'self:upgrade',
    declaredRole: 'context',
    advisory: { role: 'collection', confidence: 0.99 },
  });
  assert.equal(blocked.role, 'context');
  assert.equal(blocked.advisoryApplied, false);
  assert.equal(service.checkAccess('reserved-external', 'collect').allowed, false);
  assert.equal(service.checkAccess('excluded', 'read').allowed, false);
  assert.equal(service.checkAccess('not-a-role', 'collect').allowed, false);

  // 可写根：外部目录显式登记、默认工作区内不重复、撤销后清空。
  const outside = path.join(path.dirname(process.cwd()), `phdsrcpolicy-selftest-outside-${process.pid}`);
  const revoke = service.registerWritableRoot(session, outside);
  assert.equal(typeof revoke, 'function');
  assert.deepEqual(service.resolve({ session, access: 'read' }).additionalWritableRoots, [outside]);
  const revokeInside = service.registerWritableRoot(session, path.join(session.header.cwd, 'phdsrcpolicy-selftest-inside'));
  assert.equal(typeof revokeInside, 'function');
  assert.deepEqual(service.resolve({ session, access: 'read' }).additionalWritableRoots, [outside]);
  revoke();
  assert.equal(service.resolve({ session, access: 'read' }).additionalWritableRoots, undefined);
  assert.throws(() => service.registerWritableRoot(session, ''), '空目录必须拒绝');
  assert.throws(() => service.registerWritableRoot(session, 'relative/probe'), '相对路径必须拒绝');
  assert.throws(() => service.registerWritableRoot(null, outside), '缺少 session 必须拒绝');

  // 无 session 的调用仍有绝对回退根与合法模式。
  const agentless = service.resolve();
  assert.equal(path.isAbsolute(agentless.workspaceRoot), true, 'agentless workspaceRoot 必须是绝对路径');
  assert.ok(MODES.includes(agentless.mode), 'agentless mode 必须是原生 SandboxMode');

  // 原生 sandbox/mode 事件驱动 overrideOf 与 resolve。
  const modeSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(service.overrideOf(modeSession), undefined, '无 sandbox/mode 事件时 overrideOf 必须为空');
  modeSession.append('sandbox/mode', { mode: 'workspace-write' });
  assert.equal(service.overrideOf(modeSession), 'workspace-write', 'overrideOf 必须返回原生 SandboxMode 字符串');
  const afterWrite = service.resolve({ session: modeSession });
  assert.equal(afterWrite.mode, 'workspace-write', '最新会话模式必须参与 resolve');
  assert.equal(afterWrite.workspaceRoot, modeSession.header.cwd);
  modeSession.append('sandbox/mode', { mode: 'read-only' });
  assert.equal(service.overrideOf(modeSession), 'read-only', 'overrideOf 必须跟随最新 sandbox/mode 事件');
  assert.equal(service.resolve({ session: modeSession }).mode, 'read-only');

  // 审计日志保留真实决策。
  const log = service.getAuditLog();
  assert.ok(Array.isArray(log) && log.length > 0, '审计日志必须记录真实决策');
  assert.ok(log.some((entry) => entry.kind === 'resolve'), '审计日志必须包含 resolve');
}