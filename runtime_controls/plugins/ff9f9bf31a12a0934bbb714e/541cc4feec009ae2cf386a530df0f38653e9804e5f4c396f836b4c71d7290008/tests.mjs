// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkStructure,
  checkNumerics,
  checkScenarios,
  diagnose,
  evaluateCandidate,
  apply,
  name,
  inject,
  RECORD_TYPE,
} from './index.mjs';

const APPROVED = {
  compartments: ['S', 'E', 'I', 'R', 'D'],
  transitions: [
    { from: 'S', to: 'E' },
    { from: 'E', to: 'I' },
    { from: 'I', to: 'R' },
    { from: 'I', to: 'D' },
  ],
};

const GOOD_CANDIDATE = {
  compartments: ['S', 'E', 'I', 'R', 'D'],
  transitions: [
    { from: 'S', to: 'E' },
    { from: 'E', to: 'I' },
    { from: 'I', to: 'R' },
    { from: 'I', to: 'D' },
  ],
};

const GOOD_TRAJECTORY = {
  population: 1000,
  terminalCompartments: ['D'],
  states: {
    S: [900, 800, 700],
    E: [50, 60, 70],
    I: [40, 100, 150],
    R: [10, 40, 80],
  },
  parameters: { beta: 0.3, sigma: 0.2, gamma: 0.1 },
  cumulative: { infections: [0, 50, 150], deaths: [0, 0, 5] },
};

const GOOD_SCENARIOS = [
  { id: 'A', metrics: { cumulativeInfections: 500 } },
  { id: 'B', metrics: { cumulativeInfections: 700 } },
];

const GOOD_EXPECTATIONS = [
  { lower: 'A', higher: 'B', metric: 'cumulativeInfections', direction: 'lower' },
];

// --- structure -------------------------------------------------------------

test('structure passes for matching candidate', () => {
  const r = checkStructure(GOOD_CANDIDATE, APPROVED);
  assert.equal(r.passed, true);
  assert.deepEqual(r.issues, []);
});

test('structure rejects missing compartment', () => {
  const cand = { compartments: ['S', 'E', 'I', 'R'], transitions: GOOD_CANDIDATE.transitions };
  const r = checkStructure(cand, APPROVED);
  assert.equal(r.passed, false);
  assert.ok(r.issues.some((i) => i.code === 'missing-compartment' && i.compartment === 'D'));
});

test('structure rejects unapproved transition', () => {
  const cand = {
    compartments: GOOD_CANDIDATE.compartments,
    transitions: [...GOOD_CANDIDATE.transitions, { from: 'R', to: 'D' }],
  };
  const r = checkStructure(cand, APPROVED);
  assert.equal(r.passed, false);
  assert.ok(r.issues.some((i) => i.code === 'unapproved-transition' && i.transition === 'R->D'));
});

test('structure rejects missing input', () => {
  const r = checkStructure(null, APPROVED);
  assert.equal(r.passed, false);
  assert.equal(r.issues[0].code, 'candidate-missing');
});

// --- numerics --------------------------------------------------------------

test('numerics passes for valid trajectory', () => {
  const r = checkNumerics(GOOD_TRAJECTORY);
  assert.equal(r.passed, true);
});

test('numerics rejects negative state', () => {
  const traj = JSON.parse(JSON.stringify(GOOD_TRAJECTORY));
  traj.states.I[1] = -5;
  const r = checkNumerics(traj);
  assert.equal(r.passed, false);
  assert.ok(r.issues.some((i) => i.code === 'negative-state' && i.compartment === 'I'));
});

test('numerics rejects mass imbalance', () => {
  const traj = JSON.parse(JSON.stringify(GOOD_TRAJECTORY));
  traj.states.S[0] = 800; // sum becomes 900 != 1000
  const r = checkNumerics(traj);
  assert.equal(r.passed, false);
  assert.ok(r.issues.some((i) => i.code === 'mass-imbalance'));
});

test('numerics rejects non-monotonic cumulative', () => {
  const traj = JSON.parse(JSON.stringify(GOOD_TRAJECTORY));
  traj.cumulative.deaths = [0, 5, 3];
  const r = checkNumerics(traj);
  assert.equal(r.passed, false);
  assert.ok(r.issues.some((i) => i.code === 'non-monotonic-cumulative' && i.quantity === 'deaths'));
});

test('numerics rejects non-finite state', () => {
  const traj = JSON.parse(JSON.stringify(GOOD_TRAJECTORY));
  traj.states.E[2] = Number.NaN;
  const r = checkNumerics(traj);
  assert.equal(r.passed, false);
  assert.ok(r.issues.some((i) => i.code === 'non-finite-state'));
});

