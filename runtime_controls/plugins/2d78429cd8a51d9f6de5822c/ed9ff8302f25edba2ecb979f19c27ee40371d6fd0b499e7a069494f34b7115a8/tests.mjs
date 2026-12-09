// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  defineInjector,
  defineDetector,
  runInjectionCase,
  summarizeCases,
  runAblation,
  buildRunPackage,
  runSeededDefectSuite,
  apply,
} from './index.mjs';

const SERVICE_KEY = 'evalfeedback-seeded-defect-gates:service';

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

const CLEAN = 'sample size N = 100\n';

const injector = defineInjector({
  id: 'inj-sample-size',
  family: 'numerical',
  defectCode: 'SAMPLE_SIZE_DRIFT',
  apply: (text) => text.replace('N = 100', 'N = 120'),
});

const detector = defineDetector({
  id: 'det-sample-size',
  family: 'numerical',
  detect: (text) => (text.includes('N = 120') ? ['SAMPLE_SIZE_DRIFT'] : []),
});

test('runInjectionCase detects injected defect and no clean false positive', () => {
  const rec = runInjectionCase({ injector, detector, cleanArtifact: CLEAN });
  assert.equal(rec.detected, true);
  assert.equal(rec.cleanFalsePositive, false);
  assert.equal(rec.defectCode, 'SAMPLE_SIZE_DRIFT');
  assert.equal(rec.cleanHash, sha256(CLEAN));
  assert.equal(rec.injectedHash, sha256('sample size N = 120\n'));
  assert.notEqual(rec.cleanHash, rec.injectedHash);
});

test('runInjectionCase flags clean false positive when detector fires on clean input', () => {
  const noisy = defineDetector({
    id: 'det-noisy',
    family: 'numerical',
    detect: () => ['SAMPLE_SIZE_DRIFT'],
  });
  const rec = runInjectionCase({ injector, detector: noisy, cleanArtifact: CLEAN });
  assert.equal(rec.cleanFalsePositive, true);
});

test('runInjectionCase requires the exact defect code', () => {
  const wrongCode = defineDetector({
    id: 'det-other-code',
    family: 'numerical',
    detect: () => ['OTHER_CODE'],
  });
  const rec = runInjectionCase({ injector, detector: wrongCode, cleanArtifact: CLEAN });
  assert.equal(rec.detected, false);
});

test('runInjectionCase rejects injector that does not modify artifact', () => {
  const noop = defineInjector({
    id: 'inj-noop',
    family: 'numerical',
    defectCode: 'X',
    apply: (t) => t,
  });
  assert.throws(() => runInjectionCase({ injector: noop, detector, cleanArtifact: CLEAN }), /did not modify/);
});

test('runInjectionCase rejects empty clean artifact', () => {
  assert.throws(() => runInjectionCase({ injector, detector, cleanArtifact: '' }), TypeError);
});

test('runInjectionCase rejects non-array detector findings', () => {
  const bad = defineDetector({ id: 'det-bad', family: 'numerical', detect: () => 'SAMPLE_SIZE_DRIFT' });
  assert.throws(() => runInjectionCase({ injector, detector: bad, cleanArtifact: CLEAN }), TypeError);
});

test('defineInjector and defineDetector reject missing fields', () => {
  assert.throws(() => defineInjector({ id: '', family: 'f', defectCode: 'c', apply: () => '' }), TypeError);
  assert.throws(() => defineInjector({ id: 'i', family: 'f', defectCode: 'c', apply: 'nope' }), TypeError);
  assert.throws(() => defineDetector({ id: 'd', family: '', detect: () => [] }), TypeError);
  assert.throws(() => defineDetector({ id: 'd', family: 'f', detect: null }), TypeError);
});

test('summarizeCases computes recall and family breakdown', () => {
  const cases = [
    { family: 'numerical', detected: true, cleanFalsePositive: false },
    { family: 'numerical', detected: false, cleanFalsePositive: true },
    { family: 'style', detected: true, cleanFalsePositive: false },
  ];
  const s = summarizeCases(cases);
  assert.equal(s.total, 3);
  assert.equal(s.detected, 2);
  assert.equal(s.recall, 2 / 3);
  assert.equal(s.cleanFalsePositives, 1);
  assert.equal(s.families.numerical.recall, 0.5);
  assert.equal(s.families.style.recall, 1);
});

