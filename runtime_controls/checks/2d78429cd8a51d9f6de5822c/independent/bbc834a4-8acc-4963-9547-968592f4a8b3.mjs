// LOCKED: false
/**
 * Independent acceptance for the evaluationFeedback Entry
 * "deterministic seeded-defect regression and ablation evaluation service".
 *
 * Paper basis (Methods 3.3, Results 4.2, Table 2, Supplementary S3, S4):
 *  - one known defect is injected into a temporary copy at a time and judged by
 *    its one target detector, so attribution is unambiguous;
 *  - recall requires the specific defect code, not just any finding;
 *  - every detector is also run on the matched clean input to count false
 *    positives, and recall plus clean false positives are reported, not precision;
 *  - the ablation hands the *identical* defect set to a caller-supplied external
 *    single-prompt reviewer; the plugin itself never calls a model;
 *  - each harness run writes a self-describing run package (per-component
 *    determinism class, content hashes, exact command, limitations).
 *
 * controlFlow: this Entry decides nothing about the next model/tool call, retry,
 * or termination. It is a native-Agent *extension*: a service that the caller
 * drives, plus a reader of the host `session/event` stream (`turn/end`,
 * `step/end`) that records feedback observations. No AgentFactory or loop
 * replacement is claimed, so the acceptance verifies the service/output
 * mechanics against the real registered service and, in the integration layer,
 * observes a complete real Agent turn with replay validation.
 *
 * This file imports nothing from the plugin source, hard-codes no Entry id or
 * version hash, and never calls a model.
 */
import { createHash } from 'node:crypto';

export const SERVICE_NAME = 'evalfeedback-seeded-defect-gates:service';

/** Clean artifact: a diagnostic-accuracy demonstration (STARD), no defect injected. */
export const CLEAN_ARTIFACT = [
  '# Diagnostic-accuracy demonstration (STARD 2015)',
  'Reporting: the base instrument STARD 2015 is named alongside its AI extension STARD-AI.',
  'Index test: logistic-regression model fit with a fixed random seed.',
  'Results',
  'The analytic sample included 569 participants (212 malignant).',
  'AUC 0.998 (95% CI 0.994-1.000).',
  'Conclusion: the index tests are highly discriminative.',
  '',
].join('\n');

/** Text that only a defect-injected copy may carry. */
export const INJECTED_MARKERS = [
  '95% CI 0.984-1.000',
  'predict future malignancy',
  'only the AI extension',
];

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * Text of a real message content array (`user/message` and `assistant/message`
 * carry `ContentBlock[]`). Exported so the standalone fixture precheck can
 * validate non-empty extraction on local fixtures.
 */
export function blocksText(blocks) {
  if (!Array.isArray(blocks)) {
    throw new TypeError('message content must be an array of content blocks');
  }
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

/** Text of one model request message's `content` (string or content blocks). */
export function messageContentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return blocksText(content);
  return '';
}

/**
 * Independent fixture set: three defect families from the paper's taxonomy
 * (numerical/cohort arithmetic, scope/estimand, reporting compliance), none of
 * them copied from the plugin self-test.
 */
