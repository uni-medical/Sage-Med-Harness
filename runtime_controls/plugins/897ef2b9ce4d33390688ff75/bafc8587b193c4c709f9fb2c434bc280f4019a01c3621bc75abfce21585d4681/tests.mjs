// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  createPermissionsService,
  normalizePolicy,
  topicMatches,
  checkAuthenticated,
  checkRoleAction,
  checkDeviceCommand,
  checkScope,
  checkSensorAccess,
  checkEdgeResidency,
} from './index.mjs';

const PREFIX = 'dartPermissions';

test('exports name and inject', () => {
  assert.equal(name, 'dart-permissions');
  assert.deepEqual(inject, ['systemPrompt', 'tools']);
});

test('topicMatches exact and wildcards', () => {
  assert.equal(topicMatches('a/b/c', 'a/b/c'), true);
  assert.equal(topicMatches('a/b/c', 'a/b/d'), false);
  assert.equal(topicMatches('a/+/c', 'a/x/c'), true);
  assert.equal(topicMatches('a/+/c', 'a/x/y/c'), false);
  assert.equal(topicMatches('a/#', 'a/b/c/d'), true);
  assert.equal(topicMatches('a/#', 'b/c'), false);
  assert.equal(topicMatches('a/b', 'a/b/c'), false);
  assert.equal(topicMatches('', 'a'), false);
  assert.equal(topicMatches('a/b', null), false);
});

test('checkAuthenticated rejects missing and revoked', () => {
  assert.equal(checkAuthenticated(null).ok, false);
  assert.equal(checkAuthenticated({}).code, 'UNAUTHENTICATED');
  assert.equal(checkAuthenticated({ userId: 'u1', revoked: true }).code, 'REVOKED');
  assert.equal(checkAuthenticated({ userId: 'u1' }).ok, true);
  assert.equal(checkAuthenticated(null, { requireAuth: false }).ok, true);
});

test('checkRoleAction deny by default', () => {
  const roles = new Map([['therapist', new Set(['read:progress'])]]);
  assert.equal(checkRoleAction(roles, 'therapist', 'read:progress').ok, true);
  assert.equal(checkRoleAction(roles, 'therapist', 'write:progress').code, 'FORBIDDEN');
  assert.equal(checkRoleAction(roles, 'student', 'read:progress').code, 'UNKNOWN_ROLE');
  assert.equal(checkRoleAction(roles, '', 'read:progress').code, 'NO_ROLE');
});

test('checkDeviceCommand enforces grants and revocation', () => {
  const cred = {
    deviceId: 'd1',
    deploymentId: 'dep1',
    grants: [{ op: 'publish', topic: 'dep1/d1/cmd/#' }, { op: 'subscribe', topic: 'dep1/d1/status' }],
  };
  assert.equal(checkDeviceCommand(cred, { op: 'publish', topic: 'dep1/d1/cmd/speak' }).ok, true);
  assert.equal(checkDeviceCommand(cred, { op: 'publish', topic: 'dep2/d1/cmd/speak' }).code, 'TOPIC_DENIED');
  assert.equal(checkDeviceCommand(cred, { op: 'subscribe', topic: 'dep1/d1/status' }).ok, true);
  assert.equal(checkDeviceCommand(cred, { op: 'subscribe', topic: 'dep1/d1/cmd/speak' }).code, 'TOPIC_DENIED');
  assert.equal(checkDeviceCommand(cred, { op: 'delete', topic: 'dep1/d1/cmd/speak' }).code, 'BAD_OP');
  assert.equal(checkDeviceCommand({ ...cred, revoked: true }, { op: 'publish', topic: 'dep1/d1/cmd/x' }).code, 'REVOKED');
  assert.equal(checkDeviceCommand({ deviceId: 'd1', deploymentId: 'dep1', grants: [] }, { op: 'publish', topic: 'x' }).code, 'NO_GRANTS');
  assert.equal(checkDeviceCommand(null, {}).code, 'NO_CREDENTIAL');
});

