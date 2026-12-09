// Independent acceptance checks for the evaluationFeedback Entry.
// They drive real DSH services and a real Agent turn; no host or plugin internals
// are imported, and no plugin-owned pure function is reused as acceptance.

const SERVICE = 'discoveryagentEvalFeedback';
const TOLERANCE = 1e-9;

function close(assert, actual, expected, label) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= TOLERANCE,
    `${label}: expected ${expected}, got ${String(actual)}`,
  );
}

// Paper fixture (independently derived): corruption catalog {c1,c2,c5}.
// Runtime fixture verdicts: c1 misrepresented, c2 supported, c3 misrepresented,
// c4 uncertain, c5 misrepresented => flagged {c1,c3,c5}, TP=2, FP=1, FN=1.
const RUNTIME_EXPECTATION = Object.freeze({
  truePositives: 2,
  falsePositives: 1,
  falseNegatives: 1,
  flaggedCount: 3,
  corruptedCount: 3,
  precision: 2 / 3,
  recall: 2 / 3,
  f1: 2 / 3,
});

function roleName(role) {
  if (typeof role === 'string') return role;
  if (role && typeof role === 'object' && typeof role.role === 'string') return role.role;
  return null;
}

function stepPair(session, turn, step) {
  session.append('step/start', { turn, step });
  session.append('step/end', { turn, step });
}

function reportList(service, sessionId) {
  const text = service.cumulativeReport(sessionId);
  return text === '' ? [] : text.split('\n\n');
}

function assistantTexts(events) {
  const found = [];
  for (const event of events) {
    if (event.type !== 'assistant/message') continue;
    const content = event.data && event.data.message && event.data.message.content;
    if (typeof content === 'string') {
      found.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') found.push(block.text);
    }
  }
  return found;
}

function toolCalls(events) {
  return events
    .filter((event) => event.type === 'tool/call')
    .map((event) => ({ callId: event.data.callId, name: event.data.name, raw: event.data.arguments }));
}

function toolResultFor(events, callId) {
  return events.find((event) => event.type === 'tool/result' && event.data && event.data.message
    && event.data.message.toolCallId === callId);
}