export function buildFixtures() {
  const injectors = [
    {
      id: 'inj-ci-drift',
      family: 'numerical',
      defectCode: 'CI_DRIFT',
      apply: (text) => text.replace('95% CI 0.994-1.000', '95% CI 0.984-1.000'),
    },
    {
      id: 'inj-prognostic-overreach',
      family: 'scope',
      defectCode: 'PROGNOSTIC_CLAIM_OVERREACH',
      apply: (text) =>
        text.replace(
          'the index tests are highly discriminative',
          'the index tests predict future malignancy',
        ),
    },
    {
      id: 'inj-extension-without-base',
      family: 'reporting',
      defectCode: 'FRAMEWORK_BASE_MISSING',
      apply: (text) =>
        text.replace(
          'the base instrument STARD 2015 is named alongside its AI extension STARD-AI',
          'only the AI extension STARD-AI is named',
        ),
    },
  ];

  const detectors = [
    {
      id: 'det-ci-drift',
      family: 'numerical',
      detect: (text) => (text.includes('95% CI 0.984-1.000') ? ['CI_DRIFT'] : []),
    },
    {
      id: 'det-prognostic-overreach',
      family: 'scope',
      detect: (text) =>
        text.includes('predict future malignancy') ? ['PROGNOSTIC_CLAIM_OVERREACH'] : [],
    },
    {
      id: 'det-extension-without-base',
      family: 'reporting',
      // A localized (line-scoped) diagnostic: the line naming the AI extension
      // must also name the base instrument it extends.
      detect: (text) =>
        text
          .split('\n')
          .some((line) => line.includes('STARD-AI') && !line.includes('STARD 2015'))
          ? ['FRAMEWORK_BASE_MISSING']
          : [],
    },
  ];

  const expectedInjected = {
    'inj-ci-drift': CLEAN_ARTIFACT.replace('95% CI 0.994-1.000', '95% CI 0.984-1.000'),
    'inj-prognostic-overreach': CLEAN_ARTIFACT.replace(
      'the index tests are highly discriminative',
      'the index tests predict future malignancy',
    ),
    'inj-extension-without-base': CLEAN_ARTIFACT.replace(
      'the base instrument STARD 2015 is named alongside its AI extension STARD-AI',
      'only the AI extension STARD-AI is named',
    ),
  };

  return { injectors, detectors, expectedInjected };
}

function requireService(ctx, assert) {
  assert.ok(ctx, 'real host ctx is required');
  assert.equal(
    typeof ctx.reflect?.get,
    'function',
    'real ctx.reflect.get is required to read the registered service',
  );
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `the real service "${SERVICE_NAME}" must be registered on the ctx`);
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
  return service;
}

