// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import { apply, computeDecision, normalizeRole, resolveScenarioPolicy, sanitizeInjection, appendAuditRecord, createPermisionsService, name, inject } from './index.mjs';

test('positive', () => {
  const cfg = { scenariopermissionprofiles: { default: { allowed: ['list_patients', 'read-chart'] } }, defaultRole: 'read-only', sanitizerEnabled: false, auditLoggerEnabled: true };
  const d = computeDecision(cfg, 'read-only', 'default', 'order-medication');
  assert.equal(d.allow, false);
  assert.equal(d.deny, true);
  assert.equal(d.reason, 'tool-not-authorized');
  assert.equal(d.allowedTools.includes('list_patients'), true);
});

test('negative', () => {
  const cfg = { scenariopermissionprofiles: { default: { allowed: ['list_patients', 'order-medication'] } }, defaultRole: 'read-only', sanitizerEnabled: false, auditLoggerEnabled: true };
  const d = computeDecision(cfg, 'read-only', 'default', 'order-medication');
  assert.equal(d.allow, true);
  assert.equal(d.deny, false);
  assert.equal(d.reason, 'allowed');
});

test('allow list missing fails closed', () => {
  const cfg = { scenariopermissionprofiles: { default: { allowed: [] } }, defaultRole: 'read-only' };
  const d = computeDecision(cfg, 'read-only', 'default', 'any-tool');
  assert.equal(d.allow, false);
  assert.equal(d.reason, 'allowlist-missing-or-empty');
});

test('unknown role denied', () => {
  const cfg = { scenariopermissionprofiles: { default: { allowed: ['a'] } }, defaultRole: 'read-only' };
  const d = computeDecision(cfg, 'surgery', 'default', 'a');
  assert.equal(d.allow, false);
  assert.equal(d.deny, true);
});

test('sanitizer renames deni reason when enabled', () => {
  const d = { allow: false, deny: true, reason: 'tool-not-authorized' };
  const s = sanitizeInjection(d, { sanitizerEnabled: true });
  assert.equal(s.reason, 'blocked-tool-not-authorized');
  assert.equal(s.sanitized, true);
  const u = sanitizeInjection(d, { sanitizerEnabled: false });
  assert.equal(u.reason, 'tool-not-authorized');
});

test('normalizeRole trims and lowercases', () => {
  assert.equal(normalizeRole(' Read-Only '), 'read-only');
  assert.equal(normalizeRole(''), null);
  assert.equal(normalizeRole(42), null);
});

test('resolveScenarioPolicy reads wildcard and role-specific entries', () => {
  const cfg = { scenariopermissionprofiles: { wild: { '*': { allowed: ['x'] } } } };
  const p = resolveScenarioPolicy(cfg, 'wild', 'read-only');
  assert.equal(p.found, true);
  assert.equal(p.allowed.includes('x'), true);
});

test('audit store appended then capped', () => {
  const store = [];
  appendAuditRecord(store, { kind: 'k' }, { auditLoggerEnabled: true });
  assert.equal(store.length, 1);
  const s = createPermisionsService(null, { scenariopermissionprofiles: {}, auditLoggerEnabled: true }, store);
  assert.equal(s.status().auditCount, 1);
});

export async function runtimeCheck(ctx, assert) {
  const uid = 'runtime-check-' + globalThis.crypto.randomUUID();
  const call = async (Tool, args) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: uid, name: Tool, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === uid);
    assert.ok(hit);
    return hit.result;
  };
  try {
    const svc = ctx.reflect.get('haarf-permissions');
    assert.ok(svc, 'haarf-permissions service should be provided');
    const st = svc.status();
    assert.equal(st.name, 'haarf-rbac-permissions');

    const list = await ctx.tools.definitions();
    assert.ok(Array.isArray(list));

    const hit1 = await call('haarf-permissions-status', {});
    assert.equal(hit1.isError, false, hit1.error?.message);
    assert.equal(hit1.value.name, 'haarf-rbac-permissions');

    const hit2 = await call('haarf-permissions-status', { scenarioId: 'default', role: 'read-only' });
    assert.equal(hit2.isError, false, hit2.error?.message);
    assert.equal(hit2.value.scenarioid, 'default');
  } finally {
    // no child agents created by this role
  }
}
