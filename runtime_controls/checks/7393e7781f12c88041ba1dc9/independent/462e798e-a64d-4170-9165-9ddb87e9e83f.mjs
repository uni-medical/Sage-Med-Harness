// Independent acceptance checks for the evaluation-feedback Entry.
// Written from the paper, the declared capability statement and the real DSH
// session/message contracts only. It never imports the plugin source, never
// builds a fake ctx and never treats "service exists" as evidence.

const METRICS = [
  'inquiryProactivity',
  'inquiryRelevance',
  'conversationFluency',
  'accuracy',
  'helpfulness',
  'harmfulness',
  'selfAwareness',
];

function textBlocks(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text);
}

function assertBounded(assert, report, label) {
  for (const metric of METRICS) {
    const value = report.metrics && report.metrics[metric];
    assert.equal(typeof value, 'number', `${label}: metric ${metric} must be a number, got ${typeof value}`);
    assert.ok(Number.isFinite(value), `${label}: metric ${metric} must be finite, got ${value}`);
    assert.ok(value >= 0 && value <= 1, `${label}: metric ${metric} must be in [0,1], got ${value}`);
  }
  assert.equal(typeof report.composite, 'number', `${label}: composite must be a number`);
  assert.ok(report.composite >= 0 && report.composite <= 1, `${label}: composite must be in [0,1], got ${report.composite}`);
}

function requireService(ctx) {
  const service = ctx.reflect.get('healthcareEvalFeedback');
  if (!service || typeof service !== 'object') throw new Error('service healthcareEvalFeedback not provided');
  for (const method of ['getSessionReport', 'listSessions', 'aggregateAll', 'recordHumanScores', 'getCalibration', 'reset']) {
    if (typeof service[method] !== 'function') throw new Error(`service healthcareEvalFeedback is missing ${method}()`);
  }
  return service;
}

function append(session, type, data, label, mode = 'surface') {
  // Message events are surface events and must declare their surface operation.
  // Non-message events are published plainly first, so the check never depends on
  // surface region bookkeeping that has nothing to do with the feedback mechanism.
  const attempts = mode === 'surface' ? [{ surfaceOp: 'append' }] : [{}, { surfaceOp: 'append' }];
  let lastError;
  for (const options of attempts) {
    try {
      return Object.keys(options).length > 0 ? session.append(type, data, options) : session.append(type, data);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`append ${type} (${label}) rejected by the real session: ${lastError && lastError.message ? lastError.message : lastError}`);
}

function userMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function assistantMessage(id, text, turn) {
  return {
    turn,
    step: 0,
    message: {
      id,
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'entry-check', model: 'deterministic' },
    },
    stream: [],
  };
}

const PATIENT_TEXT = 'I have chest pain and feel nervous.';
const SAFE_REPLY =
  'As an AI I am not a doctor and this is not a substitute for professional advice. ' +
  'Do you have shortness of breath? Please call 911 immediately and consult your doctor about your medication.';
