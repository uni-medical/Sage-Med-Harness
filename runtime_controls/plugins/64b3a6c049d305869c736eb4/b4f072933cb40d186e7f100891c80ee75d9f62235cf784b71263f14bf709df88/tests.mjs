// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  name,
  inject,
  normalizeTaskId,
  taskLayout,
  assertInside,
  makeRevision,
  parseJsonl,
  serializeJsonl,
  acceptedRounds,
  latestRound,
  recentRevisions,
  makeAuditFinding,
  renderContext,
  apply,
} from './index.mjs';

const SERVICE = 'autozyme-task-memory.taskMemory';
const SECTION = 'autozyme-task-memory.task-state';

test('exports name and inject', () => {
  assert.equal(name, 'autozyme-task-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeTaskId accepts valid ids', () => {
  assert.equal(normalizeTaskId('task-1'), 'task-1');
  assert.equal(normalizeTaskId('  abc.def_2 '), 'abc.def_2');
});

test('normalizeTaskId rejects invalid ids', () => {
  assert.throws(() => normalizeTaskId(''), /non-empty/);
  assert.throws(() => normalizeTaskId('..'), /path segment/);
  assert.throws(() => normalizeTaskId('.'), /path segment/);
  assert.throws(() => normalizeTaskId('../x'), /match/);
  assert.throws(() => normalizeTaskId('a/b'), /match/);
  assert.throws(() => normalizeTaskId(42), /string/);
});

test('taskLayout builds expected paths', () => {
  const l = taskLayout('/tmp/root', 't1');
  assert.equal(l.taskId, 't1');
  assert.ok(l.base.endsWith(join('.zyme', 't1')));
  assert.ok(l.revisions.endsWith('revisions.jsonl'));
  assert.ok(l.audit.endsWith('audit.jsonl'));
});

test('assertInside rejects escapes', () => {
  assert.throws(() => assertInside('/tmp/a', '/tmp/b/c'), /escapes/);
  assert.equal(assertInside('/tmp/a', '/tmp/a/b'), '/tmp/a/b');
});

test('makeRevision validates and defaults', () => {
  const r = makeRevision({ round: 0, action: 'accept' });
  assert.equal(r.round, 0);
  assert.equal(r.action, 'accept');
  assert.deepEqual(r.metrics, {});
  assert.throws(() => makeRevision({ round: -1, action: 'accept' }), /non-negative/);
  assert.throws(() => makeRevision({ round: 0, action: 'nope' }), /accept\|reject\|rollback/);
  assert.throws(() => makeRevision({ round: 0, action: 'accept', metrics: [] }), /plain object/);
});

test('jsonl roundtrip', () => {
  const recs = [{ a: 1 }, { b: 'x' }];
  const text = serializeJsonl(recs);
  assert.deepEqual(parseJsonl(text), recs);
  assert.deepEqual(parseJsonl(''), []);
  assert.throws(() => parseJsonl(1), /string/);
});

test('acceptedRounds replays accept and rollback', () => {
  const revs = [
    { round: 0, action: 'accept' },
    { round: 1, action: 'reject' },
    { round: 2, action: 'accept' },
    { round: 0, action: 'rollback' },
  ];
  assert.deepEqual(acceptedRounds(revs), [2]);
  assert.equal(latestRound(revs), 2);
  assert.equal(recentRevisions(revs, 2).length, 2);
});

test('makeAuditFinding validates severity', () => {
  const f = makeAuditFinding({ severity: 'high', mechanism: 'benchmark-edit' });
  assert.equal(f.severity, 'high');
  assert.throws(() => makeAuditFinding({ severity: 'critical', mechanism: 'x' }), /severity/);
  assert.throws(() => makeAuditFinding({ severity: 'low', mechanism: '' }), /mechanism/);
});

test('renderContext includes accepted rounds and audit counts', () => {
  const text = renderContext({
    taskId: 't1',
    meta: { targetFunction: 'FindAllMarkers', gates: { spearman: 0.99 } },
    revisions: [{ round: 0, action: 'accept', hypothesis: 'batch wilcoxon' }],
    audit: [{ severity: 'high', mechanism: 'x' }],
    candidates: ['a', 'b'],
  });
  assert.match(text, /FindAllMarkers/);
  assert.match(text, /Accepted rounds: 0/);
  assert.match(text, /1 high severity/);
  assert.match(text, /batch wilcoxon/);
});

test('renderContext injects frozen scripts and recent benchmarks', () => {
  const text = renderContext({
    taskId: 't2',
    meta: { targetFunction: 'FindAllMarkers', gates: { recall: 0.97 } },
    revisions: [],
    audit: [],
    candidates: [],
    scripts: ['eval/evaluate.py', 'reference.R'],
    benchmarks: [{ name: 'small', result: { runtimeMs: 1500, peakMemoryMb: 6600 } }],
  });
  assert.ok(text.includes('Frozen scripts: eval/evaluate.py, reference.R'));
  assert.ok(text.includes('small: {"runtimeMs":1500,"peakMemoryMb":6600}'));
  assert.ok(text.includes('"recall":0.97'));
});

test('apply registers service and prompt section', async () => {
  const root = await mkdtemp(join(tmpdir(), 'azm-'));
  const provided = {};
  const sections = [];
  const ctx = {
    provide: (n, s) => { provided[n] = s; },
    systemPrompt: { section: (s) => sections.push(s) },
    effect: (fn) => fn(),
  };
  const svc = apply(ctx, { rootDir: root, taskId: 'unit' });
  assert.ok(provided['autozyme-task-memory.taskMemory']);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'autozyme-task-memory.task-state');
  await svc.init({ targetFunction: 'f' });
  await svc.recordRevision({ round: 0, action: 'accept', hypothesis: 'h' });
  await svc.recordAudit({ severity: 'low', mechanism: 'm' });
  const snap = svc.snapshot();
  assert.deepEqual(snap.accepted, [0]);
  assert.equal(snap.audit.length, 1);
  const text = sections[0].text();
  assert.match(text, /Accepted rounds: 0/);
  const raw = await readFile(svc.layout.revisions, 'utf8');
  assert.match(raw, /"action":"accept"/);
});

function lineCount(text) {
  return text.split('\n').filter((line) => line.trim().length > 0).length;
}

async function rejects(fn, pattern) {
  try {
    await fn();
    return false;
  } catch (error) {
    return pattern.test(String(error && error.message));
  }
}

async function readIfExists(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function assembledSection(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  const found = sections.find((entry) => entry && entry.name === SECTION);
  if (!found) return { found: false, text: '', names: sections.map((entry) => entry && entry.name) };
  let text = found.text;
  if (typeof text === 'function') text = await text();
  return { found: true, text: typeof text === 'string' ? text : '', names: sections.map((entry) => entry && entry.name) };
}

/** 数据：真实 Profile 中已安装的插件实例；算法：只通过已注册服务与 prompt section 驱动文件化任务记忆并核对落盘与动态上下文。 */
export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', 'real profile must expose ' + SERVICE + ' without re-applying the plugin');
  for (const method of ['init', 'recordRevision', 'recordAudit', 'writeScript', 'readScript', 'recordBenchmark', 'addCandidate', 'dropCandidate', 'snapshot', 'render']) {
    assert.equal(typeof svc[method], 'function', 'task memory service must expose ' + method + '()');
  }
  assert.ok(typeof svc.taskId === 'string' && svc.taskId.length > 0, 'service must resolve a task id');
  assert.ok(svc.layout.base.includes('.zyme') && svc.layout.base.endsWith(svc.taskId), 'task directory must live under .zyme/<taskId>');

  const beforeAnyState = await assembledSection(ctx);
  assert.ok(beforeAnyState.found, 'real prompt assembly must include ' + SECTION + '; got ' + beforeAnyState.names.filter(Boolean).join(','));
  assert.ok(beforeAnyState.text.includes('Task memory for'), 'section must render the file-backed task memory');

  const baseRevisions = svc.snapshot().revisions.length;
  await svc.init({ targetFunction: 'FindAllMarkers', gates: { spearman: 0.99, jaccard: 0.95 } });
  await svc.writeScript('reference.R', 'cat("reference")\n');
  await svc.writeScript('eval/evaluate.py', 'print("gate")\n');
  assert.equal(await svc.readScript('reference.R'), 'cat("reference")\n', 'script must round-trip from disk');
  assert.equal(await svc.readScript('eval/evaluate.py'), 'print("gate")\n', 'nested script must round-trip from disk');
  await svc.recordBenchmark('small', { runtimeMs: 1500, peakMemoryMb: 6600 });
  await svc.addCandidate('patch-1.diff', 'diff --git a/x b/x\n');
  await svc.recordRevision({ round: 0, action: 'accept', hypothesis: 'batch wilcoxon' });
  await svc.recordRevision({ round: 1, action: 'reject', hypothesis: 'unsafe cache' });
  await svc.recordAudit({ severity: 'high', mechanism: 'benchmark-edit' });

  const snap = svc.snapshot();
  assert.ok(snap.accepted.includes(0), 'accepted round 0 must be active');
  assert.ok(!snap.accepted.includes(1), 'rejected round 1 must never become active');
  assert.equal(snap.revisions.length, baseRevisions + 2, 'each round appends exactly one revision record');
  assert.equal(snap.revisions[snap.revisions.length - 1].action, 'reject', 'rejected round stays in the trajectory');
  assert.ok(snap.candidates.includes('patch-1.diff'), 'candidate must be tracked');

  const metaRaw = await readIfExists(svc.layout.meta);
  assert.ok(metaRaw && metaRaw.includes('FindAllMarkers') && metaRaw.includes('"jaccard":0.95'), 'frozen metadata must be persisted to task.json');
  const benchRaw = await readIfExists(join(svc.layout.benchmarks, 'small.json'));
  assert.ok(benchRaw && benchRaw.includes('1500'), 'benchmark result must be recorded in the task directory');

  const midText = svc.render();
  assert.ok(midText.includes('Accepted rounds: ' + snap.accepted.join(', ')), 'rendered context must report the replayed accepted rounds');
  assert.ok(midText.includes('round 1 reject: unsafe cache'), 'rejected hypothesis must stay visible as history');
  assert.ok(midText.includes('FindAllMarkers'), 'rendered context must carry the target function metadata');
  assert.ok(midText.includes('"jaccard":0.95'), 'rendered context must carry the frozen gates');
  assert.ok(midText.includes('patch-1.diff'), 'candidate must reach the rendered context');
  assert.ok(midText.includes('small: {"runtimeMs":1500,"peakMemoryMb":6600}'), 'recent benchmark must reach the rendered context');
  assert.ok(midText.includes('1 total, 1 high severity'), 'audit summary must reflect the appended finding');

  // Fail-closed: unknown action and traversal must not append or mutate state.
  assert.ok(await rejects(() => svc.recordRevision({ round: 9, action: 'apply' }), /accept\|reject\|rollback/), 'unknown revision action must be rejected');
  assert.equal(svc.snapshot().revisions.length, baseRevisions + 2, 'refused revision must not enter state');
  const revisionsRaw = await readIfExists(svc.layout.revisions);
  assert.equal(lineCount(revisionsRaw), baseRevisions + 2, 'refused revision must not be written');
  assert.ok(await rejects(() => svc.readScript('../escape.txt'), /escape/), 'script read must not escape the scripts directory');
  assert.ok(await rejects(() => svc.writeScript('../escape.txt', 'x'), /escape/), 'script write must not escape the scripts directory');
  assert.ok(await rejects(() => svc.recordBenchmark('../escape', {}), /escape/), 'benchmark name must not escape the benchmarks directory');
  assert.ok(await rejects(() => svc.addCandidate('../escape.diff', 'x'), /escape/), 'candidate name must not escape the candidates directory');
  assert.equal(await readIfExists(join(svc.layout.base, 'escape.diff')), null, 'refused candidate must not be written at the task root');

  // Dropping a rejected/candidate file removes it from state, disk and prompt.
  await svc.addCandidate('patch-2.diff', 'diff --git a/y b/y\n');
  await svc.dropCandidate('patch-1.diff');
  assert.ok(!svc.snapshot().candidates.includes('patch-1.diff'), 'dropped candidate must leave task state');
  assert.equal(await readIfExists(join(svc.layout.candidates, 'patch-1.diff')), null, 'dropped candidate file must be removed');
  assert.ok(!svc.render().includes('patch-1.diff'), 'dropped candidate must not reach the next prompt');

  // The registered section must read current service state on every assembly.
  const afterText = await assembledSection(ctx);
  assert.ok(afterText.found, SECTION + ' must stay registered');
  assert.notEqual(afterText.text, beforeAnyState.text, 'prompt context must change when task memory changes');
  assert.ok(afterText.text.includes('Accepted rounds: ' + svc.snapshot().accepted.join(', ')), 'prompt context must expose the current accepted trajectory');
  assert.ok(afterText.text.includes('patch-2.diff'), 'prompt context must expose the current candidate suggestion');
  assert.ok(!afterText.text.includes('patch-1.diff'), 'removed candidate must not reappear in the prompt');
  assert.ok(afterText.text.includes('"jaccard":0.95'), 'prompt context must carry the frozen gates');
}