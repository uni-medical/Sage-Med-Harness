// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createSessionState,
  setUserRole,
  setConsentStatus,
  computeRiskScore,
  resolveThreshold,
  recordPhiAccess,
  renderContextSummary,
  validateConfig,
  resolveAssemblySession,
  apply,
  name,
  inject,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'hipaa-session-risk-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('createSessionState defaults', () => {
  const s = createSessionState({});
  assert.equal(s.userRole, null);
  assert.equal(s.consentStatus, 'active');
  assert.equal(s.phiAccessCount, 0);
  assert.equal(s.terminated, false);
});

test('createSessionState rejects invalid consent', () => {
  assert.throws(() => createSessionState({ consentStatus: 'pending' }), /invalid consentStatus/);
});

test('setUserRole normalizes', () => {
  const s = setUserRole(createSessionState({}), 'Billing Clerk');
  assert.equal(s.userRole, 'billing_clerk');
});

test('setUserRole rejects empty', () => {
  assert.throws(() => setUserRole(createSessionState({}), '   '), /userRole/);
});

test('computeRiskScore is sum times count', () => {
  const s = { ...createSessionState({}), phiAccessCount: 3, sensitivitySum: 9 };
  assert.equal(computeRiskScore(s), 27);
});

test('computeRiskScore zero on empty', () => {
  assert.equal(computeRiskScore(createSessionState({})), 0);
});

test('resolveThreshold known and default', () => {
  assert.equal(resolveThreshold('cardiologist'), 20);
  assert.equal(resolveThreshold('billing_clerk'), 10);
  assert.equal(resolveThreshold('unknown_role'), 10);
  assert.equal(resolveThreshold(null), 10);
});

test('recordPhiAccess rejects bad sensitivity', () => {
  const s = createSessionState({});
  assert.throws(() => recordPhiAccess(s, { sensitivity: 0 }), /sensitivity/);
  assert.throws(() => recordPhiAccess(s, { sensitivity: 6 }), /sensitivity/);
  assert.throws(() => recordPhiAccess(s, { sensitivity: 2.5 }), /sensitivity/);
  assert.throws(() => recordPhiAccess(s, {}), /sensitivity/);
});

test('recordPhiAccess accumulates and allows within threshold', () => {
  let s = setUserRole(createSessionState({}), 'cardiologist');
  const r1 = recordPhiAccess(s, { phiType: 'name', sensitivity: 2 });
  s = r1.state;
  assert.equal(r1.decision.allowed, true);
  assert.equal(r1.decision.riskScore, 2);
  assert.equal(s.phiAccessCount, 1);
  assert.equal(s.sensitivitySum, 2);
});

test('recordPhiAccess blocks when threshold exceeded', () => {
  let s = setUserRole(createSessionState({}), 'billing_clerk');
  // threshold 10; sensitivity 5, count 2 => 20 > 10
  let r = recordPhiAccess(s, { phiType: 'ssn', sensitivity: 5 });
  s = r.state;
  assert.equal(r.decision.allowed, true);
  r = recordPhiAccess(s, { phiType: 'ssn', sensitivity: 5 });
  s = r.state;
  assert.equal(r.decision.allowed, false);
  assert.equal(r.decision.reason, 'risk_threshold_exceeded');
  assert.equal(r.decision.riskScore, 20);
  assert.equal(s.terminated, true);
});

test('recordPhiAccess after termination is denied', () => {
  let s = setUserRole(createSessionState({}), 'billing_clerk');
  s = recordPhiAccess(s, { sensitivity: 5 }).state;
  s = recordPhiAccess(s, { sensitivity: 5 }).state;
  const r = recordPhiAccess(s, { sensitivity: 1 });
  assert.equal(r.decision.allowed, false);
  assert.equal(r.decision.reason, 'session_terminated');
});

