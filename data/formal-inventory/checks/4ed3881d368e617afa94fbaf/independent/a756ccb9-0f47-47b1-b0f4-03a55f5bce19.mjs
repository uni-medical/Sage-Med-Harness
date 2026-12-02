// LOCKED: false
/**
 * Independent host-behaviour acceptance for the evaluationFeedback entry.
 *
 * Paper basis (Liévin et al., Nature 2026, "Towards conversational artificial
 * intelligence for disease management"): AMIE's evaluation is a deterministic
 * evidence layer over real clinical interactions (visit counts, guideline
 * references, rubric outcomes), and the paper's ablations compare generated
 * behaviour against fixed evaluation criteria. This entry declares the
 * deterministic evaluation-feedback slice: collect verifiable execution
 * evidence from real DSH session events (turn/step counts, repeated tool calls,
 * failed compactions, errors, elapsed time), apply configurable acceptance
 * thresholds, and return a structured report plus a revise/stop decision.
 *
 * Integration declaration: this is an EXTENSION of the native Agent, not a
 * replacement. The plugin observes real host session events and exposes a
 * deterministic verdict service; it does not drive the next model/tool call
 * and its revise/stop advice is consumed by the caller. Nothing here claims
 * that the plugin terminates or re-plans the host loop.
 *
 * All assertions use real host services from the supplied ctx:
 * - ctx.reflect.get('amieEvalFeedback') for the registered service;
 * - ctx.sessions.create / session.append for real Session events;
 * - ctx.tools.definitions(agent) for the real tool contract;
 * - runTask for a real Agent turn with deterministic model responses.
 */

const SERVICE_KEY = 'amieEvalFeedback';
const PROMPT_MARKER = '两次相同的只读检查命令';
const BASH_ARGS = Object.freeze({ description: '打印固定标记 A', command: 'printf A' });

function violationCodes(verdict) {
  const list = verdict && Array.isArray(verdict.violations) ? verdict.violations : [];
  return new Set(list.map((v) => (v && typeof v.code === 'string' ? v.code : '')));
}

function toolResultData(callId, isError) {
  return {
    turn: 0,
    step: 0,
    message: {
      id: 'independent-tool-result-' + callId,
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text: isError ? 'independent tool failure' : 'A' }],
      isError,
    },
  };
}

/** Real model-visible text of one request: only text blocks of messages[].content. */
function requestText(request) {
  const lines = [];
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  for (const message of messages) {
    if (!message) continue;
    const content = message.content;
    if (typeof content === 'string') {
      lines.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') lines.push(block.text);
      }
    }
  }
  return lines.join('\n');
}

