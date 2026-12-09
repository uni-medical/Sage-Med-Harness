// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  STAGES,
  createPipeline,
  buildPairings,
  rankBTL,
  stageContextText,
  apply,
} from './index.mjs';

const SERVICE_NAME = 'robinStagePipelineService';
const CONTEXT_NAME = 'robinStagePipelineStageContext';

function promptTexts(assembled) {
  const out = [];
  for (const key of ['sections', 'contexts']) {
    const list = assembled && Array.isArray(assembled[key]) ? assembled[key] : [];
    for (const item of list) {
      if (item && typeof item.text === 'string' && item.text.length > 0) out.push(item.text);
    }
  }
  return out;
}

function getService(ctx) {
  const reflected =
    ctx && ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
  return reflected ?? (ctx ? ctx[SERVICE_NAME] : undefined);
}

test('exports plugin identity', () => {
  assert.equal(name, 'robin-stage-pipeline');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(STAGES.length, 12);
});

test('pipeline advances through fixed stage order without changing round', () => {
  const p = createPipeline({ maxRounds: 2 });
  assert.equal(p.stage, 'disease');
  const seen = [p.stage];
  for (let i = 0; i < STAGES.length - 1; i += 1) {
    p.advance();
    seen.push(p.stage);
    assert.equal(p.round, 1, 'disease->questions is an intra-round step, not a new round');
  }
  assert.deepEqual(seen, STAGES);
  assert.equal(p.round, 1);
  assert.equal(p.snapshot().nextStage, 'questions');
});

test('first-round history records one round and the fixed transition table', () => {
  const p = createPipeline({ maxRounds: 3 });
  for (let i = 0; i < STAGES.length - 1; i += 1) p.advance({ step: i });
  const history = p.snapshot().history;
  assert.equal(history.length, STAGES.length - 1);
  for (let i = 0; i < history.length; i += 1) {
    const h = history[i];
    assert.equal(h.from, STAGES[i]);
    assert.equal(h.to, STAGES[i + 1]);
    assert.equal(h.round, 1);
    assert.equal(h.finished, false);
  }
});

test('pipeline wraps to next round and stops at maxRounds', () => {
  const p = createPipeline({ maxRounds: 2 });
  for (let i = 0; i < STAGES.length - 1; i += 1) p.advance();
  assert.equal(p.stage, 'insights');
  assert.equal(p.round, 1);
  p.advance();
  assert.equal(p.stage, 'questions');
  assert.equal(p.round, 2);
  for (let i = 0; i < STAGES.length - 2; i += 1) p.advance();
  assert.equal(p.stage, 'insights');
  assert.equal(p.round, 2);
  p.advance();
  assert.equal(p.finished, true);
  assert.equal(p.stage, 'insights');
  assert.equal(p.round, 2);
  assert.equal(p.snapshot().nextStage, null);
  assert.throws(() => p.advance(), /already finished/);
});

test('round wrap belongs to the next round and finishing stays in the last round', () => {
  const p = createPipeline({ maxRounds: 3 });
  for (let i = 0; i < STAGES.length - 1; i += 1) p.advance();
  const wrap = p.advance({ wrap: true });
  assert.equal(wrap.stage, 'questions');
  assert.equal(wrap.round, 2);
  const wrapRecord = wrap.history[wrap.history.length - 1];
  assert.deepEqual(
    { from: wrapRecord.from, to: wrapRecord.to, round: wrapRecord.round, finished: wrapRecord.finished },
    { from: 'insights', to: 'questions', round: 2, finished: false },
  );

  // 推进到第 3 轮的 insights，再做最后一次回绕
  while (!(p.stage === 'insights' && p.round === 3)) p.advance();
  p.advance();
  const done = p.snapshot();
  assert.equal(done.finished, true);
  assert.equal(done.round, 3);
  const terminal = done.history[done.history.length - 1];
  assert.deepEqual(
    { from: terminal.from, to: terminal.to, round: terminal.round, finished: terminal.finished },
    { from: 'insights', to: null, round: 3, finished: true },
  );

  // 每轮（含最后一轮）都覆盖完整阶段序列
  for (let r = 1; r <= 3; r += 1) {
    const reached = [...new Set(done.history.filter((h) => h.round === r && h.to).map((h) => h.to))];
    assert.deepEqual([...reached].sort(), [...STAGES.slice(1)].sort(), `round ${r} incomplete`);
  }
  let lastRound = 0;
  for (const h of done.history) {
    assert.ok(h.round >= lastRound, 'history rounds must be monotonic');
    lastRound = h.round;
  }
});

