// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  PROTOCOL_VERSION,
  directionReversibility,
  scoreWithRule,
  analyzeRound,
  planUpdate,
  auditProposal,
  runRound,
} from './index.mjs';

const SERVICE = 'vcsaOrchestration';
const PROMPT_SECTION = 'vcsa-orchestration-protocol';
const PROMPT_CONTEXT = 'vcsa-orchestration-state';

const MODULES = [
  { id: 'm1', direction: 'down' },
  { id: 'm2', direction: 'down' },
  { id: 'm3', direction: 'up' },
  { id: 'm4', direction: 'up' },
];

// aged-down 2/2 restored, aged-up 1/2 restored -> asymmetry +0.5
const RESPONSES = [
  { drug: 'd1', moduleId: 'm1', delta: 1 },
  { drug: 'd1', moduleId: 'm2', delta: 1 },
  { drug: 'd1', moduleId: 'm3', delta: -1 },
  { drug: 'd1', moduleId: 'm4', delta: 1 },
];

// mirrored: aged-down 0/2, aged-up 2/2 -> asymmetry -1
const MIRRORED = [
  { drug: 'd1', moduleId: 'm1', delta: -1 },
  { drug: 'd1', moduleId: 'm2', delta: -1 },
  { drug: 'd1', moduleId: 'm3', delta: 1 },
  { drug: 'd1', moduleId: 'm4', delta: 1 },
];

// balanced: all four restored -> asymmetry 0, equal-weight rule not contradicted
const BALANCED = [
  { drug: 'd1', moduleId: 'm1', delta: 1 },
  { drug: 'd1', moduleId: 'm2', delta: 1 },
  { drug: 'd1', moduleId: 'm3', delta: 1 },
  { drug: 'd1', moduleId: 'm4', delta: 1 },
];

