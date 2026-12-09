// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  relativeReward,
  absoluteReward,
  finalReward,
  uctScore,
  backpropagate,
  scoreRollout,
  apply,
} from './index.mjs';

test('relativeReward picks modal answer', () => {
  const r = relativeReward(['A', 'B', 'A', 'A']);
  assert.equal(r.modalAnswer, 'A');
  assert.equal(r.modalCount, 3);
  assert.equal(r.total, 4);
  assert.equal(r.reward, 0.75);
});

test('relativeReward tie broken by first appearance', () => {
  const r = relativeReward(['B', 'A', 'B', 'A']);
  assert.equal(r.modalAnswer, 'B');
  assert.equal(r.reward, 0.5);
});

test('relativeReward rejects empty', () => {
  assert.throws(() => relativeReward([]), TypeError);
  assert.throws(() => relativeReward('x'), TypeError);
  assert.throws(() => relativeReward(['']), TypeError);
});

test('absoluteReward counts yes', () => {
  const r = absoluteReward(['yes', 'no', 'YES', true, false]);
  assert.equal(r.yesCount, 3);
  assert.equal(r.total, 5);
  assert.equal(r.reward, 0.6);
});

test('absoluteReward rejects unknown verdict', () => {
  assert.throws(() => absoluteReward(['maybe']), TypeError);
  assert.throws(() => absoluteReward([]), TypeError);
  assert.throws(() => absoluteReward([1]), TypeError);
});

test('finalReward averages and clamps', () => {
  assert.equal(finalReward(0.5, 0.5), 0.5);
  assert.equal(finalReward(1, 0), 0.5);
  assert.equal(finalReward(2, 2), 1);
  assert.equal(finalReward(-1, 0), 0);
  assert.throws(() => finalReward('x', 0), TypeError);
});

test('uctScore unvisited is infinite', () => {
  assert.equal(uctScore({ visits: 0, value: 0 }, 10), Number.POSITIVE_INFINITY);
});

test('uctScore balances exploit and explore', () => {
  const s = uctScore({ visits: 4, value: 2 }, 16, 1);
  const expected = 0.5 + Math.sqrt(Math.log(16) / 4);
  assert.ok(Math.abs(s - expected) < 1e-9);
});

test('uctScore rejects bad input', () => {
  assert.throws(() => uctScore(null, 1), TypeError);
  assert.throws(() => uctScore({ visits: -1, value: 0 }, 1), TypeError);
  assert.throws(() => uctScore({ visits: 1, value: 0 }, -1), TypeError);
});

test('backpropagate updates path', () => {
  const root = { visits: 0, value: 0 };
  const child = { visits: 0, value: 0 };
  backpropagate([child, root], 0.5);
  assert.equal(child.visits, 1);
  assert.equal(child.value, 0.5);
  assert.equal(root.visits, 1);
  assert.equal(root.value, 0.5);
  backpropagate([child, root], 1);
  assert.equal(child.visits, 2);
  assert.equal(child.value, 1.5);
});

test('backpropagate rejects empty path', () => {
  assert.throws(() => backpropagate([], 0.5), TypeError);
  assert.throws(() => backpropagate([{}], NaN), TypeError);
});

test('scoreRollout combines rewards', () => {
  const s = scoreRollout({ answers: ['P1', 'P1', 'P2', 'P1'], verdicts: ['yes', 'no', 'yes', 'yes'] });
  assert.equal(s.relative, 0.75);
  assert.equal(s.absolute, 0.75);
  assert.equal(s.reward, 0.75);
  assert.equal(s.modalAnswer, 'P1');
  assert.equal(s.yesCount, 3);
});

test('apply registers service and records rollouts', () => {
  const provided = {};
  const contexts = [];
  const handlers = [];
  const fakeCtx = {
    provide(key, val) { provided[key] = val; },
    systemPrompt: {
      context(spec) { contexts.push(spec); },
    },
    on(evt, fn) { handlers.push({ evt, fn }); },
  };
  const svc = apply(fakeCtx, { samples: 4 });
  assert.ok(provided.drugmctsRewardService);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'drugmctsRewardStats');
  assert.equal(typeof contexts[0].text, 'function');
  assert.equal(handlers[0].evt, 'session/event');

  const root = { visits: 0, value: 0 };
  const leaf = { visits: 0, value: 0 };
  const scored = svc.record('s1', {
    answers: ['A', 'A', 'B', 'A'],
    verdicts: ['yes', 'yes', 'no', 'yes'],
    path: [leaf, root],
  });
  assert.equal(scored.reward, 0.75);
  assert.equal(leaf.visits, 1);
  assert.equal(root.value, 0.75);

  const stats = svc.stats('s1');
  assert.equal(stats.rollouts, 1);
  assert.equal(stats.meanReward, 0.75);
  assert.equal(stats.lastReward, 0.75);

  const text = contexts[0].text();
  assert.ok(text.includes('s1'));
  assert.ok(text.includes('rollouts=1'));

  svc.reset('s1');
  assert.equal(svc.stats('s1').rollouts, 0);
});

test('apply rejects bad sessionId', () => {
  const fakeCtx = { provide() {}, systemPrompt: { context() {} }, on() {} };
  const svc = apply(fakeCtx, {});
  assert.throws(() => svc.record('', { answers: ['a'], verdicts: ['yes'] }), TypeError);
  assert.throws(() => svc.stats(''), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.drugmctsRewardService;
  assert.ok(svc, 'reward service must be provided');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  const root = { visits: 0, value: 0 };
  const leaf = { visits: 0, value: 0 };
  const scored = svc.record(session.id, {
    answers: ['P1', 'P1', 'P2', 'P1'],
    verdicts: ['yes', 'no', 'yes', 'yes'],
    path: [leaf, root],
  });
  assert.equal(scored.relative, 0.75);
  assert.equal(scored.absolute, 0.75);
  assert.equal(scored.reward, 0.75);
  assert.equal(leaf.visits, 1);
  assert.equal(root.value, 0.75);

  const stats = svc.stats(session.id);
  assert.equal(stats.rollouts, 1);
  assert.equal(stats.meanReward, 0.75);

  let rejected = false;
  try {
    svc.record(session.id, { answers: [], verdicts: ['yes'] });
  } catch (e) {
    rejected = e instanceof TypeError;
  }
  assert.ok(rejected, 'empty answers must be rejected');

  const assembled = await ctx.systemPrompt.assemble({});
  const ctxEntry = (assembled.contexts || []).find((c) => c.name === 'drugmctsRewardStats');
  assert.ok(ctxEntry, 'reward context must be assembled');
  assert.equal(typeof ctxEntry.text, 'string');
  assert.ok(ctxEntry.text.includes(session.id));
}
