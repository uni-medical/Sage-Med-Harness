// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  fitBradleyTerry,
  buildTournamentPairs,
  aggregateConsensus,
  buildJudgePrompt,
  judgeAgreement,
  summarizeRun,
} from './index.mjs';

test('plugin exports name and empty inject list', () => {
  assert.equal(name, 'robin-evaluation-feedback');
  assert.deepEqual(inject, []);
});

test('BTL: transitive comparisons produce a strictly ordered ranking', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const comparisons = [];
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      comparisons.push({ winner: ids[i], loser: ids[j] });
    }
  }
  const forward = fitBradleyTerry(ids, comparisons);
  assert.deepEqual(forward.ranking, ['a', 'b', 'c', 'd']);
  assert.ok(
    forward.strengths.a > forward.strengths.b &&
      forward.strengths.b > forward.strengths.c &&
      forward.strengths.c > forward.strengths.d,
  );
  const reversed = fitBradleyTerry(ids, comparisons.map((c) => ({ winner: c.loser, loser: c.winner })));
  assert.deepEqual(reversed.ranking, ['d', 'c', 'b', 'a']);
});

test('BTL: rejects unknown id and self comparison', () => {
  assert.throws(() => fitBradleyTerry(['a', 'b'], [{ winner: 'a', loser: 'zzz' }]), /unknown id/);
  assert.throws(() => fitBradleyTerry(['a', 'b'], [{ winner: 'a', loser: 'a' }]), /self-referential/);
  assert.throws(() => fitBradleyTerry([], []), /non-empty/);
  assert.throws(() => fitBradleyTerry(['a', 'a'], []), /unique/);
});

test('tournament: full round robin at and below 25 entries', () => {
  const pairs = buildTournamentPairs(['a', 'b', 'c', 'd']);
  assert.equal(pairs.length, 4 * 3);
  assert.equal(pairs.filter((p) => p.a === 'a' && p.b === 'b').length, 1);
  assert.equal(pairs.filter((p) => p.a === 'b' && p.b === 'a').length, 1);
  const ids25 = Array.from({ length: 25 }, (_, i) => `c${i}`);
  assert.equal(buildTournamentPairs(ids25).length, 25 * 24);
});

test('tournament: deterministic sampling above 25 entries', () => {
  const ids = Array.from({ length: 26 }, (_, i) => `c${i}`);
  const sampleA = buildTournamentPairs(ids, { maxPairs: 40, seed: 11 });
  const sampleB = buildTournamentPairs(ids, { maxPairs: 40, seed: 11 });
  const sampleC = buildTournamentPairs(ids, { maxPairs: 40, seed: 12 });
  assert.equal(sampleA.length, 40);
  assert.deepEqual(sampleA, sampleB);
  assert.notDeepEqual(sampleA, sampleC);
  assert.ok(sampleA.every((p) => p.a !== p.b && ids.includes(p.a) && ids.includes(p.b)));
  assert.throws(() => buildTournamentPairs(['a']), /at least 2/);
});

test('consensus: coverage and agreement are judged independently', () => {
  const trajectories = [
    { id: 't1', findings: [{ key: 'A', direction: 'up' }, { key: 'B', direction: 'up' }, { key: 'C', direction: 'up' }] },
    { id: 't2', findings: [{ key: 'A', direction: 'up' }, { key: 'B', direction: 'down' }, { key: 'C', direction: 'up' }] },
    { id: 't3', findings: [{ key: 'A', direction: 'up' }, { key: 'B', direction: 'up' }, { key: 'D', direction: 'down' }] },
    { id: 't4', findings: [{ key: 'A', direction: 'down' }, { key: 'B', direction: 'down' }, { key: 'D', direction: 'down' }] },
    { id: 't5', findings: [{ key: 'A', direction: 'up' }, { key: 'B', direction: 'up' }] },
  ];
  const res = aggregateConsensus(trajectories);
  assert.equal(res.trajectoryCount, 5);
  assert.deepEqual(
    [res.perKey.A.direction, res.perKey.A.support, res.perKey.A.reportedBy, res.perKey.A.coverage, res.perKey.A.agreement],
    ['up', 4, 5, 1, 0.8],
  );
  assert.deepEqual([res.perKey.B.direction, res.perKey.B.support, res.perKey.B.agreement], ['up', 3, 0.6]);
  assert.deepEqual([res.perKey.C.direction, res.perKey.C.coverage, res.perKey.C.agreement], ['up', 0.4, 1]);
  assert.deepEqual(res.consensus.map((x) => x.key).sort(), ['A', 'B']);
  assert.deepEqual(res.divergent.map((x) => x.key).sort(), ['C', 'D']);
  assert.equal(aggregateConsensus(trajectories, { threshold: 0.9 }).consensus.length, 0);
  const sparse = trajectories.map((t) =>
    t.id === 't1' || t.id === 't2' ? t : { ...t, findings: t.findings.filter((f) => f.key !== 'A') },
  );
  assert.ok(aggregateConsensus(sparse).divergent.some((x) => x.key === 'A'));
  assert.throws(() => aggregateConsensus([]), /non-empty/);
  assert.throws(
    () => aggregateConsensus([{ id: 't', findings: [{ key: 'k', direction: 'sideways' }] }]),
    /direction/,
  );
});

