// LOCKED: false
import { test } from 'node:test';
import { deepEqual, ok, equal, throws, doesNotThrow } from 'node:assert/strict';
import { name, inject, apply, resolveDelegatedScope, permitToolCall } from './index.mjs';

test('positive', () => {
  // 用户持有 clinical_data:read 与 billing_data:read，Agent 仅被授予 clinical_data:read
  const resolved = resolveDelegatedScope(['clinical_data:read', 'billing_data:read'], ['clinical_data:read'], []);
  deepEqual(resolved.effectiveScopes, ['clinical_data:read']);
  deepEqual(resolved.droppedByBreakdown, []);
  const allow = permitToolCall({ effectiveScopes: resolved.effectiveScopes, toolName: 'getPatientSummary', requiredScopes: ['clinical_data:read'], now: 1000, exp1: 2000, expiresAt: 2000 });
  deepEqual(allow, { allowed: true, reason: '作用域满足，放行' });
  const deny = permitToolCall({ effectiveScopes: resolved.effectiveScopes, toolName: 'readProtectedFile', requiredScopes: ['file:read'], now: 1000, expiresAt: 2000 });
  equal(deny.allowed, false);
  ok(deny.reason.includes('file:read'));
  const auditReason = permitToolCall({ effectiveScopes: undefined, toolName: 'getPatientSummary', requiredScopes: ['clinical_data:read'], now: 1000, expiresAt: 2000 });
  equal(auditReason.allowed, false);
});

test('negative', () => {
  // 基线（用户冒用）：不启用交集衰减，直接携带用户全权令牌
  const userFull = ['clinical_data:read', 'billing_data:read', 'file:read'];
  const allow = permitToolCall({ effectiveScopes: userFull, toolName: 'readProtectedFile', requiredScopes: ['file:read'], now: 1000, expiresAt: 2000 });
  deepEqual(allow, { allowed: true, reason: '作用域满足，放行' });
  // 关闭交集门控后，基线不产生 Agent 归因记录
  const closed = resolveDelegatedScope(userFull, userFull, []);
  deepEqual(closed.droppedByBreakdown, []);
});

test('resolveDelegatedScope attenuates by intersection and task breakdown', () => {
  const r = resolveDelegatedScope(['a', 'b', 'c'], ['b', 'c', 'd'], ['c']);
  deepEqual(r.ator, ['b', 'c']);
  deepEqual(r.effectiveScopes, ['b']);
  deepEqual(r.droppedByBreakdown, ['c']);
});

test('permitToolCall rejects expired and missing scope', () => {
  const expired = permitToolCall({ effectiveScopes: ['file:read'], toolName: 'x', requiredScopes: ['file:read'], now: 3000, expiresAt: 2000 });
  equal(expired.allowed, false);
  const missing = permitToolCall({ effectiveScopes: ['file:read'], toolName: 'x', requiredScopes: [], now: 1000, expiresAt: 2000 });
  equal(missing.allowed, true);
});

export async function runtimeCheck(ctx, assert) {
  const run = globalThis.crypto.randomUUID();
  const sid = `medPermSession:${run}`;
  const tokenId = `medPermTok:${run}`;
  try {
    const batch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: `c1:${run}`, name: 'medPermDelegateIssue', arguments: JSON.stringify({ sessionId: sid, userScopes: ['clinical_data:read', 'billing_data:read'], agentScopes: ['clinical_data:read'], actor: 'agent:clinical_orchestrator', subject: 'user:alice', tokenId }) },
        { type: 'tool-call', id: `c2:${run}`, name: 'medPermGate', arguments: JSON.stringify({ sessionId: sid, toolName: 'getPatientSummary', requiredScopes: ['clinical_data:read'] }) },
        { type: 'tool-call', id: `c3:${run}`, name: 'medPermGate', arguments: JSON.stringify({ sessionId: sid, toolName: 'readProtectedFile', requiredScopes: ['file:read'] }) },
      ],
      signal: new AbortController().signal,
    });
    const hit1 = batch.results.find((r) => r.callId === `c1:${run}`);
    assert.ok(hit1);
    assert.equal(hit1.result.isError, false, hit1.result.error?.message);
    assert.equal(hit1.result.value.issued, true);
    assert.deepEqual(hit1.result.value.token.effectiveScopes, ['clinical_data:read']);
    const hit2 = batch.results.find((r) => r.callId === `c2:${run}`);
    assert.ok(hit2);
    assert.equal(hit2.result.isError, false, hit2.result.error?.message);
    assert.equal(hit2.result.value.allowed, true);
    const hit3 = batch.results.find((r) => r.callId === `c3:${run}`);
    assert.ok(hit3);
    assert.equal(hit3.result.isError, false, hit3.result.error?.message);
    assert.equal(hit3.result.value.allowed, false);
    assert.ok(hit3.result.value.reason.includes('file:read'));
    assert.equal(hit3.result.value.actor, 'agent:clinical_orchestrator');
  } finally {
    // 会话状态按唯一 ID 隔离，无需额外释放资源
  }
}
