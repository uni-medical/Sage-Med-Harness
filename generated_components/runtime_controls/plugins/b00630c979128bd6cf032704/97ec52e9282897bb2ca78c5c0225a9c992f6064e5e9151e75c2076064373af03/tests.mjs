// LOCKED: false
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  name, inject, apply, classifyContextSignals, extractDataPoints, uniq,
  mergeEmpiricalReport, empiricalSuite, compatedConversation,
  updateProceduralMemory, composePrompts, resetRoundMemory
} from './index.mjs';

assert.equal(typeof name, 'string', name);
assert.equal(Array.isArray(inject), true, true);
assert.equal(inject.includes('systemPrompt'), true, true);

// ---------- 单测：纯逻辑 ----------
test('classify: overflow / round-complete / none', () => {
  assert.equal(classifyContextSignals({ contextOverflow: true }), 'overflow');
  assert.equal(classifyContextSignals({ tokenOverflow: true }), 'overflow');
  assert.equal(classifyContextSignals({ roundEnded: true }), 'round-complete');
  assert.equal(classifyContextSignals({ roundReport: '[data-point] acc=0.91' }), 'round-complete');
  assert.equal(classifyContextSignals({}), 'none');
  assert.equal(classifyContextSignals(null), 'none');
});

test('extractDataPoints keeps data points only', () => {
  const pts = extractDataPoints('loss 0.2\n[data-point] accuracy=0.91\n[data-point] accuracy=0.91\ndp: f1=0.88');
  assert.deepEqual(pts, ['accuracy=0.91', 'f1=0.88']);
  assert.deepEqual(extractDataPoints(''), []);
  assert.deepEqual(extractDataPoints(42), []);
});

test('mergeEmpiricalReport retains all data points and prunes duplicates', () => {
  const prior = 'old line\n[data-point] acc=0.91';
  const report = 'new line\n[data-point] acc=0.91\n[data-point] f1=0.88';
  const out = mergeEmpiricalReport(prior, report);
  assert.equal(out.received, true, true);
  assert.equal(out.duplicatesPruned, 1, 1);
  assert.equal(out.merged.includes('old line'), true, true);
  assert.equal(out.merged.includes('new line'), true, true);
  assert.deepEqual(out.mergedPoints, ['acc=0.91', 'f1=0.88']);
  const empty = mergeEmpiricalReport(prior, '   ');
  assert.equal(empty.received, false, false);
  assert.equal(empty.reason, 'empty-report');
});

test('mergeEmpiricalReport prunes when exceeding maxChars', () => {
  const long = Array.from({ length: 200 }, (_, i) => 'line' + i + '-abcdefgh').join('\n');
  const out = mergeEmpiricalReport('', long, 300);
  assert.equal(out.pruned, true, true);
  assert.equal(out.merged.length <= 300, true, true);
});

test('empiricalSuite integrator holds all data points', () => {
  const out = empiricalSuite('', '[data-point] acc=0.91\n[data-point] f1=0.88', 'integrator');
  assert.equal(out.stage, 'integrator');
  assert.equal(out.received, true, true);
  assert.deepEqual(out.mergedPoints, ['acc=0.91', 'f1=0.88']);
  const an = empiricalSuite('acc=0.91', '', 'analyst');
  assert.equal(an.stage, 'analyst');
  const bad = empiricalSuite('', 'x', 'unknown');
  assert.equal(bad.received, false, false);
});

test('compatedConversation only fires on overflow', () => {
  const no = compatedConversation(['a', 'b'], false);
  assert.equal(no.compated, false, false);
  assert.equal(no.text, null);
  assert.deepEqual(no.state, ['a', 'b']);
  const yes = compatedConversation(['a', 'b'], true);
  assert.equal(yes.compated, true, true);
  assert.equal(yes.text.startsWith('Sub-agent work summary: '), true, true);
  assert.deepEqual(yes.state, []);
});

test('updateProceduralMemory writes active overview and passive doc', () => {
  const st = { procedural: '' };
  const r = updateProceduralMemory(st, { active: 'Main entry: run.py', passive: 'long notes' });
  assert.equal(r.updatedActive, true, true);
  assert.equal(r.updatedPassive, true, true);
  assert.equal(st.procedural.includes('Main entry: run.py'), true, true);
  assert.equal(st.procedural.includes('long notes'), true, true);
});