test('judge prompt: expert pairs, rationale and placeholders', () => {
  const pairs = [
    { a: 'proposal alpha', b: 'proposal beta', preferred: 'a', rationale: 'stronger evidence' },
    { a: 'proposal gamma', b: 'proposal delta', preferred: 'b' },
  ];
  const prompt = buildJudgePrompt(pairs);
  assert.match(prompt, /proposal alpha/);
  assert.match(prompt, /Expert preference: A/);
  assert.match(prompt, /stronger evidence/);
  assert.match(prompt, /Expert preference: B/);
  assert.match(prompt, /\{\{A\}\}/);
  assert.match(prompt, /\{\{B\}\}/);
  assert.doesNotMatch(buildJudgePrompt(pairs, { maxExamples: 1 }), /proposal gamma/);
  assert.throws(() => buildJudgePrompt([{ a: 'x', b: 'y', preferred: 'c' }]), /preferred/);
});

test('judge agreement: exact rate and length validation', () => {
  const res = judgeAgreement(
    [{ choice: 'a' }, { choice: 'b' }, { choice: 'a' }, { choice: 'b' }],
    [{ choice: 'a' }, { choice: 'a' }, { choice: 'a' }, { choice: 'b' }],
  );
  assert.equal(res.agreed, 3);
  assert.equal(res.total, 4);
  assert.ok(Math.abs(res.agreement - 0.75) < 1e-12);
  assert.throws(() => judgeAgreement([{ choice: 'a' }], []), /equal length/);
});

test('summarizeRun: real tool/call arguments and tool/result isError failures', () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 }, time: 1000 },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"file_path":"/probe/a.txt"}' }, time: 1005 },
    { type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'c1', role: 'tool', isError: false } }, time: 1010 },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c2', name: 'read', arguments: '{"file_path":"/probe/a.txt"}' }, time: 1015 },
    { type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'c2', role: 'tool', isError: false } }, time: 1020 },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c3', name: 'read', arguments: '{"file_path":"/probe/a.txt"}' }, time: 1025 },
    { type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'c3', role: 'tool', isError: false } }, time: 1030 },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c4', name: 'read', arguments: '{"file_path":"/probe/b.txt"}' }, time: 1035 },
    { type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'c4', role: 'tool', isError: false } }, time: 1040 },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c5', name: 'bash', arguments: '{"command":"false"}' }, time: 1045 },
    {
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { id: 'c5', role: 'tool', isError: true }, error: { name: 'ToolError', code: 'EXIT' } },
      time: 1060,
    },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: 1070 },
  ];
  const res = summarizeRun(events);
  assert.equal(res.toolCalls, 5);
  assert.equal(res.toolFailures, 1, 'one real isError tool/result must count as exactly one failure');
  assert.equal(res.turns, 1);
  assert.equal(res.repeatedToolCallCount, 1);
  assert.equal(res.repeatedToolCalls[0].count, 3);
  assert.match(res.repeatedToolCalls[0].signature, /a\.txt/);
  assert.equal(res.elapsedMs, 70);
  assert.equal(res.durationMs, 70);
  assert.throws(() => summarizeRun([], { repeatThreshold: 1 }), /repeatThreshold/);
});

test('summarizeRun: differing arguments and successes are never merged', () => {
  const events = [
    { type: 'tool/call', data: { name: 'read', arguments: { file_path: '/x/a.txt' } } },
    { type: 'tool/call', data: { name: 'read', arguments: { file_path: '/x/b.txt' } } },
    { type: 'tool/result', data: { message: { isError: false } } },
  ];
  const res = summarizeRun(events);
  assert.equal(res.toolCalls, 2);
  assert.equal(res.toolFailures, 0);
  assert.equal(res.repeatedToolCallCount, 0);
});

