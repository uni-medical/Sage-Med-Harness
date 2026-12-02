// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createEfficiencyTracker,
  perturbEdges,
  perturbationCurve,
  recallAtK,
  buildMiniCorpus,
  planarInchiKeyPrefix,
  maskKnownTreats,
  rankHit,
  randomRecallBaseline,
  normalizeJudgeScores,
  overallScore,
  normalizeJudgeFlags,
  applyJudgePenalties,
  recommendStatus,
  verdictRungDistance,
  requiresHumanReview,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
});

// ---- 协议 1 ----
test('perturbEdges: fraction 0 leaves edges unchanged', () => {
  const edges = [
    { id: 'a', type: 'TARGETS', from: 'c1', to: 't1' },
    { id: 'b', type: 'TARGETS', from: 'c2', to: 't2' },
    { id: 'c', type: 'IS EXTRACTED FROM', from: 'c3', to: 's1' },
  ];
  const out = perturbEdges(edges, 0, 7);
  assert.deepEqual(out, edges);
});

test('perturbEdges: fraction 1 rewires mechanistic endpoints but keeps non-mechanistic', () => {
  const edges = [
    { id: 'a', type: 'TARGETS', from: 'c1', to: 't1' },
    { id: 'b', type: 'TARGETS', from: 'c2', to: 't2' },
    { id: 'c', type: 'IS EXTRACTED FROM', from: 'c3', to: 's1' },
  ];
  const out = perturbEdges(edges, 1, 3);
  assert.equal(out[2].to, 's1');
  const tos = out.filter((e) => e.type === 'TARGETS').map((e) => e.to).sort();
  assert.deepEqual(tos, ['t1', 't2']);
  assert.notEqual(out[0].to, 't1');
});

test('perturbEdges: four mechanistic edge types are the only perturbation pool', () => {
  const edges = [
    { id: 'e1', type: 'TARGETS', from: 'c1', to: 't1' },
    { id: 'e2', type: 'RELATES TO', from: 't1', to: 'd2' },
    { id: 'e3', type: 'KNOWN TREATS', from: 'c2', to: 'd3' },
    { id: 'e4', type: 'MAPS TO', from: 'm1', to: 'd4' },
    { id: 'e5', type: 'TREATS TRADITIONALLY', from: 's1', to: 'm1' },
    { id: 'e6', type: 'IS EXTRACTED FROM', from: 'c1', to: 's1' },
  ];
  const snapshot = JSON.parse(JSON.stringify(edges));
  const full = perturbEdges(edges, 1, 11);
  assert.equal(full.length, edges.length);
  let changed = 0;
  for (const edge of full.filter((e) => ['TARGETS', 'RELATES TO', 'KNOWN TREATS', 'MAPS TO'].includes(e.type))) {
    const before = edges.find((candidate) => candidate.id === edge.id);
    if (before.to !== edge.to) changed += 1;
  }
  assert.equal(changed, 4, 'p=1 must rewire every mechanistic endpoint');
  assert.equal(full.find((e) => e.id === 'e5').to, 'm1');
  assert.equal(full.find((e) => e.id === 'e6').from, 'c1');
  assert.deepEqual(perturbEdges(edges, 1, 11), full, 'same seed is deterministic');
  assert.deepEqual(edges, snapshot, 'caller graph must not be mutated');
});

test('perturbEdges: rejects bad fraction', () => {
  assert.throws(() => perturbEdges([], 1.5), RangeError);
  assert.throws(() => perturbEdges([], -0.1), RangeError);
  assert.throws(() => perturbEdges('x', 0.5), TypeError);
});

test('perturbationCurve: computes means and clamps', () => {
  const curve = perturbationCurve([
    { fraction: 0, confidences: [0.9, 0.7] },
    { fraction: 0.5, confidences: [1.5, -1] },
    { fraction: 1, confidences: [] },
  ]);
  assert.ok(Math.abs(curve[0].mean - 0.8) < 1e-12);
  // 1.5 clamps to 1 and -1 clamps to 0, so the mean is 0.5 (not 1).
  assert.equal(curve[1].mean, 0.5);
  assert.equal(curve[1].n, 2);
  assert.equal(curve[2].mean, null);
  assert.equal(curve[2].n, 0);
  assert.throws(() => perturbationCurve([{ fraction: 0.2, confidences: [Number.NaN] }]), TypeError);
});

