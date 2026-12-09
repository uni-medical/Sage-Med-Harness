// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sequenceConfidence,
  fuseConfidence,
  resolveRegion,
  zoomViewParams,
  normaliseAnswer,
  tokenF1,
  agree,
  decide,
  riskCoverage,
  aurc,
  tuneThresholds,
  parseAnswerProtocol,
  parseRegionProtocol,
  renderStageContext,
  apply,
} from './index.mjs';

test('sequenceConfidence: geometric mean of token probabilities', () => {
  assert.ok(Math.abs(sequenceConfidence([0.25, 0.25]) - 0.25) < 1e-12);
  assert.ok(Math.abs(sequenceConfidence([0.5, 0.5, 0.5]) - 0.5) < 1e-12);
  assert.ok(Math.abs(sequenceConfidence([1]) - 1) < 1e-12);
});

test('sequenceConfidence: rejects empty and out-of-range input', () => {
  assert.throws(() => sequenceConfidence([]), TypeError);
  assert.throws(() => sequenceConfidence([0]), RangeError);
  assert.throws(() => sequenceConfidence([1.5]), RangeError);
  assert.throws(() => sequenceConfidence(['0.5']), TypeError);
});

test('fuseConfidence: linear blend and clamping', () => {
  assert.ok(Math.abs(fuseConfidence(1, 0, 0.5) - 0.5) < 1e-12);
  assert.ok(Math.abs(fuseConfidence(0.8, 0.4, 0.25) - 0.5) < 1e-12);
  assert.throws(() => fuseConfidence(0.5, 0.5, 1.5), RangeError);
});

test('resolveRegion: valid box is projected and kept', () => {
  const r = resolveRegion({ x1: 10, y1: 20, x2: 110, y2: 120 }, 200, 200, 100, 0.5);
  assert.equal(r.source, 'proposed');
  assert.deepEqual([r.x1, r.y1, r.x2, r.y2], [10, 20, 110, 120]);
});

test('resolveRegion: degenerate or tiny box falls back to centre window', () => {
  const r1 = resolveRegion({ x1: 50, y1: 50, x2: 50, y2: 50 }, 200, 200, 0, 0.5);
  assert.equal(r1.source, 'centre');
  assert.deepEqual([r1.x1, r1.y1, r1.x2, r1.y2], [50, 50, 150, 150]);
  const r2 = resolveRegion({ x1: 0, y1: 0, x2: 5, y2: 5 }, 200, 200, 100, 0.5);
  assert.equal(r2.source, 'centre');
  const r3 = resolveRegion(null, 200, 200, 0, 0.5);
  assert.equal(r3.source, 'centre');
});

test('resolveRegion: out-of-bounds box is clipped', () => {
  const r = resolveRegion({ x1: -50, y1: -50, x2: 250, y2: 250 }, 200, 200, 0, 0.5);
  assert.equal(r.source, 'proposed');
  assert.deepEqual([r.x1, r.y1, r.x2, r.y2], [0, 0, 200, 200]);
});

test('zoomViewParams: padding, clipping and upscale target', () => {
  const region = { x1: 50, y1: 50, x2: 150, y2: 150 };
  const z = zoomViewParams(region, 200, 200, 0.1, 0);
  assert.deepEqual(z.crop, { x1: 40, y1: 40, x2: 160, y2: 160 });
  assert.equal(z.outputSize, 200);
  assert.ok(Math.abs(z.scaleX - 200 / 120) < 1e-12);
  const z2 = zoomViewParams(region, 200, 200, 0.5, 400);
  assert.deepEqual(z2.crop, { x1: 0, y1: 0, x2: 200, y2: 200 });
  assert.equal(z2.outputSize, 400);
  assert.throws(() => zoomViewParams({ x1: 5, y1: 5, x2: 5, y2: 5 }, 200, 200, 0, 0), RangeError);
});

