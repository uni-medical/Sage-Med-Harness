// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROLES,
  expectedScore,
  updateElo,
  normalizeWeights,
  computeEffectiveWeights,
  pickWeighted,
  shouldTerminate,
  serializeSnapshot,
  deserializeSnapshot,
  apply,
  name,
  inject,
} from './index.mjs';

/** 单元测试只用一个最小的注册桩（不是宿主 ctx）；真实行为断言在 runtimeCheck。 */
function stubContext() {
  const provided = {};
  const sections = [];
  return {
    provided,
    sections,
    ctx: {
      provide: (k, v) => { provided[k] = v; },
      systemPrompt: { section: (s) => sections.push(s) },
    },
  };
}

test('expectedScore symmetric at equal ratings', () => {
  assert.equal(expectedScore(1200, 1200), 0.5);
  assert.ok(expectedScore(1400, 1200) > 0.5);
  assert.ok(expectedScore(1200, 1400) < 0.5);
});

test('expectedScore rejects non-finite', () => {
  assert.throws(() => expectedScore(NaN, 1200), TypeError);
  assert.throws(() => expectedScore(1200, Infinity), TypeError);
});

test('updateElo win increases rating and is zero-sum', () => {
  const a = 1200;
  const b = 1200;
  const na = updateElo(a, b, 1);
  const nb = updateElo(b, a, 0);
  assert.ok(na > a);
  assert.ok(nb < b);
  assert.ok(Math.abs((na - a) + (nb - b)) < 1e-9);
});

test('updateElo draw leaves equal ratings unchanged', () => {
  assert.equal(updateElo(1200, 1200, 0.5), 1200);
});

test('updateElo rejects out-of-range score and non-positive k', () => {
  assert.throws(() => updateElo(1200, 1200, 1.5), RangeError);
  assert.throws(() => updateElo(1200, 1200, -0.1), RangeError);
  assert.throws(() => updateElo(1200, 1200, 1, 0), RangeError);
});

test('normalizeWeights fills defaults and rejects negatives', () => {
  const w = normalizeWeights({ generation: 2 });
  assert.equal(w.generation, 2);
  assert.equal(w.reflection, 1);
  assert.throws(() => normalizeWeights({ generation: -1 }), TypeError);
  assert.throws(() => normalizeWeights({ generation: 'x' }), TypeError);
});

test('computeEffectiveWeights sums to 1 and boosts reflection on backlog', () => {
  const base = normalizeWeights();
  const noBacklog = computeEffectiveWeights(base, {
    hypothesesGenerated: 10,
    hypothesesPendingReview: 0,
    tournamentMatches: 10,
    topRankedCount: 3,
  });
  const backlog = computeEffectiveWeights(base, {
    hypothesesGenerated: 10,
    hypothesesPendingReview: 5,
    tournamentMatches: 10,
    topRankedCount: 3,
  });
  const sum = Object.values(backlog).reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.ok(backlog.reflection > noBacklog.reflection);
});

test('computeEffectiveWeights boosts generation when few hypotheses', () => {
  const base = normalizeWeights();
  const few = computeEffectiveWeights(base, { hypothesesGenerated: 1 });
  const many = computeEffectiveWeights(base, { hypothesesGenerated: 20, tournamentMatches: 20 });
  assert.ok(few.generation > many.generation);
});

test('computeEffectiveWeights rejects non-object stats', () => {
  assert.throws(() => computeEffectiveWeights(normalizeWeights(), null), TypeError);
});

test('pickWeighted respects boundaries deterministically', () => {
  const w = { generation: 1, reflection: 0, ranking: 0, evolution: 0, proximity: 0, 'meta-review': 0 };
  assert.equal(pickWeighted(w, 0), 'generation');
  assert.equal(pickWeighted(w, 0.999), 'generation');
  assert.throws(() => pickWeighted(w, 1), RangeError);
  assert.throws(() => pickWeighted(w, -0.1), RangeError);
});

test('pickWeighted covers all roles across uniform grid', () => {
  const w = normalizeWeights();
  const seen = new Set();
  for (let i = 0; i < 100; i += 1) seen.add(pickWeighted(w, i / 100));
  assert.equal(seen.size, 6);
});

test('shouldTerminate on max rounds and target reached', () => {
  const limits = { maxRounds: 3, targetHypotheses: 5 };
  assert.deepEqual(shouldTerminate({ rounds: 3, hypothesesGenerated: 0, hypothesesPendingReview: 0 }, limits), {
    terminate: true,
    reason: 'max-rounds',
  });
  assert.deepEqual(shouldTerminate({ rounds: 1, hypothesesGenerated: 5, hypothesesPendingReview: 0 }, limits), {
    terminate: true,
    reason: 'target-reached',
  });
  assert.deepEqual(shouldTerminate({ rounds: 1, hypothesesGenerated: 5, hypothesesPendingReview: 2 }, limits), {
    terminate: false,
    reason: null,
  });
});

