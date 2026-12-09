// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  evaluateSubmissionValidity,
  classifyFailure,
  decideReportKind,
  updateIdeaSpace,
  summarizeEvents,
  buildReport,
} from './index.mjs';

const SERVICE_KEY = 'drugagentEvalFeedback';

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('validity: all rules satisfied', () => {
  const r = evaluateSubmissionValidity({
    codeRanWithoutError: true,
    producedSubmissionFile: true,
    formatCompliant: true,
    score: 0.9,
    baselineScore: 0.95,
  });
  assert.equal(r.valid, true);
  assert.deepEqual(r.reasons, []);
  assert.equal(r.performanceOk, true);
});

test('validity: performance below 10% tolerance fails', () => {
  const r = evaluateSubmissionValidity({
    codeRanWithoutError: true,
    producedSubmissionFile: true,
    formatCompliant: true,
    score: 0.8,
    baselineScore: 0.95,
  });
  assert.equal(r.valid, false);
  assert.ok(r.reasons.includes('performance-below-baseline-tolerance'));
  assert.equal(r.performanceOk, false);
});

test('validity: exactly at floor passes', () => {
  const r = evaluateSubmissionValidity({
    codeRanWithoutError: true,
    producedSubmissionFile: true,
    formatCompliant: true,
    score: 0.9,
    baselineScore: 1.0,
  });
  assert.equal(r.performanceOk, true);
  assert.equal(r.valid, true);
});

test('validity: missing performance evidence invalid', () => {
  const r = evaluateSubmissionValidity({
    codeRanWithoutError: true,
    producedSubmissionFile: true,
    formatCompliant: true,
  });
  assert.equal(r.valid, false);
  assert.ok(r.reasons.includes('missing-performance-evidence'));
});

test('validity: rejects non-boolean flags', () => {
  assert.throws(() => evaluateSubmissionValidity({ codeRanWithoutError: 'yes' }), TypeError);
  assert.throws(() => evaluateSubmissionValidity(null), TypeError);
});

test('classifyFailure: priority order', () => {
  assert.equal(classifyFailure({ fabricatedResult: true, formatViolation: true }), 'hallucination');
  assert.equal(classifyFailure({ formatViolation: true, domainMisuse: true }), 'format');
  assert.equal(classifyFailure({ domainMisuse: true, unresolvedRuntimeError: true }), 'domain');
  assert.equal(classifyFailure({ unresolvedRuntimeError: true }), 'debugging');
  assert.equal(classifyFailure({}), null);
});

test('classifyFailure: rejects non-boolean', () => {
  assert.throws(() => classifyFailure({ domainMisuse: 1 }), TypeError);
});

test('decideReportKind', () => {
  assert.equal(decideReportKind([]), 'performance');
  assert.equal(decideReportKind(['protein-featurizer']), 'failure');
  assert.throws(() => decideReportKind('x'), TypeError);
  assert.throws(() => decideReportKind(['']), TypeError);
});

test('updateIdeaSpace: failure discards, performance marks tried', () => {
  const ideas = [
    { id: 'a', status: 'pending' },
    { id: 'b', status: 'pending' },
  ];
  const afterFail = updateIdeaSpace(ideas, { kind: 'failure', ideaId: 'a', failureType: 'domain' });
  assert.equal(afterFail[0].status, 'discarded');
  assert.equal(afterFail[0].failureType, 'domain');
  assert.equal(afterFail[1].status, 'pending');
  const afterPerf = updateIdeaSpace(afterFail, { kind: 'performance', ideaId: 'b', score: 0.88 });
  assert.equal(afterPerf[1].status, 'tried');
  assert.equal(afterPerf[1].score, 0.88);
});

test('updateIdeaSpace: unknown idea throws', () => {
  assert.throws(() => updateIdeaSpace([{ id: 'a', status: 'pending' }], { kind: 'failure', ideaId: 'z' }), /unknown ideaId/);
});

