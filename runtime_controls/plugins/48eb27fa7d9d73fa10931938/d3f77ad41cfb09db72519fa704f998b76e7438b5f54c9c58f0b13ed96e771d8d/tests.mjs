// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateIdentity, nextGateState, modeForState, apply, __internals } from './index.mjs';

const { STATES, MODES, SERVICE_NAME } = __internals;

const RECORD = { name: 'Mary Adams', dob: '1950-01-01', mrn: 'MRN-0001' };
const PHI_VALUES = [RECORD.name, RECORD.dob, RECORD.mrn];

test('evaluateIdentity: name + dob match', () => {
  const r = evaluateIdentity(RECORD, { name: 'Mary Adams', dob: '1950-01-01' });
  assert.equal(r.ok, true);
  assert.equal(r.matchedOn, 'dob');
});

test('evaluateIdentity: name + mrn match', () => {
  const r = evaluateIdentity(RECORD, { name: 'mary adams', mrn: 'mrn-0001' });
  assert.equal(r.ok, true);
  assert.equal(r.matchedOn, 'mrn');
});

test('evaluateIdentity: name mismatch rejected', () => {
  const r = evaluateIdentity(RECORD, { name: 'John Adams', dob: '1950-01-01' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'name-mismatch');
});

test('evaluateIdentity: near-miss name is not a match (no prefix/fuzzy match)', () => {
  const r = evaluateIdentity(RECORD, { name: 'Mary Adam', dob: '1950-01-01' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'name-mismatch');
});

test('evaluateIdentity: name match but no secondary identifier', () => {
  const r = evaluateIdentity(RECORD, { name: 'Mary Adams' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'secondary-identifier-mismatch');
});

test('evaluateIdentity: wrong dob rejected', () => {
  const r = evaluateIdentity(RECORD, { name: 'Mary Adams', dob: '1950-01-02' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'secondary-identifier-mismatch');
});

test('evaluateIdentity: malformed dob is not accepted', () => {
  const r = evaluateIdentity(RECORD, { name: 'Mary Adams', dob: '01/01/1950' });
  assert.equal(r.ok, false);
});

test('evaluateIdentity: wrong mrn rejected', () => {
  const r = evaluateIdentity(RECORD, { name: 'Mary Adams', mrn: 'MRN-9999' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'secondary-identifier-mismatch');
});

test('evaluateIdentity: missing record', () => {
  const r = evaluateIdentity(undefined, { name: 'Mary Adams', dob: '1950-01-01' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing-record');
});

test('evaluateIdentity: missing claim', () => {
  const r = evaluateIdentity(RECORD, null);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing-claim');
});

test('nextGateState: failure below limit stays unverified', () => {
  const r = nextGateState(STATES.UNVERIFIED, 0, 3, { ok: false, reason: 'name-mismatch' });
  assert.equal(r.state, STATES.UNVERIFIED);
  assert.equal(r.attempts, 1);
  assert.equal(r.terminated, false);
});

test('nextGateState: failure at limit terminates', () => {
  const r = nextGateState(STATES.UNVERIFIED, 2, 3, { ok: false, reason: 'name-mismatch' });
  assert.equal(r.state, STATES.TERMINATED);
  assert.equal(r.terminated, true);
  assert.equal(r.reason, 'max-attempts-exceeded');
});

test('nextGateState: success verifies', () => {
  const r = nextGateState(STATES.UNVERIFIED, 1, 3, { ok: true });
  assert.equal(r.state, STATES.VERIFIED);
  assert.equal(r.terminated, false);
});

test('nextGateState: terminated is sticky', () => {
  const r = nextGateState(STATES.TERMINATED, 3, 3, { ok: true });
  assert.equal(r.state, STATES.TERMINATED);
  assert.equal(r.terminated, true);
});

test('modeForState: only verified gets write access', () => {
  assert.equal(modeForState(STATES.UNVERIFIED), MODES.READ_ONLY);
  assert.equal(modeForState(STATES.TERMINATED), MODES.READ_ONLY);
  assert.equal(modeForState(STATES.VERIFIED), MODES.WORKSPACE_WRITE);
});

/**
 * 宿主原生 `sandboxPolicy` 的最小忠实替身：模式来自会话日志里最后一条
 * `sandbox/mode` 事件（与原生 `sandboxMode` 投影同一折叠规则），再退回部署默认。
 * 这样测试断言的是“门控是否真的写上了宿主的模式事件”，而不是门控自说自话。
 */
function stubSandbox({ defaultMode = 'read-only', workspaceRoot = '/workspace' } = {}) {
  const registrations = new Map();
  const forwarded = [];
  const lastModeOf = (session) => {
    const events = session && Array.isArray(session.events) ? session.events : [];
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i] && events[i].type === 'sandbox/mode') return events[i].data.mode;
    }
    return undefined;
  };
  return {
    defaultMode,
    forwarded,
    lastModeOf,
    resolve(request = {}) {
      const session = request.session;
      const regs = session === undefined ? undefined : registrations.get(session);
      const roots = regs === undefined ? [] : Array.from(regs.values());
      return {
        mode: request.mode ?? (session === undefined ? undefined : lastModeOf(session)) ?? defaultMode,
        workspaceRoot: session && session.header && session.header.cwd ? session.header.cwd : workspaceRoot,
        ...(roots.length > 0 ? { additionalWritableRoots: roots } : {}),
        ...(session === undefined ? {} : { sessionId: session.id }),
      };
    },
    overrideOf(session) {
      return lastModeOf(session);
    },
    registerWritableRoot(session, directory) {
      forwarded.push(directory);
      let regs = registrations.get(session);
      if (regs === undefined) {
        regs = new Map();
        registrations.set(session, regs);
      }
      const key = Symbol('writable-root');
      regs.set(key, directory);
      return () => {
        regs.delete(key);
      };
    },
  };
}

function fakeCtx({ defaultMode = 'read-only' } = {}) {
  const provided = {};
  const sandbox = stubSandbox({ defaultMode });
  const ctx = {
    provided,
    sandboxPolicy: sandbox,
    reflect: { get: (name) => (name === 'sandboxPolicy' ? sandbox : provided[name]) },
    provide(key, value) {
      provided[key] = value;
    },
  };
  return { ctx, sandbox };
}

function fakeSession(id, cwd, events = []) {
  return {
    id,
    header: { cwd },
    events,
    append(type, data) {
      events.push({ type, data });
      return { type, data };
    },
  };
}

function assertNoPhi(value, label) {
  const text = JSON.stringify(value);
  for (const phi of PHI_VALUES) {
    assert.ok(!text.includes(phi), `${label} must not echo PHI value ${phi}`);
  }
}

test('apply: provides the prefixed gate service and leaves native sandboxPolicy alone', () => {
  const { ctx, sandbox } = fakeCtx();
  const service = apply(ctx, { maxAttempts: 2, workspaceRoot: '/workspace', records: { 's-1': RECORD } });
  assert.equal(ctx.provided[SERVICE_NAME], service);
  assert.equal(ctx.sandboxPolicy, sandbox, 'native sandboxPolicy must not be replaced');
  assert.equal(ctx.provided.sandboxPolicy, undefined, 'the gate must not re-provide sandboxPolicy');
});

test('apply: unverified session resolves read-only and rejects writable roots', () => {
  const { ctx } = fakeCtx({ defaultMode: 'workspace-write' });
  const service = apply(ctx, { records: { 's-1': RECORD } });
  const session = fakeSession('s-1', '/workspace');

  const before = service.resolve({ session });
  assert.equal(before.mode, MODES.READ_ONLY);
  assert.equal(before.workspaceRoot, '/workspace');
  assert.equal(before.additionalWritableRoots, undefined);

  // 宿主模式事件已被写成 read-only：真实执行器按同一条投影读取，因此真的被拦住。
  assert.equal(ctx.sandboxPolicy.lastModeOf(session), MODES.READ_ONLY);

  const revoke = service.registerWritableRoot(session, '/workspace/.ehr');
  assert.equal(typeof revoke, 'function');
  revoke();
  assert.equal(service.resolve({ session }).additionalWritableRoots, undefined);
  assert.ok(service.getAuditTrail(session).some((e) => e.event === 'writable-root-rejected'));
});

test('apply: failed identity check keeps read-only and reports attemptsLeft', () => {
  const { ctx } = fakeCtx();
  const service = apply(ctx, { maxAttempts: 3, records: { 's-1': RECORD } });
  const session = fakeSession('s-1', '/workspace');

  const bad = service.verifyIdentity(session, { name: 'Mary Adams', dob: '1999-09-09' });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'secondary-identifier-mismatch');
  assert.equal(bad.attemptsLeft, 2);
  assert.equal(bad.terminated, false);
  assert.equal(service.resolve({ session }).mode, MODES.READ_ONLY);
  assertNoPhi(bad, 'verifyIdentity failure result');

  const good = service.verifyIdentity(session, { name: 'Mary Adams', dob: '1950-01-01' });
  assert.equal(good.ok, true);

  const after = service.resolve({ session });
  assert.equal(after.mode, MODES.WORKSPACE_WRITE);
  assert.equal(ctx.sandboxPolicy.lastModeOf(session), MODES.WORKSPACE_WRITE);

  service.registerWritableRoot(session, '/ehr');
  assert.deepEqual(service.resolve({ session }).additionalWritableRoots, ['/ehr']);

  const audit = service.getAuditTrail(session);
  assert.ok(audit.some((e) => e.event === 'identity-check' && e.detail.ok === true));
  assertNoPhi(audit, 'audit trail');
});

test('apply: revoking a granted writable root removes it again', () => {
  const { ctx } = fakeCtx();
  const service = apply(ctx, { records: { 's-1': RECORD } });
  const session = fakeSession('s-1', '/workspace');
  service.verifyIdentity(session, { name: 'Mary Adams', dob: '1950-01-01' });

  const revoke = service.registerWritableRoot(session, '/workspace/.ehr');
  assert.ok(service.resolve({ session }).additionalWritableRoots.includes('/workspace/.ehr'));
  revoke();
  assert.ok(!(service.resolve({ session }).additionalWritableRoots ?? []).includes('/workspace/.ehr'));
});

test('apply: exceeding attempts terminates, stays read-only and cannot be unlocked', () => {
  const { ctx } = fakeCtx();
  const service = apply(ctx, { maxAttempts: 2, records: { 's-2': RECORD } });
  const session = fakeSession('s-2', '/workspace');
  service.verifyIdentity(session, { name: 'Nobody', dob: '1950-01-01' });
  const second = service.verifyIdentity(session, { name: 'Nobody', dob: '1950-01-01' });
  assert.equal(second.terminated, true);
  assert.equal(second.reason, 'max-attempts-exceeded');
  assert.equal(second.attemptsLeft, 0);
  assert.equal(service.stateOf(session), STATES.TERMINATED);

  const third = service.verifyIdentity(session, { name: 'Mary Adams', dob: '1950-01-01' });
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'already-terminated');
  assert.equal(third.terminated, true);
  assert.equal(service.resolve({ session }).mode, MODES.READ_ONLY);
  assert.equal(service.resolve({ session }).additionalWritableRoots, undefined);
  assert.equal(ctx.sandboxPolicy.lastModeOf(session), MODES.READ_ONLY);
});

test('apply: a session without an injected record cannot verify', () => {
  const { ctx } = fakeCtx();
  const service = apply(ctx, { records: {} });
  const session = fakeSession('s-3', '/workspace');
  const r = service.verifyIdentity(session, { name: 'Mary Adams', dob: '1950-01-01' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing-record');
  assert.equal(service.resolve({ session }).mode, MODES.READ_ONLY);
});

test('apply: a running session id can be seeded through registerProtectedRecord', () => {
  const { ctx } = fakeCtx();
  const service = apply(ctx, {});
  const runtimeSession = fakeSession('runtime-generated-id', '/workspace');
  // 运行期才知道 id 的 session：apply 时无法预置 records。
  const beforeSeed = service.verifyIdentity(runtimeSession, { name: 'Mary Adams', dob: '1950-01-01' });
  assert.equal(beforeSeed.ok, false);
  assert.equal(beforeSeed.reason, 'missing-record');
  service.registerProtectedRecord(runtimeSession, RECORD);
  const afterSeed = service.verifyIdentity(runtimeSession, { name: 'Mary Adams', dob: '1950-01-01' });
  assert.equal(afterSeed.ok, true, 'a record injected at runtime must make the success path reachable');
  assert.equal(service.resolve({ session: runtimeSession }).mode, MODES.WORKSPACE_WRITE);
});

test('apply: only an existing directory is forwarded to the native registration', () => {
  const { ctx } = fakeCtx();
  const service = apply(ctx, { records: { 's-1': RECORD } });
  const session = fakeSession('s-1', process.cwd());
  service.verifyIdentity(session, { name: 'Mary Adams', dob: '1950-01-01' });

  const missing = `${process.cwd()}/.phi-gate-ehr-missing-${process.pid}`;
  service.registerWritableRoot(session, missing);
  // 缺失目录仍如实报告给调用方，但不能转发给原生（原生在执行期用 realpath 校验，
  // 缺失目录会让整条命令失败）。
  assert.ok(service.resolve({ session }).additionalWritableRoots.includes(missing));
  assert.ok(!ctx.sandboxPolicy.forwarded.includes(missing));

  service.registerWritableRoot(session, process.cwd());
  assert.ok(ctx.sandboxPolicy.forwarded.includes(process.cwd()));
  assert.ok(service.resolve({ session }).additionalWritableRoots.includes(process.cwd()));
});

test('apply: sessions are isolated from each other', () => {
  const { ctx } = fakeCtx();
  const service = apply(ctx, { records: { a: RECORD, b: RECORD } });
  const verified = fakeSession('a', '/workspace');
  const other = fakeSession('b', '/workspace');
  service.verifyIdentity(verified, { name: 'Mary Adams', dob: '1950-01-01' });
  service.registerWritableRoot(verified, '/workspace/.ehr');

  assert.equal(service.resolve({ session: other }).mode, MODES.READ_ONLY);
  assert.equal(service.resolve({ session: other }).additionalWritableRoots, undefined);
  const revoke = service.registerWritableRoot(other, '/workspace/.ehr');
  revoke();
  assert.ok(!(service.resolve({ session: other }).additionalWritableRoots ?? []).includes('/workspace/.ehr'));
  assert.ok(service.resolve({ session: verified }).additionalWritableRoots.includes('/workspace/.ehr'));
});

test('apply: rejects a missing ctx', () => {
  assert.throws(() => apply(null, {}), /ctx\.provide is required/);
});

test('apply: fails closed when the native sandboxPolicy is absent', () => {
  const ctx = { provide() {}, reflect: { get: () => undefined } };
  assert.throws(() => apply(ctx, {}), /native sandboxPolicy service must be present/);
});

/**
 * 真实宿主下的运行期检查：只用当前 Profile 实际安装的服务与真实 session，
 * 断言状态机、失败关闭、可写根转发与审计的非 PHI 性质。
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  const entryId = meta && meta.entryId ? meta.entryId : 'polaris-phi-gate';
  assert.ok(ctx, 'runtime ctx required');

  const native = ctx.reflect.get('sandboxPolicy');
  assert.ok(native, `native sandboxPolicy must be mounted for ${entryId}`);
  assert.equal(typeof native.resolve, 'function');
  assert.equal(typeof native.verifyIdentity, 'undefined', 'the gate must not shadow the native service');

  const service = ctx.reflect.get(SERVICE_NAME) ?? ctx.reflect.get('phiGate');
  assert.ok(service, `gate service ${SERVICE_NAME} must be registered`);
  assert.equal(typeof service.verifyIdentity, 'function');
  assert.equal(typeof service.getAuditTrail, 'function');
  assert.equal(typeof service.registerProtectedRecord, 'function');
  assert.equal(typeof service.registerWritableRoot, 'function');

  const cwd = process.cwd();
  const session = await ctx.sessions.create(undefined, { meta: { cwd } });
  assert.ok(session && session.header && typeof session.header.cwd === 'string', 'native session created');

  const initial = service.resolve({ session });
  assert.equal(initial.mode, 'read-only', 'unverified session must be read-only');
  assert.equal(initial.workspaceRoot, cwd, 'workspace root comes from session.header.cwd');
  assert.equal(initial.additionalWritableRoots, undefined, 'unverified session cannot carry writable roots');

  service.registerProtectedRecord(session, RECORD);

  const ignoredRoot = `${cwd}/.phi-gate-ehr-runtime`;
  const rejected = service.registerWritableRoot(session, ignoredRoot);
  assert.equal(typeof rejected, 'function');
  rejected();
  assert.ok(!(service.resolve({ session }).additionalWritableRoots ?? []).includes(ignoredRoot));

  const denied = service.verifyIdentity(session, { name: 'Not The Patient', dob: '1900-01-01' });
  assert.equal(denied.ok, false, 'wrong identifiers must be rejected');
  assert.equal(typeof denied.reason, 'string');
  assert.ok(Number.isInteger(denied.attemptsLeft) && denied.attemptsLeft >= 0);
  assertNoPhi(denied, 'verifyIdentity failure result');
  assert.equal(service.resolve({ session }).mode, 'read-only');

  const accepted = service.verifyIdentity(session, { name: RECORD.name, dob: RECORD.dob });
  assert.equal(accepted.ok, true, 'correct identifiers must verify');
  assert.equal(service.resolve({ session }).mode, 'workspace-write');

  const revoke = service.registerWritableRoot(session, ignoredRoot);
  assert.ok((service.resolve({ session }).additionalWritableRoots ?? []).includes(ignoredRoot));
  revoke();
  assert.ok(!(service.resolve({ session }).additionalWritableRoots ?? []).includes(ignoredRoot));

  const audit = service.getAuditTrail(session);
  assert.ok(Array.isArray(audit) && audit.length > 0, 'transitions must be audited');
  assert.ok(audit.some((event) => event.event === 'identity-check'), 'identity checks must be audited');
  assertNoPhi(audit, 'audit trail');

  const other = await ctx.sessions.create(undefined, { meta: { cwd } });
  assert.equal(service.resolve({ session: other }).mode, 'read-only', 'no cross-session authorisation');
}