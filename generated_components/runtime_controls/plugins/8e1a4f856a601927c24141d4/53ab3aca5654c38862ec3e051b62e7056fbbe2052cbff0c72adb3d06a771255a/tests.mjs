// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  filterInitialReview,
  eloUpdate,
  applyMatchResult,
  rankCandidates,
  summarizeMetaReview,
  eliminateCandidate,
  createState,
  addCandidate,
  recordInitialResult,
  nextMatches,
  normConfig,
} from './index.mjs';

/* ---------------- 单元测试：初始评审过滤 ---------------- */
test('filterInitialReview: 高分通过', () => {
  const r = filterInitialReview({ correctness: 8, novelty: 7, quality: 7, safety: 9 });
  assert.equal(r.passed, true);
  assert.deepEqual(r.reasons, []);
});

test('filterInitialReview: 低质量或低新颖度被淘汰', () => {
  const r = filterInitialReview({ correctness: 8, novelty: 1, quality: 2, safety: 9 });
  assert.equal(r.passed, false);
  assert.ok(r.reasons.includes('low-quality'));
  assert.ok(r.reasons.includes('low-novelty'));
});

test('filterInitialReview: 非对象输入不通过（边界）', () => {
  assert.equal(filterInitialReview(null).passed, false);
  assert.equal(filterInitialReview({ correctness: NaN, novelty: 5, quality: 5, safety: 5 }).passed, false);
});

/* ---------------- 单元测试：Elo ---------------- */
test('eloUpdate: 强弱对抗胜者涨分、负分互补', () => {
  const r = eloUpdate(1500, 1500, 'win', { eloK: 16 });
  assert.equal(r.aElo >= 1500, true);
  assert.equal(r.bElo <= 1500, true);
  assert.ok(Math.abs((r.aElo - 1500) + (r.bElo - 1500)) < 0.01);
});

test('过强打弱胜的增分少于对等强', () => {
  const eq = eloUpdate(1500, 1500, 'win', { eloK: 16 });
  const im = eloUpdate(1800, 1200, 'win', { eloK: 16 });
  assert.ok(im.aElo - 1800 < eq.aElo - 1500);
});

test('平局不改变 Elo', () => {
  const eq = eloUpdate(1500, 1500, 'draw', { eloK: 16 });
  assert.deepEqual(eq, { aElo: 1500, bElo: 1500 });
  const r = eloUpdate(1500, 1600, 'draw', { eloK: 16 });
  assert.ok(Math.abs((r.aElo + r.bElo) - 3100) < 0.01);
});

/* ---------------- 单元测试：候选池与排名 ---------------- */
function seedState() {
  const s = createState();
  addCandidate(s, 'A', '老假设', { initialElo: 1500 });
  addCandidate(s, 'B', '新假设', { initialElo: 1500 });
  addCandidate(s, 'C', '弱假设', { initialElo: 1400 });
  return s;
}

test('createState + addCandidate 幂等性', () => {
  const s = seedState();
  addCandidate(s, 'A', 'again');
  assert.equal(Object.keys(s.candidates).length, 3);
});

test('rankCandidates 按 Elo 降序', () => {
  const s = seedState();
  const r = rankCandidates(s).map((c) => c.id);
  assert.deepEqual(r, ['A', 'B', 'C']);
});

/* ---------------- 单元测试：淘汰与过滤流程 ---------------- */
test('recordInitialResult: 不通过则淘汰并从排名移出', () => {
  const s = seedState();
  const r = recordInitialResult(s, 'C', { correctness: 4, novelty: 1, quality: 1, safety: 3 });
  assert.equal(r.passed, false);
  assert.equal(s.candidates['C'].status, 'eliminated');
  assert.equal(s.candidates['C'].elo, -Infinity);
});

test('recordInitialResult: 通过则进入全文评审', () => {
  const s = seedState();
  const r = recordInitialResult(s, 'A', { correctness: 8, novelty: 8, quality: 8, safety: 9 });
  assert.equal(r.passed, true);
  assert.equal(r.candidate.status, 'full-review');
});