export async function runtimeCheck(ctx, assert, info = {}) {
  const entryId = info.entryId ?? 'robin-evaluation-feedback';
  assert.equal(info.role ?? 'evaluationFeedback', 'evaluationFeedback');

  const service = ctx.get('robinEvalService');
  assert.ok(service, `${entryId} must provide robinEvalService`);
  for (const method of [
    'rankCandidates',
    'planTournament',
    'consensus',
    'buildJudgePrompt',
    'judgeAgreement',
    'recordExperimentalFeedback',
    'getExperimentalFeedback',
    'summarizeSession',
  ]) {
    assert.equal(typeof service[method], 'function', `robinEvalService.${method} must be callable`);
  }

  // 排序由成对比较决定
  const ids = ['a', 'b', 'c', 'd'];
  const comparisons = [];
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) comparisons.push({ winner: ids[i], loser: ids[j] });
  }
  assert.deepEqual(service.rankCandidates(ids, comparisons).ranking, ['a', 'b', 'c', 'd']);
  assert.deepEqual(
    service.rankCandidates(ids, comparisons.map((c) => ({ winner: c.loser, loser: c.winner }))).ranking,
    ['d', 'c', 'b', 'a'],
  );

  // 配对在阈值两侧
  assert.equal(service.planTournament(ids).length, 12);
  const ids26 = Array.from({ length: 26 }, (_, i) => `c${i}`);
  assert.equal(service.planTournament(ids26, { maxPairs: 40, seed: 3 }).length, 40);
  assert.deepEqual(
    service.planTournament(ids26, { maxPairs: 40, seed: 3 }),
    service.planTournament(ids26, { maxPairs: 40, seed: 3 }),
  );

  // 共识
  const cons = service.consensus([
    { id: 'a', findings: [{ key: 'G1', direction: 'up' }] },
    { id: 'b', findings: [{ key: 'G1', direction: 'up' }] },
    { id: 'c', findings: [{ key: 'G1', direction: 'down' }] },
  ]);
  assert.deepEqual([cons.consensus[0].key, cons.consensus[0].support], ['G1', 2]);

  // judge 校准
  assert.match(service.buildJudgePrompt([{ a: 'x1', b: 'y1', preferred: 'b' }]), /Expert preference: B/);
  assert.equal(
    service.judgeAgreement([{ choice: 'a' }, { choice: 'b' }], [{ choice: 'a' }, { choice: 'a' }]).agreement,
    0.5,
  );

  // 实验反馈登记
  assert.equal(service.getExperimentalFeedback(21).length, 0);
  const record = service.recordExperimentalFeedback({ round: 21, summary: 'ripasudil 1.89x vs DMSO', hits: ['ripasudil'] });
  assert.ok(record.id);
  assert.equal(service.getExperimentalFeedback(21).length, 1);
  service.recordExperimentalFeedback({ round: 22, summary: 'ABCA1 upregulation confirmed' });
  assert.equal(service.getExperimentalFeedback(21).length, 1);
  assert.throws(() => service.recordExperimentalFeedback({ round: 21 }), /summary/);

  // 读出副本必须自包含（数组也复制）：读取方不得改写已登记的评价证据
  const readerCopy = service.getExperimentalFeedback(21);
  readerCopy[0].hits.push('mutated-by-reader');
  readerCopy[0].misses.push('mutated-by-reader');
  assert.deepEqual(service.getExperimentalFeedback(21)[0].hits, ['ripasudil']);
  assert.deepEqual(service.getExperimentalFeedback(21)[0].misses, []);
  const recorded = service.recordExperimentalFeedback({ round: 23, summary: 'returned record is a copy', hits: ['KL001'] });
  recorded.hits.push('mutated-return-value');
  assert.deepEqual(service.getExperimentalFeedback(23)[0].hits, ['KL001']);
  assert.deepEqual(
    service.getExperimentalFeedback().find((r) => r.round === 23).hits,
    ['KL001'],
  );

  // 真实会话事件驱动：事件时间来自宿主，不需要本地计时
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  const calls = [
    ['c1', { file_path: '/probe/a.txt' }, false],
    ['c2', { file_path: '/probe/a.txt' }, false],
    ['c3', { file_path: '/probe/a.txt' }, false],
    ['c4', { file_path: '/probe/b.txt' }, false],
    ['c5', { command: 'false' }, true],
  ];
  for (const [callId, args, isError] of calls) {
    session.append('tool/call', { turn: 1, step: 1, callId, name: isError ? 'bash' : 'read', arguments: args });
    session.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: {
          id: callId,
          role: 'tool',
          toolCallId: callId,
          isError,
          source: { kind: 'tool', callId },
          content: [{ type: 'text', text: isError ? 'tool failed' : 'ok' }],
        },
        ...(isError ? { error: { name: 'ToolError', code: 'EXIT' } } : {}),
      },
      { surfaceOp: 'append' },
    );
    await new Promise((resolve) => setTimeout(resolve, 12));
  }
  session.append('step/end', { turn: 1, step: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

  const summary = service.summarizeSession(session.id);
  assert.ok(summary, 'real session events must be observed');
  assert.equal(summary.eventCount, session.log.length);
  assert.equal(summary.toolCalls, 5);
  assert.equal(summary.toolFailures, 1);
  assert.equal(summary.repeatedToolCallCount, 1);
  assert.equal(summary.repeatedToolCalls[0].count, 3);
  assert.match(summary.repeatedToolCalls[0].signature, /a\.txt/);
  const elapsed = summary.elapsedMs ?? summary.durationMs;
  assert.ok(Number.isFinite(elapsed) && elapsed >= 30, `elapsed must come from event timestamps, got ${elapsed}`);
  assert.equal(service.summarizeSession(`missing-${Date.now()}`), null);

  return { service: 'robinEvalService', toolCalls: summary.toolCalls };
}