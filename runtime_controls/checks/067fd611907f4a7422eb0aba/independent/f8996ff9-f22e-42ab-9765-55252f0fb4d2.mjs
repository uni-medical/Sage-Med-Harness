// LOCKED: false
/**
 * Independent DSH acceptance for entry `evaluationFeedback`.
 *
 * Source: Goldblum et al., "Human–artificial intelligence collaboration for
 * comanaging epilepsy in real time", Nat Med 32 (2026) 4280–4288. The Methods
 * sections "Patient-in-the-loop fine-tuning" and "Clinician-in-the-loop
 * fine-tuning" define the mechanism under test:
 *   - yes -> 1, uncertain -> NaN (excluded), all other labels -> 0;
 *   - fine-tune every 3 h, skipped for a window with no detected events or when
 *     all detected events lacked valid annotations, and skipped when validation
 *     AUROC is above 0.98 or below 0.5;
 *   - daily active learning: the ten 90-s segments with the least confident
 *     predictions;
 *   - the loop must leave a real, model-visible record of its state.
 *
 * Control flow: this entry does not decide the next model/tool call, retry or
 * stop condition of the paper's LangGraph router / data-agent ReAct loop; it is
 * an EXTENSION of the native DSH agent — a session/event observer, prompt-section
 * provider and evaluation service. Accordingly the integration phase proves the
 * real mechanism (feedback state -> model-visible context, event/token/failure
 * recording of a genuine Agent turn) inside a native turn, and does not claim a
 * ReAct replacement.
 *
 * Real host behaviour only: the installed service is read with
 * ctx.reflect.get(), sessions/events come from ctx.sessions, the model-visible
 * section from ctx.systemPrompt.assemble(), and the integration turn from
 * runTask. Pure-function numerics are covered by the install self-test.
 */

const SERVICE_NAME = 'epilepsyFeedbackService';
const SECTION_NAME = 'epilepsyFeedbackContext';
const HOUR3 = 3 * 60 * 60 * 1000;
const T0 = 4_000_000_000_000;

// fixture prechecked in ./precheck.mjs (independent reference implementation)
const FIXTURE_CONFIDENCES = [0.9, 0.1, 0.5, 0.35, 0.8, 0.2, 0.65, 0.05, 0.99, 0.45, 0.55, 0.75];
const EXPECTED_SELECTED = ['seg-8', 'seg-2', 'seg-6', 'seg-4', 'seg-10', 'seg-3', 'seg-11', 'seg-7', 'seg-12', 'seg-5'];
const EXPECTED_LEFT_OUT = ['seg-1', 'seg-9'];
const LIFECYCLE_TYPES = [
  'turn/start', 'step/start', 'step/end', 'tool/call', 'tool/result',
  'assistant/message', 'user/message', 'turn/end', 'request/header',
];

const SECTION_PATTERNS = {
  events: /recorded events?:?\s*(\d+)/i,
  labels: /weak labels?:?\s*(\d+)/i,
  excluded: /excluded uncertain:?\s*(\d+)/i,
  fineTune: /fine-tune rounds?:?\s*(\d+)/i,
  activeLearning: /active-learning rounds?:?\s*(\d+)/i,
};

function requireService(ctx, assert, entryId) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    service && typeof service === 'object'
      && typeof service.snapshot === 'function'
      && typeof service.recordAnnotation === 'function'
      && typeof service.recordAnnotations === 'function'
      && typeof service.evaluateFineTuneRound === 'function'
      && typeof service.planActiveLearning === 'function',
    `installed entry ${entryId} must register the real service ${SERVICE_NAME} with its evaluation API`,
  );
  return service;
}

function normalizedLines(text) {
  return String(text == null ? '' : text)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0);
}

/** Counters of the model-visible feedback summary; null when a key is absent. */
function sectionCounts(text) {
  const lines = normalizedLines(text);
  const out = {};
  for (const [key, pattern] of Object.entries(SECTION_PATTERNS)) {
    out[key] = null;
    for (const line of lines) {
      const match = line.match(pattern);
      if (match) {
        out[key] = Number(match[1]);
        break;
      }
    }
  }
  return out;
}