test('checkScope isolates user/device/deployment', () => {
  const subject = { userId: 'u1', deviceId: 'd1', deploymentId: 'dep1' };
  assert.equal(checkScope(subject, { userId: 'u1' }).ok, true);
  assert.equal(checkScope(subject, { userId: 'u2' }).code, 'SCOPE_MISMATCH');
  assert.equal(checkScope(subject, { deviceId: 'd2' }).code, 'SCOPE_MISMATCH');
  assert.equal(checkScope(subject, { deploymentId: 'dep2' }).code, 'SCOPE_MISMATCH');
  assert.equal(checkScope(null, {}).code, 'UNAUTHENTICATED');
});

test('checkSensorAccess requires grant and activity', () => {
  const sensors = new Map([['camera', { granted: true, activities: ['act1'] }], ['microphone', { granted: false, activities: ['act1'] }]]);
  assert.equal(checkSensorAccess(sensors, 'camera', 'act1').ok, true);
  assert.equal(checkSensorAccess(sensors, 'camera', 'act2').code, 'ACTIVITY_NOT_ALLOWED');
  assert.equal(checkSensorAccess(sensors, 'microphone', 'act1').code, 'SENSOR_NOT_GRANTED');
  assert.equal(checkSensorAccess(sensors, 'lidar', 'act1').code, 'UNKNOWN_SENSOR');
  assert.equal(checkSensorAccess(sensors, 'camera', '').code, 'NO_ACTIVITY');
});

test('checkEdgeResidency forces sensitive data to cloud', () => {
  const policy = { allowedOnEdge: ['settings'], cloudOnly: ['video'] };
  assert.equal(checkEdgeResidency(policy, 'settings').ok, true);
  assert.equal(checkEdgeResidency(policy, 'video').code, 'CLOUD_ONLY');
  assert.equal(checkEdgeResidency(policy, 'audio').code, 'CLOUD_ONLY');
  assert.equal(checkEdgeResidency(policy, 'unknown').code, 'NOT_ALLOWED_ON_EDGE');
  assert.equal(checkEdgeResidency(policy, '').code, 'NO_DATA_KIND');
});

test('strategy: normalizePolicy drops unknown fields and keeps deny-by-default', () => {
  const p = normalizePolicy({ roles: { student: ['read:activity', 42] }, sensors: { lidar: { granted: true } }, edgePolicy: null });
  assert.deepEqual([...p.roles.keys()], ['student']);
  assert.deepEqual([...p.roles.get('student')], ['read:activity']);
  assert.equal(p.sensors.size, 0);
  assert.deepEqual(p.edge, { allowedOnEdge: [], cloudOnly: [] });
  assert.equal(p.requireAuth, true);
});

test('service: configure replaces the active policy in memory', () => {
  const svc = createPermissionsService();
  // 空策略：授权路径默认拒绝。
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'student' }, 'read:activity').code, 'UNKNOWN_ROLE');

  svc.configure({
    roles: { student: ['read:activity', 'tool:bash'] },
    sensors: { camera: { granted: true, activities: ['act-cam'] } },
    edgePolicy: { allowedOnEdge: ['settings'], cloudOnly: ['video'] },
  });
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'student' }, 'read:activity').ok, true);
  assert.equal(svc.authorizeAccess(null, 'read:activity').code, 'UNAUTHENTICATED');
  assert.equal(svc.authorizeSensor('camera', 'act-cam').ok, true);
  assert.equal(svc.authorizeEdgeStorage('settings').ok, true);

  svc.setPolicy({
    roles: { therapist: ['read:progress'] },
    sensors: { microphone: { granted: true, activities: ['act-voice'] } },
    edgePolicy: { allowedOnEdge: [], cloudOnly: ['audio'] },
  });
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'student' }, 'read:activity').code, 'UNKNOWN_ROLE');
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'therapist' }, 'read:progress').ok, true);
  assert.equal(svc.authorizeSensor('camera', 'act-cam').code, 'SENSOR_NOT_CONFIGURED');
  assert.equal(svc.authorizeSensor('microphone', 'act-voice').ok, true);
  assert.deepEqual(svc.policySummary().roles, ['therapist']);
  assert.deepEqual(svc.policySummary().sensors, ['microphone']);
});