test('summarizeCases handles empty input', () => {
  const s = summarizeCases([]);
  assert.equal(s.total, 0);
  assert.equal(s.recall, null);
});

test('runAblation records reviewer recall and passes metadata only', () => {
  const cases = [
    { injectorId: 'a', defectCode: 'D1', family: 'f', injectedHash: 'h1' },
    { injectorId: 'b', defectCode: 'D2', family: 'f', injectedHash: 'h2' },
  ];
  const seen = [];
  const reviewer = (record) => {
    seen.push(record);
    return record.defectCode === 'D1' ? ['D1'] : [];
  };
  const ab = runAblation({ cases, reviewer });
  assert.equal(ab.total, 2);
  assert.equal(ab.detected, 1);
  assert.equal(ab.recall, 0.5);
  assert.deepEqual(
    seen.map((record) => Object.keys(record).sort()),
    [
      ['defectCode', 'family', 'injectedHash', 'injectorId'],
      ['defectCode', 'family', 'injectedHash', 'injectorId'],
    ],
  );
});

test('runAblation rejects non-function reviewer and non-array results', () => {
  assert.throws(() => runAblation({ cases: [], reviewer: null }), TypeError);
  assert.throws(
    () =>
      runAblation({
        cases: [{ injectorId: 'a', defectCode: 'D', family: 'f', injectedHash: 'h' }],
        reviewer: () => 'not-an-array',
      }),
    TypeError,
  );
});

test('buildRunPackage hashes inputs and outputs and validates determinism class', () => {
  const pkg = buildRunPackage({
    runId: 'r1',
    command: 'node run.mjs',
    components: [{ id: 'det', determinismClass: 'deterministic' }],
    inputs: { cleanArtifact: CLEAN },
    outputs: { summary: 'ok' },
    limitations: ['no prevalence'],
  });
  assert.equal(pkg.inputHashes.cleanArtifact, sha256(CLEAN));
  assert.equal(pkg.inputHashes.cleanArtifact.length, 64);
  assert.equal(pkg.outputHashes.summary.length, 64);
  assert.deepEqual(pkg.limitations, ['no prevalence']);
  assert.throws(
    () =>
      buildRunPackage({
        runId: 'r2',
        command: 'c',
        components: [{ id: 'x', determinismClass: 'magic' }],
        inputs: {},
        outputs: {},
        limitations: [],
      }),
    TypeError,
  );
  assert.throws(
    () => buildRunPackage({ runId: 'r3', command: 'c', components: [], inputs: {}, outputs: {} }),
    TypeError,
  );
});

test('runSeededDefectSuite produces cases, summary, ablation and run package', () => {
  const result = runSeededDefectSuite({
    cleanArtifact: CLEAN,
    injectors: [injector],
    detectors: [detector],
    reviewer: ({ defectCode }) => (defectCode === 'SAMPLE_SIZE_DRIFT' ? ['SAMPLE_SIZE_DRIFT'] : []),
    runId: 'suite-1',
    command: 'node suite.mjs',
  });
  assert.equal(result.cases.length, 1);
  assert.equal(result.summary.recall, 1);
  assert.equal(result.summary.cleanFalsePositives, 0);
  assert.equal(result.ablation.recall, 1);
  assert.equal(result.runPackage.runId, 'suite-1');
  assert.equal(result.runPackage.command, 'node suite.mjs');
  assert.equal(result.runPackage.components.length, 3);
  assert.equal(
    result.runPackage.components.filter((c) => c.determinismClass === 'prose-probe').length,
    1,
  );
  assert.equal(Object.values(result.runPackage.inputHashes).length, 1);
  assert.equal(Object.values(result.runPackage.outputHashes).length, 2);
});

test('runSeededDefectSuite without reviewer omits ablation component', () => {
  const result = runSeededDefectSuite({
    cleanArtifact: CLEAN,
    injectors: [injector],
    detectors: [detector],
    runId: 'suite-no-ablation',
  });
  assert.equal(result.ablation, null);
  assert.equal(result.runPackage.components.length, 2);
  assert.equal(Object.values(result.runPackage.outputHashes).length, 1);
});