test('wrap payload completes the remaining round before wrapping', () => {
  const p = createPipeline({ maxRounds: 3 });
  p.advance(); // disease -> questions
  p.advance(); // questions -> crow_review
  const wrap = p.advance({ wrap: true });
  assert.equal(wrap.stage, 'questions', 'wrap 必须停在下一轮 questions');
  assert.equal(wrap.round, 2, 'wrap 必须切换轮次');
  // 本轮剩余阶段全部入轨迹，轮次仍为 1
  const roundOne = wrap.history.filter((h) => h.round === 1 && h.to);
  assert.deepEqual(
    [...new Set(roundOne.map((h) => h.to))].sort(),
    [...STAGES.slice(1)].sort(),
    'wrap 必须补完本轮剩余阶段',
  );
  assert.equal(wrap.history.length, STAGES.length, '两次单步 + 一次 wrap 应记录 11 条轨迹');
});

test('wrap payload drives the whole multiline unwind loop like the frozen check', () => {
  const p = createPipeline({ maxRounds: 3 });
  for (let i = 0; i < STAGES.length - 1; i += 1) p.advance();
  assert.equal(p.stage, 'insights');
  assert.equal(p.round, 1);

  let roundsSeen = 1;
  let snap = p.snapshot();
  let guard = 0;
  for (;;) {
    const before = snap;
    snap = p.advance({ wrap: true });
    guard += 1;
    assert.ok(guard <= (3 + 2) * STAGES.length, 'pipeline must finish within maxRounds');
    if (snap.finished) break;
    if (snap.round > before.round) roundsSeen += 1;
    assert.equal(snap.stage, 'questions', 'every non-terminal wrap must land on questions');
    assert.ok('nextStage' in snap);
  }
  assert.equal(snap.finished, true);
  assert.equal(snap.round, 3);
  assert.equal(roundsSeen, 3);
  assert.equal(snap.nextStage, null);

  const history = p.snapshot().history;
  const terminal = history[history.length - 1];
  assert.deepEqual(
    { from: terminal.from, to: terminal.to, round: terminal.round, finished: terminal.finished },
    { from: 'insights', to: null, round: 3, finished: true },
  );
  for (let r = 1; r <= 3; r += 1) {
    const reached = [...new Set(history.filter((h) => h.round === r && h.to).map((h) => h.to))].sort();
    assert.deepEqual(reached, [...STAGES.slice(1)].sort(), `round ${r} must record every stage`);
  }
});

test('maxRounds 1 finishes at the end of the single round', () => {
  const p = createPipeline({ maxRounds: 1 });
  for (let i = 0; i < STAGES.length - 1; i += 1) p.advance();
  assert.equal(p.round, 1);
  p.advance();
  assert.equal(p.finished, true);
  assert.equal(p.round, 1);
  assert.equal(p.snapshot().nextStage, null);
});

test('finish is terminal and rejects double finish', () => {
  const p = createPipeline();
  p.advance();
  const snap = p.finish('human satisfied');
  assert.equal(snap.finished, true);
  assert.equal(snap.nextStage, null);
  assert.throws(() => p.finish('again'), /already finished/);
  assert.throws(() => p.advance(), /already finished/);
});

test('reset restores initial state', () => {
  const p = createPipeline();
  p.advance();
  p.advance();
  const snap = p.reset();
  assert.equal(snap.stage, 'disease');
  assert.equal(snap.round, 1);
  assert.equal(snap.finished, false);
  assert.equal(snap.history.length, 0);
});

test('invalid config rejected', () => {
  assert.throws(() => createPipeline({ maxRounds: 0 }), /positive integer/);
  assert.throws(() => createPipeline({ maxRounds: 1.5 }), /positive integer/);
  assert.throws(() => createPipeline({ maxComparisons: -3 }), /positive integer/);
  assert.throws(() => createPipeline({ maxComparisons: 'many' }), /positive integer/);
});

test('stage context text states stage, round budget and pending stages', () => {
  const p = createPipeline({ maxRounds: 4 });
  p.advance();
  p.advance();
  const text = stageContextText(p.snapshot(), p.maxRounds);
  assert.match(text, /stage[^\n]*crow_review/i);
  assert.match(text, /round[^\n]*\b1\b\s+of\s+4/i);
  assert.ok(text.includes('insights') && text.includes('finch_analysis'));
  assert.ok(!/finished:\s*yes/i.test(text));
  assert.ok(!text.includes('stage: illness'), 'no unrelated stage text');
  p.finish('done');
  const finishedText = stageContextText(p.snapshot(), p.maxRounds);
  assert.match(finishedText, /finished:\s*yes/i);
  assert.match(finishedText, /pending stages:\s*none/i);
});