// 真实宿主事件词汇：turn/start、step/start、tool/call、tool/result。
test('summarizeEvents counts real dsh-session event types', () => {
  const s = summarizeEvents([
    { type: 'turn/start', data: { turn: 0 } },
    { type: 'step/start', data: { turn: 0, step: 0 } },
    { type: 'tool/call', data: { turn: 0, step: 0, callId: 'call-1', name: 'bash', arguments: '{}' } },
    {
      type: 'tool/result',
      data: {
        turn: 0,
        step: 0,
        message: { role: 'tool', isError: false, content: [{ type: 'text', text: '[exit code: 3]' }] },
      },
    },
    { type: 'tool/call', data: { turn: 0, step: 0, callId: 'call-2', name: 'bash', arguments: '{}' } },
    {
      type: 'tool/result',
      data: {
        turn: 0,
        step: 0,
        message: { role: 'tool', isError: true, content: [{ type: 'text', text: 'boom' }] },
        error: { name: 'ToolError', code: 'tool-failed', reason: 'boom' },
      },
    },
    { type: 'step/end', data: { turn: 0, step: 0 } },
    { type: 'turn/end', data: { turn: 0 } },
  ]);
  assert.equal(s.turns, 1);
  assert.equal(s.steps, 1);
  assert.equal(s.toolCalls, 2);
  assert.equal(s.toolFailures, 1);
  assert.equal(s.lastError, 'boom');
});

// 负例：非零退出码写在正文且 isError=false，不构成工具失败。
test('summarizeEvents: non-zero exit code in body is not a tool failure', () => {
  const s = summarizeEvents([
    { type: 'tool/call', data: { turn: 0, step: 0, callId: 'call-1', name: 'bash', arguments: '{}' } },
    {
      type: 'tool/result',
      data: {
        turn: 0,
        step: 0,
        message: { role: 'tool', isError: false, content: [{ type: 'text', text: '[exit code: 3]' }] },
      },
    },
  ]);
  assert.equal(s.toolCalls, 1);
  assert.equal(s.toolFailures, 0);
  assert.equal(s.lastError, null);
});

test('summarizeEvents: error identity without reason falls back to code', () => {
  const s = summarizeEvents([
    {
      type: 'tool/result',
      data: {
        turn: 1,
        step: 2,
        message: { role: 'tool', isError: true, content: [] },
        error: { name: 'ToolError', code: 'E_TOOL' },
      },
    },
  ]);
  assert.equal(s.toolFailures, 1);
  assert.equal(s.lastError, 'E_TOOL');
});

test('summarizeEvents rejects bad input', () => {
  assert.throws(() => summarizeEvents([{ type: 1 }]), TypeError);
  assert.throws(() => summarizeEvents('x'), TypeError);
});

test('buildReport validates failureType', () => {
  const r = buildReport({ kind: 'failure', ideaId: 'a', failureType: 'domain' });
  assert.equal(r.failureType, 'domain');
  assert.throws(() => buildReport({ kind: 'failure', ideaId: 'a', failureType: 'nope' }), TypeError);
  assert.throws(() => buildReport({ kind: 'other', ideaId: 'a' }), TypeError);
});

test('apply requires ctx.provide', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

test('apply registers service and records real session events', () => {
  const provided = {};
  const handlers = [];
  const fakeCtx = {
    provide(k, v) { provided[k] = v; },
    on(evt, fn) { handlers.push([evt, fn]); },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided.drugagentEvalFeedback);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0][0], 'session/event');
  const session = { id: 's1' };
  handlers[0][1](session, { type: 'tool/call', data: { turn: 0, step: 0, callId: 'c1', name: 'bash', arguments: '{}' } });
  handlers[0][1](session, {
    type: 'tool/result',
    data: { turn: 0, step: 0, message: { role: 'tool', isError: true, content: [] }, error: { name: 'X', code: 'boom' } },
  });
  const sum = svc.summarize(session);
  assert.equal(sum.toolCalls, 1);
  assert.equal(sum.toolFailures, 1);
  assert.equal(sum.lastError, 'boom');
});