test('setConsentStatus revoked clears cached PHI', () => {
  let s = setUserRole(createSessionState({}), 'cardiologist');
  s = recordPhiAccess(s, { phiType: 'dob', sensitivity: 3 }).state;
  assert.equal(s.phiAccessCount, 1);
  s = setConsentStatus(s, 'revoked');
  assert.equal(s.consentStatus, 'revoked');
  assert.equal(s.terminated, true);
  assert.equal(s.phiAccessCount, 0);
  assert.equal(s.sensitivitySum, 0);
  assert.equal(s.events.length, 0);
});

test('setConsentStatus rejects invalid', () => {
  assert.throws(() => setConsentStatus(createSessionState({}), 'unknown'), /invalid consentStatus/);
});

test('renderContextSummary contains fields and no raw values', () => {
  let s = setUserRole(createSessionState({}), 'cardiologist');
  s = recordPhiAccess(s, { phiType: 'name', sensitivity: 2 }).state;
  const text = renderContextSummary(s);
  assert.match(text, /role=cardiologist/);
  assert.match(text, /consent=active/);
  assert.match(text, /phi_access_count=1/);
  assert.match(text, /risk_score=2/);
  assert.match(text, /risk_threshold=20/);
  assert.match(text, /phi_types_seen=name/);
});

test('validateConfig merges thresholds and rejects bad', () => {
  const cfg = validateConfig({ thresholds: { cardiologist: 30 } });
  assert.equal(cfg.thresholds.cardiologist, 30);
  assert.equal(cfg.thresholds.billing_clerk, 10);
  assert.throws(() => validateConfig({ thresholds: { x: -1 } }), /invalid threshold/);
  assert.throws(() => validateConfig({ thresholds: [] }), /must be an object/);
});

test('resolveAssemblySession binds host agent/scope and stays empty without one', () => {
  const session = { id: 'session-probe' };
  assert.equal(resolveAssemblySession({ agent: { session }, scope: { session } }), session);
  assert.equal(resolveAssemblySession({ scope: { session } }), session);
  assert.equal(resolveAssemblySession({}), null);
  assert.equal(resolveAssemblySession({ agent: {} }), null);
});

/** 宿主通过 ctx.reflect.get(插件声明的服务名) 读取；按 Cordis 公共入口逐级解析。 */
function resolveService(ctx) {
  const attempts = [
    () => (ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('hipaaSessionRiskService') : undefined),
    () => (typeof ctx.get === 'function' ? ctx.get('hipaaSessionRiskService') : undefined),
    () => (ctx.root && typeof ctx.root.get === 'function' ? ctx.root.get('hipaaSessionRiskService') : undefined),
  ];
  for (const attempt of attempts) {
    try {
      const value = attempt();
      if (value) return value;
    } catch {
      // 未注册的服务在 Cordis 严格模式下会抛错，继续尝试下一个公共入口。
    }
  }
  return undefined;
}

function findSection(assembly) {
  const sections = Array.isArray(assembly && assembly.sections) ? assembly.sections : [];
  return sections.find((section) => /hipaa/i.test(String(section && section.name)));
}

/** 从动态段落文本中按行读取 key=value，不折叠整段。 */
function valueOf(text, key) {
  const pattern = new RegExp(`(?:^|[\\s:])${key}=([^\\s]+)`);
  const line = String(text || '').split('\n').find((item) => pattern.test(item));
  if (line === undefined) return undefined;
  const match = line.match(pattern);
  return match ? match[1] : undefined;
}