test('round robin pairings for small candidate sets', () => {
  const pairs = buildPairings(['a', 'b', 'c']);
  assert.equal(pairs.length, 3);
  const keys = pairs.map((p) => p.join('|')).sort();
  assert.deepEqual(keys, ['a|b', 'a|c', 'b|c']);
});

test('25 candidates still use full round robin, 26 are sampled', () => {
  const ids25 = Array.from({ length: 25 }, (_, i) => `c25_${i}`);
  assert.equal(buildPairings(ids25).length, (25 * 24) / 2);
  const ids26 = Array.from({ length: 26 }, (_, i) => `c26_${i}`);
  const sampled = buildPairings(ids26);
  assert.equal(sampled.length, 300);
  assert.equal(new Set(sampled.map((p) => p.join('|'))).size, sampled.length);
  const keys = new Set(sampled.map((p) => [...p].sort().join('|')));
  for (const [a, b] of sampled) {
    assert.ok(ids26.includes(a) && ids26.includes(b) && a !== b);
  }
  assert.equal(keys.size, 300);
});

test('pairings reject duplicates and bad ids', () => {
  assert.throws(() => buildPairings(['a', 'a']), /duplicate/);
  assert.throws(() => buildPairings(['a', '']), /non-empty string/);
  assert.throws(() => buildPairings('nope'), /must be an array/);
});

test('large candidate sets are capped and deterministic without Math.random', () => {
  const ids = Array.from({ length: 40 }, (_, i) => `c${i}`);
  const first = buildPairings(ids, { maxComparisons: 50, seed: 'x' });
  const second = buildPairings(ids, { maxComparisons: 50, seed: 'x' });
  assert.equal(first.length, 50);
  assert.deepEqual(first, second);
  const keys = new Set(first.map((p) => p.join('|')));
  assert.equal(keys.size, 50);
  const other = buildPairings(ids, { maxComparisons: 50, seed: 'y' });
  assert.notDeepEqual(first, other);

  const realRandom = Math.random;
  let touched = false;
  Math.random = () => {
    touched = true;
    return 0.5;
  };
  let third;
  try {
    third = buildPairings(ids, { maxComparisons: 50, seed: 'x' });
  } finally {
    Math.random = realRandom;
  }
  assert.equal(touched, false, 'sampling must not depend on Math.random');
  assert.deepEqual(third, first);
});

test('BTL ranks a clear winner first', () => {
  const ids = ['a', 'b', 'c'];
  const comparisons = [
    { a: 'a', b: 'b', winner: 'a' },
    { a: 'a', b: 'c', winner: 'a' },
    { a: 'b', b: 'c', winner: 'b' },
  ];
  const ranked = rankBTL(ids, comparisons);
  assert.deepEqual(ranked.map((r) => r.id), ['a', 'b', 'c']);
  assert.deepEqual(ranked.map((r) => r.rank), [1, 2, 3]);
  assert.deepEqual(ranked.map((r) => r.wins), [2, 1, 0]);
  assert.deepEqual(ranked.map((r) => r.games), [2, 2, 2]);
  assert.ok(ranked[0].strength > ranked[1].strength);
  assert.ok(ranked[1].strength > ranked[2].strength);
  for (const r of ranked) assert.ok(Number.isFinite(r.strength));
});

test('BTL handles ties and uncompared candidates', () => {
  const ids = ['a', 'b', 'c'];
  const comparisons = [{ a: 'a', b: 'b', winner: 'tie' }];
  const ranked = rankBTL(ids, comparisons);
  assert.equal(ranked.length, 3);
  const a = ranked.find((r) => r.id === 'a');
  const b = ranked.find((r) => r.id === 'b');
  const c = ranked.find((r) => r.id === 'c');
  assert.deepEqual([a.wins, a.games], [0.5, 1]);
  assert.deepEqual([b.wins, b.games], [0.5, 1]);
  assert.ok(Math.abs(a.strength - b.strength) < 1e-12);
  assert.equal(c.games, 0);
  assert.equal(c.wins, 0);
  assert.ok(Number.isFinite(c.strength));
  assert.equal(ranked[ranked.length - 1].id, 'c');
});