test('shouldTerminate rejects invalid limits', () => {
  assert.throws(() => shouldTerminate({}, { maxRounds: -1, targetHypotheses: 1 }), TypeError);
  assert.throws(() => shouldTerminate({}, { maxRounds: 1.5, targetHypotheses: 1 }), TypeError);
});

test('snapshot round-trips state', () => {
  const state = { rounds: 2, stats: { hypothesesGenerated: 3 }, ratings: { a: 1216 }, queue: [{ id: 'x', role: 'generation' }] };
  const text = serializeSnapshot(state);
  const back = deserializeSnapshot(text);
  assert.equal(back.rounds, 2);
  assert.equal(back.stats.hypothesesGenerated, 3);
  assert.equal(back.ratings.a, 1216);
  assert.equal(back.queue.length, 1);
});

test('deserializeSnapshot rejects bad input', () => {
  assert.throws(() => deserializeSnapshot(123), TypeError);
  assert.throws(() => deserializeSnapshot('{"version":2}'), Error);
});

test('apply registers prefixed service and prompt section', () => {
  const { provided, sections, ctx } = stubContext();
  const svc = apply(ctx, { maxRounds: 2, targetHypotheses: 3 });
  assert.ok(provided.coScientistSupervisor);
  assert.equal(provided.coScientistSupervisor, svc);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'co-scientist-supervisor-state');
  assert.equal(typeof sections[0].text, 'function');
  assert.match(sections[0].text(), /co-scientist-supervisor/);
  svc.recordHypothesis('literature');
  assert.match(sections[0].text(), /generated=1/);
});

test('supervisor records matches and advances rounds', () => {
  const { provided, ctx } = stubContext();
  const svc = apply(ctx, {});
  svc.recordMatch('h1', 'h2');
  const ratings = svc.getRatings();
  assert.ok(ratings.h1 > 1200);
  assert.ok(ratings.h2 < 1200);
  assert.equal(svc.advanceRound(), 1);
  assert.equal(svc.getStats().tournamentMatches, 1);
  assert.equal(provided.coScientistSupervisor, svc);
});

test('supervisor rejects unknown role', () => {
  const { ctx } = stubContext();
  const svc = apply(ctx, {});
  assert.throws(() => svc.registerWorker('bogus', () => {}), RangeError);
  assert.throws(() => svc.registerWorker('generation', null), TypeError);
});

test('module exports name and inject', () => {
  assert.equal(name, 'co-scientist-supervisor');
  assert.deepEqual(inject, ['systemPrompt']);
});

// ---------------------------------------------------------------------------
// 回归测试（F1）：终止判定必须走服务真实状态，而不是只测纯函数。
// 旧实现把不含 rounds 的 state.stats 传给 shouldTerminate，导致 max-rounds
// 分支永远不可达，而 summary() 却报告真实轮次。
// ---------------------------------------------------------------------------

test('service termination reaches max-rounds through real state', () => {
  const { ctx } = stubContext();
  const svc = apply(ctx, { maxRounds: 3, targetHypotheses: 100 });
  assert.equal(svc.termination().terminate, false);
  for (let i = 0; i < 3; i += 1) svc.advanceRound();
  assert.deepEqual(svc.termination(), { terminate: true, reason: 'max-rounds' });
  assert.match(svc.summary(), /rounds=3\/3/);
});

test('service termination reports target-reached only when backlog is empty', () => {
  const { ctx } = stubContext();
  const svc = apply(ctx, { maxRounds: 50, targetHypotheses: 2 });
  svc.recordHypothesis('literature');
  svc.recordHypothesis('debate');
  assert.equal(svc.getStats().hypothesesPendingReview, 2);
  assert.deepEqual(svc.termination(), { terminate: false, reason: null });
  svc.recordReview();
  svc.recordReview();
  assert.deepEqual(svc.termination(), { terminate: true, reason: 'target-reached' });
  svc.recordReview();
  assert.equal(svc.getStats().hypothesesPendingReview, 0);
  assert.deepEqual(svc.termination(), { terminate: true, reason: 'target-reached' });
});