test('exports name and inject', () => {
  assert.equal(name, 'vcsa-orchestration');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('directionReversibility computes rates and asymmetry', () => {
  const r = directionReversibility(MODULES, RESPONSES);
  assert.equal(r.down.restored, 2);
  assert.equal(r.down.total, 2);
  assert.equal(r.down.rate, 1);
  assert.equal(r.up.restored, 1);
  assert.equal(r.up.total, 2);
  assert.equal(r.up.rate, 0.5);
  assert.equal(r.asymmetry, 0.5);
});

test('directionReversibility rejects unknown module and bad direction', () => {
  assert.throws(() => directionReversibility(MODULES, [{ moduleId: 'zz', delta: 1 }]), /unknown moduleId/);
  assert.throws(() => directionReversibility([{ id: 'x', direction: 'sideways' }], []), /direction/);
  assert.throws(() => directionReversibility(MODULES, [{ moduleId: 'm1', delta: 'x' }]), /finite number/);
});

test('directionReversibility returns null rates when a direction is absent', () => {
  const r = directionReversibility([{ id: 'm1', direction: 'down' }], [{ moduleId: 'm1', delta: 1 }]);
  assert.equal(r.up.rate, null);
  assert.equal(r.asymmetry, null);
});

test('scoreWithRule equal-weight and min', () => {
  assert.equal(scoreWithRule({ kind: 'equal-weight' }, { D: 0.8, U: 0.2 }), 0.5);
  assert.equal(scoreWithRule({ kind: 'balance-constrained-min' }, { D: 0.8, U: 0.2 }), 0.2);
  assert.throws(() => scoreWithRule({ kind: 'nope' }, { D: 1, U: 1 }), /unknown rule kind/);
  assert.throws(() => scoreWithRule({ kind: 'equal-weight' }, { D: 1 }), /finite number/);
});

test('analyzeRound surfaces asymmetry and rule mismatch', () => {
  const a = analyzeRound({ round: 1, modules: MODULES, responses: RESPONSES, rule: { kind: 'equal-weight' } });
  const kinds = a.findings.map((f) => f.kind).sort();
  assert.deepEqual(kinds, ['direction-asymmetry', 'rule-data-mismatch']);
  assert.equal(a.findings[0].id, 'F1-asymmetry');
  assert.match(a.findings[0].summary, /aged-down modules are more reversible/);
});

test('analyzeRound flips the summary and drops the mismatch for the mirrored matrix', () => {
  const a = analyzeRound({ round: 2, modules: MODULES, responses: MIRRORED, rule: { kind: 'balance-constrained-min' } });
  assert.equal(a.reversibility.asymmetry, -1);
  assert.deepEqual(a.findings.map((f) => f.kind), ['direction-asymmetry']);
  assert.match(a.findings[0].summary, /aged-up modules are more reversible/);
});

test('analyzeRound with min rule reports no mismatch', () => {
  const a = analyzeRound({ round: 2, modules: MODULES, responses: RESPONSES, rule: { kind: 'balance-constrained-min' } });
  assert.equal(a.findings.some((f) => f.kind === 'rule-data-mismatch'), false);
});

test('analyzeRound on balanced data produces no findings', () => {
  const a = analyzeRound({ round: 3, modules: MODULES, responses: BALANCED, rule: { kind: 'equal-weight' } });
  assert.equal(a.reversibility.asymmetry, 0);
  assert.equal(a.findings.length, 0);
});

test('planUpdate cites findings and auditProposal approves', () => {
  const a = analyzeRound({ round: 1, modules: MODULES, responses: RESPONSES, rule: { kind: 'equal-weight' } });
  const p = planUpdate({ round: 1, findings: a.findings, currentRule: { kind: 'equal-weight' } });
  const ruleEl = p.elements.find((e) => e.kind === 'scoring-rule');
  assert.equal(ruleEl.value.kind, 'balance-constrained-min');
  const findingIds = a.findings.map((f) => f.id);
  for (const el of p.elements) {
    assert.ok(el.evidence.length > 0);
    assert.ok(el.evidence.every((id) => findingIds.includes(id)));
  }
  assert.ok(p.elements.some((e) => e.kind === 'retrieval-query'));
  const audit = auditProposal({ proposal: p, findings: a.findings });
  assert.equal(audit.approved, true);
  assert.equal(audit.checked, p.elements.length);
});

test('auditProposal rejects uncited and unknown evidence', () => {
  const findings = [{ id: 'F1-asymmetry', kind: 'direction-asymmetry' }];
  const bad = {
    elements: [
      { id: 'e1', evidence: [] },
      { id: 'e2', evidence: ['F9-ghost'] },
      { id: 'e3', evidence: ['F1-asymmetry'] },
    ],
  };
  const audit = auditProposal({ proposal: bad, findings });
  assert.equal(audit.approved, false);
  assert.equal(audit.rejected.length, 2);
  assert.match(audit.rejected[0].reason, /no evidence/);
  assert.match(audit.rejected[1].reason, /unknown findings/);
});

test('runRound approves and switches rule', () => {
  const r = runRound({ round: 1, modules: MODULES, responses: RESPONSES, rule: { kind: 'equal-weight' } });
  assert.equal(r.audit.approved, true);
  assert.equal(r.revisions, 0);
  assert.equal(r.nextRule.kind, 'balance-constrained-min');
  assert.equal(r.log.length, 3);
});

test('runRound returns prompt version and tool-call provenance', () => {
  const r = runRound({
    round: 1,
    modules: MODULES,
    responses: RESPONSES,
    rule: { kind: 'equal-weight' },
    toolCalls: [{ name: 'clusterRetrieval', ok: true }],
  });
  assert.equal(r.promptVersion, PROTOCOL_VERSION);
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].name, 'clusterRetrieval');

  const noCalls = runRound({ round: 2, modules: MODULES, responses: RESPONSES, rule: { kind: 'equal-weight' } });
  assert.deepEqual(noCalls.toolCalls, [], 'the deterministic pipeline records an empty tool-call array, not undefined');

  assert.throws(
    () => runRound({ round: 3, modules: MODULES, responses: RESPONSES, rule: { kind: 'equal-weight' }, toolCalls: 'x' }),
    /toolCalls must be an array/,
  );
});

// 未引用证据的提案必须真的走到退回分支：balanced 数据不产出任何 finding，
// 因此首轮 Planner 的检索查询要素无可引用证据，Auditor 拒绝并调用 replan。
test('runRound rejects ungrounded proposal and keeps rule when replan stays ungrounded', () => {
  let calls = 0;
  const r = runRound({
    round: 4,
    modules: MODULES,
    responses: BALANCED,
    rule: { kind: 'equal-weight' },
    maxRevisions: 1,
    replan: () => {
      calls += 1;
      return { elements: [{ id: 'x', evidence: [] }] };
    },
  });
  assert.equal(calls, 1, 'the rejection must actually invoke the replan callback');
  assert.equal(r.audit.approved, false);
  assert.equal(r.revisions, 1);
  assert.equal(r.nextRule.kind, 'equal-weight');
  assert.equal(r.log.map((e) => e.role).join('>'), 'analyzer>planner>auditor>planner>auditor');
});