/* ---------------- 单元测试：比赛与 Meta-review ---------------- */
test('nextMatches 只在存活候选间配对', () => {
  const s = seedState();
  eliminateCandidate(s, 'C', 'x');
  const m = nextMatches(s);
  assert.equal(m.length, 1);
  assert.equal(m[0].aId, 'A');
  assert.equal(m[0].bId, 'B');
});

test('sumarizeMetaReview 汇总共性原因', () => {
  const s = seedState();
  recordInitialResult(s, 'C', { correctness: 6, novelty: 1, quality: 2, safety: 9 });
  const crit = summarizeMetaReview(s);
  assert.ok(crit.length > 0);
  assert.ok(crit.includes('low-quality') || crit.includes('low-novelty'));
});

test('applyMatchResult 更新两方 Elo 并记胜负', () => {
  const s = seedState();
  applyMatchResult(s, { aId: 'A', bId: 'B', winnerId: 'A' });
  assert.ok(s.candidates['A'].elo > 1500);
  assert.ok(s.candidates['B'].elo < 1500);
  assert.equal(s.candidates['A'].wins, 1);
  assert.equal(s.candidates['B'].losses, 1);
});

test('normConfig 回退到默认且接受数值', () => {
  const c = normConfig({ passQuality: '8', eloK: 'bad' });
  assert.equal(c.passQuality, 8);
  assert.equal(c.eloK, 16);
});

/* ---------------- 成对测试：positive / negive ---------------- */
test('positive', () => {
  // 机制触发：通过初始评审的候选被保留并排在前面，不通过者被淘汰且不进排名，
  // Meta-review 产生可注入下一轮提示的 critque 文本。
  const s = createState();
  addCandidate(s, 'good', '可行新假设', { initialElo: 1500 });
  addCandidate(s, 'bad', '不可行假设', { initialElo: 1500 });
  const g = recordInitialResult(s, 'good', { correctness: 9, novelty: 9, quality: 9, safety: 9 });
  const b = recordInitialResult(s, 'bad', { correctness: 2, novelty: 1, quality: 1, safety: 1 });
  assert.equal(g.passed, true);
  assert.equal(b.passed, false);
  const ranked = rankCandidates(s);
  assert.equal(ranked[0].id, 'good');
  assert.ok(!ranked.some((c) => c.id === 'bad' && c.status !== 'eliminated'));
  // 顶尖假设被优先：胜者提高 Elo
  applyMatchResult(s, { aId: 'good', bId: 'bad', winnerId: 'good' });
  const crit = summarizeMetaReview(s);
  assert.ok(crit.includes('good'));
  assert.ok(crit.includes('low-quality') || crit.includes('low-novelty'));
});

test('negative', () => {
  // 基线（未启用过滤/反馈逻辑）：没有评审时所有候选无差别保留在初始 Elo，
  // 无 critque、无淘汰、排名不随轮次变化。
  const s = createState();
  addCandidate(s, 'good', '可行新假设', { initialElo: 1500 });
  addCandidate(s, 'bad', '不可行假设', { initialElo: 1500 });
  const ranked = rankCandidates(s);
  assert.equal(ranked.length, 2);
  for (const c of ranked) {
    assert.equal(c.status, 'pending');
    assert.equal(c.elo, 1500);
  }
  assert.equal(summarizeMetaReview(s), '');
  assert.equal(eliminateCandidate(s, 'no-such', 'x'), false);
});

