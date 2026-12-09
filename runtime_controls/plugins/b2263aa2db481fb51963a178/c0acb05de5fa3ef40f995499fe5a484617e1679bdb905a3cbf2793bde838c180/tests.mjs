// LOCKED: false
// LOCKED: false
// tests.mjs — node:test unit tests + DSH runtimeCheck for pharmagent-round-orchestrator
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizedViolation,
  signedMargin,
  stableDelta,
  lagrangianObjective,
  acceptCandidate,
  updateMultipliers,
  activeConstraintsForRound,
  l2Distance,
  retrieveExperiences,
  selectRecoveryAnchors,
  pushArchive,
  runSearchLoop,
} from './index.mjs';

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

test('plugin exports name and inject', () => {
  assert.equal(name, 'pharmagent-round-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('apply: provides the orchestration service and registers the runtime context', () => {
  const provided = new Map();
  const contexts = [];
  const fakeCtx = {
    provide(id, value) { provided.set(id, value); },
    systemPrompt: { context(spec) { contexts.push(spec); } },
  };
  const service = apply(fakeCtx, { rho0: 2, gamma: 2, rhoMax: 50 });
  assert.equal(provided.get('pharmagentRoundOrchestrator'), service, 'service provided under the documented id');
  assert.equal(service.name, 'pharmagent-round-orchestrator');
  assert.equal(typeof service.runSearchLoop, 'function');
  assert.equal(contexts.length, 1, 'apply registers exactly one runtime context');
  assert.equal(contexts[0].name, 'pharmagent-round-orchestrator/state');
  assert.equal(contexts[0].order, 50, 'the runtime context uses the documented order');
  const text = contexts[0].text();
  assert.ok(text.includes('Round-based external-state search'), 'the context names the mechanism');
  assert.ok(text.includes('pharmagentRoundOrchestrator'), 'the context names the installed service');
  assert.equal(text.match(/pharmagentRoundOrchestrator/g).length, 1, 'the service name appears exactly once');
  assert.ok(text.includes('rho0=2') && text.includes('gamma=2') && text.includes('rhoMax=50'), 'the context exposes the configured defaults');
});

test('apply: rejects a ctx without provide', () => {
  assert.throws(() => apply({}), TypeError);
});

test('normalizedViolation: upper bound satisfied and violated', () => {
  assert.equal(normalizedViolation(400, 500, 'max', 150), 0);
  assert.equal(normalizedViolation(650, 500, 'max', 150), 1);
});

test('normalizedViolation: lower bound satisfied and violated', () => {
  assert.equal(normalizedViolation(0.5, 0.3, 'min', 0.2), 0);
  // (0.3 - 0.1) / 0.2 === 0.9999999999999999 in binary floating point.
  assert.ok(Math.abs(normalizedViolation(0.1, 0.3, 'min', 0.2) - 1) < 1e-12);
});

test('normalizedViolation: rejects bad scale and direction', () => {
  assert.throws(() => normalizedViolation(1, 2, 'max', 0), RangeError);
  assert.throws(() => normalizedViolation(1, 2, 'sideways', 1), TypeError);
  assert.throws(() => normalizedViolation(NaN, 2, 'max', 1), TypeError);
});

test('signedMargin: sign convention', () => {
  assert.equal(signedMargin(400, 500, 'max'), 100);
  assert.equal(signedMargin(600, 500, 'max'), -100);
  assert.equal(signedMargin(0.5, 0.3, 'min'), 0.2);
  // 0.1 - 0.3 === -0.19999999999999998 in binary floating point.
  assert.ok(Math.abs(signedMargin(0.1, 0.3, 'min') + 0.2) < 1e-12);
});

test('stableDelta: records the decimal difference, not the binary residue', () => {
  // 0.3 - 0.35 === -0.04999999999999999 in binary floating point.
  assert.notEqual(0.3 - 0.35, -0.05);
  assert.equal(stableDelta(0.3 - 0.35), -0.05);
  assert.equal(stableDelta(0.7), 0.7);
  assert.equal(stableDelta(0), 0);
  assert.equal(Object.is(stableDelta(-1e-15), 0), true);
  assert.throws(() => stableDelta(Number.NaN), TypeError);
});

test('lagrangianObjective: empty active set recovers target', () => {
  assert.equal(lagrangianObjective(0.8, { mw: 1 }, { mw: 2 }, 1, []), 0.8);
});

test('lagrangianObjective: linear and quadratic terms', () => {
  // f=1, lambda=2, v=0.5, rho=4 -> 1 - 2*0.5 - (4/2)*0.25 = 1 - 1 - 0.5 = -0.5
  const v = lagrangianObjective(1, { mw: 0.5 }, { mw: 2 }, 4, ['mw']);
  assert.equal(v, -0.5);
});

test('lagrangianObjective: rejects negative rho and violation', () => {
  assert.throws(() => lagrangianObjective(1, {}, {}, -1, []), RangeError);
  assert.throws(() => lagrangianObjective(1, { mw: -0.1 }, {}, 1, ['mw']), RangeError);
});

test('acceptCandidate: strictly better candidate accepted', () => {
  const inc = { targetScore: 0.5, violations: { mw: 0 } };
  const cand = { targetScore: 0.6, violations: { mw: 0 } };
  const r = acceptCandidate(inc, cand, ['mw'], {}, 1);
  assert.equal(r.accepted, true);
  assert.equal(r.state, cand);
});

test('acceptCandidate: equal objective rejected (strict inequality)', () => {
  const inc = { targetScore: 0.5, violations: { mw: 0 } };
  const cand = { targetScore: 0.5, violations: { mw: 0 } };
  const r = acceptCandidate(inc, cand, ['mw'], {}, 1);
  assert.equal(r.accepted, false);
  assert.equal(r.state, inc);
});

test('acceptCandidate: violation can outweigh target gain', () => {
  const inc = { targetScore: 0.5, violations: { mw: 0 } };
  const cand = { targetScore: 0.6, violations: { mw: 1 } };
  // cand objective = 0.6 - 0 - 0.5 = 0.1 < 0.5
  const r = acceptCandidate(inc, cand, ['mw'], {}, 1);
  assert.equal(r.accepted, false);
});

test('updateMultipliers: accumulates and grows rho on violation', () => {
  const r = updateMultipliers({ mw: 0 }, 1, { violations: { mw: 0.5 } }, ['mw'], 1.5, 100);
  assert.equal(r.multipliers.mw, 0.5);
  assert.equal(r.rho, 1.5);
  assert.equal(r.totalViolation, 0.5);
});

test('updateMultipliers: feasible state leaves rho unchanged', () => {
  const r = updateMultipliers({ mw: 0.2 }, 2, { violations: { mw: 0 } }, ['mw'], 1.5, 100);
  assert.equal(r.multipliers.mw, 0.2);
  assert.equal(r.rho, 2);
});

test('updateMultipliers: rho capped at rhoMax', () => {
  const r = updateMultipliers({}, 80, { violations: { mw: 1 } }, ['mw'], 1.5, 100);
  assert.equal(r.rho, 100);
});

test('updateMultipliers: inactive multipliers unchanged', () => {
  const r = updateMultipliers({ mw: 1, logp: 2 }, 1, { violations: { mw: 0.5, logp: 0.5 } }, ['mw'], 1.5, 100);
  assert.equal(r.multipliers.logp, 2);
});

test('updateMultipliers: rejects bad gamma and rhoMax', () => {
  assert.throws(() => updateMultipliers({}, 1, { violations: {} }, [], 0.5, 100), RangeError);
  assert.throws(() => updateMultipliers({}, 1, { violations: {} }, [], 1.5, 0.5), RangeError);
});

test('activeConstraintsForRound: phase boundaries', () => {
  const schedule = { phase1End: 20, phase2End: 60, phase1: [], phase2: ['mw'], phase3: ['mw', 'logp'] };
  assert.deepEqual(activeConstraintsForRound(0, schedule), []);
  assert.deepEqual(activeConstraintsForRound(19, schedule), []);
  assert.deepEqual(activeConstraintsForRound(20, schedule), ['mw']);
  assert.deepEqual(activeConstraintsForRound(59, schedule), ['mw']);
  assert.deepEqual(activeConstraintsForRound(60, schedule), ['mw', 'logp']);
});

test('activeConstraintsForRound: rejects bad round and schedule', () => {
  assert.throws(() => activeConstraintsForRound(-1, { phase1End: 1, phase2End: 2 }), RangeError);
  assert.throws(() => activeConstraintsForRound(0, { phase1End: 5, phase2End: 2 }), RangeError);
});

test('l2Distance: basic and length mismatch', () => {
  assert.equal(l2Distance([0, 0], [3, 4]), 5);
  assert.throws(() => l2Distance([0], [0, 1]), RangeError);
});

test('retrieveExperiences: filters ineligible and sorts by distance', () => {
  const archive = [
    { sourceFeatures: [10, 0], eligible: true, id: 'far' },
    { sourceFeatures: [1, 0], eligible: true, id: 'near' },
    { sourceFeatures: [0, 0], eligible: false, id: 'ineligible' },
  ];
  const got = retrieveExperiences(archive, [0, 0], 2);
  assert.deepEqual(got.map((e) => e.id), ['near', 'far']);
});

test('retrieveExperiences: k larger than eligible returns all', () => {
  const archive = [{ sourceFeatures: [1], eligible: true, id: 'a' }];
  assert.equal(retrieveExperiences(archive, [0], 5).length, 1);
});

test('selectRecoveryAnchors: picks highest target and lowest violation', () => {
  const obs = [
    { id: 'hi', feasible: false, targetScore: 0.9, totalViolation: 3 },
    { id: 'lo', feasible: false, targetScore: 0.7, totalViolation: 0.5 },
    { id: 'feas', feasible: true, targetScore: 0.95, totalViolation: 0 },
  ];
  const got = selectRecoveryAnchors(obs, 0.5, 2);
  assert.deepEqual(got.map((o) => o.id), ['hi', 'lo']);
});

test('selectRecoveryAnchors: none when no infeasible beats best feasible', () => {
  const obs = [{ id: 'x', feasible: false, targetScore: 0.4, totalViolation: 1 }];
  assert.deepEqual(selectRecoveryAnchors(obs, 0.5, 2), []);
});

test('pushArchive: FIFO eviction at capacity', () => {
  let a = [];
  a = pushArchive(a, { id: 1 }, 2);
  a = pushArchive(a, { id: 2 }, 2);
  a = pushArchive(a, { id: 3 }, 2);
  assert.deepEqual(a.map((e) => e.id), [2, 3]);
});

// ---------------------------------------------------------------------------
// runSearchLoop integration test with deterministic fake deps
// ---------------------------------------------------------------------------

function makeDeps(script) {
  let genCall = 0;
  return {
    async generate(args) {
      const step = script[genCall] ?? { proposals: [] };
      genCall += 1;
      return step.proposals.map((p) => ({ ...p }));
    },
    async evaluate(cands) {
      return cands.map((c) => ({ ...c }));
    },
    async review() {
      return { priority: 'continue' };
    },
    isValid(c) {
      return c.valid !== false;
    },
    isNovel(c, seen) {
      return !seen.has(c.id);
    },
  };
}

const baseConfig = {
  budget: 10,
  maxRounds: 5,
  maxCandidatesPerRequest: 5,
  schedule: { phase1End: 1, phase2End: 3, phase1: [], phase2: ['mw'], phase3: ['mw', 'logp'] },
  rho0: 1,
  gamma: 1.5,
  rhoMax: 100,
  retrievalK: 5,
  archiveCapacity: 10,
  stagnationTrigger: 2,
  maxAnchors: 2,
};

test('runSearchLoop: accepts improving candidate and updates multipliers', async () => {
  const seed = [{ id: 's0', features: [0], targetScore: 0.2, violations: { mw: 0, logp: 0 }, feasible: true }];
  const script = [
    { proposals: [{ id: 'c1', features: [1], targetScore: 0.9, violations: { mw: 0, logp: 0 }, feasible: true }] },
  ];
  const res = await runSearchLoop(makeDeps(script), baseConfig, seed);
  assert.equal(res.acceptedTrajectory.length, 1);
  assert.equal(res.acceptedTrajectory[0].accepted, true);
  assert.equal(res.acceptedTrajectory[0].state.id, 'c1');
  assert.equal(res.dualHistory[0].totalViolation, 0);
  assert.equal(res.dualHistory[0].rho, 1);
});

test('runSearchLoop: repair request when first batch invalid', async () => {
  const seed = [{ id: 's0', features: [0], targetScore: 0.2, violations: { mw: 0, logp: 0 }, feasible: true }];
  const script = [
    { proposals: [{ id: 'bad', features: [1], targetScore: 0.9, violations: {}, valid: false }] },
    { proposals: [{ id: 'good', features: [1], targetScore: 0.9, violations: { mw: 0, logp: 0 }, feasible: true }] },
  ];
  const res = await runSearchLoop(makeDeps(script), baseConfig, seed);
  assert.equal(res.acceptedTrajectory[0].state.id, 'good');
});

test('runSearchLoop: an empty round issues one repair request and skips updates', async () => {
  const seed = [{ id: 's0', features: [0], targetScore: 0.2, violations: { mw: 0, logp: 0 }, feasible: true }];
  const accepted = { id: 'c1', features: [1], targetScore: 0.9, violations: { mw: 0, logp: 0 }, feasible: true };
  const calls = [];
  const inner = makeDeps([{ proposals: [] }, { proposals: [] }, { proposals: [accepted] }]);
  const deps = {
    ...inner,
    async generate(args) {
      calls.push(args);
      return inner.generate(args);
    },
  };
  const res = await runSearchLoop(deps, { ...baseConfig, maxRounds: 2 }, seed);
  const round0 = calls.filter((c) => c.round === 0);
  assert.equal(round0.length, 2, 'an empty round issues the primary request plus exactly one repair request');
  assert.equal(round0[0].repair, false, 'the first request of the round is the primary request');
  assert.equal(round0[1].repair, true, 'the second request of the round is the repair request');
  assert.equal(calls[2].round, 1, 'the next round starts with its own primary request');
  assert.equal(calls[2].repair, false);
  assert.equal(res.dualHistory[0].skipped, true, 'the empty round is recorded as skipped');
  assert.equal(res.dualHistory[0].rho, 1, 'the empty round does not grow rho');
  assert.deepEqual(res.dualHistory[0].multipliers, {}, 'the empty round keeps the multipliers');
  assert.equal(res.dualHistory[1].skipped, undefined, 'the following scored round is not skipped');
  assert.equal(res.acceptedTrajectory.length, 1, 'only the scored round reaches the trajectory');
  assert.equal(res.acceptedTrajectory[0].round, 1);
  assert.equal(res.acceptedTrajectory[0].state.id, 'c1');
});

test('runSearchLoop: rejects bad deps and config', async () => {
  await assert.rejects(() => runSearchLoop({}, baseConfig, [{ id: 's' }]), TypeError);
  await assert.rejects(() => runSearchLoop(makeDeps([]), { budget: 0 }, [{ id: 's' }]), RangeError);
  await assert.rejects(() => runSearchLoop(makeDeps([]), baseConfig, []), RangeError);
});

// ---------------------------------------------------------------------------
// DSH runtimeCheck — runs against the real host ctx
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // The native host self-check invokes runtimeCheck(ctx, assert, {}) without
  // meta, so only assert the role when the caller supplies it.
  if (role !== undefined) assert.equal(role, 'orchestration', 'runtimeCheck expects role=orchestration');
  assert.ok(ctx, 'ctx is required');

  // 1. Use the instance the host installed; applying again would register a
  //    second service and hide a broken installation.
  assert.equal(typeof ctx.reflect?.get, 'function', 'the host must expose ctx.reflect.get');
  const service = ctx.reflect.get('pharmagentRoundOrchestrator');
  assert.ok(service, 'the installed plugin must provide the pharmagentRoundOrchestrator service');
  assert.equal(service.name, 'pharmagent-round-orchestrator');
  assert.equal(typeof service.runSearchLoop, 'function', 'the service must expose the round loop');

  // 3. Exercise the real round loop with deterministic deps and assert a
  //    result that differs from the default (no-op) behavior.
  const seed = [{ id: 'seed', features: [0, 0], targetScore: 0.1, violations: { mw: 0 }, feasible: true }];
  let genCalls = 0;
  const deps = {
    async generate() {
      genCalls += 1;
      if (genCalls === 1) {
        return [{ id: 'cand', features: [1, 0], targetScore: 0.9, violations: { mw: 0 }, feasible: true }];
      }
      return [];
    },
    async evaluate(cands) {
      return cands.map((c) => ({ ...c }));
    },
    async review() {
      return { priority: 'continue' };
    },
    isValid(c) {
      return c.valid !== false;
    },
    isNovel(c, seen) {
      return !seen.has(c.id);
    },
  };
  const config = {
    budget: 5,
    maxRounds: 2,
    maxCandidatesPerRequest: 5,
    schedule: { phase1End: 1, phase2End: 2, phase1: [], phase2: ['mw'], phase3: ['mw'] },
    rho0: 1,
    gamma: 1.5,
    rhoMax: 100,
    retrievalK: 5,
    archiveCapacity: 10,
    stagnationTrigger: 2,
    maxAnchors: 2,
  };
  const result = await service.runSearchLoop(deps, config, seed);
  assert.equal(result.acceptedTrajectory.length, 1, 'one accepted round');
  assert.equal(result.acceptedTrajectory[0].accepted, true, 'candidate accepted');
  assert.equal(result.acceptedTrajectory[0].state.id, 'cand', 'accepted state is the candidate');
  assert.equal(result.archive.length, 1, 'one transition recorded');
  assert.equal(result.archive[0].eligible, true, 'improving transition is eligible');

  // 4. Rejection path: a worse candidate must not be accepted.
  const worseDeps = {
    ...deps,
    async generate() {
      return [{ id: 'worse', features: [1, 0], targetScore: 0.05, violations: { mw: 0 }, feasible: true }];
    },
  };
  const rej = await service.runSearchLoop(worseDeps, { ...config, maxRounds: 1 }, seed);
  assert.equal(rej.acceptedTrajectory[0].accepted, false, 'worse candidate rejected');
  assert.equal(rej.acceptedTrajectory[0].state.id, 'seed', 'incumbent retained');

  // 5. Missing-input rejection path.
  await assert.rejects(
    () => service.runSearchLoop({}, config, seed),
    TypeError,
    'missing deps rejected',
  );

  // 6. Prompt context is registered and assembles to a string containing the
  //    plugin-prefixed section name.
  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const contexts = assembled.contexts ?? [];
    const found = contexts.find((c) => c.name === 'pharmagent-round-orchestrator/state');
    assert.ok(found, 'prompt context section registered');
    assert.equal(typeof found.text, 'string', 'context text is a string after assemble');
    assert.ok(found.text.includes('pharmagentRoundOrchestrator'), 'context mentions the service');
  }

  return { ok: true, entryId, role };
}