test('service: prompt context text follows the current policy without stale entries', () => {
  const svc = createPermissionsService({
    roles: { student: ['read:activity'] },
    sensors: { camera: { granted: true, activities: ['act-cam'] } },
    edgePolicy: { allowedOnEdge: ['settings'], cloudOnly: ['video'] },
  });
  const before = svc.policyContextText();
  assert.ok(before.includes('student'));
  assert.ok(before.includes('camera'));
  assert.ok(before.includes('video'));

  svc.configure({
    roles: { therapist: ['read:progress'] },
    sensors: { microphone: { granted: true, activities: ['act-voice'] } },
    edgePolicy: { allowedOnEdge: [], cloudOnly: ['audio'] },
  });
  const after = svc.policyContextText();
  assert.ok(after.includes('therapist'));
  assert.ok(after.includes('audio'));
  assert.equal(after.includes('camera'), false);
});

test('service: host agent identity resolves bindings and the unscoped slot', () => {
  const svc = createPermissionsService({ roles: { student: ['tool:bash'] } });
  const execution = { name: 'bash', agent: { id: 'host-A' }, arguments: {} };

  assert.ok(svc.guardExecution(execution).reason.includes('UNAUTHENTICATED'), 'unbound host agent must be denied');
  assert.equal(svc.bindSessionSubject(undefined, { userId: 'u1', role: 'student' }), true);
  assert.equal(svc.guardExecution(execution), undefined, 'unscoped binding must gate the first host agent');
  assert.ok(svc.guardExecution({ name: 'bash', agent: { id: 'host-B' }, arguments: {} }).reason.includes('UNAUTHENTICATED'), 'unscoped binding must not leak to another agent');
  assert.equal(svc.bindSessionSubject(undefined, null), true);
  assert.ok(svc.guardExecution(execution).reason.includes('UNAUTHENTICATED'), 'clearing the unscoped binding must restore denial');

  assert.equal(svc.bindSessionSubject({ id: 'host-A' }, { userId: 'u1', role: 'student' }), true);
  assert.equal(svc.guardExecution(execution), undefined, 'an Agent-shaped binding must resolve by its id');
  assert.ok(svc.guardExecution({ name: 'bash', agent: { id: 'host-C' }, arguments: {} }).reason.includes('UNAUTHENTICATED'));
});

test('service: guard decisions are state-dependent and session-scoped', () => {
  const svc = createPermissionsService({ roles: { student: ['tool:bash'] } });
  const execution = { name: 'bash', agent: { sessionId: 's-1' }, arguments: {} };

  // 未绑定主体：未认证拒绝。
  const unbound = svc.guardExecution(execution);
  assert.ok(unbound && typeof unbound.reason === 'string');
  assert.ok(unbound.reason.includes('UNAUTHENTICATED'));

  // 绑定主体：允许 -> undefined。
  assert.equal(svc.bindSessionSubject('s-1', { userId: 'u1', role: 'student' }), true);
  assert.equal(svc.guardExecution(execution), undefined);

  // 其它会话不受影响（按 sessionId 解析，而非全局常量）。
  const other = svc.guardExecution({ name: 'bash', agent: { sessionId: 's-2' }, arguments: {} });
  assert.ok(other && other.reason.includes('UNAUTHENTICATED'));

  // 未授权工具仍拒绝。
  const denied = svc.guardExecution({ name: 'write', agent: { sessionId: 's-1' }, arguments: {} });
  assert.ok(denied && denied.reason.includes('FORBIDDEN'));

  // 撤销绑定后立即拒绝。
  assert.equal(svc.bindSessionSubject('s-1', null), true);
  const revoked = svc.guardExecution(execution);
  assert.ok(revoked && revoked.reason.includes('UNAUTHENTICATED'));
});