test('composePrompts reflects memory state', () => {
  const secs = composePrompts({ empirical: 'acc=0.91', procedural: 'overview' });
  assert.equal(secs.length, 2, 2);
  assert.equal(secs[0].name, 'dbMemSurface:empirical');
  assert.equal(secs[1].name, 'dbMemSurface:procedural');
  assert.equal(composePrompts({}).length, 0, 0);
});

// ---------- 顶层 exact-name 正反例 ----------
test('positive', () => {
  // 触发：有轮次报告 -> 经验记忆保留数据点并可注入提示；有上下文溢出 -> 压缩回退
  const out = mergeEmpiricalReport(resetRoundMemory().empirical, '[data-point] acc=0.92\nreport detail');
  assert.equal(out.received, true, true);
  assert.deepEqual(out.mergedPoints, ['acc=0.92']);
  const prompt = composePrompts({ empirical: out.merged, procedural: 'code overview' });
  assert.equal(prompt.length, 2, 2);
  assert.equal(prompt[0].text.includes('acc=0.92'), true, true);
  assert.equal(prompt[1].text.includes('code overview'), true, true);
  const comp = compatedConversation(['verbose output'], true);
  assert.equal(comp.compated, true, true);
  assert.equal(comp.text.includes('Sub-agent work summary'), true, true);
});

test('negative', () => {
  // 未触发：空轮次报告不产生经验记忆；无溢出不压缩；空状态不注入提示
  const out = mergeEmpiricalReport('', '');
  assert.equal(out.received, false, false);
  assert.equal(out.merged, '');
  const comp = compatedConversation(['verbose output'], false);
  assert.equal(comp.compated, false, false);
  assert.equal(comp.text, null);
  const prompt = composePrompts(resetRoundMemory());
  assert.equal(prompt.length, 0, 0);
});

// ---------- 真实宿主探测 ----------
export async function runtimeCheck(ctx, assert) {
  const before = await ctx.systemPrompt.assemble({});
  assert.equal(typeof before.sections, 'object', true);

  const uid = 'dbMemSurface-probe-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  const batch = await ctx.tools.execute({
    calls: [
      { callType: 'tool-call', id: uid + '-1', name: 'dbMemSurface_empiricalPipeline', arguments: JSON.stringify({ prior: '', report: 'finding X\n[data-point] acc=0.92' }),
        selectr: { type: 'have', toolCallId: uid + '-1' } },
      { callType: 'tool-call', id: uid + '-2', name: 'dbMemSurface_updateProcedural', arguments: JSON.stringify({ active: 'active overview ' + uid, passive: 'passive doc ' + uid }),
        selectr: { type: 'have', toolCallId: uid + '-2' } }
    ],
    signal: new AbortController().signal
  });
  const hit1 = batch.results.find(r => r.callId === uid + '-1');
  assert.ok(hit1, 'empiricalPipeline result missing');
  assert.equal(hit1.result.isError, false, hit1.result.error?.message);
  assert.equal(hit1.result.value.received, true, true);
  assert.deepEqual(hit1.result.value.mergedPoints, ['acc=0.92']);

  const hit2 = batch.results.find(r => r.callId === uid + '-2');
  assert.ok(hit2, 'updateProcedural result missing');
  assert.equal(hit2.result.isError, false, hit2.result.error?.message);
  assert.equal(hit2.result.value.updatedActive, true, true);

  const after = await ctx.systemPrompt.assemble({});
  assert.equal(typeof after.sections, 'object', true);
  assert.equal(Array.isArray(after.sections), true, true);
  const empSec = after.sections.find(s => s.name === 'dbMemSurface:empirical');
  assert.ok(empSec, 'empirical section missing after memory update');
  assert.equal(empSec.text.includes('acc=0.92'), true, true);
  const procSec = after.sections.find(s => s.name === 'dbMemSurface:procedural');
  assert.ok(procSec, 'procedural section missing after memory update');
  assert.equal(procSec.text.includes(uid), true, true);

  // 反向基线：空报告不新增数据点
  const uid2 = uid + '-neg';
  const batch2 = await ctx.tools.execute({
    calls: [{ callType: 'tool-call', id: uid2, name: 'dbMemSurface_recordEmpirical', arguments: JSON.stringify({ report: '   ' }), selector: { type: 'have', toolCallId: uid2 } }],
    signal: new AbortController().signal
  });
  const hit3 = batch2.results.find(r => r.callId === uid2);
  assert.ok(hit3, 'recordEmpirical result missing');
  assert.equal(hit3.result.isError, false, hit3.result.error?.message);
  assert.equal(hit3.result.value.received, false, false);
}
