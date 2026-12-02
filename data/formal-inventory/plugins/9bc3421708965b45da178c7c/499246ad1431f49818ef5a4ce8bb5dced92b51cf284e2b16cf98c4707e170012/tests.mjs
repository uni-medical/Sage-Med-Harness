// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import plugin, {
  NAME,
  PREFIX,
  createGate,
  runRuleChecks,
  formatFeedback,
  checkBalanced,
  checkCodeProduct,
  checkNumericProduct,
  checkTableProduct,
  checkTextProduct,
  checkCitationsProduct,
  normalizeReview,
  createFeedbackDeliverer,
} from './index.mjs';

test('plugin 导出 name/inject/apply', () => {
  assert.equal(plugin.name, NAME);
  assert.deepEqual(plugin.inject, []);
  assert.equal(typeof plugin.apply, 'function');
  assert.equal(PREFIX, 'evalfbProductGate');
});

test('checkBalanced 正常与非法输入', () => {
  assert.equal(checkBalanced('f(1, [2, 3])'), true);
  assert.equal(checkBalanced('f(1, [2, 3]'), false);
  assert.equal(checkBalanced('s = "("'), true);
  assert.equal(checkBalanced('s = "("\n'), true);
  assert.equal(checkBalanced('x = 1 # (\n'), true);
  assert.equal(checkBalanced(')('), false);
});

test('代码产品：空、危险调用、无输出', () => {
  assert.equal(checkCodeProduct({ code: '' }).length, 1);
  const bad = checkCodeProduct({ code: 'import os\nos.system("ls")\nprint(1)' });
  assert.ok(bad.some((i) => i.code === 'code-dangerous-call'));
  const noOut = checkCodeProduct({ code: 'x = 1 + 2' });
  assert.ok(noOut.some((i) => i.code === 'code-no-output'));
  const ok = checkCodeProduct({ code: 'x = 1 + 2\nprint(x)' });
  assert.deepEqual(ok, []);
});

test('数值产品：非数组、空、非有限', () => {
  assert.equal(checkNumericProduct({ values: 1 })[0].code, 'numeric-not-array');
  assert.equal(checkNumericProduct({ values: [] })[0].code, 'numeric-empty');
  const inf = checkNumericProduct({ values: [1, Infinity] });
  assert.equal(inf.length, 1);
  assert.equal(inf[0].code, 'numeric-nonfinite');
  assert.deepEqual(checkNumericProduct({ values: [0, -1.5, 2] }), []);
});

test('表格产品：空、参差', () => {
  assert.equal(checkTableProduct({ rows: [] })[0].code, 'table-empty');
  const ragged = checkTableProduct({ rows: [[1, 2], [3]] });
  assert.equal(ragged.length, 1);
  assert.equal(ragged[0].code, 'table-ragged');
  assert.deepEqual(checkTableProduct({ rows: [[1, 2], [3, 4]] }), []);
});

test('文本产品：空与占位符', () => {
  assert.equal(checkTextProduct({ text: '  ' })[0].code, 'text-empty');
  const ph = checkTextProduct({ text: 'Results: TODO fill in' });
  assert.equal(ph.length, 1);
  assert.equal(ph[0].code, 'text-placeholder');
  assert.deepEqual(checkTextProduct({ text: 'Results: 42% reduction.' }), []);
});

test('引用产品：缺 id 与重复', () => {
  const issues = checkCitationsProduct({ citations: [{ id: 'a' }, {}, { id: 'a' }] });
  assert.ok(issues.some((i) => i.code === 'citation-missing-id'));
  assert.ok(issues.some((i) => i.code === 'citation-duplicate'));
  assert.deepEqual(checkCitationsProduct({ citations: [{ id: 'a' }, { id: 'b' }] }), []);
});

test('runRuleChecks 未知类型与非法产品', () => {
  assert.equal(runRuleChecks(null)[0].code, 'product-invalid');
  assert.equal(runRuleChecks({ kind: 'weird' })[0].code, 'product-unknown-kind');
  assert.deepEqual(runRuleChecks({ kind: 'numeric', values: [1] }), []);
});