/**
 * Same-profile runtime behaviour on real Session events. Each fixture is a real
 * session created through ctx.sessions.create and mutated through append, so
 * the plugin's session/event observation is the only path into its state.
 */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback', 'entry role must be evaluationFeedback');
  assert.ok(ctx && typeof ctx === 'object', 'ctx is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get is required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create is required');

  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', `registered service ${SERVICE_KEY} is required`);
  for (const method of ['record', 'summary', 'evaluate', 'decision', 'reset']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_KEY}.${method} must be a function`);
  }

  const cwd = (ctx && typeof ctx.cwd === 'string' && ctx.cwd) || (typeof process !== 'undefined' ? process.cwd() : '/tmp');
  const newSession = () => {
    const session = ctx.sessions.create(undefined, { meta: { cwd } });
    assert.ok(session && typeof session.append === 'function', 'real session with append is required');
    return session;
  };

  // S1: one real turn, two identical tool calls, a measurable elapsed gap.
  const s1 = newSession();
  s1.append('turn/start', { turn: 0 });
  s1.append('step/start', { turn: 0, step: 0 });
  s1.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'call-1',
    name: 'bash',
    arguments: JSON.stringify(BASH_ARGS),
  });
  s1.append('step/end', { turn: 0, step: 0 });
  await new Promise((resolve) => setTimeout(resolve, 15));
  s1.append('step/start', { turn: 0, step: 1 });
  s1.append('tool/call', {
    turn: 0,
    step: 1,
    callId: 'call-2',
    name: 'bash',
    arguments: JSON.stringify(BASH_ARGS),
  });
  s1.append('step/end', { turn: 0, step: 1 });
  s1.append('turn/end', { turn: 0 });

  const summary1 = service.summary(s1);
  assert.ok(summary1 && typeof summary1 === 'object', 'summary must be an object');
  assert.ok(summary1.eventCount >= 8, 'real appended events must be observed, got ' + summary1.eventCount);
  assert.equal(summary1.turnStarts, 1, 'turn/start evidence must be counted');
  assert.equal(summary1.turnEnds, 1, 'turn/end evidence must be counted');
  assert.equal(summary1.stepStarts, 2, 'step/start evidence must be counted');
  assert.equal(summary1.stepEnds, 2, 'step/end evidence must be counted');
  assert.equal(summary1.toolCalls, 2, 'real tool/call events must be counted');
  assert.ok(
    summary1.repeatedToolCalls >= 1,
    'two real tool/call events with identical name and arguments must be counted as repetition, got ' +
      summary1.repeatedToolCalls,
  );
  assert.ok(
    typeof summary1.elapsedMs === 'number' && summary1.elapsedMs >= 1,
    'elapsed time must be derived from real event times, got ' + summary1.elapsedMs,
  );

  const verdict1 = service.evaluate(s1);
  assert.equal(typeof verdict1.passed, 'boolean', 'verdict.passed must be boolean');
  assert.equal(verdict1.passed, false, 'the repetition fixture must violate the default acceptance limits');
  assert.ok(
    violationCodes(verdict1).has('repeated-tool-calls'),
    'repetition must surface as a repeated-tool-calls violation, got ' + Array.from(violationCodes(verdict1)).join(','),
  );
  assert.equal(verdict1.decision, 'revise', 'a violated verdict must advise revise');
  const decision1 = service.decision(s1);
  assert.equal(decision1.action, 'revise', 'decision must follow the violated verdict');
  assert.ok(
    typeof decision1.reason === 'string' && decision1.reason.length > 0,
    'revise decision must carry a reason',
  );

  // S2: clean turn — the pass boundary must produce stop and no violations.
  const s2 = newSession();
  s2.append('turn/start', { turn: 0 });
  s2.append('turn/end', { turn: 0 });
  const summary2 = service.summary(s2);
  assert.equal(summary2.turnStarts, 1, 'clean turn count must be per-session');
  assert.equal(summary2.turnEnds, 1, 'clean turn end count must be per-session');
  assert.equal(summary2.toolCalls, 0, 'sessions must keep independent evidence');
  assert.equal(summary2.repeatedToolCalls, 0, 'clean session must not report repetition');
  const verdict2 = service.evaluate(s2);
  assert.equal(verdict2.passed, true, 'clean turn must pass the acceptance limits');
  assert.equal(verdict2.violations.length, 0, 'clean turn must have no violations');
  assert.equal(service.decision(s2).action, 'stop', 'clean turn must advise stop');

  // S3: unbalanced step — counted starts/ends lead to a structural violation.
  const s3 = newSession();
  s3.append('turn/start', { turn: 0 });
  s3.append('step/start', { turn: 0, step: 0 });
  s3.append('turn/end', { turn: 0 });
  const summary3 = service.summary(s3);
  assert.equal(summary3.stepStarts, 1, 'unbalanced fixture step/start must be counted');
  assert.equal(summary3.stepEnds, 0, 'unbalanced fixture step/end must be counted');
  const verdict3 = service.evaluate(s3);
  assert.equal(verdict3.passed, false, 'unbalanced steps must fail the acceptance limits');
  assert.ok(
    violationCodes(verdict3).has('unbalanced-steps'),
    'unbalanced steps must surface as unbalanced-steps, got ' + Array.from(violationCodes(verdict3)).join(','),
  );
  assert.equal(service.decision(s3).action, 'revise', 'unbalanced steps must advise revise');

  // S4: real compaction failure representation: compaction/end carries data.error.
  const s4 = newSession();
  s4.append('turn/start', { turn: 0 });
  s4.append('turn/end', { turn: 0 });
  s4.append('compaction/end', { compactionId: 'independent-compaction-1', error: 'summarizer failed' });
  const summary4 = service.summary(s4);
  assert.ok(
    summary4.failedCompactions >= 1,
    'a real compaction/end event carrying an error must be counted as a failed compaction, got ' +
      summary4.failedCompactions,
  );
  const verdict4 = service.evaluate(s4);
  assert.equal(verdict4.passed, false, 'failed compaction must fail the default acceptance limits');
  assert.ok(
    violationCodes(verdict4).has('failed-compactions'),
    'failed compaction must surface as failed-compactions, got ' + Array.from(violationCodes(verdict4)).join(','),
  );
  assert.equal(service.decision(s4).action, 'revise', 'failed compaction must advise revise');

  // S5: real tool failure representation: tool/result with message.isError === true.
  const s5 = newSession();
  s5.append('tool/result', toolResultData('call-error', true), { surfaceOp: 'append' });
  const summary5 = service.summary(s5);
  assert.ok(
    summary5.errors >= 1,
    'a real tool/result with message.isError === true must be counted as an error, got ' + summary5.errors,
  );
  const verdict5 = service.evaluate(s5);
  assert.equal(verdict5.passed, false, 'an observed error must fail the acceptance limits');
  assert.ok(
    violationCodes(verdict5).has('errors'),
    'observed error must surface as errors, got ' + Array.from(violationCodes(verdict5)).join(','),
  );

  // S6: negative control — distinct calls and a successful result are not violations.
  const s6 = newSession();
  s6.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'call-a',
    name: 'bash',
    arguments: JSON.stringify({ description: '标记 A', command: 'printf A' }),
  });
  s6.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'call-b',
    name: 'bash',
    arguments: JSON.stringify({ description: '标记 B', command: 'printf B' }),
  });
  s6.append('tool/result', toolResultData('call-a', false), { surfaceOp: 'append' });
  const summary6 = service.summary(s6);
  assert.equal(summary6.toolCalls, 2, 'negative control tool calls must be counted');
  assert.equal(summary6.repeatedToolCalls, 0, 'distinct tool calls must not be reported as repetition');
  assert.equal(summary6.errors, 0, 'a successful tool result must not be reported as an error');
  assert.equal(summary6.failedCompactions, 0, 'a session without compaction failure must report zero');
  const verdict6 = service.evaluate(s6);
  assert.equal(verdict6.passed, true, 'the negative control must pass the acceptance limits');
  assert.equal(service.decision(s6).action, 'stop', 'the negative control must advise stop');
}

/**
 * Fresh-profile integration: a real Agent turn dispatches two identical native
 * bash calls. The evaluation-feedback service must derive repetition evidence
 * from that real turn and return a revise decision — not from prewritten text.
 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback', 'entry role must be evaluationFeedback');
  assert.ok(ctx && typeof ctx === 'object', 'ctx is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get is required');
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions is required');
  assert.ok(typeof runTask === 'function', 'runTask is required');

  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', `registered service ${SERVICE_KEY} is required`);
  assert.equal(typeof service.summary, 'function', `${SERVICE_KEY}.summary must be a function`);
  assert.equal(typeof service.evaluate, 'function', `${SERVICE_KEY}.evaluate must be a function`);
  assert.equal(typeof service.decision, 'function', `${SERVICE_KEY}.decision must be a function`);

  let bashContract = null;
  const result = await runTask({
    prompt: PROMPT_MARKER + '，然后根据执行证据给出 revise 或 stop 的依据。',
    responses: [
      { tool: 'bash', arguments: { ...BASH_ARGS } },
      { tool: 'bash', arguments: { ...BASH_ARGS } },
      '两次命令均输出 A，执行证据如上。',
    ],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before must receive the real Agent');
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'real tool definitions are required');
      bashContract = definitions.find((definition) => definition && definition.name === 'bash') || null;
      assert.ok(
        bashContract,
        'native bash tool is required; available tools: ' +
          definitions.map((definition) => (definition && definition.name) || '?').join(','),
      );
      const parameters = bashContract.parameters;
      assert.ok(parameters && parameters.type === 'object', 'bash parameters must be a JSON Schema object');
      assert.ok(parameters.properties && typeof parameters.properties === 'object', 'bash parameters must declare properties');
      assert.ok(parameters.properties.command, 'bash schema must declare command');
      assert.ok(parameters.properties.description, 'bash schema must declare description');
      assert.ok(Array.isArray(parameters.required), 'bash schema must declare a top-level required array');
      assert.ok(parameters.required.includes('command'), 'bash command must be required');
      assert.ok(parameters.required.includes('description'), 'bash description must be required');
    },
    after(agent, evidence) {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'after must receive the real Agent session');
      assert.ok(evidence && Array.isArray(evidence.events), 'after must receive the real session events');

      const calls = evidence.events.filter((event) => event && event.type === 'tool/call');
      assert.ok(calls.length >= 2, 'two real tool/call events are required, got ' + calls.length);
      assert.equal(calls[0].data && calls[0].data.name, 'bash', 'first real call must target bash');
      assert.equal(calls[1].data && calls[1].data.name, 'bash', 'second real call must target bash');
      assert.equal(
        JSON.stringify(calls[0].data.arguments),
        JSON.stringify(calls[1].data.arguments),
        'both dispatched bash calls must carry identical arguments',
      );

      const toolResults = evidence.events.filter((event) => event && event.type === 'tool/result');
      assert.ok(toolResults.length >= 2, 'two real tool/result events are required, got ' + toolResults.length);
      for (const toolResult of toolResults.slice(0, 2)) {
        assert.equal(
          toolResult.data && toolResult.data.message && toolResult.data.message.isError,
          false,
          'the dispatched bash calls must complete successfully for this fixture',
        );
      }

      const summary = service.summary(agent.session);
      assert.ok(summary && typeof summary === 'object', 'the service must summarise the real agent session');
      assert.ok(summary.turnStarts >= 1, 'the real turn start must be observed, got ' + summary.turnStarts);
      assert.ok(summary.turnEnds >= 1, 'the real turn end must be observed, got ' + summary.turnEnds);
      assert.ok(summary.stepStarts >= 2, 'the real steps must be observed, got ' + summary.stepStarts);
      assert.ok(summary.toolCalls >= 2, 'the real tool calls must be observed, got ' + summary.toolCalls);
      assert.ok(
        summary.repeatedToolCalls >= 1,
        'two identical real tool calls must be counted as repetition, got ' + summary.repeatedToolCalls,
      );

      const verdict = service.evaluate(agent.session);
      assert.equal(verdict.passed, false, 'repeated real tool calls must fail the default acceptance limits');
      assert.ok(
        violationCodes(verdict).has('repeated-tool-calls'),
        'the real repetition must surface as repeated-tool-calls, got ' + Array.from(violationCodes(verdict)).join(','),
      );
      assert.equal(verdict.decision, 'revise', 'the real repetition verdict must advise revise');
      const decision = service.decision(agent.session);
      assert.equal(decision.action, 'revise', 'the real decision must follow the violated verdict');
      assert.ok(
        typeof decision.reason === 'string' && decision.reason.length > 0,
        'the real revise decision must carry a reason',
      );
    },
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must return real model requests');
  assert.ok(Array.isArray(result.events), 'runTask must return real session events');
  assert.match(
    requestText(result.requests[0]),
    new RegExp(PROMPT_MARKER),
    'the task prompt must reach the real model request',
  );
  assert.ok(
    result.events.some(
      (event) => event && event.type === 'user/message' && JSON.stringify(event.data && event.data.content).includes(PROMPT_MARKER),
    ),
    'the task prompt must be recorded as a real user/message event',
  );
}