// 状态隔离：不同会话（真实 session.id）不得共享统计。
test('apply keeps per-session state', () => {
  const fakeCtx = { provide() {}, on() {} };
  const svc = apply(fakeCtx, {});
  const a = { id: 'sa' };
  const b = { id: 'sb' };
  svc.recordEvent(a, { type: 'tool/call', data: {} });
  assert.equal(svc.summarize(a).toolCalls, 1);
  assert.equal(svc.summarize(b).toolCalls, 0);
});

export async function runtimeCheck(ctx, assert, info) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create required');

  // 使用宿主已经安装的真实服务实例（不在此再次 apply 插件）。
  const svc = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get(SERVICE_KEY)
    : ctx[SERVICE_KEY];
  assert.ok(svc && typeof svc === 'object', `宿主注册表中应能读到 ${SERVICE_KEY}`);

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'session.append required');
  svc.reset(session);

  // 真实会话事件：tool/call 由宿主产生，服务必须累计为一次工具调用。
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('tool/call', { turn: 0, step: 0, callId: 'runtime-probe-1', name: 'bash', arguments: '{}' });

  const sum = svc.summarize(session);
  assert.equal(sum.turns, 1, '真实 turn/start 应累计回合');
  assert.equal(sum.steps, 1, '真实 step/start 应累计步骤');
  assert.equal(sum.toolCalls, 1, '真实 tool/call 应累计工具调用');
  assert.equal(sum.toolFailures, 0, '仅有工具调用时不应计失败');

  // 宿主 tool/result 负载（message.isError + error 身份）驱动失败计数。
  svc.recordEvent(session, {
    type: 'tool/result',
    data: {
      turn: 0,
      step: 0,
      message: { role: 'tool', isError: true, content: [{ type: 'text', text: 'probe failed' }] },
      error: { name: 'ProbeError', code: 'probe-failed', reason: 'probe-failure' },
    },
  });
  const failed = svc.summarize(session);
  assert.equal(failed.toolFailures, 1, 'isError=true 的 tool/result 应计为工具失败');
  assert.equal(failed.lastError, 'probe-failure', '应保留失败原因');

  // 真实评价路径：允许与拒绝两种结果（基线 0.9，容差 0.1 → floor 0.81）。
  svc.setBaseline(session, 0.9);
  const ok = svc.evaluate(session, {
    codeRanWithoutError: true,
    producedSubmissionFile: true,
    formatCompliant: true,
    score: 0.88,
  });
  assert.equal(ok.valid, true, 'expected valid submission at 0.88 vs baseline 0.9');

  const bad = svc.evaluate(session, {
    codeRanWithoutError: true,
    producedSubmissionFile: false,
    formatCompliant: true,
    score: 0.5,
  });
  assert.equal(bad.valid, false, 'expected invalid submission');
  assert.ok(bad.reasons.includes('missing-submission-file'));

  // 缺失输入路径
  assert.throws(() => svc.evaluate(session, { codeRanWithoutError: true }), TypeError);

  // 报告由真实事件统计驱动，并更新想法集
  svc.setIdeas(session, [{ id: 'idea-1', status: 'pending' }]);
  const rep = svc.report(session, { ideaId: 'idea-1', missingCapabilities: ['protein-featurizer'] });
  assert.equal(rep.kind, 'failure');
  assert.equal(rep.stats.toolCalls, 1, '报告统计应来自真实工具调用');
  assert.equal(rep.stats.toolFailures, 1, '报告统计应来自真实工具失败');
  const ideas = svc.getIdeas(session);
  assert.equal(ideas[0].status, 'discarded');

  svc.reset(session);
  const cleared = svc.summarize(session);
  assert.equal(cleared.turns, 0, 'reset 后回合计数应归零');
  assert.equal(cleared.toolCalls, 0, 'reset 后工具调用应归零');
}