test('normaliseAnswer: casefold, punctuation, articles, polarity', () => {
  assert.deepEqual(normaliseAnswer('The Lung, is PRESENT!'), ['lung', 'is', 'yes']);
  assert.deepEqual(normaliseAnswer('No.'), ['no']);
  assert.deepEqual(normaliseAnswer('  '), []);
  assert.throws(() => normaliseAnswer(42), TypeError);
});

test('tokenF1: overlap computation', () => {
  assert.ok(Math.abs(tokenF1('left lung', 'left lung') - 1) < 1e-12);
  assert.ok(Math.abs(tokenF1('left lung', 'right lung') - 0.5) < 1e-12);
  assert.equal(tokenF1('left lung', 'heart'), 0);
  assert.equal(tokenF1('', 'heart'), 0);
});

test('agree: closed exact match, open F1 threshold', () => {
  assert.equal(agree('Yes', 'yes', { closed: true }), true);
  assert.equal(agree('Yes', 'No', { closed: true }), false);
  assert.equal(agree('left lung', 'left lung region', { closed: false, f1Threshold: 0.5 }), true);
  assert.equal(agree('left lung', 'heart', { closed: false, f1Threshold: 0.5 }), false);
});

test('decide: fast commit when full confidence clears tauHigh', () => {
  const d = decide({ fullAnswer: 'yes', fullConfidence: 0.9, tauHigh: 0.8, tauCommit: 0.7 });
  assert.equal(d.action, 'commit');
  assert.equal(d.stage, 'fast');
  assert.equal(d.answer, 'yes');
});

test('decide: verified commit on agreement with max confidence', () => {
  const d = decide({
    fullAnswer: 'yes', fullConfidence: 0.6,
    zoomAnswer: 'yes', zoomConfidence: 0.75,
    tauHigh: 0.8, tauCommit: 0.7,
  });
  assert.equal(d.action, 'commit');
  assert.equal(d.stage, 'verified');
  assert.equal(d.confidence, 0.75);
});

test('decide: weak agreement abstains', () => {
  const d = decide({
    fullAnswer: 'yes', fullConfidence: 0.55,
    zoomAnswer: 'yes', zoomConfidence: 0.6,
    tauHigh: 0.8, tauCommit: 0.7,
  });
  assert.equal(d.action, 'abstain');
  assert.equal(d.stage, 'weak-agreement');
});

test('decide: disagreement reconciles or abstains', () => {
  const committed = decide({
    fullAnswer: 'yes', fullConfidence: 0.6,
    zoomAnswer: 'no', zoomConfidence: 0.65,
    reconciledAnswer: 'no', reconciledConfidence: 0.8,
    tauHigh: 0.8, tauCommit: 0.7,
  });
  assert.equal(committed.action, 'commit');
  assert.equal(committed.stage, 'reconciled');
  const abstained = decide({
    fullAnswer: 'yes', fullConfidence: 0.6,
    zoomAnswer: 'no', zoomConfidence: 0.65,
    reconciledAnswer: 'no', reconciledConfidence: 0.5,
    tauHigh: 0.8, tauCommit: 0.7,
  });
  assert.equal(abstained.action, 'abstain');
  assert.equal(abstained.stage, 'unresolved');
});

test('decide: missing zoom view abstains', () => {
  const d = decide({ fullAnswer: 'yes', fullConfidence: 0.5, tauHigh: 0.8, tauCommit: 0.7 });
  assert.equal(d.action, 'abstain');
  assert.equal(d.stage, 'no-zoom');
});

test('decide: rejects non-finite thresholds', () => {
  assert.throws(() => decide({ fullAnswer: 'yes', fullConfidence: 0.5, tauHigh: NaN, tauCommit: 0.7 }), TypeError);
});