test('restore rolls back rounds together with statistics', () => {
  const { ctx } = stubContext();
  const svc = apply(ctx, { maxRounds: 4, targetHypotheses: 99 });
  svc.advanceRound();
  svc.advanceRound();
  const snap = svc.snapshot();
  svc.advanceRound();
  svc.advanceRound();
  assert.match(svc.summary(), /rounds=4\/4/);
  svc.restore(snap);
  assert.match(svc.summary(), /rounds=2\/4/);
  assert.deepEqual(svc.termination(), { terminate: false, reason: null });
});

test('summary weights match service sampling shares', () => {
  const { ctx } = stubContext();
  const svc = apply(ctx, {});
  svc.recordHypothesis('literature');
  svc.recordHypothesis('debate');
  svc.setTopRanked(2);
  const printed = {};
  for (const pair of /weights=\{([^}]*)\}/.exec(svc.summary())[1].split(',')) {
    const [role, raw] = pair.split(':');
    printed[role] = Number(raw);
  }
  const n = 1000;
  const counts = Object.fromEntries(ROLES.map((role) => [role, 0]));
  for (let i = 0; i < n; i += 1) counts[svc.nextRole(i / n)] += 1;
  for (const role of ROLES) {
    assert.ok(Math.abs(counts[role] / n - printed[role]) < 0.005, `${role} share must match printed weight`);
  }
});

test('rejected worker registration and bad sampling do not mutate state', () => {
  const { ctx } = stubContext();
  const svc = apply(ctx, {});
  const statsBefore = svc.getStats();
  const queueBefore = JSON.parse(svc.snapshot()).queue.length;
  assert.throws(() => svc.registerWorker('bogus-role', () => {}), RangeError);
  assert.throws(() => svc.registerWorker('generation', null), TypeError);
  assert.throws(() => svc.nextRole(1), RangeError);
  assert.throws(() => svc.nextRole(-0.1), RangeError);
  assert.throws(() => svc.setTopRanked(-1), TypeError);
  assert.equal(JSON.parse(svc.snapshot()).queue.length, queueBefore);
  assert.deepEqual(svc.getStats(), statsBefore);
});

test('getStats returns a defensive copy of strategy effectiveness', () => {
  const { ctx } = stubContext();
  const svc = apply(ctx, {});
  svc.recordHypothesis('literature');
  const snapshotStats = svc.getStats();
  svc.recordHypothesis('literature');
  assert.equal(snapshotStats.strategyEffectiveness.literature, 1);
  assert.equal(svc.getStats().strategyEffectiveness.literature, 2);
});