// ---- 协议 2 ----
test('recallAtK: basic recall', () => {
  const r = recallAtK(['a', 'b', 'c', 'd'], ['a', 'd', 'z'], 3);
  assert.equal(r.hits, 1);
  assert.equal(r.goldSize, 3);
  assert.ok(Math.abs(r.recall - 1 / 3) < 1e-12);
});

test('recallAtK: duplicate hits are counted once', () => {
  const r = recallAtK(['a', 'a', 'b'], ['a', 'b'], 10);
  assert.equal(r.hits, 2);
  assert.equal(r.recall, 1);
});

test('recallAtK: k=0 and empty gold', () => {
  const zero = recallAtK(['compound-a'], ['compound-a'], 0);
  assert.equal(zero.hits, 0);
  assert.equal(zero.recall, 0);
  assert.equal(recallAtK(['a'], [], 3).recall, null);
});

test('recallAtK: rejects bad k', () => {
  assert.throws(() => recallAtK([], [], -1), RangeError);
  assert.throws(() => recallAtK([], [], 1.5), RangeError);
});

test('buildMiniCorpus: 3+7 deterministic shuffle', () => {
  const cl = ['c1', 'c2', 'c3'];
  const ds = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'];
  const a = buildMiniCorpus(cl, ds, 42);
  const b = buildMiniCorpus(cl, ds, 42);
  assert.deepEqual(a, b);
  assert.equal(a.length, 10);
  assert.deepEqual([...a].sort(), [...cl, ...ds].sort());
});

