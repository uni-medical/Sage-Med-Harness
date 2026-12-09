// LOCKED: false
/**
 * Independent acceptance for the AutoBA automatic-code-repair (ACR) feedback entry.
 *
 * Paper control flow (Zhou et al., Adv. Sci. 2024, Section 2.4): after every code
 * execution the module reads stderr/stdout, deterministically detects an error,
 * folds that error into the next code-generation prompt, and repeats until the
 * code executes without errors. This entry keeps the native DSH Agent and adds an
 * evaluation-feedback extension: per-session execution evidence + repair-loop
 * state exposed as a plugin service, plus a dynamic systemPrompt context that is
 * what actually reaches the next model request.
 *
 * Verified here against real DSH services only:
 *  - the provided `autobaAcrFeedback` service (real ctx.reflect lookup),
 *  - a real Session,
 *  - real `ctx.systemPrompt.assemble({})` output,
 *  - a real Agent turn (integrationCheck) whose failing bash calls derive from a
 *    deterministic response sequence, never from a hand-built tool result.
 * Pure classification helpers are covered by the installed self-tests; this file
 * does not import plugin source or test code.
 */

async function resolveService(ctx, name) {
  const reflect = ctx && ctx.reflect;
  if (reflect && typeof reflect.get === 'function') {
    const value = reflect.get(name);
    return value && typeof value.then === 'function' ? await value : value;
  }
  return ctx ? ctx[name] : undefined;
}

/** Text blocks of one message only (never a recursive string scan). */
function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** Model-visible text of one request: messages[].content text blocks only. */
function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map(messageText).filter(Boolean).join('\n');
}

function toolResultTexts(events) {
  if (!Array.isArray(events)) return [];
  return events
    .filter((event) => event && event.type === 'tool/result')
    .map((event) => messageText(event.data && event.data.message ? event.data.message : event.data))
    .filter(Boolean);
}

/** Lines of a resolved systemPrompt context snapshot. */
function contextLines(assembled) {
  const contexts = assembled && Array.isArray(assembled.contexts) ? assembled.contexts : [];
  return contexts
    .filter((entry) => entry && typeof entry.text === 'string')
    .flatMap((entry) => entry.text.split('\n'))
    .map((line) => line.trim())
    .filter(Boolean);
}