test('service: device credentials and revocation', () => {
  const svc = createPermissionsService();
  const id = svc.registerCredential({
    deviceId: 'd1',
    deploymentId: 'dep1',
    grants: [{ op: 'publish', topic: 'dep1/d1/#' }],
  });
  assert.equal(typeof id, 'string');
  assert.ok(id.length > 0);
  assert.equal(svc.authorizeDeviceCommand(id, { op: 'publish', topic: 'dep1/d1/cmd' }).ok, true);
  assert.equal(svc.revokeCredential(id), true);
  assert.equal(svc.revokeCredential('missing'), false);
  assert.equal(svc.authorizeDeviceCommand(id, { op: 'publish', topic: 'dep1/d1/cmd' }).code, 'REVOKED');
  assert.equal(svc.authorizeDeviceCommand('missing', { op: 'publish', topic: 'x' }).code, 'NO_CREDENTIAL');
});

/** 在真实宿主上执行：服务来自已安装实例，策略在本函数内显式装配。 */
export async function runtimeCheck(ctx, assert) {
  assert.equal(ctx.reflect && typeof ctx.reflect.get === 'function', true, 'host ctx.reflect must be available');
  const svc = ctx.reflect.get(PREFIX);
  assert.ok(svc && typeof svc === 'object', `${PREFIX} service must be provided by the installed plugin`);
  for (const method of [
    'authorizeAccess',
    'authorizeDeviceCommand',
    'authorizeScope',
    'authorizeSensor',
    'authorizeEdgeStorage',
    'registerCredential',
    'revokeCredential',
    'policySummary',
    'configure',
    'bindSessionSubject',
    'guardExecution',
  ]) {
    assert.equal(typeof svc[method], 'function', `${PREFIX}.${method} must be a function`);
  }
  assert.equal(svc.guardActive, true, 'apply() must register the ctx.tools.guard that consumes the decision');

  // 插件安装本身不带配置：在真实服务上显式装配策略后核验拒绝与允许两条路径。
  svc.configure({
    requireAuth: true,
    roles: { student: ['read:activity', 'tool:bash'] },
    sensors: { camera: { granted: true, activities: ['act-cam'] }, microphone: { granted: false, activities: ['act-cam'] } },
    edgePolicy: { allowedOnEdge: ['settings'], cloudOnly: ['video'] },
  });

  // 机制(1)(4)：认证门禁 + 角色允许集合
  const anonymous = svc.authorizeAccess(null, 'read:activity');
  assert.equal(anonymous.ok, false, 'unauthenticated access must be denied');
  assert.equal(typeof anonymous.code, 'string');
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'student' }, 'read:activity').ok, true, 'configured role action must be allowed');
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'student' }, 'write:activity').code, 'FORBIDDEN');
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'physician' }, 'read:activity').code, 'UNKNOWN_ROLE');
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'student', revoked: true }, 'read:activity').code, 'REVOKED');

  // 机制(2)(4)：设备凭据、MQTT 通配、撤销
  const credId = svc.registerCredential({
    deviceId: 'rt-dev',
    deploymentId: 'rt-dep',
    grants: [
      { op: 'publish', topic: 'rt-dep/rt-dev/cmd/#' },
      { op: 'subscribe', topic: 'rt-dep/rt-dev/status' },
    ],
  });
  assert.equal(typeof credId, 'string');
  assert.ok(credId.length > 0);
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'publish', topic: 'rt-dep/rt-dev/cmd/speak' }).ok, true);
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'publish', topic: 'other-dep/rt-dev/cmd/speak' }).ok, false);
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'delete', topic: 'rt-dep/rt-dev/cmd/speak' }).ok, false);
  assert.equal(svc.revokeCredential(credId), true);
  assert.equal(svc.authorizeDeviceCommand(credId, { op: 'publish', topic: 'rt-dep/rt-dev/cmd/speak' }).code, 'REVOKED');

  // 机制(3)：三作用域隔离
  const subject = { userId: 'u1', deviceId: 'rt-dev', deploymentId: 'rt-dep' };
  assert.equal(svc.authorizeScope(subject, { deploymentId: 'rt-dep' }).ok, true);
  assert.equal(svc.authorizeScope(subject, { deploymentId: 'other-dep' }).ok, false);
  assert.equal(svc.authorizeScope(null, { userId: 'u1' }).code, 'UNAUTHENTICATED');

  // 机制(5)：传感器授权 + 活动绑定
  assert.equal(svc.authorizeSensor('camera', 'act-cam').ok, true);
  assert.equal(svc.authorizeSensor('camera', 'other-activity').ok, false);
  assert.equal(svc.authorizeSensor('microphone', 'act-cam').code, 'SENSOR_NOT_GRANTED');

  // 机制(6)：边缘驻留
  assert.equal(svc.authorizeEdgeStorage('settings').ok, true);
  assert.equal(svc.authorizeEdgeStorage('video').ok, false);

  // 策略摘要 + 带前缀 prompt 上下文
  const summary = svc.policySummary();
  assert.deepEqual(summary.roles, ['student']);
  assert.deepEqual(summary.sensors, ['camera', 'microphone']);

  async function policyContext() {
    const assembled = await ctx.systemPrompt.assemble({});
    const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
    return contexts.find((entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(PREFIX));
  }

  const entry = await policyContext();
  assert.ok(entry, `prompt context named ${PREFIX}.* must be registered`);
  const text = typeof entry.text === 'string' ? entry.text : String(entry.text());
  assert.ok(text.includes('student'), 'prompt context must state the configured roles');
  assert.ok(text.includes('camera'), 'prompt context must state the configured sensors');
  assert.ok(text.includes('video'), 'prompt context must state the cloud-only categories');

  // 真实会话 + guard 判定：按 sessionId 解析主体，状态依赖而非常量拒绝。
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'native session must be created');
  assert.equal(typeof session.id, 'string');

  // 真实宿主 Agent 只公开 id/session.id；guard 必须按该身份解析主体。
  const execution = { name: 'bash', agent: { id: session.id, session: { id: session.id } }, arguments: {} };
  const unbound = svc.guardExecution(execution);
  assert.ok(unbound && typeof unbound.reason === 'string', 'unbound session must be denied by the guard');
  assert.ok(unbound.reason.includes(svc.authorizeAccess(null, 'tool:bash').code));
  assert.equal(svc.bindSessionSubject(session.id, { userId: 'u1', role: 'student' }), true);
  assert.equal(svc.guardExecution(execution), undefined, 'bound subject with a granted tool must be allowed');
  assert.equal(svc.bindSessionSubject(session.id, null), true);
  assert.ok(svc.guardExecution(execution), 'unbinding must immediately restore the denial');

  // 策略替换：判定与上下文输出同步变化，无陈旧条目。
  svc.configure({
    requireAuth: true,
    roles: { therapist: ['read:progress', 'tool:bash'] },
    sensors: { microphone: { granted: true, activities: ['act-voice'] } },
    edgePolicy: { allowedOnEdge: [], cloudOnly: ['audio'] },
  });
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'student' }, 'read:activity').code, 'UNKNOWN_ROLE');
  assert.equal(svc.authorizeAccess({ userId: 'u1', role: 'therapist' }, 'read:progress').ok, true);
  assert.equal(svc.authorizeSensor('microphone', 'act-voice').ok, true);
  assert.equal(svc.authorizeSensor('camera', 'act-cam').ok, false);

  const updated = await policyContext();
  assert.ok(updated, 'prompt context must stay registered after policy replacement');
  const updatedText = typeof updated.text === 'string' ? updated.text : String(updated.text());
  assert.ok(updatedText.includes('therapist'), 'prompt context must reflect the replaced roles');
  assert.ok(updatedText.includes('audio'), 'prompt context must reflect the replaced cloud-only categories');
  assert.equal(updatedText.includes('camera'), false, 'prompt context must not keep stale sensor entries');
}