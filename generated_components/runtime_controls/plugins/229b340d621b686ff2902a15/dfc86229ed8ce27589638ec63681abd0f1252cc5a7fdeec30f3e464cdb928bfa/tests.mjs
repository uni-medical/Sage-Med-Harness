// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert';
import { randomUUID as uuid } from 'node:crypto';
import * as mod from './index.mjs';

const { computeStatistics, isTerminal, decideDispatch } = mod;

test('statistics: empty queue and workers yields zeros', () => {
  const s = computeStatistics([], []);
  assert.deepStrictEqual(s, {
    generated: 0, pendingReview: 0, tournamentProgress: 0, generationEffectiveness: 0, evolutionEffectiveness: 0, terminal: false,
  });
});

test('statistics: counts pending review and progress', () => {
  const q = [
    { kind: 'generate', status: 'done' },
    { kind: 'review', status: 'queued' },
    { kind: 'review', status: 'done' },
    { kind: 'tournament', status: 'queued' },
    { kind: 'improve', status: 'queued' },
  ];
  const w = [
    { kind: 'generate', status: 'done' },
    { kind: 'tournament', status: 'done' },
    { kind: 'improve', status: 'failed' },
    { kind: 'tournament', status: 'failed' },
  ];
  const s = computeStatistics(q, w);
  assert.equal(s.generated, 1);
  assert.equal(s.pendingReview, 1);
  assert.equal(s.tournamentProgress, 1 / 2);
  assert.equal(s.generationEffectiveness, 1);
  assert.equal(s.evolutionEffectiveness, 0);
});

test('terminal: max steps reached', () => {
  assert.equal(isTerminal({ stats: { generated: 1, pendingReview: 0, tournamentProgress: 0.2, generationEffectiveness: 0.1 }, steps: 8, queueEmpty: true }, { maxSteps: 8 }), true);
  assert.equal(isTerminal({ stats: { generated: 1, pendingReview: 0, tournamentProgress: 0.2, generationEffectiveness: 0.1 }, steps: 2, queueEmpty: true }, { maxSteps: 8 }), false);
});

test('terminal: progress conditions met', () => {
  assert.equal(isTerminal({ stats: { generated: 3, pendingReview: 0, tournamentProgress: 0.6, generationEffectiveness: 0.4 }, steps: 3, queueEmpty: true }, { minHypotheses: 3, minTournamentProgress: 0.5, minEffectiveness: 0.3 }), true);
  assert.equal(isTerminal({ stats: { generated: 3, pendingReview: 1, tournamentProgress: 0.6, generationEffectiveness: 0.4 }, steps: 3, queueEmpty: true }, { minHypotheses: 3, minTournamentProgress: 0.5, minEffectiveness: 0.3 }), false);
});

test('dispatch: terminal yields no dispatch', () => {
  const r = decideDispatch({ stats: { generated: 5, pendingReview: 0, tournamentProgress: 1, generationEffectiveness: 1 }, steps: 8, queueEmpty: true }, { maxSteps: 8 });
  assert.equal(r.terminal, true);
  assert.equal(r.dispatches.length, 0);
});

test('dispatch: weights and quota respected', () => {
  const r = decideDispatch({ stats: { generated: 0, pendingReview: 2, tournamentProgress: 0, generationEffectiveness: 0 }, steps: 1, seed: 5, turnCount: 1, queueEmpty: true }, { maxSteps: 8, maxDispatchesPerRound: 2 });
  assert.equal(r.terminal, false);
  assert.equal(r.dispatches.length, 2);
  for (const d of r.dispatches) assert.ok(typeof d.kind === 'string' && d.kind.length > 0);
});

test('dispatch: deterministic for same seed', () => {
  const st = { stats: { generated: 0, pendingReview: 0, tournamentProgress: 0, generationEffectiveness: 0 }, steps: 1, seed: 11, turnCount: 2, queueEmpty: true };
  const a = decideDispatch(st, { maxSteps: 8, maxDispatchesPerRound: 3 });
  const b = decideDispatch(st, { maxSteps: 8, maxDispatchesPerRound: 3 });
  assert.deepStrictEqual(a, b);
});

// positive：机制触发时，统计推进、派发产生并可观测
test('positive', () => {
  const stat = computeStatistics([
    { kind: 'generate', status: 'done' },
    { kind: 'review', status: 'queued' },
    { kind: 'tournament', status: 'queued' },
  ], [
    { kind: 'generate', status: 'done' },
    { kind: 'tournament', status: 'done' },
  ]);
  const state = { stats: stat, steps: 1, seed: 3, turnCount: 1, queueEmpty: false };
  const d = decideDispatch(state, { maxSteps: 8, maxDispatchesPerRound: 2, weights: { generate: 40, review: 20, tournament: 20, improve: 20 } });
  assert.equal(d.terminal, false);
  assert.equal(d.dispatches.length, 2);
  assert.ok(d.dispatches[0].id.startsWith('coScientistSupervisor:'));
  // 队列中 generate 与 review 同为 1，锦标赛类任务仅 tournament 一项，done 也只 1 项，故进度为 1/1 上限截断
  assert.ok(stat.pendingReview === 1 && stat.generated === 1 && stat.tournamentProgress === 1 / 1);
});

// negative：关闭机制/达到终态时，不再派发，输出收敛
test('negative', () => {
  const stat = computeStatistics([
    { kind: 'generate', status: 'done' },
    { kind: 'review', status: 'done' },
    { kind: 'tournament', status: 'done' },
  ], [
    { kind: 'generate', status: 'done' },
    { kind: 'tournament', status: 'done' },
  ]);
  const state = { stats: stat, steps: 8, seed: 3, turnCount: 8, queueEmpty: true };
  const d = decideDispatch(state, { maxSteps: 8, maxDispatchesPerRound: 2 });
  assert.equal(d.terminal, true);
  assert.equal(d.dispatches.length, 0);
  assert.ok(isTerminal({ stats: { ...stat, generated: 3, pendingReview: 0, tournamentProgress: 0.6, generationEffectiveness: 0.4 }, steps: 3, queueEmpty: true }, { minHypotheses: 3, minTournamentProgress: 0.5, minEffectiveness: 0.3 }) === true);
});

// ---------------------------------------------------------------------------
// 真实宿主探测
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert) {
  const defs = await ctx.tools.definitions();
  assert.ok(Array.isArray(defs));
  const mine = defs.find((d) => d && d.name === 'coScientistSupervisor.orchestrationStatus');
  assert.ok(mine, 'supervisor query tool should be registered');
  const callId = 'rc-' + uuid();
  const res = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'coScientistSupervisor.orchestrationStatus', arguments: JSON.stringify({}) }],
    signal: new globalThis.AbortController().signal,
  });
  assert.ok(res && res.results && res.results.length === 1);
  const hit = res.results.find((r) => r && r.callId === callId);
  assert.ok(hit, 'batch should contain the call result');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  const value = item.value;
  assert.ok(value && typeof value === 'object');
  assert.ok('terminal' in value && 'stats' in value);
  assert.ok(value.terminal === false || value.terminal === true);
  assert.ok(value.stats && typeof value.stats.generated === 'number');
}
