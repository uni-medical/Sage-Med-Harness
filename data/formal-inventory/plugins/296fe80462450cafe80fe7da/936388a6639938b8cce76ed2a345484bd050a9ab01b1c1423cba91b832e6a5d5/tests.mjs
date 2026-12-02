// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clamp01,
  logit,
  sigmoid,
  normalizeYesNo,
  aggregateRatings,
  accumulateEvidence,
  entropy,
  rectifyScore,
  isRatingsMatrix,
  fitBayesianLogistic,
  verifyToolParameters,
  createVerifyTool,
  apply,
  name,
  inject,
  TOOL_NAME,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'glean-verifier');
  // The service must coexist with a model-visible verification tool, so the
  // plugin declares the tools capability.
  assert.deepEqual(inject, ['tools']);
  assert.equal(TOOL_NAME, 'glean_verify');
});

test('clamp01 bounds', () => {
  assert.equal(clamp01(-1), 0);
  assert.equal(clamp01(2), 1);
  assert.equal(clamp01(0.3), 0.3);
  assert.equal(clamp01(NaN), 0);
});

test('logit/sigmoid roundtrip', () => {
  for (const p of [0.1, 0.3, 0.5, 0.7, 0.9]) {
    assert.ok(Math.abs(sigmoid(logit(p)) - p) < 1e-6);
  }
});

test('normalizeYesNo', () => {
  assert.equal(normalizeYesNo(3, 1), 0.75);
  assert.equal(normalizeYesNo(0, 0), 0.5);
  assert.equal(normalizeYesNo(1, 0), 1);
});

test('aggregateRatings min_avg', () => {
  const [min, avg] = aggregateRatings([0.2, 0.6, 1.0]);
  assert.equal(min, 0.2);
  assert.ok(Math.abs(avg - 0.6) < 1e-9);
});

test('aggregateRatings empty', () => {
  assert.deepEqual(aggregateRatings([]), [0.5, 0.5]);
});

test('accumulateEvidence beta discount', () => {
  const feats = [[0.5], [0.5], [0.5]];
  const acc = accumulateEvidence(feats, 0.5);
  assert.equal(acc.length, 3);
  // logit(0.5)=0 so all zero
  for (const a of acc) assert.ok(Math.abs(a[0]) < 1e-9);
  const feats2 = [[0.9], [0.9]];
  const acc2 = accumulateEvidence(feats2, 0.5);
  const l = logit(0.9);
  assert.ok(Math.abs(acc2[0][0] - l) < 1e-9);
  assert.ok(Math.abs(acc2[1][0] - (0.5 * l + l)) < 1e-9);
});

test('accumulateEvidence discounts earlier evidence more with smaller beta', () => {
  const lowBeta = accumulateEvidence([[0.1], [0.9]], 0.5);
  const highBeta = accumulateEvidence([[0.1], [0.9]], 0.9);
  assert.ok(lowBeta[1][0] > highBeta[1][0]);
  assert.ok(Math.abs(lowBeta[1][0] - (0.5 * logit(0.1) + logit(0.9))) < 1e-9);
});

test('entropy bounds', () => {
  assert.equal(entropy(0), 0);
  assert.equal(entropy(1), 0);
  assert.ok(Math.abs(entropy(0.5) - Math.log(2)) < 1e-9);
});

test('rectifyScore reduces with strong counter-evidence', () => {
  const s = rectifyScore(0.8, 0.9, 0.2);
  assert.ok(s < 0.8);
  const s2 = rectifyScore(0.8, 0.1, 0.2);
  assert.ok(s2 > 0.8);
});

test('rectifyScore alpha=0 is the identity and stronger alpha rectifies further', () => {
  assert.ok(Math.abs(rectifyScore(0.8, 0.9, 0) - 0.8) < 1e-12);
  assert.ok(rectifyScore(0.8, 0.9, 0.5) < rectifyScore(0.8, 0.9, 0.2));
  // equally strong competing evidence still lowers the score
  assert.ok(rectifyScore(0.8, 0.8, 0.2) < 0.8);
});

test('isRatingsMatrix rejects empty and non-numeric input', () => {
  assert.equal(isRatingsMatrix([[0.5]]), true);
  assert.equal(isRatingsMatrix([]), false);
  assert.equal(isRatingsMatrix([[]]), false);
  assert.equal(isRatingsMatrix([['0.5']]), false);
  assert.equal(isRatingsMatrix([[NaN]]), false);
  assert.equal(isRatingsMatrix('0.5'), false);
});

test('fitBayesianLogistic learns positive slope', () => {
  const samples = [];
  for (let i = 0; i < 40; i++) {
    const S = [i / 10 - 2];
    const Z = S[0] > 0 ? 1 : 0;
    samples.push({ S, Z });
  }
  const model = fitBayesianLogistic(samples, { lambda: 0.5, iters: 100 });
  assert.ok(model.mean[0] > 0);
  assert.ok(model.predict([2]) > model.predict([-2]));
});