test('runRound stops at maxRevisions without a replan callback', () => {
  const r = runRound({
    round: 4,
    modules: MODULES,
    responses: BALANCED,
    rule: { kind: 'equal-weight' },
    maxRevisions: 2,
  });
  assert.equal(r.audit.approved, false);
  assert.equal(r.revisions, 0, 'no revision is counted when no replan callback can produce one');
  assert.equal(r.nextRule.kind, 'equal-weight');
});

test('runRound rejects invalid maxRevisions', () => {
  assert.throws(
    () => runRound({ round: 1, modules: MODULES, responses: RESPONSES, rule: { kind: 'equal-weight' }, maxRevisions: -1 }),
    /maxRevisions/,
  );
});

// 对真实宿主上下文的运行时检查：只用 reflect.get 读取已注册服务，
// 不创建假 ctx，也不重复 apply 同一插件。
export async function runtimeCheck(ctx, hostAssert, info = {}) {
  hostAssert.ok(ctx, 'ctx required');

  const svc = ctx.reflect.get(SERVICE);
  hostAssert.ok(svc && typeof svc === 'object', `plugin must publish ctx.provide('${SERVICE}', service)`);
  hostAssert.equal(typeof svc.runRound, 'function');
  hostAssert.equal(typeof svc.audit, 'function');

  const before = svc.getState();
  hostAssert.equal(before.round, 0);
  hostAssert.equal(before.rule.kind, 'equal-weight');
  hostAssert.equal(before.auditLog.length, 0);

  // 真实 prompt 组装：协议段与状态上下文必须出现
  const assembled0 = await ctx.systemPrompt.assemble({});
  const protocol = (assembled0.sections ?? []).find((s) => s.name === PROMPT_SECTION);
  hostAssert.ok(protocol, 'assembled prompt must contain the protocol section');
  hostAssert.ok(protocol.text.includes('Analyzer -> Planner -> Auditor'));
  hostAssert.ok(protocol.text.includes('finding ids'));
  const state0 = (assembled0.contexts ?? []).find((c) => c.name === PROMPT_CONTEXT);
  hostAssert.ok(state0, 'assembled prompt must contain the state context');
  hostAssert.ok(state0.text.includes('round=0'));
  hostAssert.ok(state0.text.includes('rule=equal-weight'));

  const result = svc.runRound({
    round: 1,
    modules: MODULES,
    responses: RESPONSES,
  });
  hostAssert.equal(result.audit.approved, true);
  hostAssert.equal(result.nextRule.kind, 'balance-constrained-min');

  const after = svc.getState();
  hostAssert.equal(after.round, 1);
  hostAssert.equal(after.rule.kind, 'balance-constrained-min');
  hostAssert.equal(after.auditLog.length, 1);
  const record = after.auditLog[0];
  hostAssert.equal(typeof record.promptVersion, 'string');
  hostAssert.ok(record.promptVersion.length > 0);
  hostAssert.ok(Array.isArray(record.toolCalls));
  hostAssert.deepEqual(
    record.log.map((e) => e.role),
    ['analyzer', 'planner', 'auditor'],
  );
  hostAssert.ok(Array.isArray(record.log[0].findings));
  hostAssert.ok(Array.isArray(record.log[1].proposal.elements));
  hostAssert.equal(typeof record.log[2].audit.approved, 'boolean');

  // 拒绝路径：未引用证据的提案必须被 Auditor 拒绝
  const rejected = svc.audit(
    { elements: [{ id: 'bad', evidence: [] }] },
    [{ id: 'F1-asymmetry', kind: 'direction-asymmetry' }],
  );
  hostAssert.equal(rejected.approved, false);
  hostAssert.equal(rejected.rejected.length, 1);

  // 非法输入路径
  hostAssert.throws(() => svc.setRule({ kind: 'bogus' }), /unsupported rule kind/);

  // 状态上下文必须跟随真实状态，而不是陈旧快照
  const assembled1 = await ctx.systemPrompt.assemble({});
  const state1 = (assembled1.contexts ?? []).find((c) => c.name === PROMPT_CONTEXT);
  hostAssert.ok(state1.text.includes('round=1'));
  hostAssert.ok(state1.text.includes('rule=balance-constrained-min'));
  hostAssert.ok(!state1.text.includes('round=0'));
}