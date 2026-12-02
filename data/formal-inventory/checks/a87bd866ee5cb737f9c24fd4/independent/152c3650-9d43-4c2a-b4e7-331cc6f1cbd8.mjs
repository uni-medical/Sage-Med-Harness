// LOCKED: false
// Independent behavioural acceptance for the evaluationFeedback entry.
// Only real host services installed in the current Profile are used; no imports
// from the plugin source, no fake ctx, no pure-function copies.

const SERVICE_NAME = 'aegisEvalFeedback';

const close = (a, b, eps = 1e-9) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= eps;
function expectClose(assert, actual, expected, msg) {
  assert.ok(close(actual, expected), `${msg}: expected ${expected}, got ${actual}`);
}
const normalizeLine = (line) => line.replace(/\s+/g, ' ').trim();

function getService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'real ctx is required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get must exist to read registered services');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `installed plugin must register the "${SERVICE_NAME}" service`);
  return service;
}

function assertServiceApi(service, assert) {
  for (const method of ['eventCount', 'runAblation', 'recordAgreement', 'freezeBaseline', 'recordTiming', 'recordCompleteMatch', 'recordAlpha', 'recordEdits', 'snapshot']) {
    assert.equal(typeof service[method], 'function', `evaluation service must expose ${method}()`);
  }
}

/* Fixtures are shared with precheck.mjs, whose independent derivation is frozen. */
const baselinePairs = [
  { gold: 'grade1', pred: 'grade1' },
  { gold: 'grade1', pred: 'grade1' },
  { gold: 'grade1', pred: 'grade0' },
  { gold: 'grade0', pred: 'grade0' },
  { gold: 'grade0', pred: 'grade0' },
  { gold: 'grade2', pred: 'grade2' },
  { gold: 'grade2', pred: 'grade1' },
  { gold: 'grade0', pred: 'grade0' },
];
const consensusPairs = [
  { gold: 'grade1', pred: 'grade1' },
  { gold: 'grade1', pred: 'grade1' },
  { gold: 'grade1', pred: 'grade1' },
  { gold: 'grade0', pred: 'grade0' },
  { gold: 'grade0', pred: 'grade0' },
  { gold: 'grade2', pred: 'grade2' },
  { gold: 'grade2', pred: 'grade2' },
  { gold: 'grade0', pred: 'grade0' },
];
const baselineAgreementBatch = [
  ...Array.from({ length: 6 }, () => ({ label: 'grade', model: '2', human: '2' })),
  ...Array.from({ length: 3 }, () => ({ label: 'certainty', model: 'high', human: 'high' })),
  { label: 'certainty', model: 'high', human: 'low' },
];
const driftedAgreementBatch = [
  ...Array.from({ length: 3 }, () => ({ label: 'grade', model: '2', human: '2' })),
  ...Array.from({ length: 3 }, () => ({ label: 'grade', model: '2', human: '3' })),
  ...Array.from({ length: 3 }, () => ({ label: 'certainty', model: 'high', human: 'high' })),
  { label: 'certainty', model: 'high', human: 'low' },
];
const timingObservations = [
  { participant: 'p1', condition: 'manual', seconds: 300 },
  { participant: 'p1', condition: 'assisted', seconds: 180 },
  { participant: 'p2', condition: 'manual', seconds: 420 },
  { participant: 'p2', condition: 'assisted', seconds: 240 },
  { participant: 'p3', condition: 'manual', seconds: 540 },
];
const matchNotes = [
  { noteId: 'n1', gold: { a: '1', b: '2' }, pred: { a: '1', b: '2' } },
  { noteId: 'n2', gold: { a: '1', b: '2' }, pred: { a: '1', b: '3' } },
  { noteId: 'n3', gold: { a: '1' }, pred: { a: '1' } },
  { noteId: 'n4', gold: { a: '1' }, pred: { a: '1', b: '2' } },
];
const editRows = [
  { label: 'grade', suggested: '2', final: '3' },
  { label: 'grade', suggested: '2', final: '2' },
  { label: 'grade', suggested: '3', final: '4' },
  { label: 'attr', suggested: 'yes', final: 'no' },
];