async function createRealSession(ctx, assert) {
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create must exist');
  let session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  if (session && typeof session.then === 'function') session = await session;
  assert.ok(session, 'a real DSH session must be created');
  const id = session.id || (session.header && session.header.id);
  assert.ok(typeof id === 'string' && id.length > 0, 'a real DSH session must expose its id');
  return { session, sessionId: id };
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback');

  const service = await resolveService(ctx, 'autobaAcrFeedback');
  assert.ok(service, 'the entry must provide its prefixed service "autobaAcrFeedback" through ctx.provide');
  assert.equal(typeof service.recordExecution, 'function', 'service must accept real execution evidence');
  assert.equal(typeof service.getSummary, 'function', 'service must expose the per-session repair-loop summary');

  // Unknown sessions have no fabricated state.
  assert.equal(service.getSummary('autoba-acr-unknown-session'), null);

  // --- Failure evidence: deterministic detection + first repair attempt -------
  const { sessionId } = await createRealSession(ctx, assert);
  const missingToolStderr = 'bash: line 1: autoba_probe_missing_cmd: command not found';
  service.recordExecution(sessionId, { stderr: missingToolStderr, stdout: '', exitCode: 127 });

  let summary = service.getSummary(sessionId);
  assert.ok(summary, 'recording a real failure must create per-session state');
  assert.equal(summary.attempts, 1, 'one execution counts as one repair attempt');
  assert.equal(summary.consecutiveFailures, 1, 'a failing execution increments consecutive failures');
  assert.equal(summary.lastCode, 'command-not-found', 'stderr "command not found" must classify as command-not-found');

  let lines = contextLines(await ctx.systemPrompt.assemble({}));
  let sessionLines = lines.filter((line) => line.includes(sessionId));
  assert.ok(sessionLines.length > 0, 'the current evaluation summary must be a dynamic systemPrompt context for this session');
  assert.ok(sessionLines.join('\n').includes('command-not-found'), 'the dynamic context must expose the detected error class');
  assert.ok(
    sessionLines.join('\n').includes('command not found'),
    'the dynamic context must carry the captured error text for code regeneration',
  );

  // --- Same error signature twice: deterministic stop/escalation -------------
  service.recordExecution(sessionId, { stderr: missingToolStderr, stdout: '', exitCode: 127 });
  summary = service.getSummary(sessionId);
  assert.equal(summary.attempts, 2);
  assert.equal(summary.consecutiveFailures, 2);
  assert.ok(summary.status !== 'retrying', 'a repeated error signature must stop retrying');
  assert.match(String(summary.lastReason), /repeat|signature|escalat|stop/i, 'stop must name the repeated error signature');
  assert.match(String(summary.status), /escalat|exhaust|stop/i, 'status must record escalation, not another retry');

  // --- Success evidence clears the repair loop ------------------------------
  service.recordExecution(sessionId, { stderr: '', stdout: 'All reads processed successfully.', exitCode: 0 });
  summary = service.getSummary(sessionId);
  assert.equal(summary.consecutiveFailures, 0, 'a successful execution resets consecutive failures');
  assert.match(String(summary.status), /succe|ok|stop/i, 'success must be recorded as a resolved sample');
  lines = contextLines(await ctx.systemPrompt.assemble({}));
  sessionLines = lines.filter((line) => line.includes(sessionId));
  assert.ok(sessionLines.length > 0);
  assert.ok(
    !sessionLines.join('\n').includes('command-not-found'),
    'a resolved session must no longer advertise the previous failure as the current repair target',
  );

  // --- Attempt limit: distinct error signatures exhaust retries -------------
  const { sessionId: secondSessionId } = await createRealSession(ctx, assert);
  service.recordExecution(secondSessionId, { stderr: 'No such file or directory: /data/a.fq', stdout: '', exitCode: 1 });
  service.recordExecution(secondSessionId, { stderr: 'syntax error near unexpected token', stdout: '', exitCode: 2 });
  service.recordExecution(secondSessionId, { stderr: 'Permission denied', stdout: '', exitCode: 1 });
  const exhausted = service.getSummary(secondSessionId);
  assert.ok(exhausted.attempts >= 3, 'each distinct failure must accumulate attempts');
  assert.match(String(exhausted.status), /escalat|exhaust|stop/i, 'the retry limit must stop the loop');
  assert.match(String(exhausted.lastReason), /attempt|max|limit|exhaust/i, 'the retry limit must state why it stopped');

  // --- Boundary: invalid observations are rejected, not invented ------------
  assert.throws(() => service.recordExecution('', { stderr: 'x' }), TypeError);
  assert.equal(service.getSummary(''), null);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback');

  const service = await resolveService(ctx, 'autobaAcrFeedback');
  assert.ok(service, 'the entry must provide its prefixed service "autobaAcrFeedback" through ctx.provide');
  assert.equal(typeof service.getSummary, 'function');

  // Deterministic tool arguments; name/params are checked against the real bash
  // definition inside before(agent) so a wrong contract fails as a check error.
  const probe = 'autoba_acr_probe_cmd_7f3a';
  const command = `${probe} --version`;
  const bashCall = { tool: 'bash', arguments: { command, description: 'Run missing ACR probe command' } };

  await runTask({
    prompt: `Trim the RNA-seq reads with the ACR probe tool "${probe}" and report what happens.`,
    responses: [bashCall, bashCall, 'The same failure repeated, so I stop and escalate for repair.'],
    before: async (agent) => {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'runTask must provide a real Agent session');
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real agent must see registered tool definitions');
      const bash = definitions.find((definition) => definition && definition.name === 'bash');
      assert.ok(bash, 'the real bash tool must be visible to the task agent');
      const schema = bash.inputSchema || bash.parameters || (bash.schema && bash.schema.inputSchema);
      const required = (schema && Array.isArray(schema.required) ? schema.required : []);
      assert.ok(required.includes('command'), 'bash command must be a required parameter');
      assert.ok(required.includes('description'), 'bash description must be a required parameter');
    },
    after: async (agent, { requests, events }) => {
      const sessionId = agent.session.id || (agent.session.header && agent.session.header.id);
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'the real session must expose its id');

      // The failing executions really happened in the session log.
      const results = toolResultTexts(events);
      assert.ok(results.length >= 2, 'the deterministic sequence must produce real tool results');
      const failures = results.filter((text) => /command not found/.test(text));
      assert.ok(failures.length >= 2, 'both probe invocations must really fail with "command not found"');
      assert.ok(
        failures.every((text) => /\[exit code: 127\]/.test(text)),
        'the real bash results must report the nonzero exit marker',
      );

      // The plugin observed those real events and kept per-session loop state.
      const summary = service.getSummary(sessionId);
      assert.ok(summary, 'the plugin must observe real tool/result events for this session');
      assert.ok(summary.attempts >= 2, 'both failing executions must be counted as repair attempts');
      assert.equal(summary.lastCode, 'command-not-found', 'real stderr text must classify as command-not-found');
      assert.ok(summary.consecutiveFailures >= 2);
      assert.match(String(summary.status), /escalat|exhaust|stop/i, 'repeated signature must escalate');
      assert.match(String(summary.lastReason), /repeat|signature|escalat|stop/i);

      // The summary is a real dynamic systemPrompt context, not only a service value.
      const assembled = await ctx.systemPrompt.assemble({});
      const lines = contextLines(assembled);
      const feedbackLines = lines.filter((line) => line.includes(sessionId));
      assert.ok(feedbackLines.length > 0, 'the evaluation summary must be a dynamic systemPrompt context');
      assert.ok(feedbackLines.join('\n').includes('command-not-found'), 'the context must expose the failing command class');

      // And it reached the model: a request after the first failure carries the
      // exact feedback line the plugin produced (text blocks of messages only).
      assert.ok(requests.length >= 3, 'the turn must span the failing step, the repeated call, and the closing answer');
      const later = requests.slice(1).map(requestText);
      const visible = feedbackLines.some((line) => line.length >= 8 && later.some((text) => text.includes(line)));
      assert.ok(visible, 'the plugin feedback must be present in a model request after the first observed failure');
      assert.ok(
        !requestText(requests[0]).includes(feedbackLines.find((line) => line.length >= 8) || '\u0000'),
        'the first request precedes the failure, so it must not already contain that feedback line',
      );
    },
  });
}