test('riskCoverage and aurc: monotone coverage, known area', () => {
  const preds = [
    { confidence: 0.9, correct: true },
    { confidence: 0.8, correct: false },
    { confidence: 0.7, correct: true },
    { confidence: 0.6, correct: true },
  ];
  const pts = riskCoverage(preds);
  assert.equal(pts.length, 4);
  assert.ok(Math.abs(pts[0].coverage - 0.25) < 1e-12);
  assert.ok(Math.abs(pts[1].risk - 0.5) < 1e-12);
  assert.ok(Math.abs(pts[3].risk - 0.25) < 1e-12);
  const a = aurc(preds);
  const expected = 0 * 0.25 + 0.5 * 0.25 + (1 / 3) * 0.25 + 0.25 * 0.25;
  assert.ok(Math.abs(a - expected) < 1e-12);
  assert.throws(() => riskCoverage([]), TypeError);
});

test('tuneThresholds: selects a configuration and reports coverage', () => {
  const dev = [
    { answer0: 'yes', verbalized0: 0.9, sequence0: 0.9, gold: 'yes' },
    { answer0: 'no', verbalized0: 0.6, sequence0: 0.6, answer1: 'no', verbalized1: 0.8, sequence1: 0.8, gold: 'no' },
    { answer0: 'yes', verbalized0: 0.55, sequence0: 0.55, answer1: 'no', verbalized1: 0.6, sequence1: 0.6, gold: 'no' },
  ];
  const best = tuneThresholds(dev, { tauHigh: [0.8], tauCommit: [0.7], lambda: [0.5] });
  assert.equal(best.tauHigh, 0.8);
  assert.equal(best.tauCommit, 0.7);
  assert.equal(best.lambda, 0.5);
  assert.ok(best.coverage > 0 && best.coverage <= 1);
  assert.ok(best.aurc >= 0);
});

test('apply: registers prefixed service on ctx', () => {
  const provided = new Map();
  const ctx = { provide: (k, v) => provided.set(k, v) };
  const svc = apply(ctx, { tauHigh: 0.85 });
  assert.equal(provided.get('evadeSelectiveOrchestrator'), svc);
  assert.equal(svc.defaults.tauHigh, 0.85);
  assert.equal(typeof svc.decide, 'function');
});

test('parseAnswerProtocol/parseRegionProtocol: robust protocol parsing', () => {
  assert.deepEqual(parseAnswerProtocol('{"answer":"yes","confidence":0.4}'), { answer: 'yes', confidence: 0.4 });
  assert.deepEqual(parseAnswerProtocol('  {"answer":"no","confidence":1}  '), { answer: 'no', confidence: 1 });
  assert.equal(parseAnswerProtocol('I think yes.'), null);
  assert.equal(parseAnswerProtocol('{"answer":"yes","confidence":1.4}'), null);
  assert.equal(parseAnswerProtocol('{"answer":"","confidence":0.4}'), null);
  assert.deepEqual(parseRegionProtocol('{"region":[40,40,120,120]}'), { x1: 40, y1: 40, x2: 120, y2: 120 });
  assert.equal(parseRegionProtocol('{"region":[1,2,3]}'), null);
  assert.equal(parseRegionProtocol('no region'), null);
});

test('renderStageContext: each stage carries its own directive', () => {
  const full = renderStageContext(0, { question: 'Is there a pleural effusion?' });
  assert.match(full, /pleural effusion/i);
  assert.match(full, /"confidence"/);
  const zoom = renderStageContext(2, {
    question: 'Is there a pleural effusion?',
    fullAnswer: 'yes',
    fullConfidence: 0.4,
    region: { x1: 40, y1: 40, x2: 120, y2: 120, source: 'proposed' },
    zoom: { crop: { x1: 32, y1: 32, x2: 128, y2: 128 }, scaleX: 1000 / 96, scaleY: 1000 / 96, outputSize: 1000 },
  });
  assert.match(zoom, /zoom|crop/i);
  assert.match(zoom, /40|120/);
  const reconcile = renderStageContext(3, {
    question: 'Is there a pleural effusion?',
    fullAnswer: 'yes',
    fullConfidence: 0.4,
    zoomAnswer: 'no',
    zoomConfidence: 0.5,
  });
  assert.match(reconcile, /yes/i);
  assert.match(reconcile, /no/i);
});