test('formatFeedback 生成编号反馈并截断', () => {
  const s = formatFeedback([{ code: 'a', message: 'm1' }, { code: 'b', message: 'm2' }]);
  assert.ok(s.includes('1. [a] m1'));
  assert.ok(s.includes('2. [b] m2'));
  assert.equal(formatFeedback([]), '');
  const long = formatFeedback([{ code: 'x', message: 'y'.repeat(10000) }]);
  assert.ok(long.length <= 4000 + 20);
});

test('normalizeReview 校验 verdict', () => {
  assert.equal(normalizeReview({ verdict: 'maybe' }), null);
  assert.equal(normalizeReview(null), null);
  const r = normalizeReview({ verdict: 'reject', comments: 'fix', source: 'human' });
  assert.equal(r.verdict, 'reject');
  assert.equal(r.source, 'human');
});

test('gate：规则失败→重试→通过→评审通过', () => {
  const g = createGate({ maxAttempts: 3 });
  const r1 = g.submit('s1', 'step1', { kind: 'numeric', values: [] });
  assert.equal(r1.accepted, false);
  assert.equal(r1.phase, 'rule-failed');
  assert.ok(r1.feedback.includes('numeric-empty'));
  const r2 = g.submit('s1', 'step1', { kind: 'numeric', values: [1, 2] });
  assert.equal(r2.accepted, true);
  assert.equal(r2.phase, 'awaiting-review');
  const r3 = g.recordReview('s1', 'step1', { verdict: 'approve' });
  assert.equal(r3.phase, 'approved');
  assert.equal(g.verdict('s1', 'step1').phase, 'approved');
});

test('gate：评审拒绝后反馈，超限进入 exhausted', () => {
  const g = createGate({ maxAttempts: 2 });
  g.submit('s2', 'st', { kind: 'text', text: 'ok' });
  const rej = g.recordReview('s2', 'st', { verdict: 'reject', comments: 'needs numbers' });
  assert.equal(rej.phase, 'review-rejected');
  assert.ok(rej.feedback.includes('needs numbers'));
  g.submit('s2', 'st', { kind: 'text', text: 'ok v2' });
  const rej2 = g.recordReview('s2', 'st', { verdict: 'reject', comments: 'still' });
  assert.equal(rej2.phase, 'exhausted');
  const after = g.submit('s2', 'st', { kind: 'text', text: 'ok v3' });
  assert.equal(after.accepted, false);
  assert.equal(after.phase, 'exhausted');
});

test('gate：requireReview=false 直接通过', () => {
  const g = createGate({ requireReview: false });
  const r = g.submit('s3', 'a', { kind: 'table', rows: [[1]] });
  assert.equal(r.phase, 'approved');
});

test('gate：非法输入抛错与 pending/snapshot', () => {
  const g = createGate({});
  assert.throws(() => g.submit('', 'x', { kind: 'text', text: 'a' }));
  assert.throws(() => g.submit('s', '', { kind: 'text', text: 'a' }));
  assert.throws(() => g.recordReview('s', 'x', { verdict: 'nope' }));
  g.submit('s4', 'p1', { kind: 'text', text: 'a' });
  const p = g.pending('s4');
  assert.equal(p.length, 1);
  assert.equal(p[0].phase, 'awaiting-review');
  const snap = g.snapshot();
  assert.equal(snap.submitted, 1);
  assert.equal(snap.rulePassed, 1);
  assert.equal(snap.maxAttempts, 3);
});

test('gate：规则失败反馈必须回注 performer 且步骤保持阻塞', () => {
  const deliveries = [];
  const g = createGate({ deliver: (payload) => { deliveries.push(payload); return 'inbox'; } });
  const r = g.submit('s5', 'data-analysis', { kind: 'code', code: 'total = 1 + 1' });
  assert.equal(r.accepted, false);
  assert.equal(r.phase, 'rule-failed');
  assert.equal(deliveries.length, 1, '规则失败必须产生一次回注');
  const payload = deliveries[0];
  assert.equal(payload.sessionId, 's5');
  assert.equal(payload.stepId, 'data-analysis');
  assert.equal(payload.reason, 'rule-failed');
  assert.ok(payload.text.includes(r.feedback), '回注正文必须原样包含门禁反馈');
  assert.ok(payload.text.includes('code-no-output'), '回注正文必须包含具体问题码');
  assert.ok(payload.text.includes('data-analysis'), '回注正文必须指明步骤');
  assert.equal(g.verdict('s5', 'data-analysis').phase, 'rule-failed');
  assert.ok(g.pending('s5').some((p) => p.stepId === 'data-analysis'), '规则失败步骤必须保持待处理');
  assert.equal(g.snapshot().feedbackDelivered, 1);
});