/* ---------------- 第二层：真实宿主探测 ---------------- */
export async function runtimeCheck(ctx, assert) {
  const uniq = 'ef-' + (globalThis?.crypto?.randomUUID ? globalThis.crypto.randomUUID() : '1234');
  const toolSubmit = 'evaluationFeedback_submit-review';
  const toolMeta = 'evaluationFeedback_meta-review';

  /* 1) 通过 ctx.systemPrompt.assemble({}) 核验插件确实接入提示组装 */
  const asm1 = await ctx.systemPrompt.assemble({});
  assert.ok(asm1 && Array.isArray(asm1.sections), 'systemPrompt.assemble 应返回 sections');

  /* 2) 核验带前缀工具的注册（使用 definitions 方法） */
  const defin = ctx.tools.definitions();
  assert.ok(Array.isArray(defin), 'tools.definitions 应返回数组');
  const hasSubmit = defin.some((d) => d.name === toolSubmit);
  assert.equal(hasSubmit, true, '应注册 ' + toolSubmit);

  /* 直接读取真实批次 hit.result.value，不再从展示 content 解析 */
  /* 3) 提交两个候选并过滤：一个通过、一个淘汰 */
  const sessId = uniq;
  const subBatch = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: uniq + '-c1', name: 'evaluationFeedback_submit-candidate', arguments: JSON.stringify({ sessionId: sessId, id: uniq + '-good', text: '可行新假设' }) },
      { type: 'tool-call', id: uniq + '-c2', name: 'evaluationFeedback_submit-candidate', arguments: JSON.stringify({ sessionId: sessId, id: uniq + '-bad', text: '不可行假设' }) },
    ],
    signal: new AbortController().signal,
  });
  const subHit1 = subBatch.results.find((r) => r.callId === uniq + '-c1');
  const subHit2 = subBatch.results.find((r) => r.callId === uniq + '-c2');
  assert.ok(subHit1 && subHit2, 'submit-candidate 应返回两条结果');
  assert.equal(subHit1.result.isError, false, subHit1.result.error?.message);
  assert.equal(subHit2.result.isError, false, subHit2.result.error?.message);

  /* 通过初学者接口直接操作服务（如果宿主提供了该自建服务） */
  let passed = null;
  let eliminated = null;
  try {
    const svc = ctx.reflect.get('evaluationFeedbackService');
    if (svc && svc.initialReview) {
      passed = svc.initialReview({ sessionId: sessId, id: uniq + '-good', review: { correctness: 9, novelty: 9, quality: 9, safety: 9 } });
      eliminated = svc.initialReview({ sessionId: sessId, id: uniq + '-bad', review: { correctness: 1, novelty: 1, quality: 1, safety: 1 } });
    }
  } catch (_) {}

  if (passed) {
    assert.equal(passed.passed, true, '高分候选应通过初始评审');
    assert.equal(eliminated.passed, false, '低分候选应被淘汰');
  }

  /* 4) 触发 Meta-review 并核验提示组装确实变化 */
  const metaBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: uniq + '-m', name: toolMeta, arguments: JSON.stringify({ sessionId: sessId }) }],
    signal: new AbortController().signal,
  });
  const metaHit = metaBatch.results.find((r) => r.callId === uniq + '-m');
  assert.ok(metaHit, 'meta-review 调用结果应存在');
  assert.equal(metaHit.result.isError, false, metaHit.result.error?.message);
  const asm2 = await ctx.systemPrompt.assemble({});
  const txt = (asm2.sections || []).map((s) => (typeof s.text === 'string' ? s.text : JSON.stringify(s.text || ''))).join('\n');
  const crit = (asm2.sections || []).some((s) => s.name === 'evaluation-feedback-critique');
  assert.equal(crit, true, '应存在本插件的 critique 分段');
  assert.ok(txt.length > 0, '提示组装文本不应为空');
  /* 若 critique 有内容则应出现在组装文本中 */
  const stateBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: uniq + '-g', name: 'evaluationFeedback_get-state', arguments: JSON.stringify({ sessionId: sessId }) }],
    signal: new AbortController().signal,
  });
  const stateHit = stateBatch.results.find((r) => r.callId === uniq + '-g');
  assert.ok(stateHit, 'get-state 调用结果应存在');
  assert.equal(stateHit.result.isError, false, stateHit.result.error?.message);
  const finalState = stateHit.result.value || {};
  const critQue = finalState.critique || '';
  assert.ok(critQue.length > 0, 'get-state 应返回非空 critique');
  assert.ok(txt.includes(critQue.slice(0, 30)), 'critique 应出现在下一轮提示组装文本中');
};
