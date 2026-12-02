// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { __test__ } from './index.mjs';

const { integrate, splitReport, analyze, refine, grepDoc, extractKeyTokens, renderEmpirical, renderProcedural } = __test__;

// ---------- 单元测试：期望值手工给定，不由待测函数生成 ----------
test('splitReport splits lines and sentences', () => {
  const out = splitReport('A is 1. B is 2.\nC is 3.');
  assert.deepEqual(out.map((e) => e.text), ['A is 1.', 'B is 2.', 'C is 3.']);
});

test('integrate preserves all entries and dedupes exact repeats', () => {
  const acc = [{ id: 'a', source: 'round', round: 0, text: 'alpha 1.0' }];
  const out = integrate(acc, [{ id: 'b', source: 'round', round: 1, text: 'beta 2.0' }, { id: 'c', source: 'round', round: 1, text: 'alpha 1.0' }]);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((e) => e.text), ['alpha 1.0', 'beta 2.0']);
});

test('integrate handles empty and null inputs', () => {
  assert.deepEqual(integrate([], null), []);
  assert.deepEqual(integrate(null, ''), []);
});

test('extractKeyTokens finds numbers, identifiers, negation', () => {
  const t = extractKeyTokens('AUROC was 0.971, not 0.95, for PF-EffB3.');
  assert.ok(t.has('num:0.971'));
  assert.ok(t.has('num:0.95'));
  assert.ok(t.has('id:PF-EffB3'));
  assert.ok(t.has('neg:not'));
});

test('analyze flags exact duplicates as low risk', () => {
  const entries = [
    { id: '1', source: 'round', round: 0, text: 'same text here' },
    { id: '2', source: 'round', round: 1, text: 'same text here' },
  ];
  const cands = analyze(entries);
  const dup = cands.find((c) => c.kind === 'exact-duplicate');
  assert.ok(dup);
  assert.equal(dup.risk, 'low');
  assert.deepEqual(dup.indices, [0, 1]);
});

test('analyze marks numeric near-duplicates as high risk', () => {
  const entries = [
    { id: '1', source: 'round', round: 0, text: 'median premium rose to 2200 dollars in 2023' },
    { id: '2', source: 'round', round: 1, text: 'median premium rose to 2200 dollars in 2023 overall' },
  ];
  const cands = analyze(entries);
  const near = cands.find((c) => c.kind === 'near-duplicate');
  assert.ok(near);
  assert.equal(near.risk, 'high');
  assert.ok(near.mustPreserve.includes('num:2200'));
});

test('refine applies low-risk duplicate merge and keeps key tokens', () => {
  const entries = [
    { id: '1', source: 'round', round: 0, text: 'value is 42' },
    { id: '2', source: 'round', round: 1, text: 'value is 42' },
    { id: '3', source: 'round', round: 1, text: 'other 7' },
  ];
  const res = refine(entries, analyze(entries));
  assert.equal(res.entries.length, 2);
  assert.deepEqual(res.entries.map((e) => e.text), ['value is 42', 'other 7']);
  assert.ok(res.applied.length >= 1);
});

test('refine skips high-risk candidates', () => {
  const entries = [
    { id: '1', source: 'round', round: 0, text: 'median premium rose to 2200 dollars in 2023' },
    { id: '2', source: 'round', round: 1, text: 'median premium rose to 2200 dollars in 2023 overall' },
  ];
  const res = refine(entries, analyze(entries));
  assert.equal(res.entries.length, 2);
  assert.ok(res.skipped.some((s) => s.reason.includes('high')));
});

test('refine rolls back a merge that would lose key tokens', () => {
  // 手工构造一个 low 风险候选，但合并会丢失数字 -> 必须回滚
  const entries = [
    { id: '1', source: 'round', round: 0, text: 'alpha' },
    { id: '2', source: 'round', round: 1, text: 'beta 99' },
  ];
  const cands = [{ kind: 'exact-duplicate', indices: [0, 1], risk: 'low', mustPreserve: [], reason: 'forced' }];
  const res = refine(entries, cands);
  assert.equal(res.entries.length, 2);
  assert.ok(res.skipped.some((s) => s.reason.includes('lose key tokens')));
});