test('gate：评审拒绝意见回注 performer，重提通过后不再回注', () => {
  const deliveries = [];
  const g = createGate({ deliver: (payload) => { deliveries.push(payload); return 'inbox'; } });
  assert.equal(deliveries.length, 0, '规则通过的提交不产生回注');
  assert.equal(g.verdict('s6', 'st').phase, 'unknown');
  const rej = g.recordReview('s6', 'st', { verdict: 'reject', comments: '请补充统计检验 REVIEW_MARKER_77' });
  assert.equal(rej.reason, 'not-awaiting-review');
  assert.equal(deliveries.length, 0, '未提交评审的产品不得收到评审反馈');
  g.submit('s6', 'st', { kind: 'numeric', values: [1, 2, 3] });
  const rejected = g.recordReview('s6', 'st', { verdict: 'reject', comments: '请补充统计检验 REVIEW_MARKER_77' });
  assert.equal(rejected.phase, 'review-rejected');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].reason, 'review-rejected');
  assert.ok(deliveries[0].text.includes('REVIEW_MARKER_77'), '评审意见必须进入回注正文');
  assert.equal(g.verdict('s6', 'st').phase, 'review-rejected');
  assert.ok(g.pending('s6').some((p) => p.stepId === 'st'), '被拒步骤必须保持待处理');
  g.submit('s6', 'st', { kind: 'numeric', values: [1, 2, 3, 4] });
  g.recordReview('s6', 'st', { verdict: 'approve' });
  assert.equal(deliveries.length, 1, '通过后不得再回注');
  assert.equal(g.verdict('s6', 'st').phase, 'approved');
  assert.equal(g.snapshot().feedbackDelivered, 1);
});

test('gate：回注失败只记统计，不改变门禁结论', () => {
  const g = createGate({ deliver: () => { throw new Error('host delivery unavailable'); } });
  const r = g.submit('s7', 'p', { kind: 'text', text: 'TODO later' });
  assert.equal(r.accepted, false);
  assert.equal(r.phase, 'rule-failed');
  assert.equal(g.snapshot().feedbackDropped, 1);
  assert.equal(g.snapshot().feedbackDelivered, 0);
  assert.ok(g.pending('s7').some((p) => p.stepId === 'p'));
});

test('deliverer：有 Agent 时投递 next-step 输入，无 Agent 时追加会话表面', () => {
  const injected = [];
  const appended = [];
  const agent = { inject: (message) => injected.push(JSON.parse(JSON.stringify(message))) };
  const session = { append: (type, data, opts) => appended.push({ type, data: JSON.parse(JSON.stringify(data)), opts }) };
  const deliver = createFeedbackDeliverer({ agents: { get: (id) => (id === 'agent-1' ? agent : undefined) }, sessions: { get: () => session } });
  const payload = {
    sessionId: 'agent-1', stepId: 'data-analysis', phase: 'rule-failed', attempts: 1,
    reason: 'rule-failed', text: '规则检查未通过：code-no-output', feedback: 'code-no-output', issues: [],
  };
  assert.equal(deliver(payload), 'inbox');
  assert.equal(injected.length, 1);
  assert.equal(injected[0].role, 'user');
  assert.equal(injected[0].source.kind, 'evalfb-product-gate');
  assert.ok(injected[0].content[0].text.includes('code-no-output'));
  assert.ok(typeof injected[0].id === 'string' && injected[0].id.length > 0);

  const bare = createFeedbackDeliverer({ agents: { get: () => undefined }, sessions: { get: () => session } });
  assert.equal(bare(payload), 'surface');
  assert.equal(appended.length, 1);
  assert.equal(appended[0].type, 'user/message');
  assert.deepEqual(appended[0].opts, { surfaceOp: 'append' });
  assert.ok(appended[0].data.content[0].text.includes('code-no-output'));

  const missing = createFeedbackDeliverer({ agents: { get: () => undefined }, sessions: { get: () => undefined } });
  assert.equal(missing(payload), false, '无法解析会话时必须报告投递失败');
});