/** Model-visible text of one request: only messages[].content text blocks. */
function requestText(request) {
  const parts = [];
  for (const message of (request && request.messages) || []) {
    const content = message && message.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

/** Text of a real tool/result event: data.message.content blocks. */
function toolResultText(event) {
  const content = event && event.data && event.data.message && event.data.message.content;
  const parts = [];
  if (typeof content === 'string') parts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** Read the plugin's prompt section from a real async assembly. */
async function sectionText(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  const section = sections.find((s) => s && s.name === SECTION_NAME);
  if (!section) return null;
  const raw = typeof section.text === 'function' ? await section.text() : section.text;
  return typeof raw === 'string' ? raw : String(raw == null ? '' : raw);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function buildPredictions() {
  return FIXTURE_CONFIDENCES.map((confidence, index) => ({
    segmentId: `seg-${index + 1}`,
    startMs: index * 90000,
    endMs: (index + 1) * 90000,
    confidence,
  }));
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', 'this entry serves the evaluationFeedback role');
  const service = requireService(ctx, assert, entryId);

  const start = service.snapshot();
  assert.equal(typeof start.config, 'object', 'the snapshot must expose the effective configuration');
  assert.equal(start.config.fineTuneIntervalMs, HOUR3, 'the paper fine-tunes every 3 h');
  assert.equal(start.config.trainRatio, 0.85, 'the paper keeps an 85/15 training/validation split');
  assert.equal(start.config.aurocUpperSkip, 0.98, 'validation AUROC above 0.98 must be a skip threshold');
  assert.equal(start.config.aurocLowerSkip, 0.5, 'validation AUROC below 0.5 must be a skip threshold');
  assert.equal(start.config.activeLearningSegmentCount, 10, 'active learning asks for ten segments');
  assert.equal(start.config.activeLearningSegmentMs, 90000, 'each active-learning segment is 90 s');
  assert.equal(typeof start.tokenTotals, 'object', 'the snapshot must expose token totals');
  assert.equal(typeof start.failureCounts, 'object', 'the snapshot must expose failure counts');
  assert.ok(Array.isArray(start.fineTuneRounds), 'the snapshot must expose fine-tune rounds');
  assert.ok(Array.isArray(start.activeLearningRounds), 'the snapshot must expose active-learning rounds');

  // Precondition for the empty-window assertion below: the evaluation phase runs
  // against a freshly installed instance, so no annotation exists yet.
  assert.equal(start.labelCount, 0,
    `the installed entry ${entryId} must start with no weak labels (got ${start.labelCount}); `
    + 'the integration phase must run in its own fresh profile');
  assert.equal(start.excludedCount, 0, 'a fresh instance has no excluded annotations');
  assert.equal(start.fineTuneRounds.length, 0, 'a fresh instance has not fine-tuned');

  /* --- mechanism 1: a window whose alerts were all "uncertain" has no label --- */
  const uncertain = service.recordAnnotations([
    { alertId: 'rev-uncertain-only', annotation: 'uncertain', timestampMs: 1000 },
  ]);
  assert.equal(uncertain.labels.length, 0, 'every annotation of this window was uncertain, so no label exists');
  assert.deepEqual(uncertain.excluded, ['rev-uncertain-only'], 'the uncertain alert is excluded, not guessed');
  const afterUncertain = service.snapshot();
  assert.equal(afterUncertain.labelCount, 0, 'uncertain must not become a weak label');
  assert.equal(afterUncertain.excludedCount, 1, 'the uncertain annotation must be counted as excluded');

  const noLabelDecision = service.evaluateFineTuneRound({ nowMs: T0, validationAuroc: null });
  assert.equal(noLabelDecision.run, false,
    'a 3 h window whose detected events all lack valid annotations must not fine-tune');
  assert.equal(noLabelDecision.reason, 'no-valid-labels', 'the skip must be reported as missing valid labels');
  assert.equal(service.snapshot().fineTuneRounds.length, 0, 'a skipped window must not be recorded as a round');

  /* --- mechanism 2: yes/no become 1/0, uncertain stays out --- */
  const mixed = service.recordAnnotations([
    { alertId: 'rev-yes', annotation: 'yes', timestampMs: 1000 },
    { alertId: 'rev-uncertain', annotation: 'uncertain', timestampMs: 2000 },
    { alertId: 'rev-no', annotation: 'no', timestampMs: 3000 },
  ]);
  assert.equal(mixed.labels.length, 2, 'yes and no are the only valid labels of this batch');
  assert.deepEqual(mixed.excluded, ['rev-uncertain'], 'uncertain must be excluded from the labels');
  assert.deepEqual(mixed.labels.map((l) => l.label).sort(), [0, 1], 'yes -> 1 and no -> 0');
  assert.deepEqual(mixed.labels.map((l) => l.alertId).sort(), ['rev-no', 'rev-yes']);
  const afterMixed = service.snapshot();
  assert.equal(afterMixed.labelCount, 2, 'two weak labels must be stored');
  assert.equal(afterMixed.excludedCount, 2, 'both uncertain annotations must stay excluded');

  assert.throws(
    () => service.recordAnnotation('rev-bogus', 'maybe', 4000),
    RangeError,
    'an unsupported annotation must be rejected instead of silently becoming a label',
  );
  assert.equal(service.snapshot().labelCount, 2, 'a rejected annotation must not change the label store');

  /* --- mechanism 3: 3 h window and the 0.5–0.98 validation-AUROC band --- */
  const gate = (nowMs, auroc) => service.evaluateFineTuneRound({ nowMs, validationAuroc: auroc });

  const first = gate(T0, null);
  assert.equal(first.run, true, 'with valid labels and no previous round the window must fine-tune');
  assert.equal(service.snapshot().fineTuneRounds.length, 1, 'the executed round must be recorded');

  const tooSoon = gate(T0 + 1, null);
  assert.equal(tooSoon.run, false, 'a second round inside the 3 h window must not fine-tune');
  assert.equal(tooSoon.reason, 'interval-not-elapsed', 'the skip must be reported as an elapsed-interval problem');
  assert.equal(service.snapshot().fineTuneRounds.length, 1, 'a too-early window must not add a round');

  const upperBound = gate(T0 + HOUR3, 0.98);
  assert.equal(upperBound.run, true, 'AUROC 0.98 sits inside the accepted band (skip only above 0.98)');
  assert.equal(service.snapshot().fineTuneRounds.length, 2, 'the 0.98 window must be recorded');

  const lowerBound = gate(T0 + 2 * HOUR3, 0.5);
  assert.equal(lowerBound.run, true, 'AUROC 0.5 sits inside the accepted band (skip only below 0.5)');
  assert.equal(service.snapshot().fineTuneRounds.length, 3, 'the 0.5 window must be recorded');

  const tooHigh = gate(T0 + 3 * HOUR3, 0.9801);
  assert.equal(tooHigh.run, false, 'a near-perfect validation AUROC must skip fine-tuning');
  assert.equal(tooHigh.reason, 'auroc-too-high', 'the skip must be reported as an implausibly high AUROC');

  const tooLow = gate(T0 + 3 * HOUR3, 0.49);
  assert.equal(tooLow.run, false, 'a below-chance validation AUROC must skip fine-tuning');
  assert.equal(tooLow.reason, 'auroc-too-low', 'the skip must be reported as an implausibly low AUROC');
  assert.equal(service.snapshot().fineTuneRounds.length, 3, 'AUROC-skipped windows must not be recorded as rounds');

  const inBand = gate(T0 + 3 * HOUR3, 0.72);
  assert.equal(inBand.run, true, 'a skipped window must not consume the window: in-band AUROC at the same instant must run');
  assert.equal(service.snapshot().fineTuneRounds.length, 4, 'the in-band window must be recorded');

  /* --- mechanism 4: ten least-confident 90 s segments --- */
  const predictions = buildPredictions();
  const selected = service.planActiveLearning(predictions);
  assert.ok(Array.isArray(selected), 'active learning must return the selected segments');
  assert.equal(selected.length, 10, 'exactly ten segments must be requested for clinician review');
  assert.deepEqual(selected.map((s) => s.segmentId), EXPECTED_SELECTED,
    'the ten least-confident segments must be selected in ascending confidence');
  const leftOut = predictions.filter((p) => !selected.some((s) => s.segmentId === p.segmentId)).map((p) => p.segmentId);
  assert.deepEqual(leftOut, EXPECTED_LEFT_OUT, 'the two most confident segments must not be requested');
  for (let i = 1; i < selected.length; i += 1) {
    assert.ok(selected[i - 1].confidence <= selected[i].confidence, 'selection must be ordered by confidence');
  }
  for (const segment of selected) {
    assert.equal(segment.endMs - segment.startMs, 90000, 'every requested segment must be 90 s long');
  }
  const afterPlan = service.snapshot();
  assert.equal(afterPlan.activeLearningRounds.length, 1, 'the daily active-learning round must be recorded');
  const planRecord = JSON.stringify(afterPlan.activeLearningRounds[afterPlan.activeLearningRounds.length - 1]);
  for (const id of EXPECTED_SELECTED) {
    assert.ok(planRecord.includes(id), `the recorded active-learning round must name the requested segment ${id}`);
  }

  const beforeBadPlan = service.snapshot().activeLearningRounds.length;
  assert.throws(
    () => service.planActiveLearning([{ segmentId: 'short', startMs: 0, endMs: 60000, confidence: 0.4 }]),
    RangeError,
    'a segment shorter than 90 s must be rejected instead of being sent for review',
  );
  assert.equal(service.snapshot().activeLearningRounds.length, beforeBadPlan, 'a rejected plan must not be recorded');

  /* --- mechanism 5: real session events, failure classification --- */
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'a real DSH session must be creatable for event observation');
  assert.equal(session.header && session.header.cwd, process.cwd(), 'the session must carry the real working directory');
  await flush();
  const beforeEvents = service.snapshot();

  await session.append('turn/start', { turn: 0 });
  await session.append('step/start', { turn: 0, step: 0 });
  await session.append('step/end', { turn: 0, step: 0 });
  await session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  await flush();
  const afterOk = service.snapshot();
  assert.ok(afterOk.eventCount - beforeEvents.eventCount >= 4,
    'every real turn lifecycle event must be observed and recorded by the service');
  assert.equal(afterOk.failureCounts['turn:completed'] || 0, beforeEvents.failureCounts['turn:completed'] || 0,
    'a completed turn must not be classified as a failure');

  await session.append('turn/start', { turn: 1 });
  await session.append('step/start', { turn: 1, step: 0 });
  await session.append('step/end', { turn: 1, step: 0 });
  await session.append('turn/end', { turn: 1, reason: { kind: 'max-tokens' } });
  await flush();
  const afterFail = service.snapshot();
  assert.equal((afterFail.failureCounts['turn:max-tokens'] || 0) - (beforeEvents.failureCounts['turn:max-tokens'] || 0), 1,
    'a truncated turn must be counted exactly once in the failure classification');
  assert.ok(afterFail.eventCount - afterOk.eventCount >= 4, 'the truncated turn must be recorded event by event');

  /* --- mechanism 6: the model-visible feedback summary follows the live state --- */
  const beforeAssemble = service.snapshot();
  const text = await sectionText(ctx);
  assert.ok(typeof text === 'string' && text.length > 0,
    `the assembled system prompt must contain the ${SECTION_NAME} section`);
  const snapshotAfterAssemble = service.snapshot();
  const counts = sectionCounts(text);
  assert.equal(counts.labels, snapshotAfterAssemble.labelCount, 'the summary must expose the live weak-label count');
  assert.equal(counts.excluded, snapshotAfterAssemble.excludedCount, 'the summary must expose the excluded count');
  assert.equal(counts.fineTune, snapshotAfterAssemble.fineTuneRounds.length, 'the summary must expose the fine-tune round count');
  assert.equal(counts.activeLearning, snapshotAfterAssemble.activeLearningRounds.length,
    'the summary must expose the active-learning round count');
  assert.ok(counts.events !== null && counts.events >= beforeAssemble.eventCount && counts.events <= snapshotAfterAssemble.eventCount,
    'the summary must expose the recorded-event count');

  service.recordAnnotation('rev-yes-late', 'yes', 5000);
  const textAfter = await sectionText(ctx);
  const countsAfter = sectionCounts(textAfter);
  const liveSnapshot = service.snapshot();
  assert.equal(countsAfter.labels, liveSnapshot.labelCount, 'a new annotation must reach the model-visible summary');
  assert.ok(countsAfter.labels > counts.labels, 'the model-visible weak-label count must move with the store');
  assert.equal(countsAfter.excluded, counts.excluded, 'a valid annotation must not change the excluded count');
  assert.equal(countsAfter.fineTune, counts.fineTune, 'recording an annotation must not invent a fine-tune round');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', 'this entry serves the evaluationFeedback role');
  assert.equal(typeof runTask, 'function', 'the integration phase must drive a real Agent turn through runTask');
  const service = requireService(ctx, assert, entryId);

  const state = { turn1: null, turn2: null };

  /* ------------------------------ real turn 1 ------------------------------ */
  await runTask({
    prompt: '反馈评价状态如何？请运行一次注定失败的命令并报告退出码。',
    responses: [
      { tool: 'bash', arguments: { description: '运行一条返回非零退出码的命令', command: 'exit 7' } },
      '命令以退出码 7 结束，反馈状态已记录。',
    ],
    before: async (agent) => {
      assert.ok(agent && typeof agent === 'object', 'before() receives the real Agent running the turn');
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real Agent must expose tool definitions');
      const bash = definitions.find((d) => d && d.name === 'bash');
      assert.ok(bash, 'the native bash tool must be defined for this turn');
      assert.equal(bash.parameters && bash.parameters.type, 'object', 'tool parameters must be a JSON Schema object');
      assert.ok(bash.parameters.properties && bash.parameters.properties.command, 'bash must accept a command');
      assert.ok(bash.parameters.properties && bash.parameters.properties.description, 'bash must accept a description');
      assert.ok(Array.isArray(bash.parameters.required), 'tool schema must name required fields in a top-level array');
      assert.ok(bash.parameters.required.includes('command'), 'bash command must be required');
      assert.ok(bash.parameters.required.includes('description'), 'bash description must be required');

      const pre = service.snapshot();
      const recorded = service.recordAnnotations([
        { alertId: 'int-yes', annotation: 'yes', timestampMs: 1000 },
        { alertId: 'int-uncertain', annotation: 'uncertain', timestampMs: 2000 },
        { alertId: 'int-no', annotation: 'no', timestampMs: 3000 },
      ]);
      assert.equal(recorded.labels.length, 2, 'the real service must turn yes/no into weak labels');
      assert.deepEqual(recorded.excluded, ['int-uncertain'], 'the uncertain annotation must stay excluded');
      const decision = service.evaluateFineTuneRound({ nowMs: T0, validationAuroc: 0.72 });
      assert.equal(decision.run, true, 'an elapsed window with valid labels and in-band AUROC must fine-tune');

      const snap = service.snapshot();
      assert.equal(snap.labelCount - pre.labelCount, 2, 'two weak labels must be stored before the turn');
      assert.equal(snap.fineTuneRounds.length - pre.fineTuneRounds.length, 1, 'one fine-tune round must be recorded');
      state.turn1 = snap;

      const assembledText = await sectionText(ctx);
      const counts = sectionCounts(assembledText);
      assert.equal(counts.labels, snap.labelCount, 'the assembled section must carry the live label count');
      assert.equal(counts.excluded, snap.excludedCount, 'the assembled section must carry the excluded count');
      assert.equal(counts.fineTune, snap.fineTuneRounds.length, 'the assembled section must carry the round count');
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length > 0, 'the real turn must produce model requests');
      assert.ok(Array.isArray(events) && events.length > 0, 'the real turn must produce session events');

      const counts = sectionCounts(requestText(requests[0]));
      assert.equal(counts.labels, state.turn1.labelCount,
        'the first real model request must carry the weak-label count of the live feedback state');
      assert.equal(counts.excluded, state.turn1.excludedCount,
        'the first real model request must carry the excluded-annotation count');
      assert.equal(counts.fineTune, state.turn1.fineTuneRounds.length,
        'the first real model request must carry the fine-tune round count');
      assert.ok(counts.events !== null, 'the first real model request must carry the recorded-event count');
      state.turn1.requestCounts = counts;

      const stepEnds = events.filter((e) => e.type === 'step/end').length;
      assert.ok(stepEnds >= 2, 'a tool-using turn must close at least two steps');
      const results = events.filter((e) => e.type === 'tool/result');
      assert.ok(results.length >= 1, 'the turn must contain the real tool result');
      const failedCommand = results.filter((e) => /\[exit code: 7\]/.test(toolResultText(e)));
      assert.equal(failedCommand.length, 1, 'the native non-zero exit must be preserved in the tool result body');
      assert.ok(!(failedCommand[0].data.message && failedCommand[0].data.message.isError),
        'a native bash non-zero exit is reported in the body, not as a tool error');

      const snap = service.snapshot();
      const lifecycle = events.filter((e) => LIFECYCLE_TYPES.includes(e.type)).length;
      assert.ok(snap.eventCount - state.turn1.eventCount >= lifecycle,
        'every lifecycle event of the real turn must be recorded by the service');

      const newFailures = Object.keys(snap.failureCounts)
        .filter((key) => (snap.failureCounts[key] || 0) > (state.turn1.failureCounts[key] || 0));
      assert.deepEqual(newFailures, [],
        'a completed turn whose command merely exited non-zero must not be classified as a failure');

      const usageEvents = events.filter((e) => e.type === 'assistant/message'
        && e.data && e.data.usage && typeof e.data.usage === 'object');
      const sumIn = usageEvents.reduce((n, e) => n + (Number(e.data.usage.inputTokens) || 0), 0);
      const sumOut = usageEvents.reduce((n, e) => n + (Number(e.data.usage.outputTokens) || 0), 0);
      const deltaIn = snap.tokenTotals.input - state.turn1.tokenTotals.input;
      const deltaOut = snap.tokenTotals.output - state.turn1.tokenTotals.output;
      if (usageEvents.length > 0) {
        assert.equal(deltaIn, sumIn, 'host-reported input tokens must be accumulated exactly once per assistant message');
        assert.equal(deltaOut, sumOut, 'host-reported output tokens must be accumulated exactly once per assistant message');
      } else {
        assert.equal(deltaIn, 0, 'without host-reported usage no input tokens may be invented');
        assert.equal(deltaOut, 0, 'without host-reported usage no output tokens may be invented');
      }
      state.turn1.usageEvents = usageEvents.length;
      state.turn1.afterTurn = snap;
    },
  });

  /* ------------------------------ real turn 2 ------------------------------ */
  await runTask({
    prompt: '反馈状态已更新，请确认当前轮次。',
    responses: ['已确认当前反馈状态。'],
    before: async (agent) => {
      assert.ok(agent && typeof agent === 'object', 'before() receives the real Agent of the second turn');
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the second real Agent must expose tool definitions');

      const pre = service.snapshot();
      service.recordAnnotation('int-yes-2', 'yes', 9000);
      const decision = service.evaluateFineTuneRound({ nowMs: T0 + HOUR3, validationAuroc: 0.6 });
      assert.equal(decision.run, true, 'the next 3 h window with valid labels must fine-tune');
      const selected = service.planActiveLearning(buildPredictions());
      assert.equal(selected.length, 10, 'the active-learning plan must request ten segments');

      const snap = service.snapshot();
      assert.equal(snap.labelCount - pre.labelCount, 1, 'the new annotation must be stored once');
      assert.equal(snap.fineTuneRounds.length - pre.fineTuneRounds.length, 1, 'the new round must be recorded once');
      assert.equal(snap.activeLearningRounds.length - pre.activeLearningRounds.length, 1,
        'the active-learning round must be recorded once');
      state.turn2 = snap;
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length > 0, 'the second real turn must produce model requests');
      const counts = sectionCounts(requestText(requests[0]));
      assert.equal(counts.labels, state.turn2.labelCount,
        'the second real model request must carry the updated weak-label count');
      assert.equal(counts.fineTune, state.turn2.fineTuneRounds.length,
        'the second real model request must carry the updated fine-tune round count');
      assert.equal(counts.activeLearning, state.turn2.activeLearningRounds.length,
        'the second real model request must carry the active-learning round count');
      assert.ok(counts.labels > state.turn1.requestCounts.labels,
        'a new real annotation must change the model-visible state of the next turn');
      assert.ok(counts.fineTune > state.turn1.requestCounts.fineTune,
        'a new real fine-tune round must change the model-visible state of the next turn');
      assert.ok(counts.activeLearning > (state.turn1.requestCounts.activeLearning || 0),
        'a new real active-learning round must change the model-visible state of the next turn');

      assert.ok(Array.isArray(events) && events.length > 0, 'the second real turn must produce session events');
      const snap = service.snapshot();
      const lifecycle = events.filter((e) => LIFECYCLE_TYPES.includes(e.type)).length;
      assert.ok(snap.eventCount - state.turn2.eventCount >= lifecycle,
        'the second turn must also be recorded event by event');
      const newFailures = Object.keys(snap.failureCounts)
        .filter((key) => (snap.failureCounts[key] || 0) > (state.turn2.failureCounts[key] || 0));
      assert.deepEqual(newFailures, [], 'a plain completed turn must not be classified as a failure');
    },
  });
}