test('refine merges multiple short entries without losing text', () => {
  // 同批多个短条目候选：合并使用输入下标坐标，不得因下标漂移丢原文或误删无关条目
  const entries = [
    { id: '1', source: 'round', round: 0, text: 'baseline note' },
    { id: '2', source: 'round', round: 1, text: 'first short' },
    { id: '3', source: 'round', round: 1, text: 'second short' },
  ];
  const cands = analyze(entries).filter((c) => c.kind === 'short-entry');
  assert.equal(cands.length, 3);
  const res = refine(entries, cands);
  const joined = res.entries.map((e) => e.text).join(' | ');
  assert.ok(joined.includes('baseline note'), 'merge target text preserved');
  assert.ok(joined.includes('first short'), 'first short entry preserved');
  assert.ok(joined.includes('second short'), 'second short entry preserved');
  // 下标 0 无合并目标、下标 2 的目标已被同批合并移除 -> 跳过而不是叠加到错误条目
  assert.equal(res.entries.length, 2);
  assert.equal(res.applied.length, 1);
  assert.ok(res.skipped.some((s) => s.reason === 'no merge target'));
});

test('grepDoc returns line numbers and context', () => {
  const doc = 'line one\ntrain_gnn_cv.py here\nline three';
  const hits = grepDoc(doc, 'train_gnn_cv', { before: 1, after: 1 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 2);
  assert.deepEqual(hits[0].context, ['line one', 'train_gnn_cv.py here', 'line three']);
});

test('grepDoc supports regex and maxHits', () => {
  const doc = 'a1\na2\na3';
  const hits = grepDoc(doc, 'a\\d', { regex: true, maxHits: 2 });
  assert.equal(hits.length, 2);
});

test('grepDoc rejects invalid regex', () => {
  assert.throws(() => grepDoc('x', '(', { regex: true }));
});

test('renderEmpirical and renderProcedural produce stable text', () => {
  assert.equal(renderEmpirical([]), 'Empirical memory: (empty)');
  const r = renderEmpirical([{ source: 'round', round: 2, text: 'found X' }]);
  assert.ok(r.includes('found X'));
  const p = renderProcedural('overview', 'long doc');
  assert.ok(p.includes('overview'));
  assert.ok(p.includes('8 chars'));
});

// ---------- 真实 DSH Profile 运行时检查 ----------
// 原生契约阶段由 host 直接调用本函数：插件已由 cordis.patch.yml 加载并 apply 过，
// 因此这里只读取已注册的服务与已注册的 context/section，绝不再次 apply，也不要求 helpers 里的 role。
// 独立阶段会额外传入 role，此处做条件断言。
export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role !== undefined && role !== null) assert.equal(role, 'contextMemory');
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt.assemble required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get required');

  // 1) 插件必须已由 host 安装：只读取单例服务，不重复 apply
  const service = ctx.reflect.get('discoveryagent-memory');
  assert.ok(service && typeof service === 'object' && !Array.isArray(service), 'plugin must register service discoveryagent-memory');
  for (const m of ['integrateRound', 'analyze', 'refine', 'grep', 'setActive', 'setPassive', 'getEmpirical']) {
    assert.equal(typeof service[m], 'function', 'service.' + m + ' must be a function');
  }
  assert.equal(ctx.reflect.get('discoveryagent-memory'), service, 'service must be registered exactly once');

  const findCtx = (a) => (a.contexts || []).find((c) => c.name === 'discoveryagent-memory:empirical');
  const findSec = (a) => (a.sections || []).find((s) => s.name === 'discoveryagent-memory:procedural');

  // 2) 两条动态贡献已注册，并由真实 assemble 物化为字符串
  let assembled = await ctx.systemPrompt.assemble({});
  const ctx0 = findCtx(assembled);
  const sec0 = findSec(assembled);
  assert.ok(ctx0, 'empirical context registered');
  assert.ok(sec0, 'procedural section registered');
  assert.equal(typeof ctx0.text, 'string', 'empirical context text must be a string');
  assert.equal(typeof sec0.text, 'string', 'procedural section text must be a string');

  // 3) 经验记忆写入后立即出现在真实组装结果中（动态 text，而非静态快照）
  const n0 = service.getEmpirical().length;
  const probe = 'Runtime probe: AUROC reached 0.973 on 47 features.';
  assert.equal(service.integrateRound(probe, { round: 91 }).length, n0 + 1, 'integrateRound must append one entry');
  assembled = await ctx.systemPrompt.assemble({});
  const ctx1 = findCtx(assembled);
  assert.ok(ctx1.text.includes('0.973'), 'empirical context must materialize updated memory');
  assert.ok(ctx1.text.includes('r91'), 'empirical context must carry round metadata');
  assert.equal(service.integrateRound(probe, { round: 91 }).length, n0 + 1, 'duplicate report must not append');

  // 4) 携带数字的近似重复必须是 high 风险，refiner 拒绝自动合并
  const a = 'Runtime probe premium rose to 2400 dollars in 2023';
  const b = 'Runtime probe premium rose to 2400 dollars in 2023 overall';
  service.integrateRound(a, { round: 92 });
  service.integrateRound(b, { round: 93 });
  const cands = service.analyze();
  const near = cands.find((c) => c.kind === 'near-duplicate');
  assert.ok(near, 'analyzer must flag near-duplicate');
  assert.equal(near.risk, 'high', 'numeric near-duplicate must be high risk');
  assert.equal(near.indices.length, 2);
  assert.ok(near.mustPreserve.includes('num:2400'), 'mustPreserve must list protected numeric token');
  const n1 = service.getEmpirical().length;
  const ref = service.refine([near]);
  assert.equal(ref.entries.length, n1, 'high-risk merge must not change memory');
  assert.ok(ref.skipped.some((s) => String(s.reason).includes('high')), 'high-risk candidate must be skipped with risk reason');
  assert.ok(service.getEmpirical().some((e) => e.text === a), 'protected entry must survive');
  assert.ok(service.getEmpirical().some((e) => e.text === b), 'protected entry must survive');

  // 5) 程序记忆：active 概览与 passive 文档尺寸进入组装结果，grep 走真实服务
  service.setActive('active overview: experiments/scripts/train_gnn_cv.py');
  const passive = 'line one\ntrain_gnn_cv.py trains the GAT model\nline three';
  service.setPassive(passive);
  assembled = await ctx.systemPrompt.assemble({});
  const sec1 = findSec(assembled);
  assert.ok(sec1.text.includes('train_gnn_cv.py'), 'procedural section must show active overview');
  assert.ok(sec1.text.includes(passive.length + ' chars'), 'procedural section must report passive doc size');
  const hits = service.grep('train_gnn_cv', { before: 1, after: 1 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 2);
  assert.deepEqual(hits[0].context, ['line one', 'train_gnn_cv.py trains the GAT model', 'line three']);
  const firstLine = service.grep('line one', { before: 3 });
  assert.deepEqual(firstLine[0].context, ['line one'], 'context window must clamp at document start');
  service.setPassive('a1\na2\na3');
  assert.equal(service.grep('a\\d', { regex: true, maxHits: 2 }).length, 2);

  // 6) 拒绝/缺失输入路径
  const n2 = service.getEmpirical().length;
  assert.equal(service.integrateRound(null).length, n2, 'null report must leave memory unchanged');
  assert.equal(service.integrateRound(undefined).length, n2, 'missing report must leave memory unchanged');
  assert.throws(() => service.grep('(', { regex: true }), 'invalid regex must throw');

  // 7) 低风险短条目合并确实执行一次，且两条原文都保留
  const shortText = 'runtime short note';
  service.integrateRound(shortText, { round: 94 });
  const beforeMerge = service.getEmpirical();
  const shortCand = service.analyze().find((c) => c.kind === 'short-entry' && c.indices.includes(beforeMerge.length - 1));
  assert.ok(shortCand, 'analyzer must flag the short entry');
  assert.equal(shortCand.risk, 'low');
  const merged = service.refine([shortCand]);
  assert.equal(merged.entries.length, beforeMerge.length - 1, 'short-entry merge must drop exactly one entry');
  assert.equal(merged.applied.length, 1, 'short-entry merge must be applied exactly once');
  const mergedLast = merged.entries[merged.entries.length - 1].text;
  assert.ok(mergedLast.includes(beforeMerge[beforeMerge.length - 2].text), 'merge target text must be kept');
  assert.ok(mergedLast.includes(shortText), 'merged short entry text must be kept');
  assembled = await ctx.systemPrompt.assemble({});
  assert.ok(findCtx(assembled).text.includes(shortText), 'merged memory must stay materialized in prompt');
}