test('fitBayesianLogistic empty fallback', () => {
  const model = fitBayesianLogistic([]);
  assert.equal(model.predict([0]), 0.5);
});

test('fitBayesianLogistic returns a proper Laplace covariance', () => {
  const samples = [];
  for (let i = 0; i < 40; i++) {
    samples.push({ S: [i / 10 - 2], Z: i / 10 - 2 > 0 ? 1 : 0 });
  }
  const model = fitBayesianLogistic(samples, { lambda: 0.5, iters: 100 });
  assert.equal(model.mean.length, 2); // slope + bias
  assert.equal(model.cov.length, 2);
  assert.equal(model.cov[0].length, 2);
  assert.ok(Number.isFinite(model.cov[0][0]) && model.cov[0][0] > 0);
  assert.ok(model.cov[0][0] * model.cov[1][1] - model.cov[0][1] * model.cov[1][0] > 0);
});

test('verifyToolParameters is a real JSON Schema object', () => {
  const params = verifyToolParameters();
  assert.equal(params.type, 'object');
  assert.ok(params.properties && params.properties.stepRatings);
  assert.equal(params.properties.stepRatings.type, 'array');
  assert.deepEqual(params.required, ['stepRatings']);
});

test('apply registers service and scores', () => {
  const provided = {};
  const ctx = {
    provide: (n, s) => {
      provided[n] = s;
    },
    on: () => {},
  };
  const svc = apply(ctx, { beta: 0.5, epsilonU: 0.5 });
  assert.ok(provided.gleanVerifier);
  const r = svc.scoreTrajectory([[0.9], [0.9], [0.9]]);
  assert.ok(r.p > 0.5);
  assert.ok(r.uncertainty >= 0);
  assert.equal(svc.getCalibrator(), null);
});

test('apply evaluate unknown session', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const svc = apply(ctx, {});
  const r = svc.evaluate('nope');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unknown-session');
});

test('apply recordStep and evaluate', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const svc = apply(ctx, {});
  assert.equal(svc.recordStep('s1', [0.9]), 1);
  assert.equal(svc.recordStep('s1', [0.9]), 2);
  assert.equal(svc.getTrajectory('s1').steps.length, 2);
  const r = svc.evaluate('s1');
  assert.equal(r.ok, true);
  assert.equal(r.steps, 2);
  assert.ok(r.score > 0.5);
  assert.equal(r.activeVerificationTriggered, false);
});

test('recordStep rejects invalid ratings without appending', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const svc = apply(ctx, {});
  svc.recordStep('s2', [0.9]);
  assert.throws(() => svc.recordStep('s2', []));
  assert.throws(() => svc.recordStep('s2', [NaN]));
  assert.equal(svc.getTrajectory('s2').steps.length, 1);
});

test('selectBestOfN picks highest and rejects an empty pool', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const svc = apply(ctx, {});
  const best = svc.selectBestOfN([
    { stepRatings: [[0.2]] },
    { stepRatings: [[0.9]] },
  ]);
  assert.ok(best.score > 0.5);
  assert.equal(best.candidate.stepRatings[0][0], 0.9);
  assert.equal(svc.selectBestOfN([]), null);
});

test('uncertainty triggers active verification; expansion and differential checks are gated', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const svc = apply(ctx, {});
  svc.recordStep('u1', [0.5]);
  svc.recordStep('u1', [0.5]);
  const passive = svc.evaluate('u1', { epsilonU: 0.5 });
  assert.ok(Math.abs(passive.score - 0.5) < 1e-9);
  assert.ok(passive.uncertainty > 0.5);
  assert.equal(passive.activeVerificationTriggered, true);
  assert.equal(passive.expandedGuidelinesUsed, false);
  assert.equal(passive.competitiveEvidenceApplied, false);

  const expanded = svc.evaluate('u1', { epsilonU: 0.5, expandedRatings: [[0.9], [0.9]] });
  assert.equal(expanded.expandedGuidelinesUsed, true);
  assert.ok(expanded.score > passive.score + 0.1);
  assert.ok(Math.abs(expanded.passiveScore - passive.score) < 1e-12);

  const competitive = svc.evaluate('u1', { epsilonU: 0.5, competitiveRatings: [[0.95], [0.95]] });
  assert.equal(competitive.competitiveEvidenceApplied, true);
  assert.ok(competitive.score < passive.score - 0.1);

  // A confident trajectory never spends the extra evidence.
  svc.recordStep('c1', [0.99]);
  svc.recordStep('c1', [0.99]);
  const confident = svc.evaluate('c1', {
    expandedRatings: [[0.9], [0.9]],
    competitiveRatings: [[0.95], [0.95]],
  });
  assert.equal(confident.activeVerificationTriggered, false);
  assert.equal(confident.expandedGuidelinesUsed, false);
  assert.equal(confident.competitiveEvidenceApplied, false);
  assert.ok(Math.abs(confident.score - svc.evaluate('c1').score) < 1e-12);
});