/* --------------------------------------------------------------------- *
 * Real-turn control-flow test against the plugin itself (no host boot):
 * fake ctx captures the registered listeners and a fake agent records the
 * followups / final assistant message. This proves the declared plan really
 * controls followups rather than a fixed script: inputs are the model's
 * protocol replies and the gates come from decide().
 * --------------------------------------------------------------------- */

function message({ role, text, source }) {
  return { id: `m-${Math.random().toString(16).slice(2)}`, role, content: [{ type: 'text', text }], source };
}

function makeHarness(config = {}) {
  const provided = new Map();
  const listeners = [];
  const contexts = [];
  const ctx = {
    provide: (k, v) => provided.set(k, v),
    on: (event, listener, options) => {
      listeners.push({ event, listener, options });
      return () => {};
    },
    inject: (deps, callback) => {
      callback({ systemPrompt: { context: (registration) => contexts.push(registration) } });
    },
  };
  const svc = apply(ctx, config);
  const handler = (event) => {
    const found = listeners.find((entry) => entry.event === event);
    return found && found.listener;
  };
  const appended = [];
  const session = {
    id: 'session-1',
    append: (type, data, options) => {
      appended.push({ type, data, options });
    },
  };
  const followups = [];
  const agent = {
    id: 'session-1',
    session,
    followup: (msg) => {
      followups.push(msg);
    },
  };
  const emit = (event, data) => handler('session/event')(session, { type: event, data });
  const turn = async (number, step, text) => {
    emit('assistant/message', { turn: number, step, message: message({ role: 'assistant', text, source: { kind: 'model', provider: 'p', model: 'm' } }), stream: [] });
    emit('step/end', { turn: number, step });
    await handler('agent/turn-stopping')({ agent, turn: number, signal: new AbortController().signal });
  };
  const question = async (text) => {
    emit('user/message', message({ role: 'user', text, source: { kind: 'user' } }));
  };
  const preStep = (payload, next) => handler('agent/pre-step')(payload, next);
  return { svc, ctx, provided, contexts, listeners, session, agent, appended, followups, emit, turn, question, preStep };
}

const finalAssistant = (appended) => {
  const last = appended.filter((entry) => entry.type === 'assistant/message').pop();
  return last ? last.data.message.content[0].text : '';
};

test('drive: uncertain full-image answer issues a real ROI request', async () => {
  const h = makeHarness();
  await h.question('Is there a pleural effusion?');
  await h.turn(1, 1, '{"answer":"yes","confidence":0.4}');
  assert.equal(h.followups.length, 1);
  assert.match(h.followups[0].content[0].text, /region|roi|box|localis/i);
  assert.equal(h.appended.filter((e) => e.type === 'assistant/message').length, 0);
});

test('drive: ROI then agreeing zoom commits and writes the answer back', async () => {
  const h = makeHarness();
  await h.question('Is there a pleural effusion?');
  await h.turn(1, 1, '{"answer":"yes","confidence":0.4}');
  await h.turn(2, 1, '{"region":[40,40,120,120]}');
  assert.equal(h.followups.length, 2);
  assert.match(h.followups[1].content[0].text, /zoom|crop|upscal/i);
  assert.match(h.followups[1].content[0].text, /40|120/);
  await h.turn(3, 1, '{"answer":"yes","confidence":0.9}');
  const final = finalAssistant(h.appended);
  assert.match(final, /\byes\b/i);
  assert.ok(!/"confidence"\s*:/.test(final));
  assert.equal(h.followups.length, 2);
  // The verdict is a real assistant message inside an opened and closed step.
  const verdict = h.appended.filter((entry) => entry.type === 'step/start' || entry.type === 'assistant/message' || entry.type === 'step/end').map((entry) => entry.type);
  assert.deepEqual(verdict, ['step/start', 'assistant/message', 'step/end']);
  assert.equal(h.appended.filter((entry) => entry.type === 'step/start')[0].data.step, 2);
});

