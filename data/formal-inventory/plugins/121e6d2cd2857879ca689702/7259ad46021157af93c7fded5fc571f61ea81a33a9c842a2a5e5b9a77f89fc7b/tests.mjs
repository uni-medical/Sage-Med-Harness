// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  intrinsicScore,
  extrinsicScore,
  extractFinalOption,
  consistency,
  rankCandidates,
  buildHistoryText,
  createService,
} from './index.mjs';

const SERVICE = 'maragEvalFeedback';

// ---------- deterministic unit tests (pure functions / service, no fake ctx) ----------

test('intrinsicScore returns negative mean logprob', () => {
  assert.equal(intrinsicScore([-1, -2, -3]), 2);
  assert.equal(intrinsicScore([-0.5]), 0.5);
  assert.ok(Math.abs(intrinsicScore([-1.5, -1.8]) - 1.65) < 1e-9);
});

test('intrinsicScore rejects missing or invalid logprobs', () => {
  assert.equal(intrinsicScore([]), null);
  assert.equal(intrinsicScore(null), null);
  assert.equal(intrinsicScore(undefined), null);
  assert.equal(intrinsicScore([0.1]), null);
  assert.equal(intrinsicScore([-1, NaN]), null);
  assert.equal(intrinsicScore(['-1']), null);
});

test('extrinsicScore maps a probability to a 0-10 integer', () => {
  assert.equal(extrinsicScore(0), 0);
  assert.equal(extrinsicScore(1), 10);
  assert.equal(extrinsicScore(0.55), 6);
  assert.equal(extrinsicScore(-1), 0);
  assert.equal(extrinsicScore(2), 10);
  assert.equal(extrinsicScore(NaN), null);
});

test('extractFinalOption parses tag and plain forms', () => {
  assert.equal(extractFinalOption('blah <answer>C</answer>'), 'C');
  assert.equal(extractFinalOption('The answer is B.'), 'B');
  assert.equal(extractFinalOption('no option here'), null);
  assert.equal(extractFinalOption(null), null);
});

test('consistency computes weighted max probability', () => {
  const r = consistency([{ option: 'A' }, { option: 'A' }, { option: 'B' }]);
  assert.equal(r.option, 'A');
  assert.ok(Math.abs(r.maxProb - 2 / 3) < 1e-9);
  assert.equal(consistency([]).maxProb, 0);
  assert.equal(consistency([{ option: null }]).maxProb, 0);
});

test('rankCandidates sorts by score desc then shorter text', () => {
  const ranked = rankCandidates([
    { text: 'long text here', score: 5 },
    { text: 'short', score: 5 },
    { text: 'x', score: 9 },
  ]);
  assert.equal(ranked[0].score, 9);
  assert.equal(ranked[1].text, 'short');
  assert.equal(ranked[2].text, 'long text here');
});

test('buildHistoryText keeps ranked order and scores within the budget', () => {
  const ranked = [
    { text: 'a'.repeat(50), score: 9 },
    { text: 'b'.repeat(50), score: 8 },
  ];
  const out = buildHistoryText(ranked, 300);
  assert.ok(out.length <= 300);
  assert.ok(out.includes('Score: 9'));
  const first = out.indexOf('a'.repeat(50));
  const second = out.indexOf('b'.repeat(50));
  assert.ok(first >= 0 && second > first, 'ranked order must be preserved');
  // Over-budget entries are dropped instead of overflowing the injected text.
  const tight = buildHistoryText(ranked, 120);
  assert.ok(tight.includes('a'.repeat(50)));
  assert.ok(!tight.includes('b'.repeat(50)));
  assert.equal(buildHistoryText([]), '');
});

test('scoreCandidates keeps Qint null without logprobs and Qext null without verifier', () => {
  const svc = createService();
  const scored = svc.scoreCandidates('q', [
    { text: 'x <answer>A</answer>', logprobs: [-0.2, -0.3] },
    { text: 'y <answer>B</answer>' },
  ]);
  assert.equal(scored.length, 2);
  assert.ok(Math.abs(scored[0].qint - 0.25) < 1e-9);
  assert.equal(scored[0].qext, null);
  assert.equal(scored[1].qint, null);
  assert.equal(scored[1].qext, null);
  assert.equal(scored[1].option, 'B');
});

test('injected verifier supplies Qext and outranks Qint', () => {
  const svc = createService({ verifier: (q, a) => (a.includes('A') ? 5 : -5) });
  const report = svc.evaluateRound('s', 'q', [
    { text: 'x <answer>A</answer>', logprobs: [-1] },
    { text: 'y <answer>B</answer>', logprobs: [-1] },
  ]);
  assert.equal(report.scored[0].qext, 10);
  assert.equal(report.scored[1].qext, 0);
  assert.equal(report.ranked[0].option, 'A');
  assert.equal(svc.setVerifier(null), false);
  assert.equal(svc.scoreCandidates('q', [{ text: 'z <answer>A</answer>' }])[0].qext, null);
});

