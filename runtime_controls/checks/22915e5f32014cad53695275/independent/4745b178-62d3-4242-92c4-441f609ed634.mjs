/**
 * Independent acceptance checks for Entry role `evaluationFeedback`
 * (paper: Ferber et al., "An LLM agent for end-to-end oncology treatment
 * recommendation", Nature Cancer 2025).
 *
 * These checks run against a real DSH host / fresh Profile and only use real
 * host services (`ctx.reflect`, `ctx.sessions`, `ctx.tools`, `runTask`). They do
 * not create a fake ctx, do not inject a synthetic service, and do not import
 * the plugin's own tests or old pure functions.
 *
 * Scope of the mechanism: the paper's evaluation layer (statement segmentation,
 * four-clinician majority vote with most-adverse tie-breaking, completeness
 * against keyword groups, citation alignment, tool-use accounting, and derived
 * feedback) is a post-hoc / observer evaluation. The native DSH Agent control
 * loop is therefore NOT replaced by this plugin; the checks assert that the
 * observable evaluation state is derived from real host events, not that the
 * plugin rewrites model requests.
 *
 * Frozen once passed to `med_cli check`; a repairer must satisfy these checks
 * without weakening them.
 */

const SERVICE_NAME = 'oncologyEvalFeedbackEvaluation';

