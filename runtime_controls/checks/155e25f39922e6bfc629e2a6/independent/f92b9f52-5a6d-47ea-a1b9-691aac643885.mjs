// Independent acceptance check for the Virtual Biotech scientific-reviewer feedback plugin.
// Role: evaluationFeedback — signal-producing extension (no orchestration claim).
// The check never imports the entry source as a module, never fabricates ctx/events, and
// only uses the host surfaces (ctx.reflect, ctx.tools, ctx.sessionQuery, runTask).

const SERVICE_NAME = 'vbReviewFeedbackService';
const TOOL_MARKER = 'REVIEW_FEEDBACK_OK';
const FINAL_MARKER = 'REVIEW_FEEDBACK_DONE';
const BASE_PROMPT = `Use the native bash tool once to print the reviewer re-delegation brief, then reply ${FINAL_MARKER}.`;

function getService(ctx) {
  const reflect = ctx && ctx.reflect;
  if (!reflect || typeof reflect.get !== 'function') throw new Error('host ctx must expose ctx.reflect.get');
  const service = reflect.get(SERVICE_NAME);
  if (!service) throw new Error(`service ${SERVICE_NAME} is not registered by the installed entry`);
  return service;
}

function assertReviewService(assert, service) {
  for (const method of ['review', 'validate', 'agreement', 'permutation', 'withinGroupSlope', 'stats']) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`);
  }
}

// Only text blocks of the chosen message count; never collect strings recursively.
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function requestTexts(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((message) => ({ role: message && message.role, text: textOf(message && message.content) }));
}

function occurrences(haystack, needle) {
  if (typeof haystack !== 'string' || needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', `entry ${entryId} must declare harness role evaluationFeedback`);
  const service = getService(ctx);
  assertReviewService(assert, service);

  const baseline = service.stats();
  assert.ok(Number.isInteger(baseline.total) && baseline.total >= 0, 'stats.total must be a non-negative integer before any review');
  const submitted = [];
  const review = (submission) => {
    const result = service.review(submission);
    submitted.push(result);
    return result;
  };

  // 1. Three-criterion review, default equal weights, default verdict thresholds.
  const pass = review({ criteria: { answersQuestion: 0.9, evidenceStrength: 0.9, thoroughness: 0.9 } });
  assert.deepEqual(pass.scores, { answersQuestion: 0.9, evidenceStrength: 0.9, thoroughness: 0.9 });
  assert.ok(Math.abs(pass.weighted - 0.9) < 1e-9, `equal weights must average the three criteria, got ${pass.weighted}`);
  assert.equal(pass.verdict, 'pass', 'all-0.9 criteria must cross the default 0.8 pass threshold');
  assert.equal(pass.redelegate, false, 'a clean pass must not request re-delegation');
  assert.deepEqual(pass.fixList, []);

  const mustFix = { id: 'a-must', criterion: 'evidenceStrength', severity: 'must-fix', message: 'cite the primary evidence source' };
  const shouldFix = { id: 'z-should', criterion: 'thoroughness', severity: 'should-fix', message: 'add a sensitivity analysis' };
  const conditional = review({
    criteria: { answersQuestion: 0.9, evidenceStrength: 0.55, thoroughness: 0.55 },
    issues: [shouldFix, mustFix],
  });
  assert.ok(Math.abs(conditional.weighted - 2 / 3) < 1e-12, `expected weighted 2/3, got ${conditional.weighted}`);
  assert.equal(conditional.verdict, 'conditional', 'weighted 2/3 must be conditional under the default thresholds');
  assert.deepEqual(conditional.fixList.map((issue) => issue.id), ['a-must', 'z-should'], 'must-fix issues must sort before should-fix');
  assert.deepEqual(conditional.fixList.map((issue) => issue.severity), ['must-fix', 'should-fix']);
  assert.equal(conditional.redelegate, true, 'a must-fix issue must request re-delegation');
  assert.equal(conditional.fixList[0].message, 'cite the primary evidence source', 'the must-fix message must survive the fix list');

  // 2. Out-of-range criteria are clamped to 0..1 and only clamped values score.
  const clamped = review({ criteria: { answersQuestion: 1.5, evidenceStrength: -2, thoroughness: 0.9 } });
  assert.deepEqual(clamped.scores, { answersQuestion: 1, evidenceStrength: 0, thoroughness: 0.9 });
  assert.ok(Math.abs(clamped.weighted - (1 + 0 + 0.9) / 3) < 1e-12, `clamped weighted must use clamped values, got ${clamped.weighted}`);
  assert.equal(clamped.verdict, 'conditional');
  assert.equal(clamped.redelegate, false, 'only should-fix issues must not request re-delegation');

  const failed = review({ criteria: { answersQuestion: 0.2, evidenceStrength: 0.3, thoroughness: 0.4 }, issues: [mustFix] });
  assert.equal(failed.verdict, 'fail', 'weighted 0.3 must fail under the default 0.5 conditional threshold');
  assert.equal(failed.redelegate, true, 'a must-fix issue drives re-delegation even for a failed review');

  // 3. Adjacent values around both default thresholds must classify on the correct side.
  const boundaries = [
    [0.81, 'pass'],
    [0.79, 'conditional'],
    [0.51, 'conditional'],
    [0.49, 'fail'],
  ];
  for (const [value, expected] of boundaries) {
    const result = review({ criteria: { answersQuestion: value, evidenceStrength: value, thoroughness: value } });
    assert.equal(result.verdict, expected, `criteria ${value} must be ${expected}`);
  }

  // 4. Invalid configuration and invalid submissions are rejected, not silently coerced.
  // Every rejection fixture supplies all three criteria first: scoring validates the
  // criterion payload before thresholds/weights/issues, so a partial criteria object
  // would mask the configuration error under test.
  const validCriteria = { answersQuestion: 0.9, evidenceStrength: 0.9, thoroughness: 0.9 };
  // Weights and thresholds are apply-time configuration of the service instance, not
  // review(submission) parameters: the installed service must ignore same-named
  // submission fields and keep deciding with its configured defaults.
  const weightsProbe = review({
    criteria: { answersQuestion: 0.9, evidenceStrength: 0, thoroughness: 0 },
    weights: { answersQuestion: 1, evidenceStrength: 0, thoroughness: 0 },
  });
  assert.ok(Math.abs(weightsProbe.weighted - 0.3) < 1e-12, `submission weights must not override the configured equal weights, got ${weightsProbe.weighted}`);
  assert.equal(weightsProbe.verdict, 'fail', 'the configured equal weights must still score 0.3 as fail');
  const thresholdProbe = review({
    criteria: { answersQuestion: 0.6, evidenceStrength: 0.6, thoroughness: 0.6 },
    thresholds: { pass: 0.5, conditional: 0.1 },
  });
  assert.equal(thresholdProbe.verdict, 'conditional', 'submission thresholds must not override the configured 0.8/0.5 defaults');
  assert.throws(() => service.review({ criteria: { answersQuestion: 0.9, evidenceStrength: 0.9 } }), /criteria\.thoroughness must be a number/);
  assert.throws(() => service.review({ criteria: { answersQuestion: 'high', evidenceStrength: 0.9, thoroughness: 0.9 } }), /criteria\.answersQuestion must be a number/);
  assert.throws(
    () => service.review({ criteria: validCriteria, issues: [mustFix, { ...mustFix, message: 'duplicated id' }] }),
    /duplicate issue id/,
  );
  assert.throws(
    () => service.review({ criteria: validCriteria, issues: [{ id: 'bad-criterion', criterion: 'novelty', severity: 'must-fix', message: 'x' }] }),
    /invalid criterion/,
  );
  assert.throws(
    () => service.review({ criteria: validCriteria, issues: [{ id: 'bad-severity', criterion: 'thoroughness', severity: 'blocker', message: 'x' }] }),
    /invalid severity/,
  );
  assert.throws(() => service.review(null), /submission must be an object/);

  // 5. Schema validation + repair instructions (structured protocol consistency).
  const schema = {
    fields: {
      nctId: { type: 'string', required: true },
      enrollment: { type: 'number' },
      randomized: { type: 'boolean' },
    },
  };
  const good = service.validate({ nctId: 'NCT01234567', enrollment: 120, randomized: true }, schema);
  assert.equal(good.valid, true, 'a well-typed payload must validate');
  assert.deepEqual(good.errors, []);
  assert.deepEqual(good.repairs, [], 'a valid payload needs no repair instructions');
  const bad = service.validate({ enrollment: '120', randomized: 'yes' }, schema);
  assert.equal(bad.valid, false);
  assert.deepEqual(
    bad.errors,
    [
      { field: 'nctId', reason: 'missing' },
      { field: 'enrollment', reason: 'type', expected: 'number' },
      { field: 'randomized', reason: 'type', expected: 'boolean' },
    ],
    'every invalid field must be reported once with its reason',
  );
  assert.equal(bad.repairs.length, bad.errors.length, 'each validation error must yield one repair instruction');
  assert.deepEqual(
    bad.repairs.map((repair) => repair.action),
    ['fetch-from-evidence-source', 'coerce-or-refetch', 'coerce-or-refetch'],
    'missing fields must return to the evidence source while type errors may be coerced',
  );
  assert.ok(bad.repairs[0].detail.includes('evidence sources'), 'the missing-field repair must name the evidence source');
  assert.throws(() => service.validate('not-an-object', schema), /payload must be an object/);
  assert.throws(() => service.validate({}, { fields: 'nope' }), /schema\.fields must be an object/);
  assert.throws(() => service.validate({}, { fields: { when: { type: 'date' } } }), /unknown schema type/);

  // 6. Human agreement rate.
  const agreement = service.agreement([
    { agent: 'reject', human: 'reject' },
    { agent: 'accept', human: 'accept' },
    { agent: 'reject', human: 'accept' },
    { agent: 'conditional', human: 'conditional' },
    { agent: 'accept', human: 'reject' },
  ]);
  assert.equal(agreement.n, 5);
  assert.equal(agreement.agree, 3);
  assert.ok(Math.abs(agreement.rate - 0.6) < 1e-12, `agreement rate must be 0.6, got ${agreement.rate}`);
  assert.deepEqual(service.agreement([]), { n: 0, agree: 0, rate: null });
  assert.throws(() => service.agreement('nope'), /pairs must be an array/);
  assert.throws(() => service.agreement([{ agent: 'accept' }]), /pair\.agent\/human must be strings/);

  // 7. Deterministic paired permutation test (seeded).
  const xs = [1, 2, 3, 4, 5, 6, 7, 8];
  const ys = [2, 4, 6, 8, 10, 12, 14, 16];
  const permutation = service.permutation(xs, ys, { iterations: 200, seed: 42 });
  assert.equal(permutation.iterations, 200);
  assert.ok(Math.abs(permutation.observed - 1) < 1e-12, `a perfectly monotone relation must have r=1, got ${permutation.observed}`);
  assert.ok(Number.isInteger(permutation.extreme) && permutation.extreme >= 0 && permutation.extreme <= 200, 'the extreme counter must stay inside [0, iterations]');
  const weak = service.permutation(xs, [1, 2, 1, 2, 1, 2, 1, 2], { iterations: 200, seed: 42 });
  assert.ok(weak.pValue > 0.2, `a weak association must not be declared significant, got p=${weak.pValue}`);
  assert.ok(Math.abs(permutation.pValue - (permutation.extreme + 1) / 201) < 1e-12, 'the empirical p-value must use the (extreme+1)/(iterations+1) convention');
  assert.ok(permutation.pValue <= 0.05, `a perfect monotone relation must be significant, got p=${permutation.pValue}`);
  assert.deepEqual(service.permutation(xs, ys, { iterations: 200, seed: 42 }), permutation, 'the seeded permutation test must be deterministic');
  assert.throws(() => service.permutation([1, 2, 3], [1, 2]), /equal length/);
  assert.throws(() => service.permutation([1, 2, '3'], [1, 2, 3]), /xs must be numbers/);
  assert.throws(() => service.permutation(xs, ys, { iterations: 0 }), /iterations must be a positive integer/);
  assert.throws(() => service.permutation(xs, ys, { seed: 1.5 }), /seed must be an integer/);

  // 8. Within-group centred pooled slope (between-group differences must not leak in).
  const rows = [
    { group: 'A', x: 1, y: 2 },
    { group: 'A', x: 3, y: 4 },
    { group: 'B', x: 1, y: 5 },
    { group: 'B', x: 2, y: 7 },
    { group: 'C', x: 10, y: 100 },
  ];
  const slope = service.withinGroupSlope(rows);
  assert.equal(slope.groupsUsed, 2, 'only groups with at least two rows may contribute');
  assert.ok(Math.abs(slope.slope - 1.2) < 1e-12, `the within-group pooled slope must be exactly 1.2, got ${slope.slope}`);
  assert.deepEqual(
    service.withinGroupSlope(rows.filter((row) => row.group !== 'C')),
    slope,
    'a singleton group must not change the pooled slope',
  );
  const flat = service.withinGroupSlope([
    { group: 'A', x: 1, y: 5 },
    { group: 'A', x: 1, y: 9 },
    { group: 'B', x: 2, y: 3 },
    { group: 'B', x: 2, y: 7 },
  ]);
  assert.deepEqual(flat, { slope: 0, groupsUsed: 2 }, 'zero within-group x-variance must yield a zero slope, not NaN');
  assert.throws(() => service.withinGroupSlope('nope'), /rows must be an array/);
  assert.throws(() => service.withinGroupSlope([{ group: 'A', x: 1, y: 2 }]), /at least 3 rows/);
  assert.throws(
    () => service.withinGroupSlope([
      { group: 'A', x: 1, y: 2 },
      { group: 'B', x: 2, y: 3 },
      { group: 'C', x: 3, y: 4 },
    ]),
    /no group has at least 2 rows/,
  );

  // 9. The service recorded every submitted review and still reports finite counters.
  const stats = service.stats();
  assert.equal(stats.total - baseline.total, submitted.length, 'stats.total must count every submitted review');
  assert.equal(stats.counts.pass, submitted.filter((result) => result.verdict === 'pass').length);
  assert.equal(stats.counts.conditional, submitted.filter((result) => result.verdict === 'conditional').length);
  assert.equal(stats.counts.fail, submitted.filter((result) => result.verdict === 'fail').length);

  return {
    entryId,
    stages: ['service-review', 'schema-repair', 'agreement', 'permutation', 'within-group-slope', 'error-paths'],
    reviews: submitted.length,
    verdicts: stats.counts,
    statsTotal: stats.total,
  };
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', `entry ${entryId} must declare harness role evaluationFeedback`);
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the harness real-turn driver');
  const service = getService(ctx);
  assertReviewService(assert, service);
  const sessionQueryReflect = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('sessionQuery') : undefined;
  const sessionQuery = sessionQueryReflect ?? ctx.sessionQuery;
  assert.ok(sessionQuery && typeof sessionQuery.readSession === 'function', 'the host must expose the native session query service');

  const baseline = service.stats();
  const baselineCountSum = baseline.counts.pass + baseline.counts.conditional + baseline.counts.fail;

  // The reviewer decision is produced by the installed service before the real turn and must
  // materialise in the model-visible prompt and in the tool the model actually executes.
  const passReview = service.review({ criteria: { answersQuestion: 1, evidenceStrength: 1, thoroughness: 1 } });
  const failReview = service.review({
    criteria: { answersQuestion: 0.2, evidenceStrength: 0.2, thoroughness: 0.2 },
    issues: [{ id: 'integration-must', criterion: 'evidenceStrength', severity: 'must-fix', message: 'evidence is absent' }],
  });
  assert.equal(passReview.verdict, 'pass');
  assert.equal(passReview.redelegate, false);
  assert.deepEqual(passReview.fixList, []);
  assert.equal(failReview.verdict, 'fail');
  assert.equal(failReview.redelegate, true, 'the real review service must surface the must-fix re-delegation signal');
  assert.deepEqual(failReview.fixList.map((issue) => issue.id), ['integration-must']);
  const mustFixIssue = failReview.fixList[0];
  assert.equal(mustFixIssue.severity, 'must-fix');

  const reviewerBrief = [
    `verdict: ${failReview.verdict}`,
    `re-delegate: ${failReview.redelegate}`,
    `must-fix: ${failReview.fixList.map((issue) => `${issue.id} (${issue.message})`).join('; ')}`,
  ].join('\n');
  const passBrief = `verdict: ${passReview.verdict}\nre-delegate: ${passReview.redelegate}\nfixes: ${passReview.fixList.length}`;
  assert.ok(!passBrief.includes(mustFixIssue.id), 'the clean pass must not carry the must-fix id');
  const prompt = `Scientific reviewer feedback for the re-delegated attempt:\n${reviewerBrief}\n\n${BASE_PROMPT}`;
  const bashCommand = `printf '%s\\n' '${TOOL_MARKER}' '${mustFixIssue.id}'`;

  let sessionId;
  const result = await runTask({
    prompt,
    responses: [
      {
        tool: 'bash',
        arguments: { description: 'print the reviewer re-delegation brief', command: bashCommand },
      },
      FINAL_MARKER,
    ],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'runTask.before must provide a real agent with a session id');
      sessionId = agent.session.id;
      assert.equal(service.stats().total, baseline.total + 2, 'the pre-turn reviewer decisions must be recorded by the real service');
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) must return the model-visible tool list');
      const bashDefinition = definitions.find((definition) => definition.name === 'bash');
      assert.ok(bashDefinition, 'the native bash tool must be model-visible');
      const properties = bashDefinition.parameters && bashDefinition.parameters.properties ? bashDefinition.parameters.properties : {};
      assert.ok(typeof properties.description === 'object' && properties.description !== null, 'the bash tool schema must describe its description argument');
      assert.ok(typeof properties.command === 'object' && properties.command !== null, 'the bash tool schema must describe its command argument');
      assert.ok(Array.isArray(bashDefinition.parameters.required), 'the bash tool schema must declare required arguments');
      assert.ok(bashDefinition.parameters.required.includes('description') && bashDefinition.parameters.required.includes('command'), 'both bash arguments must be required');
    },
  });
  assert.ok(sessionId, 'the real turn must expose the session identity used by the event observer');

  // 1. The fixed response sequence produces exactly two real model requests and no third request.
  assert.ok(Array.isArray(result.requests), 'runTask must report the real model requests');
  assert.equal(result.requests.length, 2, 'two deterministic responses must produce exactly two model requests');
  const firstTexts = requestTexts(result.requests[0]);
  const humanMessages = firstTexts.filter((message) => message.role === 'user');
  assert.ok(humanMessages.length >= 1, 'the first real request must contain the user prompt');
  const promptMessages = humanMessages.filter((message) => message.text.includes(BASE_PROMPT));
  assert.equal(promptMessages.length, 1, 'the user prompt must appear in exactly one user message of the first request');
  assert.equal(occurrences(promptMessages[0].text, BASE_PROMPT), 1, 'the prompt must not be duplicated inside that user message');
  assert.ok(promptMessages[0].text.includes('re-delegate: true'), 'the reviewer re-delegation decision must reach the real model request');
  assert.ok(promptMessages[0].text.includes(mustFixIssue.id), 'the reviewer must-fix list must reach the real model request');
  assert.ok(!promptMessages[0].text.includes('verdict: pass'), 'the clean pass verdict must not be the model-visible feedback');
  assert.ok(!firstTexts.some((message) => message.role === 'tool'), 'the first request cannot already contain a tool result');

  // The prompt itself names the expected reply, so the non-backflow rule is scoped to
  // assistant turns: a reply generated after the last request must never appear as an
  // earlier assistant message inside a request.
  const requestAssistantTexts = result.requests.flatMap((request) => requestTexts(request)).filter((message) => message.role === 'assistant');
  assert.ok(
    !requestAssistantTexts.some((message) => message.text.includes(FINAL_MARKER)),
    'the final reply is generated after the last request and must not appear as an earlier assistant turn',
  );
  const secondToolMessages = requestTexts(result.requests[1]).filter((message) => message.role === 'tool');
  assert.equal(secondToolMessages.length, 1, 'the second request must carry exactly one tool result message');
  assert.ok(secondToolMessages[0].text.includes(TOOL_MARKER), 'the second request must carry the real bash output');
  assert.ok(secondToolMessages[0].text.includes(mustFixIssue.id), 'the executed tool output must carry the reviewer must-fix id');

  // 2. The real session event lifecycle is complete and ordered.
  const eventTypes = result.events.map((event) => event.type);
  const indexOf = (type) => eventTypes.indexOf(type);
  assert.ok(indexOf('turn/start') >= 0 && indexOf('turn/end') >= 0, 'the real turn must open and close');
  const stepStarts = eventTypes.filter((type) => type === 'step/start').length;
  const stepEnds = eventTypes.filter((type) => type === 'step/end').length;
  assert.ok(stepStarts >= 1, 'the real turn must run at least one step');
  assert.equal(stepStarts, stepEnds, 'every real step/start must have a matching step/end');
  assert.ok(indexOf('turn/start') < indexOf('step/start'), 'turn/start must precede the first step');
  assert.ok(indexOf('step/start') < indexOf('tool/call'), 'the tool call must belong to an open step');
  assert.ok(indexOf('tool/call') < indexOf('tool/result'), 'the tool result must follow the tool call');
  assert.ok(indexOf('tool/result') < eventTypes.lastIndexOf('step/end'), 'the tool result must land before the last step closes');
  assert.ok(eventTypes.lastIndexOf('step/end') < eventTypes.lastIndexOf('turn/end'), 'the last step must close before the turn closes');

  // 3. The model-visible tool round trip really executed the native bash tool with the reviewer brief.
  const calls = result.events.filter((event) => event.type === 'tool/call');
  assert.equal(calls.length, 1, 'the deterministic response must produce exactly one real tool call');
  assert.equal(calls[0].data.name, 'bash');
  const callArguments = JSON.parse(calls[0].data.arguments);
  assert.equal(callArguments.command, bashCommand, 'the executed command must be the reviewer-derived brief');
  assert.equal(callArguments.description, 'print the reviewer re-delegation brief');
  const toolResults = result.events.filter((event) => event.type === 'tool/result');
  assert.equal(toolResults.length, 1, 'exactly one real tool result must answer the call');
  const toolMessage = toolResults[0].data.message;
  assert.equal(toolMessage.role, 'tool');
  assert.equal(toolMessage.toolCallId, calls[0].data.callId, 'the tool result must be correlated with the tool call id');
  assert.ok(!toolMessage.isError, 'the native bash call must not be reported as a tool error');
  const toolText = textOf(toolMessage.content);
  assert.ok(toolText.includes(TOOL_MARKER), `the real bash result must contain ${TOOL_MARKER}, got ${toolText}`);
  assert.equal(occurrences(toolText, TOOL_MARKER), 1);
  assert.ok(toolText.includes(mustFixIssue.id), 'the real bash result must print the reviewer must-fix id');

  // 4. The final reviewer reply exists only as a post-response assistant message, never inside a request.
  const assistantMessages = result.events.filter((event) => event.type === 'assistant/message');
  assert.equal(assistantMessages.length, 2, 'each of the two responses must persist exactly one assistant message');
  const finalText = textOf(assistantMessages[assistantMessages.length - 1].data.message.content);
  assert.ok(finalText.includes(FINAL_MARKER), `the final assistant message must contain ${FINAL_MARKER}, got ${finalText}`);
  assert.equal(occurrences(finalText, FINAL_MARKER), 1);
  const earlierAssistantTexts = assistantMessages.slice(0, -1).map((event) => textOf(event.data.message.content));
  assert.ok(!earlierAssistantTexts.some((text) => text.includes(FINAL_MARKER)), 'the final reply must not appear in an earlier assistant message');

  // 5. Replay the persisted session and compare it with the live turn.
  const snapshot = await sessionQuery.readSession(sessionId);
  assert.ok(snapshot && snapshot.session && snapshot.session.id === sessionId, 'the persisted session must replay under the same id');
  assert.ok(Array.isArray(snapshot.events), 'the persisted session snapshot must expose its event log');
  const logTypes = snapshot.events.map((event) => event.type);
  assert.equal(logTypes.filter((type) => type === 'step/end').length, stepEnds, 'the persisted log must replay every real step/end');
  assert.equal(logTypes.filter((type) => type === 'tool/call').length, calls.length, 'the persisted log must replay the real tool call');
  assert.equal(logTypes.filter((type) => type === 'assistant/message').length, assistantMessages.length, 'the persisted log must replay every assistant message');
  assert.ok(logTypes.includes('user/message'), 'the persisted log must contain the human message');
  assert.ok(logTypes.includes('tool/result'), 'the persisted log must contain the tool result');
  for (const type of ['turn/start', 'turn/end', 'step/start']) {
    assert.ok(logTypes.includes(type), `the persisted log must contain ${type}`);
  }
  const persistedAssistant = snapshot.events.filter((event) => event.type === 'assistant/message');
  const persistedFinalText = textOf(persistedAssistant[persistedAssistant.length - 1].data.message.content);
  assert.ok(persistedFinalText.includes(FINAL_MARKER), 'the persisted native log must hold the final review reply');
  assert.equal(occurrences(persistedFinalText, FINAL_MARKER), 1);

  // 6. The installed service observed the real turn through the session/event bus.
  const after = service.stats();
  assert.equal(after.total - baseline.total, 2 + stepEnds, 'stats.total must count both pre-turn reviews and the real step/end observations');
  assert.equal(after.counts.pass - baseline.counts.pass, 1, 'the real pass review must increment the pass count once');
  assert.equal(after.counts.conditional - baseline.counts.conditional, 0, 'the real turn must not invent conditional verdicts');
  assert.equal(after.counts.fail - baseline.counts.fail, 1, 'the real fail review must increment the fail count once');
  assert.equal(
    after.counts.pass + after.counts.conditional + after.counts.fail - baselineCountSum,
    2,
    'the verdict counters must count only the two reviewer decisions, excluding observed step/end records',
  );
  for (const [verdict, count] of Object.entries(after.counts)) {
    assert.ok(Number.isFinite(count), `stats.counts.${verdict} must stay finite after real session events, got ${count}`);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(after.counts)), after.counts, 'stats.counts must survive JSON serialization without NaN corruption');

  return {
    entryId,
    sessionId,
    requests: result.requests.length,
    stepStarts,
    stepEnds,
    toolCalls: calls.length,
    finalMarkerPersisted: true,
    reviewed: [passReview.verdict, failReview.verdict],
    statsTotal: after.total,
  };
}