test('scoreTrajectory keeps [min, avg] ordering and beta effects before calibration', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const svc = apply(ctx, {});
  const mixed = svc.scoreTrajectory([[0.2, 0.6, 1.0]]);
  const sameAvg = svc.scoreTrajectory([[0.6], [0.6]]);
  assert.ok(mixed.p < sameAvg.p);
  assert.ok(svc.scoreTrajectory([[0.9], [0.9]]).p > svc.scoreTrajectory([[0.1], [0.1]]).p);
  const discounted = svc.scoreTrajectory([[0.1], [0.9]], { beta: 0.5 });
  const weakly = svc.scoreTrajectory([[0.1], [0.9]], { beta: 0.9 });
  assert.ok(discounted.p > weakly.p);
});

test('calibrate makes the model active and preserves score ordering', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const svc = apply(ctx, {});
  const samples = [];
  for (let i = 0; i < 41; i++) {
    const s = i / 10 - 2;
    samples.push({ S: [s], Z: s > 0 ? 1 : 0 });
  }
  const model = svc.calibrate(samples, { lambda: 0.5, iters: 100 });
  assert.ok(model.mean[0] > 0);
  assert.ok(svc.getCalibrator());
  const high = svc.scoreTrajectory([[0.9], [0.9]]);
  const low = svc.scoreTrajectory([[0.1], [0.1]]);
  assert.ok(high.p > 0.5 && low.p < 0.5 && high.p > low.p);
});

test('verify tool rejects invalid ratings and reports the real session', async () => {
  const provided = {};
  const ctx = { provide: (n, s) => (provided[n] = s), on: () => {} };
  const svc = apply(ctx, {});
  const tool = createVerifyTool(svc);
  assert.equal(tool.name, 'glean_verify');
  await assert.rejects(() => tool.execute({ stepRatings: [] }, { sessionId: 'x' }));
  const out = await tool.execute(
    { stepRatings: [[0.95], [0.96]] },
    { sessionId: 'session-abc', agent: { session: { id: 'session-abc' } } }
  );
  assert.equal(out.sessionId, 'session-abc');
  assert.equal(out.steps, 2);
  assert.ok(out.score > 0.9);
  assert.equal(out.activeVerificationTriggered, false);
  assert.ok(Math.abs(out.score - svc.evaluate('session-abc').score) < 1e-12);
});

// Real-host runtime check: only installed services, real sessions and real
// events are used (no fake ctx).
export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get('gleanVerifier');
  assert.ok(svc, 'gleanVerifier service must be provided');

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0, ratings: [0.9, 0.8] });
  session.append('step/start', { turn: 0, step: 1 });
  session.append('step/end', { turn: 0, step: 1, ratings: [0.85, 0.9] });
  session.append('turn/end', { turn: 0, finalAnswer: 'diverticulitis' });

  // Trajectories are built by observing the real session/event stream.
  const traj = svc.getTrajectory(session.id);
  assert.ok(traj, 'trajectory must be recorded from real session events');
  assert.equal(traj.steps.length, 2, 'both observed step/end ratings must be recorded');

  const result = svc.evaluate(session.id);
  assert.equal(result.ok, true);
  assert.ok(result.score > 0.5, 'high ratings should yield score > 0.5');
  assert.ok(result.uncertainty >= 0);
  assert.equal(result.activeVerificationTriggered, false);

  // Rejection path: unknown session
  const bad = svc.evaluate('does-not-exist');
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'unknown-session');

  // The model-visible tool must be registered through the real host tools
  // service with a real JSON Schema.
  const definitions = await ctx.tools.definitions();
  const definition = definitions.find((d) => d && d.name === TOOL_NAME);
  assert.ok(definition, 'glean_verify must be a model-visible tool');
  assert.equal(definition.parameters.type, 'object');
  assert.ok(definition.parameters.properties.stepRatings);
  assert.ok(definition.parameters.required.includes('stepRatings'));

  // Calibration path with real samples
  const samples = [];
  for (let i = 0; i < 20; i++) {
    samples.push({ S: [i / 5 - 2], Z: i > 10 ? 1 : 0 });
  }
  const model = svc.calibrate(samples, { lambda: 0.5 });
  assert.ok(model.mean[0] > 0);
  assert.ok(model.cov[0][0] > 0);
  assert.ok(model.cov[0][0] * model.cov[1][1] - model.cov[0][1] * model.cov[1][0] > 0);
  const r2 = svc.evaluate(session.id);
  assert.equal(r2.ok, true);
  assert.ok(r2.score >= 0 && r2.score <= 1);
}