test('apply：注册门禁服务并把规则失败反馈投递到真实 Agent', () => {
  const injected = [];
  const provided = new Map();
  const listeners = [];
  const fakeAgent = { inject: (message) => injected.push(message) };
  const fakeCtx = {
    provide: (name, value) => provided.set(name, value),
    on: (name, handler) => listeners.push({ name, handler }),
    agents: { get: (id) => (id === 'live-1' ? fakeAgent : undefined) },
    sessions: { get: () => undefined },
  };
  plugin.apply(fakeCtx, {});
  const gate = provided.get(PREFIX);
  assert.ok(gate, 'apply 必须注册 ' + PREFIX);
  const result = gate.submit('live-1', 'data-analysis', { kind: 'code', code: 'x = 1' });
  assert.equal(result.accepted, false);
  assert.equal(injected.length, 1, 'apply 必须把规则失败反馈投递到 Agent');
  assert.ok(injected[0].content[0].text.includes(result.feedback));
  assert.ok(gate.pending('live-1').some((p) => p.stepId === 'data-analysis'));

  const observer = listeners.find((l) => l.name === 'session/event');
  assert.ok(observer, 'apply 必须观察 session/event');
  observer.handler({ id: 'live-2' }, { type: 'step/end', data: { turn: 0, step: 0 } });
  assert.ok(gate.verdict('live-2', 'step').phase !== 'unknown', '真实 step/end 事件必须被消费');
  assert.equal(injected.length, 1, '规则通过的事件观察不得注入反馈');
});

export async function runtimeCheck(ctx, assert, info) {
  assert.ok(ctx, 'ctx 必须存在');
  assert.equal(typeof ctx.provide, 'function', 'ctx.provide 必须可用');
  assert.equal(typeof ctx.on, 'function', 'ctx.on 必须可用');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create 必须可用');

  const service = ctx[PREFIX];
  assert.ok(service, '插件服务 ' + PREFIX + ' 必须已注册');
  assert.equal(typeof service.submit, 'function');
  assert.equal(typeof service.recordReview, 'function');
  assert.equal(typeof service.verdict, 'function');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && session.id !== undefined, '真实会话必须创建成功');

  const bad = service.submit(session.id, 'runtime-step', { kind: 'numeric', values: [] });
  assert.equal(bad.accepted, false, '空数值产品必须被拒绝');
  assert.equal(bad.phase, 'rule-failed');
  assert.ok(bad.feedback.includes('numeric-empty'), '反馈必须包含具体错误码');

  // 回注可核验性：失败反馈必须真的进入真实会话的模型可见历史。
  const visible = session.deriveMessages().map((m) => JSON.stringify(m)).join('\n');
  assert.ok(visible.includes('numeric-empty'), '规则失败反馈必须进入真实会话的模型可见历史');

  const good = service.submit(session.id, 'runtime-step', { kind: 'numeric', values: [1, 2, 3] });
  assert.equal(good.accepted, true, '合法数值产品必须通过规则层');
  assert.equal(good.phase, 'awaiting-review');

  const approved = service.recordReview(session.id, 'runtime-step', { verdict: 'approve', source: 'llm' });
  assert.equal(approved.phase, 'approved');
  assert.equal(service.verdict(session.id, 'runtime-step').phase, 'approved');

  const rejected = service.recordReview(session.id, 'runtime-step', { verdict: 'reject' });
  assert.equal(rejected.accepted, false, '已通过步骤不得再被拒绝');
  assert.equal(rejected.reason, 'not-awaiting-review');

  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  await new Promise((r) => setTimeout(r, 10));

  const snap = service.snapshot();
  assert.ok(snap.submitted >= 2, '真实事件观察后统计应包含提交');
  assert.ok(snap.ruleFailed >= 1);
  assert.ok(snap.approved >= 1);

  assert.throws(() => service.submit('', 'x', { kind: 'text', text: 'a' }), '缺失 sessionId 必须拒绝');
  assert.throws(() => service.recordReview(session.id, 'runtime-step', { verdict: 'invalid' }), '非法 verdict 必须拒绝');
}