/** Collect text blocks of a ToolResultMessage / assistant message. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback', 'this check only accepts the evaluationFeedback role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    service && typeof service === 'object',
    `installed plugin must publish live service "${SERVICE_NAME}" (got ${typeof service})`,
  );
  for (const method of ['recordAnswer', 'aggregate', 'completeness', 'toolUse', 'selfCheck', 'snapshot', 'listSessions']) {
    assert.equal(
      typeof service[method],
      'function',
      `service.${method} must be callable on the live service`,
    );
  }

  // ---------------------------------------------------------------------
  // 1. Live session observation: real session, real session/event stream.
  // ---------------------------------------------------------------------
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'real DSH session must expose append');
  assert.ok(typeof session.id === 'string' && session.id.length > 0, 'real session must expose an id');

  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'call-1',
    name: 'bash',
    arguments: JSON.stringify({ description: 'measure lesion', command: "printf '518\\n'" }),
  });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });

  const snap = service.snapshot(session.id);
  assert.ok(snap, 'snapshot() must report a session that emitted real events');
  assert.ok(snap.events >= 5, `live counter must observe all appended events, got ${snap.events}`);
  assert.equal(snap.turns, 1, 'turn/start events must be counted as turns');
  assert.equal(snap.steps, 1, 'step/start events must be counted as steps');
  assert.equal(snap.toolCalls, 1, 'tool/call events must be counted as tool calls');
  assert.equal(snap.toolFailures, 0, 'a successful tool call must not be counted as a tool failure');
  assert.equal(snap.lastEventType, 'turn/end', 'last observed event type must track the real event stream');
  assert.ok(
    service.listSessions().includes(session.id),
    'listSessions() must contain the observed session id',
  );
  assert.equal(service.snapshot('definitely-not-a-session'), null, 'unknown session snapshot must be null');

  // ---------------------------------------------------------------------
  // 2. Statement segmentation for clinician rating.
  // ---------------------------------------------------------------------
  assert.equal(service.snapshot(session.id).statementCount, 0, 'fresh session has no recorded statements');
  const added = service.recordAnswer(
    session.id,
    'The lesion area was 518 square units [Tool]. Consider FOLFOX [55]. Stable disease otherwise.',
  );
  assert.equal(added, 3, 'segmentation keeps citations attached and splits on sentence boundaries');
  assert.equal(service.snapshot(session.id).statementCount, 3, 'statement count must accumulate');
  assert.equal(service.recordAnswer(session.id, '  \n\t '), 0, 'blank text must add no statements');
  assert.equal(service.snapshot(session.id).statementCount, 3, 'blank text must not change statement count');
  assert.throws(
    () => service.recordAnswer(session.id, 42),
    TypeError,
    'non-string answer must be rejected instead of silently coerced',
  );

  // ---------------------------------------------------------------------
  // 3. Majority vote with most-adverse tie-breaking, per ladder.
  // ---------------------------------------------------------------------
  assert.equal(
    service.aggregate('correctness', ['correct', 'correct', 'correct', 'harmful']),
    'correct',
    'a strict majority wins even when a minority vote is more adverse',
  );
  assert.equal(
    service.aggregate('correctness', ['correct', 'correct', 'wrong', 'wrong']),
    'wrong',
    'a tie at the top must resolve to the most adverse tied value',
  );
  assert.equal(
    service.aggregate('citation', ['correct', 'irrelevant', 'wrong']),
    'wrong',
    'a three-way citation tie must resolve to the most adverse value',
  );
  assert.equal(
    service.aggregate('citation', ['correct', 'correct']),
    'correct',
    'citation ladder must accept its own labels',
  );
  assert.throws(
    () => service.aggregate('correctness', []),
    TypeError,
    'empty rating list must be rejected',
  );

  // ---------------------------------------------------------------------
  // 4. Completeness against required keyword groups.
  // ---------------------------------------------------------------------
  const completeness = service.completeness('We suggest FOLFOX plus pembrolizumab.', [
    ['FOLFOX', '5-FU'],
    ['bevacizumab', 'Avastin'],
    ['pembrolizumab'],
  ]);
  assert.equal(completeness.covered, 2, 'completeness counts covered keyword groups');
  assert.equal(completeness.total, 3, 'completeness reports the number of required groups');
  assert.equal(completeness.ratio, 2 / 3, 'completeness ratio is covered / total');
  assert.deepEqual(completeness.missing, ['bevacizumab'], 'missing groups must be reported');
  const uncovered = service.completeness('No actionable option identified.', [['FOLFOX'], ['pembrolizumab']]);
  assert.equal(uncovered.ratio, 0, 'no covered group gives ratio 0');
  const noGroups = service.completeness('anything', []);
  assert.equal(noGroups.total, 0, 'empty requirement gives total 0');
  assert.equal(noGroups.ratio, null, 'empty requirement cannot produce a division-by-zero ratio');

  // ---------------------------------------------------------------------
  // 5. Tool-use accounting.
  // ---------------------------------------------------------------------
  const usage = service.toolUse(
    [
      { name: 'medsam', required: true },
      { name: 'oncokb', required: true },
      { name: 'calculator', required: false },
    ],
    [
      { name: 'medsam', ok: true },
      { name: 'calculator', ok: false },
    ],
  );
  assert.equal(usage.requiredTotal, 2, 'tool-use accounting counts required tools');
  assert.equal(usage.requiredSuccessful, 1, 'successful required tool is counted');
  assert.equal(usage.requiredFailed, 0, 'never-called required tool is not a failure');
  assert.equal(usage.requiredUnused, 1, 'required tool that was never used is counted');
  assert.equal(usage.notRequiredFailed, 1, 'failed optional tool is counted separately');
  assert.equal(usage.successRatio, 0.5, 'success ratio is successful / required');

  // ---------------------------------------------------------------------
  // 6. Citation self-check against the retrieved context text.
  // ---------------------------------------------------------------------
  const verdicts = service.selfCheck(session.id, 'Follow-up imaging shows the lesion area increased markedly.');
  assert.equal(verdicts.length, 3, 'selfCheck returns one verdict per recorded statement');
  assert.equal(verdicts[0].cited, true, 'first statement carries a citation');
  assert.equal(verdicts[0].aligned, true, 'citation whose statement words appear in the context is aligned');
  assert.equal(verdicts[1].cited, true, 'second statement carries a citation');
  assert.equal(verdicts[1].aligned, false, 'citation whose statement words are absent from the context is not aligned');
  assert.equal(verdicts[2].cited, false, 'uncited statement must be reported as uncited');
  assert.equal(verdicts[2].aligned, null, 'uncited statement has no alignment verdict');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', 'this check only accepts the evaluationFeedback role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask harness');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `installed plugin must publish live service "${SERVICE_NAME}"`);

  const prompt = 'Review the imaging measurement and give a follow-up recommendation.';

  await runTask({
    prompt,
    responses: [
      // 1. Real successful native bash call.
      { tool: 'bash', arguments: { description: 'measure lesion area', command: "printf '518\\n'" } },
      // 2. Real failed command: args are valid, the command itself exits 7.
      { tool: 'bash', arguments: { description: 'read follow-up scan', command: 'exit 7' } },
      // 3. Real tool-call argument rejection: native bash requires `description`.
      { tool: 'bash', arguments: { command: "printf 'no description\\n'" } },
      // 4. Final assistant answer containing a citation and the measured value.
      'The lesion area is 518 square units [Tool]. Recommend FOLFOX.',
    ],
    before: async (agent) => {
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'agent must see real tool definitions');
      const bash = definitions.find((definition) => definition && definition.name === 'bash');
      assert.ok(bash, `native bash tool must remain visible to the agent, got: ${definitions.map((d) => d.name).join(', ')}`);
      const required = Array.isArray(bash.parameters?.required) ? bash.parameters.required : [];
      assert.ok(
        required.includes('description') && required.includes('command'),
        `bash schema must require description and command, got required=${JSON.stringify(required)}`,
      );
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(events) && events.length > 0, 'runTask must provide real session events');
      assert.ok(Array.isArray(requests) && requests.length > 0, 'runTask must provide real model requests');
      const sid = agent.id;
      assert.ok(typeof sid === 'string' && sid.length > 0, 'real agent must expose its session id');

      const count = (type) => events.filter((event) => event.type === type).length;
      const toolResults = events.filter((event) => event.type === 'tool/result');
      const resultMessages = toolResults.map((event) => event.data?.message).filter(Boolean);
      const errored = resultMessages.filter((message) => message.isError === true);
      const exitFailures = resultMessages.filter(
        (message) => message.isError !== true && contentText(message.content).includes('[exit code: 7]'),
      );

      assert.equal(count('turn/start'), 1, 'one followup must produce exactly one real turn');
      assert.equal(count('tool/call'), 3, 'three tool calls must appear as real tool/call events');
      assert.equal(toolResults.length, 3, 'three tool calls must produce three real tool results');
      assert.equal(errored.length, 1, 'the description-less bash call must become a real isError tool result');
      assert.equal(
        exitFailures.length,
        1,
        'the `exit 7` command must surface as a real [exit code: 7] result without being a tool error',
      );

      // -------------------------------------------------------------------
      // A. Live metrics must agree with the real event stream.
      // -------------------------------------------------------------------
      const snap = service.snapshot(sid);
      assert.ok(snap, `live evaluation service must observe task session ${sid}`);
      assert.ok(snap.events >= events.length, `event counter (${snap.events}) must include all captured events (${events.length})`);
      assert.equal(snap.turns, count('turn/start'), 'turns metric must match real turn/start events');
      assert.equal(snap.steps, count('step/start'), 'steps metric must match real step/start events');
      assert.equal(snap.toolCalls, count('tool/call'), 'toolCalls metric must match real tool/call events');
      assert.equal(
        snap.toolFailures,
        2,
        'toolFailures must count the real failed command and the real rejected tool call (observed 2 failures)',
      );
      assert.equal(snap.lastEventType, 'turn/end', 'last event of the observed task must be turn/end');
      assert.ok(service.listSessions().includes(sid), 'listSessions() must contain the real task session');

      // -------------------------------------------------------------------
      // B. Failure feedback must reach the model through the native loop.
      // -------------------------------------------------------------------
      const requestText = requests
        .map((request) =>
          request.messages
            .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
            .filter((block) => block && block.type === 'text')
            .map((block) => block.text)
            .join('\n'),
        )
        .join('\n');
      assert.ok(
        requestText.includes(prompt),
        'the evaluation task prompt must reach the model through real requests',
      );
      assert.ok(
        requestText.includes('[exit code: 7]'),
        'the failed command result must be fed back to the model as a real tool message',
      );
      assert.ok(
        requests.length >= 4,
        `the model must be called again after each tool result, got ${requests.length} request(s)`,
      );

      // -------------------------------------------------------------------
      // C. Derived feedback from the real final answer.
      // -------------------------------------------------------------------
      const assistantText = events
        .filter((event) => event.type === 'assistant/message')
        .flatMap((event) => (Array.isArray(event.data?.message?.content) ? event.data.message.content : []))
        .filter((block) => block && block.type === 'text')
        .map((block) => block.text)
        .join('\n');
      assert.ok(assistantText.includes('518'), 'final assistant answer must be observed from real events');

      const before = snap.statementCount;
      const added = service.recordAnswer(sid, assistantText);
      assert.equal(added, 2, 'final answer must segment into two rateable statements');
      assert.equal(service.snapshot(sid).statementCount, before + added, 'recorded statements must be tracked live');

      const verdicts = service.selfCheck(sid, 'Follow-up imaging measured the lesion area at 518 square units.');
      assert.equal(verdicts.length, before + added, 'selfCheck covers every recorded statement');
      assert.equal(verdicts[before].cited, true, 'cited statement is recognized from the real answer');
      assert.equal(verdicts[before].aligned, true, 'cited statement whose words appear in the context is aligned');
      assert.equal(verdicts[before + 1].cited, false, 'uncited statement has no citation');
      assert.equal(verdicts[before + 1].aligned, null, 'uncited statement has no alignment verdict');

      const coverage = service.completeness(assistantText, [['518'], ['FOLFOX']]);
      assert.equal(coverage.covered, 2, 'the real answer covers both required keyword groups');
      assert.equal(coverage.ratio, 1, 'the real answer completeness ratio is 1');
    },
  });
}