test('BTL handles a symmetric cycle deterministically', () => {
  const ids = ['p', 'q', 'r'];
  const comparisons = [
    { a: 'p', b: 'q', winner: 'p' },
    { a: 'q', b: 'r', winner: 'q' },
    { a: 'r', b: 'p', winner: 'r' },
  ];
  const cycle = rankBTL(ids, comparisons);
  const strengths = cycle.map((r) => r.strength);
  assert.ok(Math.max(...strengths) - Math.min(...strengths) < 1e-9);
  assert.deepEqual(cycle.map((r) => r.id), ['p', 'q', 'r']);
  assert.deepEqual(rankBTL(ids, comparisons), cycle);
});

test('BTL rejects malformed comparisons', () => {
  assert.throws(() => rankBTL(['a', 'b'], [{ a: 'a', b: 'z', winner: 'a' }]), /unknown id/);
  assert.throws(() => rankBTL(['a', 'b'], [{ a: 'a', b: 'a', winner: 'a' }]), /distinct/);
  assert.throws(() => rankBTL(['a', 'b'], [{ a: 'a', b: 'b', winner: 'q' }]), /winner/);
  assert.throws(() => rankBTL(['a', 'b'], 'nope'), /must be an array/);
});

test('apply registers prefixed service and prompt context', () => {
  const provided = new Map();
  const contexts = [];
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    systemPrompt: {
      context: (spec) => contexts.push(spec),
    },
  };
  const service = apply(ctx, { maxRounds: 3 });
  assert.ok(provided.has(SERVICE_NAME));
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, CONTEXT_NAME);
  assert.equal(contexts[0].order, 900);
  assert.deepEqual(service.stages, STAGES);
  const text = contexts[0].text();
  assert.match(text, /stage: disease/);
  assert.match(text, /Round: 1 of 3/);
  service.advance();
  assert.match(contexts[0].text(), /stage: questions/);
  assert.match(contexts[0].text(), /Round: 1 of 3/);
});

/** 真实宿主行为检查：只使用宿主已加载的服务与真实提示组装。 */
export async function runtimeCheck(ctx, assert) {
  const service = getService(ctx);
  assert.ok(service, 'orchestration service must be provided on real ctx');
  assert.deepEqual(service.stages, STAGES, 'service stages must match the fixed table');

  const snap0 = service.reset();
  assert.equal(snap0.stage, 'disease');
  assert.equal(snap0.round, 1);
  assert.equal(snap0.finished, false);

  let snap = snap0;
  for (let i = 0; i < STAGES.length - 1; i += 1) {
    snap = service.advance({ note: 'runtime' });
    assert.equal(snap.stage, STAGES[i + 1], 'advance must follow the fixed stage order');
    assert.equal(snap.round, 1, 'first round must stay round 1');
  }
  assert.equal(snap.stage, 'insights');

  const texts = promptTexts(await ctx.systemPrompt.assemble({}));
  const block = texts.find((t) => /stage[^\n]*insights/i.test(t));
  assert.ok(block, 'assembled prompt must describe the current stage');
  assert.match(block, /round[^\n]*\b1\b\s+of\s+\d+/i);

  const wrap = service.advance({ note: 'wrap' });
  assert.equal(wrap.stage, 'questions');
  assert.equal(wrap.round, 2, 'insights -> questions must start round 2');

  const pairs = service.buildPairings(['x', 'y', 'z']);
  assert.equal(pairs.length, 3);

  const ranked = service.rankBTL(
    ['x', 'y', 'z'],
    [
      { a: 'x', b: 'y', winner: 'x' },
      { a: 'x', b: 'z', winner: 'x' },
      { a: 'y', b: 'z', winner: 'y' },
    ],
  );
  assert.equal(ranked[0].id, 'x');

  let rejected = false;
  try {
    service.rankBTL(['x', 'y'], [{ a: 'x', b: 'q', winner: 'x' }]);
  } catch (err) {
    rejected = true;
    assert.match(String(err.message), /unknown id/);
  }
  assert.equal(rejected, true, 'invalid comparison must be rejected');

  const finished = service.finish('runtime check');
  assert.equal(finished.finished, true);
  let doubleFinishRejected = false;
  try {
    service.finish('again');
  } catch (err) {
    doubleFinishRejected = true;
    assert.match(String(err.message), /already finished/);
  }
  assert.equal(doubleFinishRejected, true);

  service.reset();
  assert.equal(service.snapshot().stage, 'disease');
}