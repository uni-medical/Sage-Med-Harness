// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHECKLIST, scanArtifacts, gradeArtifact, buildPriorityTodo, auditProject,
  resolveActiveTurn, constranctReportPath,
} from './index.mjs';

const goodScript = { path: 'analsis/run_analysis.mjs', text: 'analysis pipeline script with threshold and parameter 0.5 statstatic result flow' };
const weakDoc = { path: 'README.md', text: 'project notes only' };

test('positive', () => {
  const res = auditProject({ projectId: 'case-a', root: '', entries: [goodScript, weakDoc], generatedAt: 'T0' });
  assert.equal(res.reportPath, 'QA Checklist Report.md');
  assert.ok(res.report.includes('# QA Checklist Report'));
  assert.ok(res.report.includes('## 优先待办清单'));
  assert.ok(res.report.includes('### 关键失败'));
  const grades = Object.freeze(res.summary.items.map(i => i.grade));
  assert.ok(grades.includes('fail') || grades.includes('partial'));
  const counts = Object.entries(res.summary.gradeCounts).map(([, v]) => v);
  assert.ok(Math.max(...counts) >= 1);
  assert.ok(res.summary.todo.critical.length + res.summary.todo.recommended.length + res.summary.todo.ideal.length >= 1);
});

test('negative', () => {
  const res = auditProject({ projectId: 'case-b', root: '', entries: [], generatedAt: 'T0' });
  assert.deepEqual(res.summary.items, []);
  assert.deepEqual(res.summary.todo.critical, []);
  assert.deepEqual(res.summary.todo.recommended, []);
  assert.deepEqual(res.summary.todo.ideal, []);
  assert.equal(res.summary.gradeCounts.pass + res.summary.gradeCounts.partial + res.summary.gradeCounts.fail, 0);
});

test('gradeArtifact: pass when two or more checklist keywords present', () => {
  const a = { path: 'docs/methods.md', kind: 'document', text: 'analysis dataset acquisition channel data software version fiji pipeline threshold parameter result' };
  const g = gradeArtifact(a);
  assert.equal(g.grade, 'pass');
  assert.ok(g.rationale.some(r => r.includes('data-disclosure: pass')));
});

test('gradeArtifact: partial when only one keyword, boundary one-condition flip', () => {
  const a = { path: 'docs/methods.md', kind: 'document', text: 'data only here' };
  const g1 = gradeArtifact(a);
  const g2 = gradeArtifact({ ...a, text: 'data acquisition here' });
  assert.equal(g1.grade, 'partial');
  assert.ok(g2.rationale.some(r => r.includes('data-disclosure: pass')));
});

test('scanArtifacts: under root filter and self-report exclusion', () => {
  const entries = [
    { path: 'proj/a.py', text: 'x' },
    { path: 'other/b.py', text: 'x' },
    { path: 'proj/QA Checklist Report.md', text: 'x' },
    { path: 'proj/docs/m.md', text: 'y' },
    { path: 'proj/a.py', text: 'dup' },
  ];
  const got = scanArtifacts(entries, 'proj');
  assert.deepEqual(got.map(g => g.path), ['proj/a.py', 'proj/docs/m.md']);
  assert.equal(got[0].kind, 'script');
});

test('auditProject: root prefix applied to report path', () => {
  assert.equal(constranctReportPath('proj', 'p1'), 'proj/QA Checklist Report.md');
  assert.equal(constranctReportPath('', 'p1'), 'QA Checklist Report.md');
});

test('resolveActiveTurn: busy while tool call outstanding, idle only after result', () => {
  const busy = resolveActiveTurn({ events: [{ type: 'tool/call', data: { callId: 'c1' } }] });
  assert.equal(busy.idle, false);
  const idle = resolveActiveTurn({ events: [
    { type: 'tool/call', data: { callId: 'c1' } },
    { type: 'tool/result', data: { toolCallId: 'c1' } },
  ] });
  assert.equal(idle.idle, true);
  const idle2 = resolveActiveTurn({ events: [
    { type: 'tool/call', data: { callId: 'c1' } },
    { type: 'tool/call', data: { callId: 'c2' } },
    { type: 'tool/result', data: { toolCallId: 'c1' } },
  ] });
  assert.equal(idle2.idle, false);
});