// ---------------------------------------------------------------------------
// 真实宿主自检：只使用宿主已安装的服务与真实 prompt 装配，不构造假 ctx。
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get('coScientistSupervisor');
  assert.ok(svc && typeof svc === 'object', 'coScientistSupervisor must be registered via ctx.provide');
  for (const method of ['recordHypothesis', 'recordReview', 'recordMatch', 'setTopRanked', 'nextRole', 'advanceRound', 'termination', 'summary', 'snapshot', 'restore', 'getStats', 'getRatings']) {
    assert.equal(typeof svc[method], 'function', `supervisor must expose ${method}`);
  }
  assert.deepEqual(svc.roles, ROLES);
  if (ctx.agents && typeof ctx.agents === 'object') {
    assert.equal(typeof ctx.agents.create, 'function', 'native agents.create must be retained');
  }
  assert.notEqual(ctx.reflect.get('coScientistSupervisor'), safeGet(ctx, 'supervisor'), 'service must carry the unique coScientist prefix');

  // 真实 prompt 装配：段文本等于实时 summary()，且只注入一次。
  const assembled = await ctx.systemPrompt.assemble({});
  const texts = [
    ...(Array.isArray(assembled.sections) ? assembled.sections : []),
    ...(Array.isArray(assembled.contexts) ? assembled.contexts : []),
  ]
    .filter((item) => item && typeof item.text === 'string')
    .map((item) => item.text);
  const body = texts.join('\n');
  assert.ok(body.includes(svc.summary()), 'assembled prompt must carry the live supervisor summary');
  let markerCount = 0;
  for (let at = body.indexOf('[co-scientist-supervisor]'); at !== -1; at = body.indexOf('[co-scientist-supervisor]', at + 1)) markerCount += 1;
  assert.equal(markerCount, 1, 'supervisor state must be injected exactly once');

  const base = svc.getStats();
  svc.recordHypothesis('selftest-literature');
  svc.recordHypothesis('selftest-debate');
  svc.recordReview();
  const recorded = svc.getStats();
  assert.equal(recorded.hypothesesGenerated, base.hypothesesGenerated + 2);
  assert.equal(recorded.hypothesesPendingReview, base.hypothesesPendingReview + 1);
  assert.equal(recorded.strategyEffectiveness['selftest-debate'], 1);
  const reassembled = await ctx.systemPrompt.assemble({});
  const reassembledBody = [
    ...(Array.isArray(reassembled.sections) ? reassembled.sections : []),
    ...(Array.isArray(reassembled.contexts) ? reassembled.contexts : []),
  ]
    .filter((item) => item && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
  assert.ok(reassembledBody.includes(`generated=${recorded.hypothesesGenerated}`), 're-assembly must reflect new statistics');

  // Elo：K=32、默认 1200、零和。
  const tag = `selftest-${process.pid}-${Date.now()}`;
  svc.recordMatch(`${tag}-a`, `${tag}-b`);
  const ratings = svc.getRatings();
  assert.equal(ratings[`${tag}-a`], 1216);
  assert.equal(ratings[`${tag}-b`], 1184);

  // 快照 / 恢复：rounds、统计、评分、队列一起回滚。
  const snap = svc.snapshot();
  const atSnap = svc.getStats();
  const roundsAtSnap = parseRounds(svc.summary());
  svc.recordHypothesis('selftest-post');
  svc.advanceRound();
  svc.restore(snap);
  assert.deepEqual(svc.getStats(), atSnap);
  assert.equal(parseRounds(svc.summary()), roundsAtSnap);
  assert.equal(svc.getRatings()[`${tag}-a`], 1216, 'restore must keep pre-snapshot ratings');

  // 终止判定必须通过服务真实状态可达两个分支（F1 回归）。
  const limits = svc.limits;
  assert.ok(Number.isInteger(limits.maxRounds) && Number.isInteger(limits.targetHypotheses));
  const beforeRun = svc.getStats();
  const mid = svc.snapshot();
  let guard = 0;
  while (!svc.termination().terminate && guard <= limits.maxRounds + 5) {
    svc.advanceRound();
    guard += 1;
  }
  assert.equal(svc.termination().terminate, true, 'service must terminate at max rounds');
  assert.equal(svc.termination().reason, 'max-rounds');
  assert.equal(parseRounds(svc.summary()), limits.maxRounds, 'round counter must stop at maxRounds');
  svc.restore(mid);

  while (svc.getStats().hypothesesGenerated < limits.targetHypotheses) svc.recordHypothesis('selftest-fill');
  for (let pending = svc.getStats().hypothesesPendingReview; pending > 0; pending -= 1) svc.recordReview();
  assert.equal(svc.getStats().hypothesesPendingReview, 0);
  assert.equal(svc.termination().terminate, true, 'target-reached must terminate once backlog is empty');
  assert.equal(svc.termination().reason, 'target-reached');
  svc.recordReview();
  assert.equal(svc.getStats().hypothesesPendingReview, 0, 'extra review must not drive pending negative');
  svc.restore(mid);
  assert.equal(svc.getStats().hypothesesGenerated, beforeRun.hypothesesGenerated, 'restore must return to the recorded state');
  assert.equal(parseRounds(svc.summary()), roundsAtSnap, 'restore must return the round counter to the recorded state');

  // 反例：非法输入必须抛出且不污染状态/队列。
  const statsBeforeRejects = svc.getStats();
  const queueBefore = JSON.parse(svc.snapshot()).queue.length;
  assert.throws(() => svc.registerWorker('bogus-role', () => {}), RangeError);
  assert.throws(() => svc.registerWorker('generation', null), TypeError);
  assert.throws(() => svc.nextRole(1), RangeError);
  assert.throws(() => svc.nextRole(-0.1), RangeError);
  assert.throws(() => svc.setTopRanked(-1), TypeError);
  assert.equal(JSON.parse(svc.snapshot()).queue.length, queueBefore);
  assert.deepEqual(svc.getStats(), statsBeforeRejects);

  // 合法注册：唯一 id、队列增长且进入快照。
  const first = svc.registerWorker('generation', () => {});
  const second = svc.registerWorker('meta-review', () => {});
  assert.ok(typeof first === 'string' && first.length > 0 && first !== second);
  const queued = JSON.parse(svc.snapshot()).queue;
  assert.equal(queued.length, queueBefore + 2);
  assert.ok(queued.some((entry) => entry.role === 'generation') && queued.some((entry) => entry.role === 'meta-review'));
}

function safeGet(ctx, key) {
  try {
    return ctx.reflect.get(key);
  } catch {
    return null;
  }
}

function parseRounds(summary) {
  const matched = /rounds=(\d+)\/(\d+)/.exec(String(summary));
  assert.ok(matched, `summary must expose rounds=N/M, got ${String(summary)}`);
  return Number(matched[1]);
}