/** Real service behaviour in the installed Profile: real session events + all three evaluation layers. */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback');
  const service = getService(ctx, assert);
  assertServiceApi(service, assert);

  /* 1. The plugin observes real DSH session events through ctx.on('session/event'). */
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create must be a real host service');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'a real session must be created');
  const countBefore = service.eventCount();
  assert.equal(typeof countBefore, 'number', 'eventCount() must return the observed tally');
  session.append('user/message', {
    id: 'check-user-message-1',
    role: 'user',
    content: [{ type: 'text', text: '评测批次 A：人工判定已提交。' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  session.append('user/message', {
    id: 'check-user-message-2',
    role: 'user',
    content: [{ type: 'text', text: '评测批次 B：人工判定已提交。' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  const countAfter = service.eventCount();
  assert.ok(
    countAfter >= countBefore + 2,
    `each real session event must be observed (before=${countBefore}, after=${countAfter})`,
  );
  assert.equal(service.snapshot().eventCount, countAfter, 'snapshot must report the same observed tally');

  /* 2. Layer 1: offline metrics and single-pass vs multi-run consensus ablation. */
  const ablation = service.runAblation(baselinePairs, consensusPairs);
  assert.equal(ablation.baseline.total, 8, 'ablation must score the held-out gold pairs');
  expectClose(assert, ablation.baseline.perLabel.grade0.precision, 0.75, 'baseline grade0 precision');
  expectClose(assert, ablation.baseline.perLabel.grade0.recall, 1, 'baseline grade0 recall');
  expectClose(assert, ablation.baseline.perLabel.grade0.f1, 6 / 7, 'baseline grade0 F1');
  expectClose(assert, ablation.baseline.perLabel.grade1.f1, 2 / 3, 'baseline grade1 F1');
  expectClose(assert, ablation.baseline.perLabel.grade2.precision, 1, 'baseline grade2 precision');
  expectClose(assert, ablation.baseline.perLabel.grade2.recall, 0.5, 'baseline grade2 recall');
  expectClose(assert, ablation.baseline.macro.f1, 0.7301587301587301, 'baseline macro F1');
  expectClose(assert, ablation.baseline.accuracy, 0.75, 'baseline accuracy');
  expectClose(assert, ablation.consensus.macro.f1, 1, 'consensus macro F1');
  expectClose(assert, ablation.consensus.accuracy, 1, 'consensus accuracy');
  expectClose(assert, ablation.macroDeltaF1, 0.2698412698412699, 'macro F1 delta');
  expectClose(assert, ablation.perLabel.grade2.deltaF1, 1 / 3, 'grade2 delta');
  expectClose(assert, ablation.perLabel.grade0.deltaF1, 1 / 7, 'grade0 delta');

  const reversed = service.runAblation(consensusPairs, baselinePairs);
  expectClose(assert, reversed.macroDeltaF1, -0.2698412698412699, 'reversed ablation must flip the delta sign');
  expectClose(assert, reversed.perLabel.grade2.deltaF1, -1 / 3, 'reversed per-label delta must be negative');

  /* 3. Layer 2: agreement/override rates and drift against a frozen baseline. */
  const first = service.recordAgreement(baselineAgreementBatch);
  assert.equal(first.stats.total, 10, 'agreement must count every human determination');
  expectClose(assert, first.stats.agreementRate, 0.9, 'baseline agreement rate');
  expectClose(assert, first.stats.overrideRate, 0.1, 'baseline override rate');
  expectClose(assert, first.stats.perLabel.grade.agreementRate, 1, 'baseline grade agreement');
  expectClose(assert, first.stats.perLabel.certainty.agreementRate, 0.75, 'baseline certainty agreement');
  expectClose(assert, first.stats.perLabel.certainty.overrideRate, 0.25, 'baseline certainty override');
  assert.equal(first.drift.drifted, false, 'first batch cannot drift from itself');

  const frozen = service.freezeBaseline();
  expectClose(assert, frozen.agreementRate, 0.9, 'freezeBaseline must capture the recorded snapshot');

  const second = service.recordAgreement(driftedAgreementBatch);
  expectClose(assert, second.stats.agreementRate, 0.6, 'current agreement rate');
  expectClose(assert, second.stats.overrideRate, 0.4, 'current override rate');
  expectClose(assert, second.stats.perLabel.grade.agreementRate, 0.5, 'current grade agreement');
  expectClose(assert, second.drift.perLabel.grade.drop, 0.5, 'per-label agreement drop');
  expectClose(assert, second.drift.perLabel.certainty.drop, 0, 'stable label must not register a drop');
  expectClose(assert, second.drift.maxLabelDrop, 0.5, 'max label drop');
  expectClose(assert, second.drift.overallDrop, 0.3, 'overall agreement drop');
  assert.equal(typeof second.drift.threshold, 'number', 'drift must report its configured threshold');
  assert.ok(second.drift.threshold >= 0 && Number.isFinite(second.drift.threshold), 'drift threshold must be finite and non-negative');
  assert.equal(second.drift.drifted, true, 'a 0.5 label drop must raise the drift signal');
  assert.equal(
    second.drift.drifted,
    (second.drift.maxLabelDrop > second.drift.threshold) || (second.drift.overallDrop > second.drift.threshold),
    'drift flag must agree with its own drop/threshold fields',
  );
  expectClose(assert, service.snapshot().baselineAgreement.agreementRate, 0.9, 'frozen baseline must not be overwritten by current data');
  expectClose(assert, service.snapshot().lastAgreement.agreementRate, 0.6, 'last agreement must reflect the current batch');

  const recovered = service.recordAgreement(baselineAgreementBatch);
  assert.equal(recovered.drift.drifted, false, 'recovered agreement must clear the drift signal');
  expectClose(assert, recovered.drift.overallDrop, 0, 'recovered batch has no drop');
  expectClose(assert, service.snapshot().baselineAgreement.agreementRate, 0.9, 'baseline stays frozen across batches');

  /* 4. Layer 3a: paired timing accounting. */
  const timing = service.recordTiming(timingObservations);
  assert.equal(timing.manual.n, 3, 'manual observation count');
  assert.equal(timing.assisted.n, 2, 'assisted observation count');
  expectClose(assert, timing.manual.median, 420, 'manual median seconds');
  expectClose(assert, timing.manual.mean, 420, 'manual mean seconds');
  expectClose(assert, timing.assisted.median, 210, 'assisted median seconds');
  expectClose(assert, timing.assisted.mean, 210, 'assisted mean seconds');
  assert.equal(timing.pairedParticipants, 2, 'only participants in both conditions are paired');
  expectClose(assert, timing.pairedMeanDeltaSeconds, -150, 'paired mean delta');
  expectClose(assert, timing.pairedMedianDeltaSeconds, -150, 'paired median delta');

  /* 5. Layer 3b: complete-match accuracy (all labels must match, key union). */
  const match = service.recordCompleteMatch(matchNotes);
  assert.equal(match.total, 4, 'complete-match note count');
  assert.equal(match.matches, 2, 'complete-match count');
  expectClose(assert, match.accuracy, 0.5, 'complete-match accuracy');

  /* 6. Layer 3c: Krippendorff ordinal alpha. */
  expectClose(assert, service.recordAlpha([[1, 1], [2, 2], [3, 3]]).alpha, 1, 'perfect agreement alpha');
  expectClose(assert, service.recordAlpha([[1, 1], [2, 2], [3, 3], [1, 2]]).alpha, 0.76, 'mixed ordinal alpha');
  expectClose(assert, service.recordAlpha([[1, 1], [2, 2], [3, 3], [1, 3]]).alpha, 1 / 3, 'second ordinal alpha');
  expectClose(assert, service.snapshot().lastAlpha.alpha, 1 / 3, 'snapshot must expose the latest alpha');

  /* 7. Layer 3d: audit trail of human edits. */
  const audit = service.recordEdits(editRows);
  assert.equal(audit.total, 4, 'audit edit count');
  assert.equal(audit.changed, 3, 'audit changed count');
  expectClose(assert, audit.changeRate, 0.75, 'audit change rate');
  expectClose(assert, audit.perLabel.grade.changeRate, 2 / 3, 'grade change rate');
  expectClose(assert, audit.perLabel.attr.changeRate, 1, 'attr change rate');
  const emptyAudit = service.recordEdits([]);
  assert.equal(emptyAudit.total, 0, 'empty audit total');
  expectClose(assert, emptyAudit.changeRate, 0, 'empty audit change rate');

  /* 8. Rejection paths: malformed inputs must throw, not silently pass. */
  let agreementThrew = false;
  try {
    service.recordAgreement([{ label: 'grade', model: 1, human: 'a' }]);
  } catch (error) {
    agreementThrew = error instanceof TypeError;
  }
  assert.equal(agreementThrew, true, 'non-string model value must be rejected');
  let timingThrew = false;
  try {
    service.recordTiming([{ participant: 'p1', condition: 'manual', seconds: -1 }]);
  } catch (error) {
    timingThrew = error instanceof TypeError;
  }
  assert.equal(timingThrew, true, 'negative timing must be rejected');

  const finalSnapshot = service.snapshot();
  assert.equal(typeof finalSnapshot.eventCount, 'number', 'snapshot must include the observed event count');
  expectClose(assert, finalSnapshot.lastCompleteMatch.accuracy, 0.5, 'snapshot must expose complete-match accuracy');
  expectClose(assert, finalSnapshot.lastTiming.pairedMeanDeltaSeconds, -150, 'snapshot must expose the paired timing delta');
  return { entryId, role, ok: true };
}

/** Fresh real Profile: real Agent turn, real tool execution, and the plugin observing that turn. */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask driver');
  const service = getService(ctx, assert);
  assertServiceApi(service, assert);

  const state = { baselineDrift: null, beforeCount: 0 };
  const result = await runTask({
    prompt: '在本目录执行一次评测批次记录命令，并报告该批次结果。',
    responses: [
      { tool: 'bash', arguments: { description: 'Print evaluation batch marker', command: 'printf "aegis-batch-ok\\n"' } },
      '评测批次已记录：aegis-batch-ok。',
    ],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'runTask must expose a real Agent with a real session');
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'real tool definitions must be available');
      const bash = definitions.find((definition) => definition && definition.name === 'bash');
      assert.ok(bash, 'the native bash tool must be available for the real turn');
      const parameters = bash.parameters || {};
      const properties = parameters.properties || {};
      assert.ok(properties.command, 'bash tool must declare a command parameter');
      assert.ok(properties.description, 'bash tool must declare a description parameter');
      assert.ok(Array.isArray(parameters.required), 'bash tool must declare a top-level required array');
      assert.ok(parameters.required.includes('command') && parameters.required.includes('description'), 'bash command and description must both be required');

      // Task input set through the real evaluation service: freeze today's agreement baseline.
      service.recordAgreement(baselineAgreementBatch);
      service.freezeBaseline();
      state.baselineDrift = service.snapshot().lastDrift;
      state.beforeCount = service.eventCount();
    },
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'the real turn must produce model requests');
  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'the real turn must produce session events');

  const firstRequest = result.requests[0];
  const userText = firstRequest.messages
    .filter((message) => message && message.role === 'user' && Array.isArray(message.content))
    .flatMap((message) => message.content.filter((block) => block && block.type === 'text').map((block) => block.text))
    .join('\n');
  const promptLines = userText.split(/\r?\n/).map(normalizeLine);
  assert.ok(promptLines.some((line) => line.includes('评测批次')), 'the model request must carry the real task prompt');

  const toolEvents = result.events.filter((event) => event && typeof event.type === 'string' && event.type.includes('tool'));
  assert.ok(toolEvents.length > 0, 'the real turn must record tool events');
  assert.ok(
    toolEvents.some((event) => JSON.stringify(event).includes('aegis-batch-ok')),
    'the bash command output must appear in a recorded tool event',
  );
  assert.ok(!JSON.stringify(toolEvents).includes('DSH_MED_TASK_FAILURE'), 'tool events must not report a task failure marker');

  const messageEvents = result.events.filter((event) => event && (event.type === 'user/message' || event.type === 'assistant/message'));
  assert.ok(messageEvents.length >= 1, 'the turn must contain real message events');
  const observedGrowth = service.eventCount() - state.beforeCount;
  assert.ok(observedGrowth >= messageEvents.length, `plugin must observe the turn's real session events (observed=${observedGrowth}, messages=${messageEvents.length})`);

  assert.ok(state.baselineDrift, 'a frozen drift baseline must exist before the turn');
  assert.equal(state.baselineDrift.drifted, false, 'the frozen baseline alone must not signal drift');

  const drifted = service.recordAgreement(driftedAgreementBatch);
  assert.equal(drifted.drift.drifted, true, 'post-turn evaluation must flag the real agreement drop');
  expectClose(assert, drifted.drift.perLabel.grade.drop, 0.5, 'post-turn grade drop');
  expectClose(assert, service.snapshot().baselineAgreement.agreementRate, 0.9, 'frozen baseline must survive the turn');
  const recovered = service.recordAgreement(baselineAgreementBatch);
  assert.equal(recovered.drift.drifted, false, 'restored agreement must clear the feedback flag');

  const probeSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(probeSession && typeof probeSession.append === 'function', 'a real probe session must be created');
  const probeBefore = service.eventCount();
  probeSession.append('user/message', {
    id: 'check-integration-message-1',
    role: 'user',
    content: [{ type: 'text', text: '评测批次 C：人工判定已提交。' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  assert.ok(service.eventCount() >= probeBefore + 1, 'plugin must observe a fresh real session event after the turn');

  return { entryId, role, ok: true };
}