test('rankHistory puts the more confident (smaller Qint) candidate first', () => {
  const svc = createService();
  const scored = svc.scoreCandidates('Which arch gives rise to the RLN?', [
    { text: 'It derives from the 3rd and 4th arches. <answer>A</answer>', logprobs: [-1.5, -1.8] },
    { text: 'It derives from the 6th pharyngeal arch. <answer>B</answer>', logprobs: [-0.2, -0.3] },
  ]);
  assert.ok(Math.abs(scored[0].qint - 1.65) < 1e-9);
  assert.ok(Math.abs(scored[1].qint - 0.25) < 1e-9);
  assert.ok(scored[1].rankScore > scored[0].rankScore, 'smaller Qint must yield a better rank score');
  const { ranked, historyText } = svc.rankHistory(scored);
  assert.match(ranked[0].text, /6th pharyngeal arch/);
  assert.ok(historyText.indexOf('6th pharyngeal arch') < historyText.indexOf('3rd and 4th'));
  assert.match(historyText, /0\.25/);
  assert.match(historyText, /1\.65/);
});

test('consistencyGate triggers retrieval below epsilon including empty sets', () => {
  const svc = createService({ epsilon: 0.9 });
  const split = svc.consistencyGate(
    svc.scoreCandidates('q', [
      { text: 'one <answer>A</answer>' },
      { text: 'two <answer>B</answer>' },
    ]),
  );
  assert.equal(split.maxProb, 0.5);
  assert.equal(split.triggerRetrieval, true);
  const empty = svc.consistencyGate([]);
  assert.equal(empty.maxProb, 0);
  assert.equal(empty.triggerRetrieval, true);
  const unanimous = svc.consistencyGate(
    svc.scoreCandidates('q', [
      { text: 'one <answer>A</answer>' },
      { text: 'two <answer>A</answer>' },
    ]),
  );
  assert.equal(unanimous.maxProb, 1);
  assert.equal(unanimous.triggerRetrieval, false);
});

test('rounds are per session and reset has both semantics', () => {
  const svc = createService();
  svc.evaluateRound('a', 'q', [{ text: 'first <answer>A</answer>' }]);
  svc.evaluateRound('b', 'q', [{ text: 'second <answer>B</answer>' }]);
  assert.equal(svc.getRoundReport('a').round, 1);
  assert.equal(svc.getRoundReport('b').scored[0].option, 'B');
  svc.reset('a');
  assert.equal(svc.getRoundReport('a'), null);
  assert.ok(svc.getRoundReport('b'));
  svc.reset();
  assert.equal(svc.getRoundReport('b'), null);
});

// ---------- real-host self check ----------

function userMessage(text) {
  return {
    id: `self-user-${globalThis.crypto.randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function assistantMessage(turn, step, text) {
  return {
    turn,
    step,
    message: {
      id: `self-assistant-${globalThis.crypto.randomUUID()}`,
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'self-check', model: 'deterministic' },
    },
    stream: [{ type: 'text-chunks', time0: 0, index: 0, dt: [1], texts: [text] }],
  };
}

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `entry must provide '${SERVICE}'`);
  assert.equal(typeof service.scoreCandidates, 'function');
  assert.equal(typeof service.rankHistory, 'function');
  assert.equal(typeof service.consistencyGate, 'function');
  assert.equal(typeof service.getRoundReport, 'function');
  assert.equal(typeof service.reset, 'function');

  // Stronger/weaker logprob pairs must produce the documented ordering.
  const scored = service.scoreCandidates('Which arch gives rise to the RLN?', [
    { text: 'third and fourth arches <answer>A</answer>', logprobs: [-1.5, -1.8] },
    { text: 'sixth pharyngeal arch <answer>B</answer>', logprobs: [-0.2, -0.3] },
  ]);
  assert.ok(Math.abs(scored[0].qint - 1.65) < 1e-9);
  assert.ok(Math.abs(scored[1].qint - 0.25) < 1e-9);
  assert.equal(scored[0].qext, null);
  const { ranked, historyText } = service.rankHistory(scored);
  assert.equal(ranked[0].option, 'B');
  assert.ok(historyText.indexOf('sixth pharyngeal arch') < historyText.indexOf('third and fourth'));
  assert.match(historyText, /0\.25/);

  const emptyGate = service.consistencyGate([]);
  assert.equal(emptyGate.maxProb, 0);
  assert.equal(emptyGate.triggerRetrieval, true);

  // Real session events: candidates must be derived from the step's assistant
  // message, not from any synthetic payload on step/end (data is {turn, step}).
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('turn/start', { turn: 1 });
  session.append('user/message', userMessage('Which arch gives rise to the RLN?'), { surfaceOp: 'append' });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('step/end', { turn: 1, step: 1 });
  assert.equal(service.getRoundReport(session.id), null, 'a text-free step must not vote');

  session.append('turn/start', { turn: 2 });
  session.append('step/start', { turn: 2, step: 1 });
  session.append(
    'assistant/message',
    assistantMessage(2, 1, 'The nerve arises from the 6th pharyngeal arch. <answer>B</answer>'),
    { surfaceOp: 'append' },
  );
  session.append('step/end', { turn: 2, step: 1 });

  const report = service.getRoundReport(session.id);
  assert.ok(report, 'real step/end with an assistant message must record a round');
  assert.equal(report.sessionId, session.id);
  assert.equal(report.round, 1);
  assert.equal(report.scored.length, 1);
  assert.equal(report.scored[0].option, 'B');
  assert.equal(report.scored[0].qint, null, 'real turns carry no token logprobs');
  assert.ok(report.gate.maxProb === 1);
  assert.equal(report.gate.triggerRetrieval, false);
  assert.ok(report.historyText.includes('6th pharyngeal arch'));

  service.reset(session.id);
  assert.equal(service.getRoundReport(session.id), null);
}