test('drive: disagreeing views reconcile, and a low reconciled answer abstains', async () => {
  const h = makeHarness();
  await h.question('Is there a pleural effusion?');
  await h.turn(1, 1, '{"answer":"yes","confidence":0.4}');
  await h.turn(2, 1, '{"region":[40,40,120,120]}');
  await h.turn(3, 1, '{"answer":"no","confidence":0.5}');
  assert.equal(h.followups.length, 3);
  const reconcile = h.followups[2].content[0].text;
  assert.match(reconcile, /yes/i);
  assert.match(reconcile, /no/i);
  await h.turn(4, 1, '{"answer":"no","confidence":0.5}');
  const final = finalAssistant(h.appended);
  assert.match(final, /⊥|\bABSTAIN\b/i);
  assert.ok(!/"confidence"\s*:/.test(final));
});

test('drive: weak agreement abstains without an extra request', async () => {
  const h = makeHarness();
  await h.question('Is there a pleural effusion?');
  await h.turn(1, 1, '{"answer":"yes","confidence":0.4}');
  await h.turn(2, 1, '{"region":[40,40,120,120]}');
  await h.turn(3, 1, '{"answer":"yes","confidence":0.4}');
  const final = finalAssistant(h.appended);
  assert.match(final, /⊥|\bABSTAIN\b/i);
  assert.equal(h.followups.length, 2);
});

test('drive: a confident full-image answer commits without any followup', async () => {
  const h = makeHarness();
  await h.question('Is there a pleural effusion?');
  await h.turn(1, 1, '{"answer":"no","confidence":0.8}');
  assert.equal(h.followups.length, 0);
  const final = finalAssistant(h.appended);
  assert.match(final, /\bno\b/i);
  assert.ok(!/"confidence"\s*:/.test(final));
});

test('drive: non-protocol assistant output leaves the turn untouched', async () => {
  const h = makeHarness();
  await h.question('Explain the finding.');
  await h.turn(1, 1, 'The finding is a small effusion.');
  assert.equal(h.followups.length, 0);
  assert.equal(h.appended.length, 0);
});

test('drive: the registered context names the stage and the question', async () => {
  const h = makeHarness();
  assert.equal(h.contexts.length, 1);
  const registration = h.contexts[0];
  assert.equal(registration.name, 'evade:selective-prediction-protocol');
  assert.equal(registration.required, true);
  await h.question('Is there a pleural effusion?');
  const text = registration.text({ agent: { id: 'session-1' } });
  assert.match(text, /pleural effusion/i);
  await h.turn(1, 1, '{"answer":"yes","confidence":0.4}');
  const stageText = registration.text({ agent: { id: 'session-1' } });
  assert.match(stageText, /region|roi|localis/i);
});