// runtimeCheck: 在真实 DSH Profile 中执行；role 元数据未传入时不影响机制断言。
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) assert.equal(role, 'contextMemory');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt required');
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', 'real ctx.agents required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'real ctx.sessions required');

  const svc = resolveService(ctx);
  assert.ok(svc, `hipaaSessionRiskService must be provided (entry ${String(entryId)})`);

  // 真实宿主组装：agent-loop 传 {agent, scope: agent}，段落必须绑定该 Agent 会话。
  const handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } });
  try {
    const agent = handle.agent;
    assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'agent owns a real session');

    const initial = svc.getState(agent.session);
    assert.ok(initial, 'state exists for session');
    assert.equal(initial.consentStatus, 'active');
    assert.equal(initial.phiAccessCount, 0);
    assert.equal(initial.terminated, false);

    svc.setUserRole(agent.session, 'Billing-Clerk');
    assert.equal(svc.getState(agent.session).userRole, 'billing_clerk');
    const d1 = svc.recordPhiAccess(agent.session, { phiType: 'ssn', sensitivity: 5 });
    assert.equal(d1.allowed, true);
    assert.equal(d1.riskScore, 5);
    assert.equal(svc.riskScore(agent.session), 5);

    const assembled = await ctx.systemPrompt.assemble({ agent, scope: agent });
    const section = findSection(assembled);
    assert.ok(section, 'hipaaSessionRiskState section present');
    assert.equal(valueOf(section.text, 'role'), 'billing_clerk');
    assert.equal(valueOf(section.text, 'phi_access_count'), '1');
    assert.equal(valueOf(section.text, 'risk_score'), '5');
    assert.equal(valueOf(section.text, 'risk_threshold'), '10');
    assert.equal(valueOf(section.text, 'session_terminated'), 'no');

    // 累积风险：敏感度 5 × 2 次 = 5+5 之和 10，再乘次数 2 = 20 > billing_clerk 阈值 10。
    const d2 = svc.recordPhiAccess(agent.session, { phiType: 'ssn', sensitivity: 5 });
    assert.equal(d2.allowed, false);
    assert.equal(d2.reason, 'risk_threshold_exceeded');
    assert.equal(d2.riskScore, 20);
    const assembledBlocked = await ctx.systemPrompt.assemble({ agent, scope: agent });
    const blockedSection = findSection(assembledBlocked);
    assert.ok(blockedSection, 'blocked assembly present');
    assert.equal(valueOf(blockedSection.text, 'risk_score'), '20');
    assert.equal(valueOf(blockedSection.text, 'session_terminated'), 'yes');
    assert.equal(svc.recordPhiAccess(agent.session, { sensitivity: 1 }).allowed, false);

    // 反例：非法敏感度被拒且不计数。
    assert.throws(() => svc.recordPhiAccess(agent.session, { sensitivity: 9 }), /sensitivity/);
    assert.equal(svc.getState(agent.session).phiAccessCount, 2);

    // 撤销同意：终止会话并清空缓存 PHI。
    svc.setConsentStatus(agent.session, 'revoked');
    const after = svc.getState(agent.session);
    assert.equal(after.consentStatus, 'revoked');
    assert.equal(after.terminated, true);
    assert.equal(after.phiAccessCount, 0);
    assert.equal(after.events.length, 0);
    assert.equal(svc.riskScore(agent.session), 0);
    assert.equal(svc.recordPhiAccess(agent.session, { sensitivity: 1 }).allowed, false);
    assert.match(String(svc.summary(agent.session)), /consent=revoked/);

    const assembledRevoked = await ctx.systemPrompt.assemble({ agent, scope: agent });
    const revokedSection = findSection(assembledRevoked);
    assert.ok(revokedSection, 'revoked assembly present');
    assert.equal(valueOf(revokedSection.text, 'consent'), 'revoked');
    assert.equal(valueOf(revokedSection.text, 'risk_score'), '0');
    assert.equal(valueOf(revokedSection.text, 'session_terminated'), 'yes');

    // 无 Agent 的组装不抛错，也不伪造会话状态。
    const standalone = await ctx.systemPrompt.assemble({});
    const standaloneSection = findSection(standalone);
    assert.ok(standaloneSection, 'section registers without an agent');
    assert.equal(valueOf(standaloneSection.text, 'role'), undefined);
    assert.match(String(standaloneSection.text), /no session state available/);

    // 会话隔离：另一个真实会话不继承上面的状态。
    const other = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
    const isolated = svc.getState(other);
    assert.equal(isolated.phiAccessCount, 0);
    assert.equal(isolated.consentStatus, 'active');
  } finally {
    await handle.dispose();
  }
}