test('runSeededDefectSuite rejects missing detector for family', () => {
  assert.throws(
    () =>
      runSeededDefectSuite({
        cleanArtifact: CLEAN,
        injectors: [injector],
        detectors: [defineDetector({ id: 'other', family: 'style', detect: () => [] })],
      }),
    /no detector registered/,
  );
});

test('apply registers a service and reads the real event.data payload', () => {
  const provided = new Map();
  const handlers = [];
  const fakeCtx = {
    provide: (k, v) => provided.set(k, v),
    on: (evt, fn) => handlers.push({ evt, fn }),
  };
  const svc = apply(fakeCtx, {});
  assert.equal(provided.get(SERVICE_KEY), svc);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].evt, 'session/event');
  // Real DSH session events carry the payload under event.data.
  handlers[0].fn({ id: 's1' }, { type: 'turn/end', seq: 4, data: { turn: 0, reason: { kind: 'completed' } } });
  handlers[0].fn({ id: 's1' }, { type: 'step/end', seq: 5, data: { turn: 0, step: 0 } });
  handlers[0].fn({ id: 's1' }, { type: 'user/message', seq: 6, data: { content: [] } });
  const obs = svc.observations();
  assert.equal(obs.length, 2);
  assert.equal(obs[0].sessionId, 's1');
  assert.equal(obs[0].type, 'turn/end');
  assert.equal(obs[0].turn, 0);
  assert.equal(obs[1].step, 0);
});

/**
 * Native runtime contract: executed by the host against the installed Plugin on
 * a real Profile. It must use the host-provided service and real sessions only.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'real host ctx is required');
  const service =
    typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_KEY) : ctx[SERVICE_KEY];
  assert.ok(service, 'evaluation service must be provided on the real ctx');
  for (const method of [
    'runSeededDefectSuite',
    'runInjectionCase',
    'summarizeCases',
    'runAblation',
    'buildRunPackage',
    'observations',
    'record',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  const clean =
    'Results\nThe cross-sectional sample included N = 100 adults.\n' +
    'Conclusion: obesity is associated with diabetes.\n';
  const inj = defineInjector({
    id: 'rt-inj',
    family: 'numerical',
    defectCode: 'SAMPLE_SIZE_DRIFT',
    apply: (text) => text.replace('N = 100', 'N = 120'),
  });
  const det = defineDetector({
    id: 'rt-det',
    family: 'numerical',
    detect: (text) => (text.includes('N = 120') ? ['SAMPLE_SIZE_DRIFT'] : []),
  });

  const result = service.runSeededDefectSuite({
    cleanArtifact: clean,
    injectors: [inj],
    detectors: [det],
    reviewer: ({ defectCode }) => (defectCode === 'SAMPLE_SIZE_DRIFT' ? ['SAMPLE_SIZE_DRIFT'] : []),
    runId: 'runtime-check',
    command: 'runtimeCheck',
  });
  assert.equal(result.summary.recall, 1, 'injected defect must be detected');
  assert.equal(result.summary.cleanFalsePositives, 0, 'clean input must not fire');
  assert.equal(result.runPackage.runId, 'runtime-check');
  assert.equal(result.runPackage.inputHashes.cleanArtifact, sha256(clean), 'input hash must cover the clean snapshot');
  assert.equal(result.runPackage.components.length, 3, 'injector, detector and ablation components');
  assert.equal(result.ablation.recall, 1);

  assert.throws(
    () => service.runInjectionCase({ injector: inj, detector: det, cleanArtifact: '' }),
    TypeError,
    'empty artifact must be rejected',
  );

  // Real session event stream: a legal empty turn (turn/start -> turn/end, no step).
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'real session must be created');
  session.append('turn/start', { turn: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const observations = service.observations();
  const forSession = observations.filter((entry) => entry.sessionId === session.id);
  const turnEnds = forSession.filter((entry) => entry.type === 'turn/end');
  assert.equal(turnEnds.length, 1, 'exactly one real turn/end must be observed');
  assert.equal(turnEnds[0].turn, 0, 'turn number must come from event.data');

  const snapshot = service.observations();
  snapshot.push({ sessionId: 'injected', type: 'turn/end' });
  assert.equal(service.observations().length, observations.length, 'observations() must be a snapshot copy');
}