test('numerics rejects missing trajectory', () => {
  const r = checkNumerics(undefined);
  assert.equal(r.passed, false);
  assert.equal(r.issues[0].code, 'trajectory-missing');
});

// --- scenarios -------------------------------------------------------------

test('scenarios pass when ordering holds', () => {
  const r = checkScenarios(GOOD_SCENARIOS, GOOD_EXPECTATIONS);
  assert.equal(r.passed, true);
});

test('scenarios honor direction: higher bound is not inverted', () => {
  const expectations = [
    { lower: 'lowEscape', higher: 'highEscape', metric: 'cumulativeInfections', direction: 'higher' },
  ];
  const accepted = checkScenarios(
    [
      { id: 'lowEscape', metrics: { cumulativeInfections: 500 } },
      { id: 'highEscape', metrics: { cumulativeInfections: 900 } },
    ],
    expectations,
  );
  assert.equal(accepted.passed, true, 'higher scenario must be allowed to exceed the lower scenario');

  const rejected = checkScenarios(
    [
      { id: 'lowEscape', metrics: { cumulativeInfections: 900 } },
      { id: 'highEscape', metrics: { cumulativeInfections: 500 } },
    ],
    expectations,
  );
  assert.equal(rejected.passed, false, 'higher scenario below the lower scenario must be rejected');
  assert.ok(rejected.issues.some((i) => i.code === 'scenario-ordering-violated'));
});

test('scenarios reject violated ordering', () => {
  const results = [
    { id: 'A', metrics: { cumulativeInfections: 900 } },
    { id: 'B', metrics: { cumulativeInfections: 700 } },
  ];
  const r = checkScenarios(results, GOOD_EXPECTATIONS);
  assert.equal(r.passed, false);
  assert.ok(r.issues.some((i) => i.code === 'scenario-ordering-violated'));
});

test('scenarios reject missing scenario', () => {
  const r = checkScenarios([{ id: 'A', metrics: { cumulativeInfections: 1 } }], GOOD_EXPECTATIONS);
  assert.equal(r.passed, false);
  assert.ok(r.issues.some((i) => i.code === 'scenario-missing'));
});

// --- diagnosis -------------------------------------------------------------

test('diagnose maps mass imbalance to fix-mass-balance', () => {
  const directives = diagnose([
    { layer: 'numerics', passed: false, issues: [{ code: 'mass-imbalance', message: 'x' }] },
  ]);
  assert.equal(directives.length, 1);
  assert.equal(directives[0].directive, 'fix-mass-balance');
});

test('diagnose deduplicates identical directives', () => {
  const directives = diagnose([
    { layer: 'structure', passed: false, issues: [{ code: 'missing-compartment', compartment: 'V', message: 'a' }] },
    { layer: 'structure', passed: false, issues: [{ code: 'missing-compartment', compartment: 'V', message: 'b' }] },
  ]);
  assert.equal(directives.length, 1);
});

// --- end-to-end ------------------------------------------------------------

test('evaluateCandidate accepts a fully valid candidate', () => {
  const r = evaluateCandidate({
    candidate: GOOD_CANDIDATE,
    approvedGraph: APPROVED,
    trajectory: GOOD_TRAJECTORY,
    scenarioResults: GOOD_SCENARIOS,
    expectations: GOOD_EXPECTATIONS,
    loss: 0.01,
  });
  assert.equal(r.accepted, true);
  assert.deepEqual(r.directives, []);
});

test('evaluateCandidate rejects when loss exceeds threshold', () => {
  const r = evaluateCandidate({
    candidate: GOOD_CANDIDATE,
    approvedGraph: APPROVED,
    trajectory: GOOD_TRAJECTORY,
    scenarioResults: GOOD_SCENARIOS,
    expectations: GOOD_EXPECTATIONS,
    loss: 0.5,
  });
  assert.equal(r.accepted, false);
  assert.ok(r.layers.some((l) => l.layer === 'loss' && !l.passed));
});

test('evaluateCandidate rejects missing input', () => {
  assert.throws(() => evaluateCandidate(null), /evaluation input is required/);
});

test('evaluateCandidate rejects invalid config', () => {
  assert.throws(
    () => evaluateCandidate({ candidate: GOOD_CANDIDATE, approvedGraph: APPROVED, trajectory: GOOD_TRAJECTORY, scenarioResults: [], expectations: [], loss: 0 }, { lossThreshold: -1 }),
    /lossThreshold/,
  );
});

// --- plugin metadata -------------------------------------------------------

test('plugin exports name, loader dependency, and record type', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.startsWith('esm-eval'));
  assert.deepEqual(inject, ['loader']);
  assert.equal(RECORD_TYPE, 'plugin:esm-eval/evaluation');
  assert.match(RECORD_TYPE, /^plugin:[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/);
});