test('buildMiniCorpus: rejects wrong sizes', () => {
  assert.throws(() => buildMiniCorpus(['c1'], ['d1']), RangeError);
  assert.throws(() => buildMiniCorpus(['c1', 'c2'], ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7']), RangeError);
});

// ---- 协议 3 ----
test('planarInchiKeyPrefix: first 14 chars', () => {
  assert.equal(planarInchiKeyPrefix('ABCDEFGHIJKLMNOPQRST'), 'ABCDEFGHIJKLMN');
  assert.throws(() => planarInchiKeyPrefix('short'), RangeError);
  assert.throws(() => planarInchiKeyPrefix(123), TypeError);
});

test('maskKnownTreats: masks planar siblings only', () => {
  const kt = [
    { compound: 'X', disease: 'D', inchikey: 'AAAAAAAAAAAAAA-BBBBBBBBBB-N' },
    { compound: 'Y', disease: 'D', inchikey: 'AAAAAAAAAAAAAA-CCCCCCCCCC-N' },
    { compound: 'Z', disease: 'D', inchikey: 'ZZZZZZZZZZZZZZ-DDDDDDDDDD-N' },
    { compound: 'X', disease: 'E', inchikey: 'AAAAAAAAAAAAAA-BBBBBBBBBB-N' },
  ];
  const { kept, masked, prefix } = maskKnownTreats(kt, 'X', 'D');
  assert.equal(prefix, 'AAAAAAAAAAAAAA');
  assert.equal(masked.length, 2);
  assert.equal(kept.length, 2);
  assert.ok(kept.some((e) => e.compound === 'Z'));
  assert.ok(kept.some((e) => e.disease === 'E'));
});

test('maskKnownTreats: missing target throws', () => {
  assert.throws(() => maskKnownTreats([], 'X', 'D'), /not found/);
});

test('rankHit: finds planar sibling within top-k', () => {
  const nominees = [
    { inchikey: 'ZZZZZZZZZZZZZZ-1111111111-N' },
    { inchikey: 'AAAAAAAAAAAAAA-9999999999-N' },
  ];
  const r = rankHit(nominees, 'AAAAAAAAAAAAAA-BBBBBBBBBB-N', 20);
  assert.equal(r.hit, true);
  assert.equal(r.rank, 2);
  const r2 = rankHit(nominees, 'AAAAAAAAAAAAAA-BBBBBBBBBB-N', 1);
  assert.equal(r2.hit, false);
  assert.equal(rankHit(nominees, 'AAAAAAAAAAAAAA-BBBBBBBBBB-N', 0).hit, false);
});

test('randomRecallBaseline: k/pool', () => {
  assert.ok(Math.abs(randomRecallBaseline(835, 20) - 20 / 835) < 1e-12);
  assert.throws(() => randomRecallBaseline(0, 1), RangeError);
  assert.throws(() => randomRecallBaseline(5, 6), RangeError);
});

// ---- 协议 4 ----
test('normalizeJudgeScores: clamps to [1,5]', () => {
  const s = normalizeJudgeScores({ EF: 0, VA: 6, RC: 3, CM: 4, UC: 2, AC: 5 });
  assert.equal(s.EF, 1);
  assert.equal(s.VA, 5);
  assert.equal(s.RC, 3);
});

test('normalizeJudgeScores: rejects missing dimension', () => {
  assert.throws(() => normalizeJudgeScores({ EF: 3 }), TypeError);
});

test('overallScore: equal-weight mean', () => {
  const o = overallScore({ EF: 4, VA: 4, RC: 4, CM: 4, UC: 4, AC: 4 });
  assert.equal(o, 4);
});

test('normalizeJudgeFlags: coerces to booleans', () => {
  const f = normalizeJudgeFlags({ hallucinatedEvidence: 1, needsHumanReview: true });
  assert.equal(f.hallucinatedEvidence, false);
  assert.equal(f.needsHumanReview, true);
  assert.equal(f.overclaimsStrength, false);
  assert.equal(Object.keys(f).length, 6);
});

test('applyJudgePenalties: hallucination drops EF by 1', () => {
  const base = { EF: 4, VA: 4, RC: 4, CM: 4, UC: 4, AC: 4 };
  const { scores, appliedPenalties } = applyJudgePenalties(base, { hallucinatedEvidence: true });
  assert.equal(scores.EF, 3);
  assert.equal(scores.RC, 4);
  assert.ok(appliedPenalties.includes('hallucinatedEvidence:EF-1'));
});

test('applyJudgePenalties: global top bucket without loop closure drops RC', () => {
  const base = { EF: 4, VA: 4, RC: 4, CM: 4, UC: 4, AC: 4 };
  const { scores, appliedPenalties } = applyJudgePenalties(base, {}, { topBucketPaths: 76, loopClosingPaths: 0 });
  assert.equal(scores.RC, 3);
  assert.equal(scores.EF, 4);
  assert.ok(appliedPenalties.includes('globalTopBucketWithoutLoopClosure:RC-1'));
});

test('applyJudgePenalties: no penalty when loop closes', () => {
  const base = { EF: 4, VA: 4, RC: 4, CM: 4, UC: 4, AC: 4 };
  const { scores, appliedPenalties } = applyJudgePenalties(base, {}, { topBucketPaths: 76, loopClosingPaths: 3 });
  assert.equal(scores.RC, 4);
  assert.equal(appliedPenalties.length, 0);
});

test('applyJudgePenalties: both penalties stack once each', () => {
  const base = { EF: 4, VA: 4, RC: 4, CM: 4, UC: 4, AC: 4 };
  const { scores, appliedPenalties } = applyJudgePenalties(
    base,
    { hallucinatedEvidence: true },
    { topBucketPaths: 5, loopClosingPaths: 0 },
  );
  assert.equal(scores.EF, 3);
  assert.equal(scores.RC, 3);
  assert.equal(appliedPenalties.length, 2);
});

test('recommendStatus: fail on hallucination', () => {
  const s = { EF: 5, VA: 5, RC: 5, CM: 5, UC: 5, AC: 5 };
  assert.equal(recommendStatus(s, { hallucinatedEvidence: true }), 'fail');
  assert.equal(recommendStatus(s, { contradictoryScores: true }), 'fail');
});

test('recommendStatus: human review on needsHumanReview', () => {
  const s = { EF: 4, VA: 4, RC: 4, CM: 4, UC: 4, AC: 4 };
  assert.equal(recommendStatus(s, { needsHumanReview: true }), 'human review');
  assert.equal(recommendStatus(s, { unsupportedVerdictJump: true }), 'human review');
});

test('recommendStatus: pass on high overall with clean flags', () => {
  const s = { EF: 4, VA: 4, RC: 4, CM: 4, UC: 4, AC: 4 };
  assert.equal(recommendStatus(s, {}), 'pass');
  assert.equal(
    recommendStatus({ EF: 3.5, VA: 3.5, RC: 3.5, CM: 3.5, UC: 3.5, AC: 3.5 }, {}),
    'pass',
    '3.5 boundary is a pass',
  );
});

test('recommendStatus: weak pass on low overall or soft flags', () => {
  const s = { EF: 2, VA: 2, RC: 2, CM: 2, UC: 2, AC: 2 };
  assert.equal(recommendStatus(s, {}), 'weak pass');
  assert.equal(recommendStatus({ EF: 3, VA: 3, RC: 3, CM: 3, UC: 3, AC: 3 }, {}), 'weak pass');
  const high = { EF: 4, VA: 4, RC: 4, CM: 4, UC: 4, AC: 4 };
  assert.equal(recommendStatus(high, { overclaimsStrength: true }), 'weak pass');
  assert.equal(recommendStatus(high, { ignoredLoopClosureStatus: true }), 'weak pass');
});

test('verdictRungDistance: ladder distance', () => {
  assert.equal(verdictRungDistance('UNSUPPORTED', 'VALIDATED'), 3);
  assert.equal(verdictRungDistance('WEAK', 'PLAUSIBLE'), 1);
  assert.throws(() => verdictRungDistance('BOGUS', 'WEAK'), RangeError);
});

test('requiresHumanReview: >= 2 rungs', () => {
  assert.equal(requiresHumanReview('UNSUPPORTED', 'PLAUSIBLE'), true);
  assert.equal(requiresHumanReview('WEAK', 'PLAUSIBLE'), false);
});

// ---- 效率追踪器：真实 DSH 事件形状 ----
test('efficiency tracker: assistant/message usage accumulates tokens', () => {
  const tracker = createEfficiencyTracker();
  tracker.observe(null, {
    type: 'assistant/message',
    seq: 1,
    time: Date.now(),
    data: { turn: 0, step: 0, usage: { inputTokens: 11, outputTokens: 4, totalTokens: 15 } },
  });
  tracker.observe(null, {
    type: 'assistant/message',
    seq: 2,
    time: Date.now(),
    data: { turn: 0, step: 1, usage: { inputTokens: 3, outputTokens: 2 } },
  });
  assert.equal(tracker.snapshot().tokens, 20);
});

test('efficiency tracker: turn/start -> turn/end accumulates elapsed time', () => {
  const tracker = createEfficiencyTracker();
  const session = { id: 'session-alpha', header: { cwd: '/tmp' } };
  tracker.observe(session, { type: 'turn/start', seq: 1, time: 1_000, data: { turn: 0 } });
  tracker.observe(session, { type: 'turn/end', seq: 2, time: 1_250, data: { turn: 0, reason: { kind: 'completed' } } });
  assert.equal(tracker.snapshot().elapsedMs, 250);
  // an unmatched turn/end must not fabricate elapsed time
  tracker.observe(session, { type: 'turn/end', seq: 3, time: 9_000, data: { turn: 7, reason: { kind: 'completed' } } });
  assert.equal(tracker.snapshot().elapsedMs, 250);
});

test('efficiency tracker: repeated tool calls require identical name and arguments', () => {
  const tracker = createEfficiencyTracker();
  const call = (seq, name, args) => tracker.observe(null, {
    type: 'tool/call', seq, time: 1_000 + seq, data: { turn: 0, step: 0, callId: `c${seq}`, name, arguments: args },
  });
  call(1, 'lookup', '{"q":"alpha"}');
  call(2, 'lookup', '{"q":"alpha"}');
  call(3, 'lookup', '{"q":"beta"}');
  call(4, 'other', '{"q":"alpha"}');
  assert.equal(tracker.snapshot().repeatedToolCalls, 1);
});

test('efficiency tracker: only compaction/end with an error counts as a failed compaction', () => {
  const tracker = createEfficiencyTracker();
  tracker.observe(null, { type: 'compaction/start', seq: 1, time: 1, data: { compactionId: 'x', turn: 0 } });
  tracker.observe(null, { type: 'compaction/end', seq: 2, time: 2, data: { compactionId: 'x', turn: 0 } });
  assert.equal(tracker.snapshot().failedCompactions, 0);
  tracker.observe(null, { type: 'compaction/start', seq: 3, time: 3, data: { compactionId: 'y', turn: 0 } });
  tracker.observe(null, { type: 'compaction/end', seq: 4, time: 4, data: { compactionId: 'y', turn: 0, error: 'summary failed' } });
  assert.equal(tracker.snapshot().failedCompactions, 1);
});

test('efficiency tracker: unknown or malformed events are ignored', () => {
  const tracker = createEfficiencyTracker();
  tracker.observe(null, null);
  tracker.observe(null, { type: 'step/start', seq: 1, time: 1, data: { turn: 0, step: 0 } });
  tracker.observe(null, { type: 'assistant/message', seq: 2, time: 2, data: { turn: 0, step: 0 } });
  assert.deepEqual(tracker.snapshot(), {
    tokens: 0, elapsedMs: 0, failedCompactions: 0, repeatedToolCalls: 0,
  });
});

// ---- runtimeCheck：在真实 DSH Profile 中执行 ----
export async function runtimeCheck(ctx, assert, options = {}) {
  const { entryId, role } = options ?? {};
  // 角色是可选的上下文，不是行为断言：原生探针只传 (ctx, assert)。
  if (role !== undefined && role !== null) {
    assert.equal(role, 'evaluationFeedback');
  }
  assert.ok(ctx, 'ctx required');

  // 1) 服务必须已由 apply 提供（通过服务注册表读取）
  const svc = (ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('deeprootEvalService')
    : undefined) ?? ctx.deeprootEvalService;
  assert.ok(svc, 'deeprootEvalService must be provided by apply');
  assert.equal(typeof svc.recallAtK, 'function');
  assert.equal(typeof svc.recommendStatus, 'function');
  assert.equal(typeof svc.efficiency, 'function');

  // 2) 纯逻辑在真实宿主中可执行
  const r = svc.recallAtK(['a', 'b', 'c'], ['a', 'z'], 3);
  assert.equal(r.hits, 1);
  assert.ok(Math.abs(r.recall - 0.5) < 1e-12);

  // 3) 拒绝非法输入路径
  assert.throws(() => svc.recallAtK([], [], -1), RangeError);
  assert.throws(() => svc.planarInchiKeyPrefix('short'), RangeError);

  // 4) 真实 session 事件驱动效率追踪
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create required');
  const before = svc.efficiency();
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session created');

  session.append('turn/start', { turn: 0 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  session.append('assistant/message', {
    turn: 0,
    step: 0,
    message: {
      id: 'runtime-check-assistant',
      role: 'assistant',
      content: [{ type: 'text', text: '记录完成' }],
      source: { kind: 'model', provider: 'runtime-check', model: 'deterministic' },
    },
    stream: [],
    usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
  }, { surfaceOp: 'append' });
  session.append('tool/call', { turn: 0, step: 0, callId: 'check-1', name: 'lookup', arguments: '{"q":"alpha"}' });
  session.append('tool/call', { turn: 0, step: 0, callId: 'check-2', name: 'lookup', arguments: '{"q":"alpha"}' });
  session.append('tool/call', { turn: 0, step: 0, callId: 'check-3', name: 'lookup', arguments: '{"q":"beta"}' });
  session.append('compaction/end', { compactionId: 'check-compaction', turn: 0, error: 'summary model failed' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });

  await new Promise((resolve) => setTimeout(resolve, 50));

  const eff = svc.efficiency();
  assert.equal(eff.tokens - before.tokens, 10, 'assistant/message usage must accumulate tokens');
  assert.ok(eff.elapsedMs - before.elapsedMs >= 30, 'turn/start->turn/end wall time must be timed');
  assert.equal(eff.repeatedToolCalls - before.repeatedToolCalls, 1, 'identical name+arguments count as one repeat');
  assert.equal(eff.failedCompactions - before.failedCompactions, 1, 'compaction/end with error counts as failed');

  // 5) 记录一次评价结果并可读回
  const rec = svc.record({ protocol: 'judge', overall: 3.83 });
  assert.ok(rec.id);
  const all = svc.records();
  assert.ok(all.some((x) => x.id === rec.id));

  return { ok: true, entryId, efficiency: eff };
}