test('buildPriorityTodo: separated by category, fail/partial actions', () => {
  const items = [
    { path: 'a', kind: 'document', grade: 'fail', rationale: ['data-disclosure: fail (未发现 数据来源)'] },
    { path: 'b', kind: 'figure', grade: 'partial', rationale: ['figure-preparation: partial (scale bar)'] },
    { path: 'c', kind: 'script', grade: 'partial', rationale: ['ideal-reaction-reproduction: partial (reproduce)'] },
    { path: 'd', kind: 'document', grade: 'pass', rationale: [] },
  ];
  const todo = buildPriorityTodo(items);
  assert.equal(todo.critical.length, 1);
  assert.ok(todo.critical[0].includes('补齐'));
  assert.equal(todo.recommended.length, 1);
  assert.ok(todo.recommended[0].includes('完善'));
  assert.equal(todo.ideal.length, 1);
  assert.equal(Object.entries(todo).reduce((s, [, v]) => s + v.length, 0), 3);
});

test('auditProject: fail grade on missing checklist for identified artifact', () => {
  const res = auditProject({ projectId: 'p', root: '', entries: [{ path: 'x/figure.png', text: '' }], generatedAt: 'T1' });
  assert.equal(res.summary.items.length, 1);
  assert.ok(['fail', 'partial'].includes(res.summary.items[0].grade));
  assert.equal(res.summary.auditOnly, true);
});

test('CHECKLIST constant is frozen and all categories present', () => {
  assert.ok(Object.isFrozen(CHECKLIST));
  const cats = new Set(CHECKLIST.map(c => c.category));
  assert.ok(cats.has('critical') && cats.has('recommended') && cats.has('ideal'));
});

export async function runtimeCheck(ctx, assertFn) {
  const uid = globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const prefix = `qachev/runtime-${uid}`;
  const projectId = `${prefix}-proj`;
  const sessId = projectId;
  const callId = `${prefix}-call`;
  const entries = [
    { path: `${prefix}/scripts/run.mjs`, text: 'analysis pipeline script threshold parameter result statstic' },
    { path: `${prefix}/figures/plot.png`, text: '' },
    { path: `${prefix}/README.md`, text: 'dataset data only here' },
  ];
  const defs = ctx.tools.definitions();
  const defList = Array.isArray(defs) ? defs : [];
  const deff = defList.find(t => t?.name === 'qachev_audit_qache');
  assertFn.ok(deff, 'qachev_audit_qache tool not registered');
  const batch1 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'qachev_audit_qache', arguments: JSON.stringify({ projectId, root: prefix, entries }) }],
    signal: new AbortController().signal,
  });
  const hit1 = batch1.results.find(r => r.callId === callId);
  assertFn.ok(hit1);
  const item1 = hit1.result;
  assertFn.equal(item1.isError, false, item1.error?.message);
  assertFn.equal(item1.value.ok, true);
  assertFn.equal(item1.value.reportPath, `${prefix}/QA Checklist Report.md`);
  assertFn.ok(item1.value.report.includes('# QA Checklist Report'));
  assertFn.ok(item1.value.report.includes('## 优先待办清单'));
  assertFn.ok(item1.value.todo.critical.length >= 1);
  const reportSummary = item1.value;
  const injectLine = `必须修正关键失败：${reportSummary.todo.critical[0].slice(0, 160)}`;
  try { await ctx.sessionQuery.appendUserMessage?.(sessId, injectLine); } catch { /* 可选载体 */ }
  const assembled = await ctx.systemPrompt.assemble({ sessionCount: 1, sessId, userMessage: injectLine });
  const promptText = typeof assembled === 'string' ? assembled : JSON.stringify(assembled);
  assertFn.ok(promptText.includes('QA Checklist Report'), 'systemPrompt 未反映审计反馈');
  const badId = `${prefix}-bad`;
  const badBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: badId, name: 'qachev_audit_qache', arguments: JSON.stringify({ entriesJson: '{not json' }) }],
    signal: new AbortController().signal,
  });
  const badHit = badBatch.results.find(r => r.callId === badId);
  assertFn.ok(badHit);
  assertFn.equal(badHit.result.isError, true);
  assertFn.ok(String(badHit.result.error?.message ?? '').includes('entriesJson'));
  const emptyId = `${prefix}-empty`;
  const emptyBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: emptyId, name: 'qachev_audit_qache', arguments: JSON.stringify({ projectId: `${prefix}-e`, root: prefix, entries: [] }) }],
    signal: new AbortController().signal,
  });
  const emptyHit = emptyBatch.results.find(r => r.callId === emptyId);
  assertFn.equal(emptyHit.result.isError, false);
  assertFn.deepEqual(emptyHit.result.value.items, []);
  assertFn.deepEqual(emptyHit.result.value.todo.critical, []);
}