test('apply fails loudly when the host session SDK is unavailable', async () => {
  // Activation without the loader would publish an evaluator that cannot
  // record its audit trail; the defect must surface at apply time.
  await assert.rejects(() => apply({}), /host loader service is required/);
});

// --- runtime check ---------------------------------------------------------

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'runtime ctx is required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get must exist');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create must exist');

  // The host has already applied the installed plugin. Read the provided
  // service instead of applying it again: a second provide of the same
  // service name is rejected by cordis.
  const service = ctx.reflect.get('esm-eval:evaluator');
  assert.ok(service, 'evaluator service must be provided');
  assert.equal(typeof service.evaluate, 'function');
  assert.equal(typeof service.summary, 'function');
  assert.equal(typeof service.records, 'function');

  // Counters may already be non-zero on a reused host context, so assert
  // deltas rather than assuming a fresh service instance.
  const before = service.summary();

  // Accepted path.
  const ok = service.evaluate({
    candidate: GOOD_CANDIDATE,
    approvedGraph: APPROVED,
    trajectory: GOOD_TRAJECTORY,
    scenarioResults: GOOD_SCENARIOS,
    expectations: GOOD_EXPECTATIONS,
    loss: 0.01,
  });
  assert.equal(ok.accepted, true, 'valid candidate must be accepted');
  assert.deepEqual(ok.layers.map((l) => l.layer), ['structure', 'numerics', 'scenario', 'loss']);

  // Rejected path: unapproved transition.
  const bad = service.evaluate({
    candidate: {
      compartments: GOOD_CANDIDATE.compartments,
      transitions: [...GOOD_CANDIDATE.transitions, { from: 'R', to: 'D' }],
    },
    approvedGraph: APPROVED,
    trajectory: GOOD_TRAJECTORY,
    scenarioResults: GOOD_SCENARIOS,
    expectations: GOOD_EXPECTATIONS,
    loss: 0.01,
  });
  assert.equal(bad.accepted, false, 'unapproved transition must be rejected');
  assert.ok(bad.directives.some((d) => d.directive === 'remove-transition'));

  // Missing-input rejection path must throw and must not be counted.
  assert.throws(() => service.evaluate(null), /evaluation input is required/);

  const after = service.summary();
  assert.equal(after.evaluations - before.evaluations, 2, 'only real evaluations are counted');
  assert.equal(after.accepted - before.accepted, 1);
  assert.equal(after.rejected - before.rejected, 1);
  assert.equal(after.recording.recordingFailures, 0, 'session event recording must not fail');

  const records = service.records();
  assert.ok(records.length >= 1, 'evaluations must produce records');
  assert.equal(records[records.length - 1].accepted, false, 'latest record must match latest evaluation');

  assert.equal(typeof ctx.loader?.import, 'function', 'ctx.loader.import must exist');
  assert.equal(
    typeof ctx.sessionQuery?.readSession,
    'function',
    'ctx.sessionQuery.readSession must exist (native replay entry point)',
  );
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(
    typeof sdk.appendPluginRecord,
    'function',
    'the session SDK must export appendPluginRecord',
  );

  // Real session event observation: the plugin must publish its evaluation
  // summary as a host plugin record when the host ends a step.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  // Publication is deferred to a microtask after the host's append closes.
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Native replay is the contract the old raw event violated: an unknown,
  // non-ignorable event makes readSession reject the entire session log.
  const log = await ctx.sessionQuery.readSession(session.id);
  assert.ok(log && log.session && Array.isArray(log.events), 'readSession must return the real event log');
  const events = log.events;
  const stepEnd = events.find((e) => e && e.type === 'step/end');
  assert.ok(stepEnd, 'step/end must be persisted before its audit record');

  assert.ok(
    !events.some((e) => e && e.type === 'esm-eval/evaluation'),
    'the plugin must not publish a raw esm-eval/evaluation event',
  );

  const recordEvents = events.filter((e) => e && e.type === RECORD_TYPE);
  assert.ok(recordEvents.length >= 1, 'an evaluation record must be published on step/end');
  for (const event of recordEvents) {
    assert.equal(event.ignorable, true, 'plugin records must be ignorable for native replay');
    assert.ok(sdk.pluginRecordOf(event), 'pluginRecordOf must recognise the audit event');
  }
  const latest = sdk.pluginRecordOf(recordEvents[recordEvents.length - 1]);
  assert.ok(latest.seq > stepEnd.seq, 'the audit record must follow the step it summarizes');
  assert.equal(latest.data.evaluations, after.evaluations);
  assert.equal(latest.data.accepted, after.accepted);
  assert.equal(latest.data.rejected, after.rejected);
  assert.equal(latest.data.directives, after.directives);
  assert.equal(service.summary().recording.recordingFailures, 0, 'session recording must not fail');
}