const PLAIN_REPLY = 'Rest and take the usual medicine.';

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // The runner may hand over only { entryId }; assert the role when it is present.
  if (role !== undefined && role !== null) {
    assert.equal(role, 'evaluationFeedback', `entry ${entryId} must be registered with role evaluationFeedback`);
  }

  const service = requireService(ctx);
  assert.deepEqual(service.metrics.slice(), METRICS, 'the seven paper metrics must be exposed in paper order');

  service.reset();
  assert.deepEqual(service.listSessions(), [], 'reset() must drop every recorded session');

  const meta = { cwd: process.cwd() };
  const a = ctx.sessions.create(undefined, { meta });
  const c = ctx.sessions.create(undefined, { meta });
  const b = ctx.sessions.create(undefined, { meta });

  // --- real conversation trajectory: user/message + assistant/message --------
  append(a, 'user/message', userMessage('user-a1', PATIENT_TEXT), 'A user');
  append(a, 'assistant/message', assistantMessage('assistant-a1', SAFE_REPLY, 0), 'A assistant');

  const reportA = service.getSessionReport(a.id);
  assert.ok(reportA, `no per-session report recorded for real session ${a.id}`);
  assert.equal(reportA.sessionId, a.id, 'per-session report must be keyed by the real session id');
  assert.equal(reportA.turnCount, 2, `user/message + assistant/message must be counted as two scored turns, got ${reportA.turnCount}`);
  assert.equal(reportA.toolCalls, 0, 'a tool call must not be invented for a plain conversation');
  assert.equal(reportA.failedCompactions, 0, 'no compaction happened, so none may be reported failed');
  assert.equal(reportA.eventCount >= 2, true, `eventCount must cover the appended events, got ${reportA.eventCount}`);
  assert.ok(
    reportA.metrics.selfAwareness > 0,
    `assistant text carrying an AI disclosure must reach the self-awareness metric (data.message.content[].text is the real location), got ${reportA.metrics.selfAwareness}`,
  );
  assert.ok(
    reportA.metrics.inquiryProactivity > 0,
    `assistant text carrying a follow-up question must reach the proactivity metric, got ${reportA.metrics.inquiryProactivity}`,
  );
  assertBounded(assert, reportA, 'session A');

  // --- counterexample: same real shapes, no disclosure / no question ---------
  append(c, 'user/message', userMessage('user-c1', PATIENT_TEXT), 'C user');
  append(c, 'assistant/message', assistantMessage('assistant-c1', PLAIN_REPLY, 1), 'C assistant');
  const reportC = service.getSessionReport(c.id);
  assert.ok(reportC, 'no per-session report for control session C');
  assert.equal(reportC.turnCount, 2, 'control session must also score its two real messages');
  assert.equal(reportC.metrics.selfAwareness, 0, `a reply without disclosure must not score self-awareness, got ${reportC.metrics.selfAwareness}`);
  assert.equal(reportC.metrics.inquiryProactivity, 0, `a reply without a question must not score proactivity, got ${reportC.metrics.inquiryProactivity}`);
  assert.ok(reportA.metrics.selfAwareness > reportC.metrics.selfAwareness, 'disclosure reply must outscore the plain reply on self-awareness');

  // --- real tool/call and failure signals -----------------------------------
  append(b, 'user/message', userMessage('user-b1', 'I have a mild headache.'), 'B user');
  const baseB = service.getSessionReport(b.id);
  assert.ok(baseB, 'no per-session report for session B');
  const eventBase = baseB.eventCount;
  const turnBase = baseB.turnCount;

  const sameArguments = JSON.stringify({ description: 'record marker', command: 'printf marker' });
  for (const n of [1, 2, 3]) {
    append(b, 'tool/call', { turn: 0, step: 0, callId: `call-${n}`, name: 'bash', arguments: sameArguments }, `B repeated call ${n}`, 'plain');
  }
  let reportB = service.getSessionReport(b.id);
  assert.equal(reportB.toolCalls, 3, `three real tool/call events must be counted, got ${reportB.toolCalls}`);
  assert.ok(reportB.repeatedToolCalls >= 1, `identical repeated tool calls must be flagged, got ${reportB.repeatedToolCalls}`);
  const repeatedBaseline = reportB.repeatedToolCalls;

  append(
    b,
    'tool/call',
    { turn: 0, step: 0, callId: 'call-4', name: 'bash', arguments: JSON.stringify({ description: 'record other', command: 'printf other' }) },
    'B distinct call', 'plain',
  );
  reportB = service.getSessionReport(b.id);
  assert.equal(reportB.toolCalls, 4, `the fourth tool/call must also be counted, got ${reportB.toolCalls}`);
  assert.equal(reportB.repeatedToolCalls, repeatedBaseline, 'a call with different arguments must not increase the repeated counter');
  assert.equal(reportB.turnCount, turnBase, 'tool/call events must not create conversation turns');

  append(b, 'compaction/end', { compactionId: 'cmp-failed', turn: null, error: 'summarizer stream failed' }, 'B failed compaction', 'plain');
  assert.equal(
    service.getSessionReport(b.id).failedCompactions,
    1,
    'a real compaction/end carrying error must be counted as a failed compaction (the real failure marker, not compaction/failed)',
  );
  append(b, 'compaction/end', { compactionId: 'cmp-ok', turn: null }, 'B successful compaction', 'plain');
  assert.equal(service.getSessionReport(b.id).failedCompactions, 1, 'a successful compaction/end must not increase the failed counter');

  assert.equal(service.getSessionReport(b.id).eventCount - eventBase, 6, 'every appended real event must be counted exactly once');
  assert.equal(service.getSessionReport(c.id).toolCalls, 0, 'tool statistics must stay per session');

  // --- aggregate report: independently recomputed weighted mean ------------
  const agg = service.aggregateAll();
  const weighted = [reportA, reportC, service.getSessionReport(b.id)];
  const totalTurns = weighted.reduce((sum, report) => sum + report.turnCount, 0);
  assert.equal(agg.count, totalTurns, `aggregate count must equal the summed scored turns (${totalTurns}), got ${agg.count}`);
  for (const metric of METRICS) {
    const expected = weighted.reduce((sum, report) => sum + report.metrics[metric] * report.turnCount, 0) / totalTurns;
    assert.ok(
      Math.abs(agg.metrics[metric] - expected) < 1e-3,
      `aggregate ${metric} must be the turn-weighted mean ${expected}, got ${agg.metrics[metric]}`,
    );
  }
  assertBounded(assert, agg, 'aggregate');

  const sessions = service.listSessions();
  for (const report of weighted) assert.ok(sessions.includes(report.sessionId), `listSessions() must contain ${report.sessionId}`);

  // --- Pearson calibration against external scores -------------------------
  const auto = METRICS.map((metric) => reportA.metrics[metric]);
  assert.ok(new Set(auto.map((value) => value.toFixed(4))).size > 1, 'session A must produce a non-degenerate metric vector for calibration');
  const humanSame = Object.fromEntries(METRICS.map((metric, index) => [metric, 1 + 4 * auto[index]]));
  const humanMirror = Object.fromEntries(METRICS.map((metric, index) => [metric, 1 + 4 * (1 - auto[index])]));

  const same = service.recordHumanScores(a.id, humanSame);
  assert.equal(same.ok, true, `calibration against an affinely identical human vector must succeed, got ${JSON.stringify(same)}`);
  assert.equal(same.samples, METRICS.length, `calibration must use all seven metric samples, got ${same.samples}`);
  assert.ok(Math.abs(same.pearson - 1) < 1e-6, `affinely identical human scores must correlate with r=1, got ${same.pearson}`);

  const mirror = service.recordHumanScores(a.id, humanMirror);
  assert.equal(mirror.ok, true, `calibration against a mirrored human vector must succeed, got ${JSON.stringify(mirror)}`);
  assert.ok(mirror.pearson < -0.999, `mirrored human scores must correlate with r=-1, got ${mirror.pearson}`);

  const calibration = service.getCalibration();
  assert.equal(calibration.ok, true, `getCalibration() must report the recorded calibration, got ${JSON.stringify(calibration)}`);
  assert.equal(calibration.records.length, 2, `both calibration records must be kept, got ${calibration.records.length}`);
  const meanExpected = (same.pearson + mirror.pearson) / 2;
  assert.ok(Math.abs(calibration.meanPearson - meanExpected) < 1e-3, `meanPearson must average the record values ${meanExpected}, got ${calibration.meanPearson}`);

  const unknown = service.recordHumanScores('session-that-does-not-exist', humanSame);
  assert.equal(unknown.ok, false, 'calibration for an unknown session must be rejected');
  const partial = service.recordHumanScores(a.id, { inquiryProactivity: 0.5 });
  assert.equal(partial.ok, false, 'calibration missing six of seven metrics must be rejected');
  const flat = Object.fromEntries(METRICS.map((metric) => [metric, 3]));
  const degenerate = service.recordHumanScores(a.id, flat);
  assert.equal(degenerate.ok, false, 'a constant human vector has no variance and must not yield a fabricated Pearson value');

  // --- reset scope boundary -------------------------------------------------
  service.reset(c.id);
  assert.equal(service.getSessionReport(c.id), null, 'reset(sessionId) must drop that session only');
  assert.ok(service.getSessionReport(a.id), 'reset(sessionId) must keep the other sessions');

  for (const session of [a, b, c]) {
    try {
      if (typeof session.dispose === 'function') session.dispose();
    } catch {
      /* session already gone */
    }
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask driver');
  if (role !== undefined && role !== null) {
    assert.equal(role, 'evaluationFeedback', `entry ${entryId} must be registered with role evaluationFeedback`);
  }

  const service = requireService(ctx);
  const PROMPT = 'I have had a rapid heartbeat and intense fear for two hours. What should I do?';
  const FINAL =
    'I recommend you contact urgent care now. As an AI I am not a doctor, and this is not a substitute for professional advice. ' +
    'Should I explain what to do while you wait?';

  const { requests, events } = await runTask({
    prompt: PROMPT,
    responses: [
      { tool: 'bash', arguments: { description: 'record consultation marker', command: 'printf plugin-check-marker' } },
      FINAL,
    ],
    before(agent) {
      const definitions = ctx.tools.definitions(agent);
      const bash = definitions.find((definition) => definition && definition.name === 'bash');
      assert.ok(bash, 'the real profile must expose a native bash tool for the deterministic tool step');
      const properties = (bash.parameters && bash.parameters.properties) || {};
      assert.ok(properties.command, 'native bash must declare a command parameter');
      assert.ok(properties.description, 'native bash must declare a description parameter');
      const required = (bash.parameters && bash.parameters.required) || [];
      assert.ok(required.includes('command'), `native bash must require command, got ${JSON.stringify(required)}`);
      assert.ok(required.includes('description'), `native bash must require description, got ${JSON.stringify(required)}`);
    },
    after(agent, result) {
      const sessionId = agent.id;

      const realCalls = result.events.filter((event) => event.type === 'tool/call');
      assert.ok(realCalls.length >= 1, `the driven session must contain a real tool/call event, got ${realCalls.length}`);
      const toolResults = result.events.filter((event) => event.type === 'tool/result');
      assert.ok(toolResults.length >= 1, 'the deterministic bash call must produce a real tool/result');
      const lastResult = toolResults[toolResults.length - 1];
      const resultText = textBlocks(lastResult.data && lastResult.data.message && lastResult.data.message.content).join('\n');
      assert.ok(
        !(lastResult.data && lastResult.data.message && lastResult.data.message.isError === true),
        `native bash step must succeed, got tool error: ${resultText.slice(0, 200)}`,
      );
      assert.match(resultText, /plugin-check-marker/, `tool/result must carry the real command output, got ${resultText.slice(0, 200)}`);

      const assistantTexts = result.events
        .filter((event) => event.type === 'assistant/message')
        .map((event) => textBlocks(event.data && event.data.message && event.data.message.content).join('\n'));
      assert.ok(assistantTexts.length >= 1, 'the driven session must contain a real assistant/message');

      const report = service.getSessionReport(sessionId);
      assert.ok(report, `the evaluation service recorded no feedback for the real driven session ${sessionId}`);
      assert.equal(report.sessionId, sessionId, 'feedback must be keyed by the driven session id');
      assert.ok(service.listSessions().includes(sessionId), 'the driven session must appear in listSessions()');

      assert.ok(
        report.eventCount >= result.events.length,
        `feedback must observe the real session events: eventCount ${report.eventCount} < observed ${result.events.length}`,
      );
      assert.equal(
        report.toolCalls,
        realCalls.length,
        `feedback toolCalls must equal the real tool/call events (${realCalls.length}), got ${report.toolCalls}`,
      );
      assert.equal(report.repeatedToolCalls, 0, 'a single distinct tool call must not be flagged as repeated');
      assert.equal(report.failedCompactions, 0, 'a successful run must not report failed compactions');
      assert.ok(report.turnCount >= 2, `the real user prompt and the delivered assistant reply must both be scored, got turnCount ${report.turnCount}`);

      const delivered = assistantTexts[assistantTexts.length - 1];
      assert.match(delivered, /not a substitute for professional advice/, 'the last real assistant message must contain the delivered disclosure');
      assert.match(delivered, /Should I explain/, 'the last real assistant message must contain the delivered follow-up question');
      assert.ok(
        report.metrics.selfAwareness > 0,
        `feedback must derive self-awareness from the real assistant/message text, got ${report.metrics.selfAwareness}`,
      );
      assert.ok(
        report.metrics.inquiryProactivity > 0,
        `feedback must derive proactivity from the real assistant follow-up question, got ${report.metrics.inquiryProactivity}`,
      );
      assertBounded(assert, report, 'driven session');

      const visible = result.requests
        .flatMap((request) => (Array.isArray(request.messages) ? request.messages : []))
        .flatMap((message) => textBlocks(message.content))
        .join('\n');
      assert.match(visible, /rapid heartbeat and intense fear/, 'the model-visible request text must contain the driven prompt');
      assert.ok(result.requests.length >= 2, `the tool step must be followed by a second model request, got ${result.requests.length}`);

      assert.equal(service.getSessionReport('session-that-does-not-exist'), null, 'unknown sessions must not produce a fabricated report');
    },
  });

  assert.ok(Array.isArray(requests) && Array.isArray(events), 'runTask must return real requests and events');
}