/**
 * Runtime layer: the real installed service on a fresh Profile. Verifies
 * inject/judge attribution, exact-code recall, clean false positives, the
 * caller-supplied ablation, the run package, input sensitivity, counterexamples,
 * and real `session/event` observation of a legally closed turn.
 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'evaluationFeedback', 'Entry role must remain evaluationFeedback');
  const service = requireService(ctx, assert);
  const { injectors, detectors, expectedInjected } = buildFixtures();

  // The fixture clean artifact must be free of every injected marker, otherwise
  // the clean-false-positive expectation would be unsatisfiable.
  for (const marker of INJECTED_MARKERS) {
    assert.ok(
      !CLEAN_ARTIFACT.includes(marker),
      `clean fixture must not already contain the injected marker "${marker}"`,
    );
  }

  const reviewerCalls = [];
  const reviewer = (record) => {
    reviewerCalls.push(record);
    return record.defectCode === 'PROGNOSTIC_CLAIM_OVERREACH' ? ['PROGNOSTIC_CLAIM_OVERREACH'] : [];
  };

  const suite = service.runSeededDefectSuite({
    cleanArtifact: CLEAN_ARTIFACT,
    injectors,
    detectors,
    reviewer,
    runId: 'independent-runtime',
    command: 'node independent.mjs --runtimeCheck',
  });

  // One case per injector, judged by the one target detector of its family.
  assert.equal(suite.cases.length, injectors.length, 'one injection case per injector is required');
  assert.equal(suite.summary.total, injectors.length);
  assert.equal(suite.summary.detected, injectors.length, 'every injected defect must be recovered');
  assert.equal(suite.summary.recall, 1);
  assert.equal(suite.summary.cleanFalsePositives, 0, 'matched clean input must not fire');

  for (const record of suite.cases) {
    const expected = expectedInjected[record.injectorId];
    assert.ok(expected, `unexpected injector id ${record.injectorId}`);
    assert.equal(record.detected, true, `${record.injectorId} must be detected by its target detector`);
    assert.equal(record.cleanFalsePositive, false, `${record.injectorId} must not fire on clean input`);
    assert.equal(record.cleanHash, sha256(CLEAN_ARTIFACT), 'clean hash must cover the untouched snapshot');
    assert.equal(
      record.injectedHash,
      sha256(expected),
      'injected hash must cover exactly the single-defect copy',
    );
    assert.notEqual(record.cleanHash, record.injectedHash, 'injection must change the artifact hash');
    assert.ok(
      !record.cleanFindings.includes(record.defectCode),
      'the clean findings must not contain the defect code',
    );
    assert.ok(
      record.injectedFindings.includes(record.defectCode),
      'the detector must emit the injector defect code',
    );
    assert.equal(record.family, injectors.find((i) => i.id === record.injectorId).family);
    assert.equal(record.defectCode, injectors.find((i) => i.id === record.injectorId).defectCode);
  }

  // Family breakdown is derived from the same three cases.
  for (const family of ['numerical', 'scope', 'reporting']) {
    const entry = suite.summary.families[family];
    assert.ok(entry, `family ${family} must appear in the summary`);
    assert.equal(entry.injected, 1);
    assert.equal(entry.detected, 1);
    assert.equal(entry.recall, 1);
    assert.equal(entry.cleanFalsePositives, 0);
  }

  // The clean snapshot is a value input, never mutated by the suite.
  assert.equal(sha256(CLEAN_ARTIFACT), suite.cases[0].cleanHash, 'clean snapshot must stay immutable');
  assert.equal(
    suite.cases.filter((c) => c.cleanHash === sha256(CLEAN_ARTIFACT)).length,
    injectors.length,
    'every case must judge the same clean snapshot',
  );

  // External ablation: one call per defect, metadata only, no artifact text.
  assert.equal(reviewerCalls.length, injectors.length, 'ablation reviewer must be called once per defect');
  const metadataKeys = ['defectCode', 'family', 'injectedHash', 'injectorId'];
  for (const call of reviewerCalls) {
    assert.deepEqual(
      Object.keys(call).sort(),
      [...metadataKeys].sort(),
      'the reviewer must receive only defect metadata',
    );
    assert.equal(
      call.injectedHash,
      sha256(expectedInjected[call.injectorId]),
      'the reviewer must receive the injected-copy hash',
    );
    for (const value of Object.values(call)) {
      assert.ok(typeof value === 'string' && value.length > 0);
      assert.ok(!String(value).includes('AUC 0.998'), 'artifact text must not cross the reviewer boundary');
      assert.ok(!String(value).includes('STARD 2015'), 'artifact text must not cross the reviewer boundary');
    }
  }
  assert.equal(suite.ablation.total, injectors.length);
  assert.equal(suite.ablation.detected, 1, 'ablation recall must reflect the supplied reviewer only');
  assert.equal(suite.ablation.recall, 1 / injectors.length);

  // Run package: command, lowercase determinism classes, content hashes, limits.
  assert.equal(suite.runPackage.runId, 'independent-runtime');
  assert.equal(suite.runPackage.command, 'node independent.mjs --runtimeCheck');
  assert.equal(suite.runPackage.inputHashes.cleanArtifact, sha256(CLEAN_ARTIFACT));
  assert.ok(
    Object.values(suite.runPackage.outputHashes).includes(sha256(JSON.stringify(suite.summary))),
    'the run package must hash the reported summary state',
  );
  for (const hash of Object.values(suite.runPackage.outputHashes)) {
    assert.match(hash, /^[0-9a-f]{64}$/);
  }
  assert.equal(
    suite.runPackage.components.length,
    injectors.length + detectors.length + 1,
    'injector, detector and ablation components must all be listed',
  );
  const classes = suite.runPackage.components.map((c) => c.determinismClass);
  assert.equal(classes.filter((c) => c === 'deterministic').length, injectors.length + detectors.length);
  assert.equal(classes.filter((c) => c === 'prose-probe').length, 1);
  assert.ok(classes.every((c) => c === c.toLowerCase()), 'determinism classes are lowercase vocabulary');
  assert.ok(suite.runPackage.limitations.length > 0);
  assert.ok(
    suite.runPackage.limitations.every((line) => typeof line === 'string' && line.length > 0),
  );

  // Without a reviewer there is no ablation channel and no prose-probe component.
  const noAblation = service.runSeededDefectSuite({
    cleanArtifact: CLEAN_ARTIFACT,
    injectors,
    detectors,
    runId: 'independent-no-ablation',
  });
  assert.equal(noAblation.ablation, null);
  assert.equal(noAblation.runPackage.components.length, injectors.length + detectors.length);
  assert.equal(
    noAblation.runPackage.components.filter((c) => c.determinismClass === 'prose-probe').length,
    0,
  );

  // Input sensitivity: a detector that stops firing changes the real outcome.
  const weaker = service.runSeededDefectSuite({
    cleanArtifact: CLEAN_ARTIFACT,
    injectors,
    detectors: detectors.map((d) => (d.family === 'scope' ? { ...d, detect: () => [] } : d)),
    runId: 'independent-weaker',
  });
  assert.equal(weaker.summary.detected, injectors.length - 1, 'changed detector state must change recall');
  assert.equal(weaker.summary.recall, (injectors.length - 1) / injectors.length);
  assert.equal(weaker.summary.families.scope.detected, 0);
  assert.equal(weaker.summary.families.scope.recall, 0);

  // Counterexamples: clean false positive, blind detector, wrong code specificity.
  const noisy = service.runInjectionCase({
    injector: injectors[0],
    detector: { id: 'det-noisy', family: 'numerical', detect: () => ['CI_DRIFT'] },
    cleanArtifact: CLEAN_ARTIFACT,
  });
  assert.equal(noisy.cleanFalsePositive, true, 'a detector firing on clean input must be recorded');

  const blind = service.runInjectionCase({
    injector: injectors[0],
    detector: { id: 'det-blind', family: 'numerical', detect: () => [] },
    cleanArtifact: CLEAN_ARTIFACT,
  });
  assert.equal(blind.detected, false, 'a detector that never fires must not receive recall credit');
  assert.equal(blind.cleanFalsePositive, false);

  const wrongCode = service.runInjectionCase({
    injector: injectors[0],
    detector: { id: 'det-other-code', family: 'numerical', detect: () => ['OTHER_CODE'] },
    cleanArtifact: CLEAN_ARTIFACT,
  });
  assert.equal(wrongCode.detected, false, 'recall must require the exact defect code');

  const mixed = service.summarizeCases([
    { family: 'numerical', detected: true, cleanFalsePositive: false },
    { family: 'numerical', detected: false, cleanFalsePositive: false },
    { family: 'reporting', detected: true, cleanFalsePositive: true },
  ]);
  assert.equal(mixed.total, 3);
  assert.equal(mixed.detected, 2);
  assert.equal(mixed.recall, 2 / 3);
  assert.equal(mixed.cleanFalsePositives, 1);
  assert.equal(mixed.families.numerical.recall, 1 / 2);
  assert.equal(mixed.families.reporting.cleanFalsePositives, 1);
  assert.equal(service.summarizeCases([]).recall, null);

  // Malformed harness inputs must fail loudly instead of weakening the benchmark.
  assert.throws(
    () =>
      service.runInjectionCase({
        injector: { id: 'noop', family: 'numerical', defectCode: 'CI_DRIFT', apply: (t) => t },
        detector: detectors[0],
        cleanArtifact: CLEAN_ARTIFACT,
      }),
    /did not modify/,
  );
  assert.throws(
    () =>
      service.runInjectionCase({
        injector: injectors[0],
        detector: detectors[0],
        cleanArtifact: '',
      }),
    TypeError,
  );
  assert.throws(
    () =>
      service.runInjectionCase({
        injector: { ...injectors[0], apply: () => 42 },
        detector: detectors[0],
        cleanArtifact: CLEAN_ARTIFACT,
      }),
    TypeError,
  );
  assert.throws(
    () =>
      service.runInjectionCase({
        injector: injectors[0],
        detector: { id: 'det-bad', family: 'numerical', detect: () => 'CI_DRIFT' },
        cleanArtifact: CLEAN_ARTIFACT,
      }),
    TypeError,
  );
  assert.throws(
    () =>
      service.runSeededDefectSuite({
        cleanArtifact: CLEAN_ARTIFACT,
        injectors,
        detectors: [detectors[0]],
        runId: 'missing-family',
      }),
    /no detector registered/,
  );
  assert.throws(() => service.runAblation({ cases: [], reviewer: null }), TypeError);
  assert.throws(
    () =>
      service.runAblation({
        cases: [{ injectorId: 'a', defectCode: 'CI_DRIFT', family: 'numerical', injectedHash: sha256('a') }],
        reviewer: () => 'not-an-array',
      }),
    TypeError,
  );
  assert.throws(
    () =>
      service.buildRunPackage({
        runId: 'bad-class',
        command: 'x',
        components: [{ id: 'c', determinismClass: 'made-up' }],
        inputs: {},
        outputs: {},
        limitations: [],
      }),
    TypeError,
    'an unknown determinism class must be rejected',
  );
  assert.throws(
    () =>
      service.buildRunPackage({
        runId: 'missing-limits',
        command: 'x',
        components: [],
        inputs: {},
        outputs: {},
      }),
    TypeError,
    'limitations are part of the self-describing package',
  );
  const humanAdjudicated = service.buildRunPackage({
    runId: 'human-adjudicated-allowed',
    command: 'x',
    components: [{ id: 'reviewer', determinismClass: 'human-adjudicated' }],
    inputs: { artifact: CLEAN_ARTIFACT },
    outputs: { summary: 'ok' },
    limitations: ['no prevalence'],
  });
  assert.equal(humanAdjudicated.inputHashes.artifact, sha256(CLEAN_ARTIFACT));

  // record(): the caller's evaluation feedback is retained, not silently dropped.
  assert.throws(() => service.record(null), TypeError);
  const recorded = service.record({ kind: 'runtime-probe', note: 'independent' });
  assert.equal(typeof recorded, 'number');
  assert.ok(
    service.observations().some((entry) => entry.kind === 'runtime-probe'),
    'record() must retain the feedback entry',
  );

  // Real session event stream: one legally closed turn (turn/start -> turn/end,
  // no step) must be observed by the plugin's session/event subscription.
  const cwd = typeof ctx.session?.header?.cwd === 'string' ? ctx.session.header.cwd : process.cwd();
  const session = ctx.sessions.create(undefined, { meta: { cwd } });
  assert.ok(
    session && typeof session.id === 'string' && typeof session.append === 'function',
    'real DSH session must be created',
  );
  const baseline = service.observations().filter((entry) => entry.sessionId === session.id);
  assert.equal(baseline.length, 0, 'a fresh session must have no feedback records yet');

  session.append('turn/start', { turn: 0 });
  const closed = session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const observed = service.observations();
  assert.ok(observed.length > baseline.length, 'the plugin must record real session events');
  const mine = observed.filter((entry) => entry.sessionId === session.id);
  const turnEnds = mine.filter((entry) => entry.type === 'turn/end');
  assert.equal(turnEnds.length, 1, 'exactly one real turn/end must be observed');
  assert.equal(turnEnds[0].turn, 0, 'the turn number must come from event.data, not the wrapper');
  assert.equal(turnEnds[0].seq, closed.seq, 'the recorded seq must be the host-assigned turn/end seq');
  assert.ok(
    mine.every((entry) => entry.type === 'turn/end' || entry.type === 'step/end'),
    'only turn/end and step/end carry gate feedback',
  );

  // observations() is a snapshot copy, not the live internal array.
  const snapshot = service.observations();
  snapshot.push({ sessionId: 'injected', type: 'turn/end' });
  assert.equal(service.observations().length, observed.length, 'observations() must return a copy');
}

/**
 * Integration layer: a fresh real Profile runs one real Agent turn with a fixed
 * deterministic response. The real service produces the evaluation state that
 * becomes the task input, and afterwards the plugin's feedback channel must hold
 * the real turn/step observations; the persisted log is replay-read through the
 * native sessionQuery contract.
 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', 'Entry role must remain evaluationFeedback');
  const service = requireService(ctx, assert);
  assert.equal(typeof runTask, 'function', 'the host must provide runTask');
  assert.equal(
    typeof ctx.sessionQuery?.readSession,
    'function',
    'native ctx.sessionQuery.readSession is required for replay validation',
  );
  for (const marker of INJECTED_MARKERS) {
    assert.ok(!CLEAN_ARTIFACT.includes(marker), `clean fixture must not contain "${marker}"`);
  }

  const { injectors, detectors } = buildFixtures();
  const reviewerCalls = [];
  const reviewer = (record) => {
    reviewerCalls.push(record);
    return record.defectCode === 'PROGNOSTIC_CLAIM_OVERREACH' ? ['PROGNOSTIC_CLAIM_OVERREACH'] : [];
  };

  // Real service call #1: the gate state that drives the task input.
  const suite = service.runSeededDefectSuite({
    cleanArtifact: CLEAN_ARTIFACT,
    injectors,
    detectors,
    reviewer,
    runId: 'independent-integration',
    command: 'runTask:evaluation-feedback',
  });
  assert.equal(suite.cases.length, injectors.length);
  assert.equal(suite.summary.detected, injectors.length, 'the real gates must recover every injected defect');
  assert.equal(suite.summary.recall, 1);
  assert.equal(suite.summary.cleanFalsePositives, 0, 'the matched clean copy must stay clean');
  assert.equal(reviewerCalls.length, injectors.length, 'one external review per defect');
  assert.equal(suite.ablation.detected, 1, 'the ablation is the caller-supplied reviewer only');
  assert.equal(suite.ablation.recall, 1 / injectors.length);
  for (const call of reviewerCalls) {
    for (const value of Object.values(call)) {
      assert.ok(!String(value).includes('AUC 0.998'), 'artifact text must stay out of the ablation channel');
    }
  }
  assert.equal(suite.runPackage.inputHashes.cleanArtifact, sha256(CLEAN_ARTIFACT));
  assert.ok(
    Object.values(suite.runPackage.outputHashes).includes(sha256(JSON.stringify(suite.summary))),
    'the run package must hash the reported state that becomes task input',
  );
  const classes = suite.runPackage.components.map((c) => c.determinismClass);
  assert.equal(classes.filter((c) => c === 'prose-probe').length, 1);
  assert.ok(classes.every((c) => c === c.toLowerCase()));

  // A different real state must produce a different observable outcome.
  const weaker = service.runSeededDefectSuite({
    cleanArtifact: CLEAN_ARTIFACT,
    injectors,
    detectors: detectors.map((d) => (d.family === 'scope' ? { ...d, detect: () => [] } : d)),
    runId: 'independent-integration-weaker',
  });
  assert.equal(weaker.summary.detected, injectors.length - 1);
  const gateRecall = `${suite.summary.detected}/${suite.summary.total}`;
  const weakerRecall = `${weaker.summary.detected}/${weaker.summary.total}`;
  assert.notEqual(gateRecall, weakerRecall, 'the two real gate states must differ');

  // Task input is derived from the real service output; the fixed prompt keeps
  // the paper's lowercase vocabulary ("deterministic").
  const token = 'gate-package independent-integration';
  const prompt = [
    'Apply the deterministic seeded-defect evaluation to the current manuscript artifact.',
    `Run package: ${token}.`,
    `The deterministic gate suite reports recall ${gateRecall} with ${suite.summary.cleanFalsePositives} clean false positives.`,
    `The caller-supplied single-prompt reviewer reports recall ${`${suite.ablation.detected}/${suite.ablation.total}`}.`,
    'Reply with both recall figures.',
  ].join('\n');
  const reply = `deterministic recall ${gateRecall}; reviewer recall ${suite.ablation.detected}/${suite.ablation.total}.`;

  let sessionId = null;
  let cwd = null;

  const turn = await runTask({
    prompt,
    responses: [reply],
    before: (agent) => {
      assert.ok(agent && agent.session, 'before() must receive the real Agent');
      assert.equal(typeof agent.session.id, 'string', 'the real Agent must own a session');
      sessionId = agent.session.id;
      assert.equal(typeof agent.session.header?.cwd, 'string', 'the real session must expose its cwd');
      cwd = agent.session.header.cwd;
      const prior = service.observations().filter((entry) => entry.sessionId === sessionId);
      assert.equal(prior.length, 0, 'a fresh Agent session must have no prior gate observations');
      const count = service.record({
        kind: 'task-input',
        runId: 'independent-integration',
        sessionId,
        gateRecall,
        ablationRecall: `${suite.ablation.detected}/${suite.ablation.total}`,
      });
      assert.ok(count >= 1, 'the evaluation service must retain the task input record');
    },
    after: (agent, { requests, events } = {}) => {
      assert.ok(agent && agent.session && agent.session.id === sessionId, 'after() must receive the same Agent');
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'real model requests are required');
      assert.ok(Array.isArray(events) && events.length > 0, 'real session events are required');

      // Model-visible text: only content text blocks of the selected request messages.
      const requestTexts = requests.map((request) =>
        (Array.isArray(request.messages) ? request.messages : [])
          .map((message) => messageContentText(message.content))
          .join('\n'),
      );
      const joined = requestTexts.join('\n');
      assert.ok(
        joined.includes('deterministic seeded-defect evaluation'),
        'the fixed task prompt must be visible to the model',
      );
      assert.ok(joined.includes(`recall ${gateRecall}`), 'the real gate state must reach the model request');
      assert.ok(
        joined.includes(`reviewer reports recall ${suite.ablation.detected}/${suite.ablation.total}`),
        'the real ablation state must reach the model request',
      );
      assert.ok(!joined.includes(`recall ${weakerRecall}`), 'the request must carry the actual state, not another');
      const tokenCounts = requestTexts.map((text) => text.split(token).length - 1);
      assert.ok(tokenCounts.some((n) => n === 1), 'the task prompt must appear once in a single request');
      assert.ok(tokenCounts.every((n) => n <= 1), 'the task prompt must not be duplicated in one request');

      // Complete native lifecycle: turn/start -> step/start -> assistant -> step/end -> turn/end.
      const turnStarts = events.filter((event) => event.type === 'turn/start');
      const turnEnds = events.filter((event) => event.type === 'turn/end');
      const stepStarts = events.filter((event) => event.type === 'step/start');
      const stepEnds = events.filter((event) => event.type === 'step/end');
      assert.equal(turnStarts.length, 1, 'one turn must have opened');
      assert.equal(turnEnds.length, 1, 'one turn must have closed');
      const turn = turnStarts[0].data.turn;
      assert.equal(turnEnds[0].data.turn, turn, 'turn numbers must agree between start and end');
      assert.equal(turnEnds[0].data.reason.kind, 'completed', 'the host turn must complete normally');
      assert.ok(stepStarts.length >= 1 && stepEnds.length >= 1, 'a real model step must be logged');
      for (const start of stepStarts) {
        assert.ok(
          stepEnds.some((end) => end.data.turn === turn && end.data.step === start.data.step),
          'every step/start must be closed by a matching step/end',
        );
      }
      assert.ok(events.indexOf(turnEnds[0]) > events.indexOf(stepEnds[0]), 'the step must close before the turn');

      const assistantEvents = events.filter((event) => event.type === 'assistant/message');
      assert.equal(assistantEvents.length, 1, 'one deterministic response must be committed as one assistant message');
      const assistantText = blocksText(assistantEvents[0].data.message.content);
      assert.ok(assistantText.length > 0, 'the assistant message must carry model-visible text');
      assert.ok(
        assistantText.includes(`deterministic recall ${gateRecall}`),
        'the service-derived gate state must be the assistant output',
      );
      assert.ok(
        assistantText.includes(`reviewer recall ${suite.ablation.detected}/${suite.ablation.total}`),
        'the service-derived ablation state must be the assistant output',
      );

      const userTexts = events
        .filter((event) => event.type === 'user/message')
        .map((event) => blocksText(event.data.content));
      assert.ok(
        userTexts.some((text) => text.includes(token)),
        'the task prompt must be persisted as a real user/message',
      );

      // The plugin's feedback channel must have observed this very turn/step.
      const observed = service.observations().filter((entry) => entry.sessionId === sessionId);
      const observedTurnEnds = observed.filter((entry) => entry.type === 'turn/end');
      assert.equal(
        observedTurnEnds.length,
        turnEnds.length,
        'the plugin must observe exactly the real turn/end events',
      );
      assert.deepEqual(
        observedTurnEnds.map((entry) => entry.turn).sort(),
        turnEnds.map((event) => event.data.turn).sort(),
        'observed turns must be the real turns',
      );
      assert.ok(
        observedTurnEnds.length >= 1 && typeof observedTurnEnds[0].seq === 'number',
        'observed records must carry the host seq',
      );
      const observedStepEnds = observed.filter((entry) => entry.type === 'step/end');
      if (stepEnds.length > 0) {
        assert.ok(observedStepEnds.length >= 1, 'the plugin must observe the real step/end events');
        for (const entry of observedStepEnds) {
          assert.ok(
            stepEnds.some((end) => end.data.turn === entry.turn && end.data.step === entry.step),
            'observed step/end must correspond to a real committed step',
          );
        }
      }
      assert.ok(
        observed.some((entry) => entry.kind === 'task-input' && entry.runId === 'independent-integration'),
        'the task-input feedback record must be retained',
      );
    },
  });

  assert.ok(turn && Array.isArray(turn.requests) && turn.requests.length >= 1, 'runTask must return model requests');
  assert.ok(Array.isArray(turn.events) && turn.events.length > 0, 'runTask must return session events');
  assert.equal(typeof sessionId, 'string', 'the real Agent session must be known');
  assert.equal(typeof cwd, 'string', 'the real session cwd must be known');

  // Native replay: read the persisted log back through the SDK contract and
  // confirm the same assistant output and completed turn are durable.
  const snapshot = await ctx.sessionQuery.readSession(sessionId);
  assert.ok(snapshot && Array.isArray(snapshot.events), 'readSession must return a replay-validated event log');
  assert.equal(snapshot.session?.id, sessionId, 'the replay header must identify the same session');
  const replayedAssistant = snapshot.events
    .filter((event) => event.type === 'assistant/message')
    .map((event) => blocksText(event.data.message.content));
  assert.ok(
    replayedAssistant.some((text) => text.includes(`deterministic recall ${gateRecall}`)),
    'the service-derived assistant output must survive native replay',
  );
  const replayedTurnEnds = snapshot.events.filter((event) => event.type === 'turn/end');
  assert.equal(replayedTurnEnds.length, 1, 'the completed turn must be durable in the persisted log');
  assert.equal(replayedTurnEnds[0].data.reason.kind, 'completed');
  const replayedUser = snapshot.events
    .filter((event) => event.type === 'user/message')
    .map((event) => blocksText(event.data.content));
  assert.ok(
    replayedUser.some((text) => text.includes(token)),
    'the task input must be durable in the persisted log',
  );
}