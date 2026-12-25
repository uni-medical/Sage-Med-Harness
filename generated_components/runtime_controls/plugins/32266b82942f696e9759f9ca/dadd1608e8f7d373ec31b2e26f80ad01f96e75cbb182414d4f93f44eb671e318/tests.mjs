// LOCKED: false
import { test } from 'node:test';
import { strict as assertStrict } from 'node:assert';
import { auditCandidate, conservativeStateUpward, countFailures, resolveConfig, renderAuditFeedback } from './index.mjs';

const activeRules = ['r-hipotension-laktate', 'r-recovery-prefusion'];

test('positive', () => {
  const res = auditCandidate({
    risks: { 'vasopressor-support': 0.92 },
    protocolCiations: [{ ruleId: 'r-hipotension-laktate' }],
    stateBefore: { hemo: 0.4 },
    stateAfter: { hemo: 0.6 },
    confidence: 0.95,
  }, {
    activeRuleIds: activeRules,
    transitionRules: { hemo: { rising: true, falling: true } },
  });
  assertStrict.equal(res.passed, true);
  assertStrict.deepEqual(res.tags, []);
});

/** 负例：同一候选但引用未激活规则与唯一上升不合规维，仅改一个条件 */
test('negative', () => {
  const res = auditCandidate({
    risks: { 'vasopressor-support': 0.92 },
    protocolCiations: [{ ruleId: 'r-hipotension-laktate' }],
    stateBefore: { hemo: 0.4 },
    stateAfter: { hemo: 0.6 },
    confidence: 0.95,
  }, {
    activeRuleIds: ['r-other'],
    transitionRules: { hemo: { rising: false, falling: true } },
  });
  assertStrict.equal(res.passed, false);
  assertStrict.ok(res.tags.includes('missing-active-rule-risk'));
  assertStrict.ok(res.tags.includes('state-transition-inconsistent'));
  assertStrict.ok(res.correctiveFeedback && res.correctiveFeedback.instruction.includes('reroute'));
});

test('audit queues unsupported prediction', () => {
  const res = auditCandidate({
    risks: { 'unknown-intrevent': 0.5 },
    protocolCiations: [],
    confidence: 0.9,
  }, { activeRuleIds: activeRules });
  assertStrict.equal(res.passed, false);
  assertStrict.ok(res.tags.includes('unsupported-prediction'));
});

test('audit tags protocol contradicion on bounds', () => {
  const res = auditCandidate({
    risks: { 'vasopressor-support': 0.2 },
    protocolCiations: [],
    stateBefore: { inflam: 0.3 },
    stateAfter: { inflam: 0.9 },
    confidence: 0.9,
  }, {
    activeRuleIds: activeRules,
    transitionRules: { inflam: { rising: true, falling: true, max: 0.5 } },
  });
  assertStrict.equal(res.passed, false);
  assertStrict.ok(res.tags.includes('protocol-contradiction'));
});

test('fallback when confidence below threshold', () => {
  const res = auditCandidate({
    risks: { 'vasopressor-support': 0.5 },
    protocolCiations: [{ ruleId: 'r-missing' }],
    confidence: 0.3,
    highConfidenceRisks: { 'vasopressor-support': 0.8 },
  }, { activeRuleIds: activeRules });
  assertStrict.equal(res.fallbackTriggered, true);
  assertStrict.equal(res.highConfidenceOnly, true);
});

test('countFailures handles streak', () => {
  const hist = [{ passed: false }, { passed: false }];
  const c = countFailures(hist, false, { maxFailuresBeforeFallback: 2 });
  assertStrict.equal(c.shouldFallback, true);
  const c2 = countFailures([{ passed: false }], true, { maxFailuresBeforeFallback: 2 });
  assertStrict.equal(c2.shouldFallback, false);
  assertStrict.equal(c2.newStreak, 0);
});

test('conservative upward ceils rise on failure', () => {
  const out = conservativeStateUpward({ hemo: 0.2 }, { hemo: 0.9 }, { passed: false }, { conservativeUpwardCeil: 0.2 });
  assertStrict.ok(Math.abs(out.hemo - 0.4) < 1e-9);
  const out2 = conservativeStateUpward({ hemo: 0.2 }, { hemo: 0.9 }, { passed: true }, { conservativeUpwardCeil: 0.2 });
  assertStrict.equal(out2.hemo, 0.9);
});

test('renderAuditFeedback text', () => {
  const t = renderAuditFeedback({ passed: false, tags: ['missing-active-rule-risk'], fallbackTriggered: true }, {});
  assertStrict.ok(t.includes('FAIL'));
  assertStrict.ok(t.includes('missing-active-rule-risk'));
  assertStrict.ok(t.includes('fallback'));
});

export async function runtimeCheck(ctx, assert) {
  const sessionId = 'evfBack-' + globalThis.crypto.randomUUID();
  // 1. submit 工具真实执行并得裁定
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: sessionId,
      name: 'evfBackAuditSubmit',
      arguments: JSON.stringify({
        sessionId,
        activeRuleIds: activeRules,
        candidate: {
          risks: { 'vasopressor-support': 0.9 },
          protocolCiations: [{ ruleId: 'r-not-Active' }],
          confidence: 0.9,
        },
      }),
    }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find(r => r.callId === sessionId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error && item.error.message);
  assert.equal(item.value.passed, false);
  assert.ok(item.value.tags.includes('missing-active-rule-risk'));
  // 2. 读取最近裁定的一致性
  const sessionId2 = 'evfInspect-' + globalThis.crypto.randomUUID();
  const b2 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: sessionId2,
      name: 'evfBackAuditInspect',
      arguments: JSON.stringify({ sessionId }),
    }],
    signal: new AbortController().signal,
  });
  const hit2 = b2.results.find(r => r.callId === sessionId2);
  assert.ok(hit2);
  assert.equal(hit2.result.isError, false);
  assert.equal(hit2.result.value.passed, false);
  // 3. 服务只读
  const svcRaw = ctx.reflect.get('evfBackAuditService');
  assert.ok(svcRaw, 'evfBackAuditService must be registered');
  const svc = typeof svcRaw === 'function' ? svcRaw() : svcRaw;
  const last = svc.getLast(sessionId);
  assert.equal(last.passed, false);
  // 4. 提示组装差异：有失败反馈时，系统提示应含审计标签
  const before = await ctx.systemPrompt.assemble({});
  const txt = typeof before === 'string' ? before : JSON.stringify(before);
  assert.ok(txt.includes('eval-feedback-auditor'), 'system prompt should carry audit feedback section when available');
  // 5. 状态保守推进工具
  const sid3 = 'evfState-' + globalThis.crypto.randomUUID();
  const b3 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: sid3,
      name: 'evfBackStateStep',
      arguments: JSON.stringify({
        sessionId,
        passed: false,
        stateBefore: { hemo: 0.2 },
        proposedAfter: { hemo: 0.9 },
      }),
    }],
    signal: new AbortController().signal,
  });
  const hit3 = b3.results.find(r => r.callId === sid3);
  assert.ok(hit3);
  assert.equal(hit3.result.isError, false);
  assert.ok(hit3.result.value.state.hemo < 0.9, 'conservative state rise should be capped on failure');
}