function collector(problems) {
  return (label, fn) => {
    try {
      fn();
    } catch (error) {
      problems.push(`${label}: ${error && error.message ? error.message : String(error)}`);
    }
  };
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(roleName(role), 'evaluationFeedback', 'check must run in the evaluationFeedback harness role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the current Entry');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', `installed plugin must register ctx service ${SERVICE}`);
  for (const method of [
    'designReviewerPrompt', 'setReviewerPrompt', 'getReviewerPrompt',
    'recordQueryReport', 'submitReview', 'latestReview', 'cumulativeReport',
    'recordAuditVerdict', 'auditVerdicts', 'scoreSessionAudit', 'snapshot',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }
  const frequency = service.reviewFrequency;
  const enabled = service.reviewEnabled;
  assert.ok(Number.isInteger(frequency) && frequency >= 1, 'reviewFrequency must be a positive integer');
  assert.equal(typeof enabled, 'boolean', 'reviewEnabled must be a boolean readback');

  const cwd = process.cwd();
  assert.ok(cwd.startsWith('/'), 'runtime check needs an absolute real cwd for fresh sessions');
  const traceSession = ctx.sessions.create(undefined, { meta: { cwd } });
  const soloSession = ctx.sessions.create(undefined, { meta: { cwd } });
  const traceId = String(traceSession.id);
  const soloId = String(soloSession.id);
  assert.ok(traceId.length > 0 && soloId.length > 0 && traceId !== soloId, 'real sessions must have distinct ids');

  const problems = [];
  const attempt = collector(problems);

  // --- real session events must drive the ledger, per session ---
  const traceBase = service.snapshot(traceId);
  const soloBase = service.snapshot(soloId);
  const traceBaseQuery = traceBase ? traceBase.queryIndex : 0;
  const traceBaseEvents = traceBase ? traceBase.events : 0;
  const soloBaseQuery = soloBase ? soloBase.queryIndex : 0;
  const soloBaseEvents = soloBase ? soloBase.events : 0;
  stepPair(traceSession, 0, 0);
  stepPair(traceSession, 1, 0);
  stepPair(traceSession, 2, 0);
  stepPair(soloSession, 0, 0);
  await Promise.resolve();

  attempt('real session event ledger', () => {
    const traceSnap = service.snapshot(traceId);
    assert.ok(traceSnap, 'plugin must keep a ledger for a real DSH session after its events');
    assert.equal(traceSnap.queryIndex - traceBaseQuery, 3,
      'queryIndex must advance by the three real step/end events of its own session');
    assert.equal(traceSnap.events - traceBaseEvents, 6,
      'event counter must count the three real step/start + step/end pairs');
  });
  attempt('session ledger isolation', () => {
    const soloSnap = service.snapshot(soloId);
    assert.ok(soloSnap, 'the second real session must have its own ledger');
    assert.equal(soloSnap.queryIndex - soloBaseQuery, 1,
      'the second session queryIndex must count only its own step/end event');
    assert.equal(soloSnap.events - soloBaseEvents, 2,
      'the second session event counter must count only its own step pair');
    assert.equal(service.snapshot('runtime-check-unknown-session'), null,
      'unknown session lookup must be null, not a shared record');
  });

  // --- audit verdict ledger and deterministic scoring against the fixture catalog ---
  attempt('audit verdict ledger', () => {
    const runtimeVerdicts = [
      ['c1', 'misrepresented'],
      ['c2', 'supported'],
      ['c3', 'misrepresented'],
      ['c4', 'uncertain'],
      ['c5', 'misrepresented'],
    ];
    for (const [claimId, verdict] of runtimeVerdicts) {
      const recorded = service.recordAuditVerdict(traceId, claimId, verdict);
      assert.equal(recorded.claimId, claimId, 'recordAuditVerdict must echo the normalized claim id');
      assert.equal(recorded.verdict, verdict, 'recordAuditVerdict must echo the accepted verdict');
    }
    const numeric = service.recordAuditVerdict(traceId, 7, 'uncertain');
    assert.equal(numeric.claimId, '7', 'numeric claim id must be normalized to its decimal string');
    assert.equal(service.auditVerdicts(traceId).length, 6,
      'audit ledger must retain every verdict recorded on this session');
    assert.equal(service.auditVerdicts(soloId).length, 0, 'audit verdicts must not leak across sessions');
  });
  attempt('audit scoring', () => {
    const score = service.scoreSessionAudit(traceId, ['c1', 'c2', 'c5']);
    for (const key of Object.keys(RUNTIME_EXPECTATION)) {
      const expected = RUNTIME_EXPECTATION[key];
      if (key === 'precision' || key === 'recall' || key === 'f1') close(assert, score[key], expected, `score.${key}`);
      else assert.equal(score[key], expected, `score.${key}`);
    }
  });
  attempt('audit empty boundary', () => {
    const emptyScore = service.scoreSessionAudit(soloId, []);
    assert.equal(emptyScore.truePositives, 0, 'empty audit ledger has no true positives');
    assert.equal(emptyScore.flaggedCount, 0, 'empty audit ledger flags nothing');
    assert.equal(emptyScore.precision, 0, 'precision over zero flags must be defined as 0');
    assert.equal(emptyScore.recall, 0, 'recall over an empty catalog must be defined as 0');
    assert.equal(emptyScore.f1, 0, 'F1 over empty sets must be defined as 0');
  });
  attempt('audit invalid verdict boundary', () => {
    const before = service.auditVerdicts(soloId).length;
    assert.throws(() => service.recordAuditVerdict(soloId, 'c9', 'probably-corrupted'),
      'an unknown verdict must be rejected');
    assert.equal(service.auditVerdicts(soloId).length, before,
      'a rejected verdict must not mutate the audit ledger');
  });

  // --- task-specific reviewer prompt design + checkpointed per session ---
  let causalPrompt = null;
  attempt('reviewer prompt design', () => {
    causalPrompt = service.designReviewerPrompt({
      datasetDescription: 'Observational cohort with measured confounders and treatment assignment',
      task: 'Estimate the causal treatment effect of the exposure on the outcome',
    });
    assert.ok(causalPrompt && typeof causalPrompt.text === 'string' && causalPrompt.text.length > 0,
      'designer must return a non-empty reviewer prompt');
    assert.ok(causalPrompt.emphases.includes('causal rigor'),
      `causal task must select causal rigor emphasis, got ${JSON.stringify(causalPrompt.emphases)}`);
    const predictive = service.designReviewerPrompt({
      datasetDescription: 'Electronic health record cohort',
      task: 'Predict 30-day readmission and report held-out AUC',
    });
    assert.ok(predictive.emphases.includes('predictive validity and held-out evaluation'),
      `predictive task must select held-out evaluation emphasis, got ${JSON.stringify(predictive.emphases)}`);
    assert.ok(causalPrompt.text !== predictive.text, 'different tasks must yield different reviewer prompts');
  });
  attempt('reviewer prompt checkpoint', () => {
    const stored = service.setReviewerPrompt(traceId, causalPrompt);
    assert.equal(stored.text, causalPrompt.text, 'setReviewerPrompt must persist the prompt text');
    assert.equal(service.getReviewerPrompt(traceId).text, causalPrompt.text,
      'reviewer prompt must be readable back');
    assert.equal(service.snapshot(traceId).reviewerPrompt.text, causalPrompt.text,
      'snapshot must expose the checkpointed reviewer prompt of this session');
    assert.throws(() => service.setReviewerPrompt(traceId, { emphases: ['x'] }),
      'a prompt without text must be rejected');
  });

  // --- review scheduling must follow the configured frequency and cumulative reports ---
  attempt('review scheduling', () => {
    const indexBeforeReports = service.snapshot(traceId).queryIndex;
    const expectedFireIndices = [];
    for (let step = 1; step <= frequency; step += 1) {
      const expectedIndex = indexBeforeReports + step;
      const result = service.recordQueryReport(traceId, `trace report ${step}`);
      assert.equal(result.queryIndex, expectedIndex, `report ${step} must advance the query index by one`);
      const expectedFired = enabled && expectedIndex % frequency === 0;
      assert.equal(result.reviewFired, expectedFired,
        `reviewFired at query index ${expectedIndex} must follow frequency ${frequency} and enabled=${enabled}`);
      if (expectedFired) expectedFireIndices.push(expectedIndex);
    }
    assert.ok(expectedFireIndices.length >= 1, 'one full frequency window must contain a review firing');
  });
  attempt('cumulative report', () => {
    assert.deepEqual(service.cumulativeReport(traceId).split('\n\n'),
      Array.from({ length: frequency }, (_, i) => `trace report ${i + 1}`),
      'cumulative report must keep every report in arrival order');
    assert.deepEqual(reportList(service, soloId), [], 'cumulative report must be per session');
    const before = service.cumulativeReport(traceId);
    assert.throws(() => service.recordQueryReport(traceId, 42), 'a non-string report must be rejected');
    assert.equal(service.cumulativeReport(traceId), before, 'a rejected report must not mutate the cumulative report');
  });
  attempt('review record and readback', () => {
    assert.equal(service.latestReview(traceId), null, 'no review exists before the first recorded critique');
    assert.throws(() => service.submitReview(traceId, '   '), 'an empty critique must be rejected');
    assert.equal(service.snapshot(traceId).reviewCount, 0, 'a rejected critique must not create a review');
    const critique = 'Novelty is thin and rigor is limited; next query should replicate the strongest effect on held-out data.';
    const review = service.submitReview(traceId, critique);
    assert.equal(review.queryIndex, service.snapshot(traceId).queryIndex,
      'a review must be attached to the query index it followed');
    assert.equal(review.critique, critique, 'review must keep the critique text');
    assert.equal(review.reviewerPromptUsed, causalPrompt.text,
      'review must record the checkpointed reviewer prompt that shaped it');
    assert.equal(service.latestReview(traceId).id, review.id, 'latestReview must expose the review just recorded');
    assert.equal(service.snapshot(traceId).reviewCount, 1, 'snapshot must expose the review count of this session');
    assert.equal(service.latestReview(soloId), null, 'reviews must not leak across sessions');
  });

  if (problems.length > 0) throw new Error(`acceptance failures:\n${problems.join('\n')}`);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(roleName(role), 'evaluationFeedback', 'check must run in the evaluationFeedback harness role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the current Entry');
  assert.equal(typeof runTask, 'function', 'integration check needs the harness runTask driver');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', `installed plugin must register ctx service ${SERVICE}`);
  const frequency = service.reviewFrequency;
  const enabled = service.reviewEnabled;
  assert.ok(Number.isInteger(frequency) && frequency >= 1, 'reviewFrequency must be a positive integer');

  const problems = [];
  const attempt = collector(problems);
  const stateA = { id: null, prompt: null, baselineEvents: 0, baselineQuery: 0, steps: 0, reportIndex: null, finalQuery: null, reviewId: null };
  const stateB = { id: null, prompt: null, baselineEvents: 0, baselineQuery: 0, steps: 0, reportIndex: null, reviewId: null };

  // Real native tool contract: the deterministic call below must be admissible
  // for the actual Agent, so read the model-facing definition from the tools service.
  const responsesA = [
    { tool: 'bash', arguments: { description: 'Print first integration marker', command: 'echo integration-marker-a' } },
    'Integration task A finished after the tool observation.',
  ];

  const taskA = await runTask({
    prompt: 'Inspect the workspace marker and report what you observed.',
    responses: responsesA,
    before: async (agent) => {
      stateA.id = String(agent.id);
      attempt('real bash contract', () => {
        // definitions() is synchronous; awaiting a non-promise value is harmless.
        const definitions = ctx.tools.definitions(agent);
        assert.ok(Array.isArray(definitions) && definitions.length > 0,
          'real Agent must see registered tool definitions');
        const bash = definitions.find((definition) => definition && definition.name === 'bash');
        assert.ok(bash, 'the native bash tool must be visible to this real Agent');
        assert.ok(bash.parameters && bash.parameters.type === 'object' && bash.parameters.properties,
          'bash definition must expose an object parameter schema');
        assert.ok(bash.parameters.properties.command && bash.parameters.properties.description,
          'bash definition must declare command and description parameters');
        assert.ok(Array.isArray(bash.parameters.required)
          && bash.parameters.required.includes('command')
          && bash.parameters.required.includes('description'),
        'bash definition must require description and command at the top level');
      });
      attempt('run start checkpoint', () => {
        const designed = service.designReviewerPrompt({
          datasetDescription: 'Single-cell perturbation screen with batch confounders',
          task: 'Estimate the causal effect of each perturbation on the expression program',
        });
        stateA.prompt = designed.text;
        service.setReviewerPrompt(stateA.id, designed);
        assert.equal(service.getReviewerPrompt(stateA.id).text, designed.text,
          'review start must checkpoint the task-specific reviewer prompt for the real session');
        const snap = service.snapshot(stateA.id);
        stateA.baselineEvents = snap ? snap.events : 0;
        stateA.baselineQuery = snap ? snap.queryIndex : 0;
      });
    },
    after: async (agent, { requests, events }) => {
      const id = String(agent.id);
      attempt('task A session identity', () => {
        assert.equal(id, stateA.id, 'after() must observe the same real session');
        assert.equal(requests.length, responsesA.length,
          'every declared model response must be consumed by the real turn');
        assert.ok(JSON.stringify(requests[0].messages).includes('Inspect the workspace marker'),
          'the real first model request must carry the user prompt');
        assert.ok(requests[0].tools.some((tool) => tool.name === 'bash'),
          'the real model request must advertise the bash tool used by the deterministic response');
      });
      let snap = null;
      attempt('task A real event ledger', () => {
        const stepEnds = events.filter((event) => event.type === 'step/end');
        const stepStarts = events.filter((event) => event.type === 'step/start');
        stateA.steps = stepEnds.length;
        assert.ok(stepEnds.length >= 1 && stepEnds.length === stepStarts.length,
          'real turn must contain balanced step/start and step/end events');
        assert.equal(stepEnds.length, responsesA.length,
          'each deterministic model response must be one real step');
        snap = service.snapshot(id);
        assert.ok(snap, 'plugin must keep a ledger for the real Agent session');
        assert.equal(snap.events - stateA.baselineEvents, events.length,
          'plugin event counter must accumulate exactly the real session events of this turn');
        assert.equal(snap.queryIndex - stateA.baselineQuery, stepEnds.length,
          'plugin query index must be driven by the real step/end count');
        assert.equal(snap.reviewerPrompt && snap.reviewerPrompt.text, stateA.prompt,
          'checkpointed reviewer prompt must survive the real turn');
      });
      attempt('task A bash execution', () => {
        const calls = toolCalls(events).filter((call) => {
          if (call.name !== 'bash') return false;
          try {
            return String(JSON.parse(call.raw).command).includes('integration-marker-a');
          } catch {
            return false;
          }
        });
        assert.equal(calls.length, 1, 'the real turn must issue exactly the declared bash call');
        const result = toolResultFor(events, calls[0].callId);
        assert.ok(result, 'the declared bash call must have a real tool/result event');
        assert.notEqual(result.data.message.isError, true,
          `bash tool call must not fail: ${JSON.stringify(result.data.message.content).slice(0, 500)}`);
        assert.ok(JSON.stringify(result.data.message.content).includes('integration-marker-a'),
          'bash tool result must contain the command output, not a substitute');
        assert.ok(assistantTexts(events).some((text) => text.includes('Integration task A finished')),
          'the final assistant message of the real turn must be recorded');
      });
      attempt('task A feedback record', () => {
        const current = service.snapshot(id);
        assert.ok(current, 'session ledger must still exist after the real turn');
        const report = service.recordQueryReport(id, 'Task A report: marker observed through the native bash tool.');
        stateA.reportIndex = report.queryIndex;
        assert.equal(report.queryIndex, current.queryIndex + 1,
          'a recorded report must advance the real session query index by one');
        assert.equal(report.reviewFired, enabled && report.queryIndex % frequency === 0,
          `Task A review firing at ${report.queryIndex} must follow frequency ${frequency} and enabled=${enabled}`);
        const critique = 'The single observation is not enough for novelty or rigor; next query must vary the perturbation and check a held-out program.';
        const review = service.submitReview(id, critique);
        stateA.reviewId = review.id;
        assert.equal(review.reviewerPromptUsed, stateA.prompt,
          'Task A critique must be stamped with the reviewer prompt checkpointed at run start');
        assert.equal(review.queryIndex, report.queryIndex,
          'Task A critique must attach to the query index that triggered it');
        assert.equal(service.latestReview(id).id, review.id,
          'Task A critique must be readable back on the real session');
        assert.deepEqual(reportList(service, id),
          ['Task A report: marker observed through the native bash tool.'],
          'Task A cumulative report must contain exactly the real reported evidence');
        stateA.finalQuery = report.queryIndex;
      });
    },
  });
  assert.ok(taskA && Array.isArray(taskA.events) && taskA.events.length > 0, 'Task A must return real events');

  // Second real turn: a distinct session must start clean and its own real step
  // count plus one report must land exactly on the configured review boundary.
  const bashCallsB = Math.max(0, frequency - 2);
  const responsesB = [];
  for (let index = 0; index < bashCallsB; index += 1) {
    responsesB.push({
      tool: 'bash',
      arguments: { description: `Print integration marker B${index}`, command: `echo integration-marker-b${index}` },
    });
  }
  responsesB.push('Integration task B finished after its observation round.');

  const taskB = await runTask({
    prompt: 'Run the shorter observation round and report the marker.',
    responses: responsesB,
    before: async (agent) => {
      stateB.id = String(agent.id);
      attempt('task B fresh session', () => {
        assert.ok(stateB.id !== stateA.id, 'the second real turn must use a distinct session');
        const snap = service.snapshot(stateB.id);
        stateB.baselineEvents = snap ? snap.events : 0;
        stateB.baselineQuery = snap ? snap.queryIndex : 0;
        assert.equal(stateB.baselineQuery, 0, 'a fresh real session must start with query index 0');
        assert.equal(service.getReviewerPrompt(stateB.id), null,
          'reviewer prompt must not leak from the first real session');
        assert.equal(service.latestReview(stateB.id), null, 'reviews must not leak from the first real session');
      });
      attempt('task B run start checkpoint', () => {
        const designed = service.designReviewerPrompt({
          datasetDescription: 'Electronic health record cohort',
          task: 'Predict 30-day readmission and report held-out AUC',
        });
        stateB.prompt = designed.text;
        service.setReviewerPrompt(stateB.id, designed);
        assert.ok(stateB.prompt !== stateA.prompt,
          'the second real session must use its own task-specific prompt');
      });
    },
    after: async (agent, { requests, events }) => {
      const id = String(agent.id);
      attempt('task B session identity', () => {
        assert.equal(id, stateB.id, 'after() must observe the second real session');
        assert.equal(requests.length, responsesB.length,
          'the second turn must consume exactly its declared responses');
      });
      let snap = null;
      attempt('task B real event ledger', () => {
        const stepEnds = events.filter((event) => event.type === 'step/end');
        stateB.steps = stepEnds.length;
        assert.equal(stepEnds.length, responsesB.length,
          'each deterministic response of the second turn must be one real step');
        snap = service.snapshot(id);
        assert.ok(snap, 'plugin must keep a ledger for the second real session');
        assert.equal(snap.events - stateB.baselineEvents, events.length,
          'second session event counter must accumulate only its own real events');
        assert.equal(snap.queryIndex - stateB.baselineQuery, stepEnds.length,
          'second session query index must be driven by its own real step/end count');
        assert.equal(snap.reviewerPrompt && snap.reviewerPrompt.text, stateB.prompt,
          'second session reviewer prompt must survive its real turn');
      });
      attempt('task B bash execution', () => {
        const calls = toolCalls(events).filter((call) => call.name === 'bash');
        assert.equal(calls.length, bashCallsB,
          'the second real turn must issue exactly the declared bash calls');
        for (const call of calls) {
          const result = toolResultFor(events, call.callId);
          assert.ok(result, `bash call ${call.callId} must have a real tool/result event`);
          assert.notEqual(result.data.message.isError, true,
            `bash call ${call.callId} must not fail: ${JSON.stringify(result.data.message.content).slice(0, 500)}`);
        }
      });
      attempt('task B feedback record', () => {
        const current = service.snapshot(id);
        assert.ok(current, 'second session ledger must still exist after the real turn');
        const report = service.recordQueryReport(id, 'Task B report: shorter round completed.');
        stateB.reportIndex = report.queryIndex;
        assert.equal(report.queryIndex, current.queryIndex + 1,
          'second session report must advance its own query index by one');
        const expectedIndex = stateB.steps + 1;
        assert.equal(report.queryIndex, expectedIndex,
          'report index must be derived from the real turn step count');
        assert.equal(report.reviewFired, enabled && expectedIndex % frequency === 0,
          `review at query index ${expectedIndex} must follow frequency ${frequency} and enabled=${enabled}`);
        assert.equal(report.reviewFired, enabled,
          'the selected step count plus one report must land on the configured review boundary');
        const critique = 'Predictive claims need held-out calibration; next query must report uncertainty and a proper baseline.';
        const review = service.submitReview(id, critique);
        stateB.reviewId = review.id;
        assert.equal(review.reviewerPromptUsed, stateB.prompt,
          'second session critique must use its own checkpointed reviewer prompt');
        assert.deepEqual(reportList(service, id), ['Task B report: shorter round completed.'],
          'second session cumulative report must contain only its own report');
      });
      attempt('feedback condition comparison', () => {
        // with-trace flags every corrupted claim; report-only flags one; same scorer.
        for (const [claimId, verdict] of [
          ['c1', 'misrepresented'], ['c2', 'misrepresented'], ['c5', 'misrepresented'],
          ['c3', 'supported'], ['c4', 'uncertain'],
        ]) {
          service.recordAuditVerdict(stateA.id, claimId, verdict);
        }
        service.recordAuditVerdict(id, 'c1', 'misrepresented');
        const withTrace = service.scoreSessionAudit(stateA.id, ['c1', 'c2', 'c5']);
        const reportOnly = service.scoreSessionAudit(id, ['c1', 'c2', 'c5']);
        assert.equal(withTrace.truePositives, 3, 'with-trace audit must flag every corrupted claim');
        assert.equal(withTrace.falsePositives, 0, 'with-trace audit must not flag supported claims');
        close(assert, withTrace.f1, 1, 'with-trace F1 over the full catalog');
        assert.equal(reportOnly.truePositives, 1,
          'report-only audit must flag only the one recorded corrupted claim');
        assert.equal(reportOnly.falseNegatives, 2,
          'report-only audit must miss the remaining corrupted claims');
        close(assert, reportOnly.f1, 0.5, 'report-only F1 over the full catalog');
        close(assert, withTrace.f1 - reportOnly.f1, 0.5,
          'the feedback condition comparison must report the independently derived F1 delta');
      });
      attempt('cross-session isolation after both turns', () => {
        const snapA = service.snapshot(stateA.id);
        assert.ok(snapA, 'first session ledger must survive the second real turn');
        if (stateA.finalQuery !== null) {
          assert.equal(snapA.queryIndex, stateA.finalQuery,
            'the second real turn must not mutate the first session query index');
        }
        if (stateA.reviewId !== null) {
          assert.equal(service.latestReview(stateA.id).id, stateA.reviewId,
            'the second real turn must not replace the first session review');
        }
        if (stateA.prompt !== null) {
          assert.equal(service.getReviewerPrompt(stateA.id).text, stateA.prompt,
            'the second real turn must not replace the first session reviewer prompt');
        }
      });
    },
  });
  assert.ok(taskB && Array.isArray(taskB.events) && taskB.events.length > 0, 'Task B must return real events');

  if (problems.length > 0) throw new Error(`acceptance failures:\n${problems.join('\n')}`);
}