test('drive: the claimed question reaches the runtime context before the first request', async () => {
  const h = makeHarness();
  const registration = h.contexts[0];
  const prompt = (text) => ({ id: `u-${Math.random().toString(16).slice(2)}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
  // The host dispatches agent/pre-step with the claimed messages before the
  // prompt context is re-resolved for the request.
  const next = () => ({ kind: 'enter', messages: [] });
  await h.preStep({ agent: h.agent, messages: [prompt('Is there a pleural effusion?')] }, next);
  const text = registration.text({ agent: { id: 'session-1' } });
  assert.match(text, /pleural effusion/i);
  assert.match(text, /"confidence"/);
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.evadeSelectiveOrchestrator;
  assert.ok(svc, 'orchestrator service must be provided on the real profile');

  // 1. sequence confidence + 2. fusion
  assert.ok(Math.abs(svc.fuseConfidence(svc.sequenceConfidence([0.5, 0.5]), 0.5, 0.5) - 0.5) < 1e-12);

  // 3. region projection with the frozen defaults
  const centre = svc.resolveRegion(null, 400, 300, svc.defaults.minArea, svc.defaults.centreFraction);
  assert.equal(centre.source, 'centre');
  assert.ok(centre.x2 - centre.x1 > 0 && centre.y2 - centre.y1 > 0);

  // 4. zoom geometry derived from the proposed region
  const zoom = svc.zoomViewParams(
    svc.resolveRegion({ x1: 40, y1: 40, x2: 120, y2: 120 }, 1000, 1000, svc.defaults.minArea, svc.defaults.centreFraction),
    1000,
    1000,
    svc.defaults.padFraction,
    undefined,
  );
  assert.equal(zoom.outputSize, 1000);
  assert.ok(Math.abs(zoom.crop.x1 - 32) < 1e-12 && Math.abs(zoom.crop.x2 - 128) < 1e-12);

  // 5. normalisation and agreement
  assert.deepEqual(svc.normaliseAnswer('The Lung, is PRESENT!'), ['lung', 'is', 'yes']);
  assert.equal(svc.agree('Yes', 'yes', { closed: true, f1Threshold: svc.defaults.f1Threshold }), true);

  // 6. decision branches at the frozen thresholds
  const fast = svc.decide({ fullAnswer: 'yes', fullConfidence: 0.95, tauHigh: svc.defaults.tauHigh, tauCommit: svc.defaults.tauCommit });
  assert.equal(fast.action, 'commit');
  assert.equal(fast.stage, 'fast');
  const boundary = svc.decide({ fullAnswer: 'no', fullConfidence: svc.defaults.tauHigh, tauHigh: svc.defaults.tauHigh, tauCommit: svc.defaults.tauCommit });
  assert.equal(boundary.stage, 'fast');
  const noZoom = svc.decide({ fullAnswer: 'yes', fullConfidence: 0.5, tauHigh: svc.defaults.tauHigh, tauCommit: svc.defaults.tauCommit });
  assert.equal(noZoom.stage, 'no-zoom');
  const weak = svc.decide({
    fullAnswer: 'yes', fullConfidence: 0.4,
    zoomAnswer: 'yes', zoomConfidence: 0.4,
    tauHigh: svc.defaults.tauHigh, tauCommit: svc.defaults.tauCommit,
  });
  assert.equal(weak.stage, 'weak-agreement');
  const verified = svc.decide({
    fullAnswer: 'yes', fullConfidence: 0.4,
    zoomAnswer: 'yes', zoomConfidence: 0.9,
    tauHigh: svc.defaults.tauHigh, tauCommit: svc.defaults.tauCommit,
  });
  assert.equal(verified.stage, 'verified');

  // 7. risk-coverage / AURC / threshold tuning
  const simple = [{ confidence: 0.9, correct: true }, { confidence: 0.4, correct: false }];
  assert.ok(svc.aurc(simple) > 0 || svc.aurc(simple) === 0);
  const tuned = svc.tuneThresholds([
    { answer0: 'yes', verbalized0: 0.9, sequence0: 0.9, gold: 'yes' },
    { answer0: 'no', verbalized0: 0.6, sequence0: 0.6, answer1: 'no', verbalized1: 0.8, sequence1: 0.8, gold: 'no' },
  ], { tauHigh: [0.8], tauCommit: [0.7], lambda: [0.5] });
  assert.equal(tuned.tauHigh, 0.8);

  // Protocol parsing must stay strict: only real answer objects start a drive.
  let rejectedProtocol = false;
  try {
    svc.sequenceConfidence([]);
  } catch (err) {
    rejectedProtocol = err instanceof TypeError;
  }
  assert.equal(rejectedProtocol, true, 'empty token probability list must be rejected');
}