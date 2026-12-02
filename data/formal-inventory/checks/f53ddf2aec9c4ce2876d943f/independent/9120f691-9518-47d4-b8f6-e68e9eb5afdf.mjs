/**
 * Independent host-behavior acceptance checks for the "biolab-hier-orchestrator"
 * Entry (harness role: orchestration).
 *
 * The Entry declares itself as an *extension* service, not an AgentFactory
 * replacement: it exposes `biolabHierOrchService` through ctx.provide and
 * registers the `biolabHierOrchState` systemPrompt context whose text is the
 * live phase/goal/order/replans/last-failure snapshot.
 *
 * runtimeCheck drives the installed service over the documented
 * plan -> assign -> execute -> reflect -> critic -> replan -> report -> done
 * control flow, including the negative planner/reasoner/critic inputs and the
 * terminal-state guards, and reads the prompt context through the real
 * ctx.systemPrompt service.
 *
 * integrationCheck uses one real deterministic Agent turn in a fresh DSH
 * profile. It first proves the state text actually reaches the model request
 * body exactly once, then requires the paper's control flow to be *driven* by
 * the real turn: a completed Agent turn must advance the orchestration state
 * without the check mutating it again. The current Entry only exposes plain
 * service methods plus a prompt context, so this driving assertion is expected
 * to fail until a host path (event/turn hook or model-visible tool) consumes
 * the retry/next-phase/abort decisions.
 */

const STATE_CONTEXT_NAME = 'biolabHierOrchState';
const STATE_MARKER = '[biolab-hier-orchestrator] current orchestration state:';

function occurrences(text, needle) {
  let total = 0;
  let cursor = 0;
  while ((cursor = text.indexOf(needle, cursor)) !== -1) {
    total += 1;
    cursor += needle.length;
  }
  return total;
}

function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages.map(messageText).join('\n');
}

function findStateContext(assembly) {
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
  return contexts.find((context) => context && context.name === STATE_CONTEXT_NAME);
}

function stateText(assembly) {
  const context = findStateContext(assembly);
  return context && typeof context.text === 'string' ? context.text : '';
}

function lastMessage(state) {
  return state.messages[state.messages.length - 1];
}

function mustThrow(assert, label, action) {
  let caught;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, label + ' must reject the call instead of accepting it');
}

function assistantText(events) {
  const parts = [];
  for (const event of events || []) {
    if (!event || event.type !== 'assistant/message') continue;
    const content = event.data && event.data.message && event.data.message.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function userText(events) {
  const parts = [];
  for (const event of events || []) {
    if (!event || event.type !== 'user/message') continue;
    const content = event.data && event.data.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function snapshotMessage(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages.filter((message) => messageText(message).includes(STATE_MARKER));
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration', 'Entry harness role must be orchestration');

  const service = ctx.reflect.get('biolabHierOrchService');
  assert.ok(service && typeof service === 'object', 'the Entry must provide biolabHierOrchService on the DSH context');
  for (const method of ['plan', 'assemble', 'recordSuccess', 'recordFailure', 'critique', 'report', 'getState']) {
    assert.equal(typeof service[method], 'function', 'biolabHierOrchService.' + method + ' must be a callable service method');
  }

  // ---- initial state and initial prompt context ---------------------------
  let state = service.getState();
  assert.equal(state.phase, 'plan', 'a fresh orchestration must start in phase=plan');
  assert.equal(state.goal, '');
  assert.deepEqual(state.tasks, []);
  assert.deepEqual(state.order, []);
  assert.equal(state.replans, 0);
  assert.deepEqual(state.failures, []);
  assert.deepEqual(state.messages, []);

  let assembly = await ctx.systemPrompt.assemble({});
  assert.ok(findStateContext(assembly), 'systemPrompt must register the ' + STATE_CONTEXT_NAME + ' context');
  let text = stateText(assembly);
  assert.ok(text.startsWith(STATE_MARKER), 'state context text must carry the plugin-prefixed orchestration header');
  assert.match(text, /^phase=plan$/m);
  assert.match(text, /^replans=0$/m);
  assert.equal(occurrences(text, 'phase='), 1, 'the prompt context must state the phase exactly once');
  assert.equal(occurrences(text, STATE_MARKER), 1, 'the prompt context must contain its header exactly once');
  assert.ok(!text.includes('lastFailure='), 'a fresh state must not claim a last failure');

  // ---- planner negatives: rejected input must not mutate the state -------
  const badPlans = [
    ['empty goal', () => service.plan('', [{ id: 'a', goal: 'a', assignee: 'planner' }])],
    ['empty subgoal list', () => service.plan('goal', [])],
    [
      'duplicate subgoal ids',
      () =>
        service.plan('goal', [
          { id: 'a', goal: 'a', assignee: 'planner' },
          { id: 'a', goal: 'b', assignee: 'executor' },
        ]),
    ],
    ['unknown dependency', () => service.plan('goal', [{ id: 'a', goal: 'a', assignee: 'planner', dependsOn: ['ghost'] }])],
    ['self dependency', () => service.plan('goal', [{ id: 'a', goal: 'a', assignee: 'planner', dependsOn: ['a'] }])],
    ['unknown role', () => service.plan('goal', [{ id: 'a', goal: 'a', assignee: 'wizard' }])],
    ['missing goal field', () => service.plan('goal', [{ id: 'a', assignee: 'planner' }])],
    [
      'dependency cycle',
      () =>
        service.plan('goal', [
          { id: 'a', goal: 'a', assignee: 'planner', dependsOn: ['b'] },
          { id: 'b', goal: 'b', assignee: 'executor', dependsOn: ['a'] },
        ]),
    ],
  ];
  for (const [label, action] of badPlans) mustThrow(assert, 'planner must reject ' + label, action);
  state = service.getState();
  assert.equal(state.phase, 'plan', 'rejected planning input must not advance the phase');
  assert.equal(state.tasks.length, 0);
  assert.equal(state.messages.length, 0, 'rejected planning input must not enter the message bus');

  // ---- plan -> assign ----------------------------------------------------
  const planned = service.plan('prioritize CRISPR targets for TNFSF11', [
    { id: 'mine', goal: 'mine target evidence', assignee: 'planner' },
    { id: 'rank', goal: 'rank candidate targets', assignee: 'executor', dependsOn: ['mine'] },
  ]);
  assert.deepEqual(planned.order, ['mine', 'rank'], 'planner must return the deterministic topological order');
  assert.equal(planned.phase, 'assign');
  state = service.getState();
  assert.equal(state.phase, 'assign');
  assert.equal(state.goal, 'prioritize CRISPR targets for TNFSF11');
  assert.deepEqual(state.order, ['mine', 'rank']);
  assert.deepEqual(state.tasks.map((task) => task.id), ['mine', 'rank']);
  assert.equal(state.messages.length, 1);
  assert.deepEqual(state.messages[0], {
    seq: 1,
    kind: 'plan',
    payload: { goal: 'prioritize CRISPR targets for TNFSF11', order: ['mine', 'rank'] },
  });

  // getState must be a detached snapshot, not a live view of internal state.
  const snapshot = service.getState();
  snapshot.order.push('tampered');
  snapshot.goal = 'tampered';
  assert.deepEqual(service.getState().order, ['mine', 'rank'], 'getState must not expose the live order array');
  assert.equal(service.getState().goal, 'prioritize CRISPR targets for TNFSF11');

  // ---- reasoner: missing tasks keep the phase, full assembly advances ----
  const partial = service.assemble([{ taskId: 'mine', modules: ['literature'] }]);
  assert.equal(partial.coherent, false, 'an assembly with missing tasks must not be coherent');
  assert.deepEqual(partial.missingTasks, ['rank']);
  assert.deepEqual(partial.modules, ['literature']);
  assert.equal(service.getState().phase, 'assign', 'an incoherent assembly must not advance to execute');
  assert.deepEqual(lastMessage(service.getState()).payload.missingTasks, ['rank']);

  mustThrow(assert, 'reasoner must reject an unknown task', () => service.assemble([{ taskId: 'ghost', modules: ['x'] }]));
  mustThrow(assert, 'reasoner must reject a duplicate task step', () =>
    service.assemble([
      { taskId: 'mine', modules: ['x'] },
      { taskId: 'mine', modules: ['y'] },
    ]),
  );
  assert.equal(service.getState().phase, 'assign', 'rejected reasoner input must not advance the phase');
  assert.equal(service.getState().messages.length, 2, 'rejected reasoner input must not enter the message bus');

  const full = service.assemble([
    { taskId: 'mine', modules: ['literature', 'kb'] },
    { taskId: 'rank', modules: ['kb', 'ranking'] },
  ]);
  assert.equal(full.coherent, true, 'a complete assembly must be coherent');
  assert.deepEqual(full.missingTasks, []);
  assert.deepEqual(full.modules, ['literature', 'kb', 'ranking'], 'assembled modules must be deduplicated in order');
  assert.equal(service.getState().phase, 'execute', 'a coherent assembly must advance to execute');

  assembly = await ctx.systemPrompt.assemble({});
  text = stateText(assembly);
  assert.match(text, /^phase=execute$/m);
  assert.match(text, /^goal=prioritize CRISPR targets for TNFSF11$/m);
  assert.match(text, /^order=mine>rank$/m);
  assert.match(text, /^replans=0$/m);
  assert.ok(!text.includes('lastFailure='));
  assert.equal(occurrences(text, STATE_MARKER), 1);

  // ---- reflection: failure classes map to the documented fix actions -----
  let advice = service.recordFailure('rank', { kind: 'timeout' }, 1);
  assert.deepEqual(advice, { kind: 'timeout', action: 'retry', attempt: 1, exhausted: false });
  assert.equal(service.getState().phase, 'execute', 'a recoverable failure must stay in the execute loop');
  assert.deepEqual(service.getState().failures[0], { taskId: 'rank', kind: 'timeout', action: 'retry', attempt: 1 });

  advice = service.recordFailure('rank', 'Traceback: SyntaxError: unexpected token', 2);
  assert.equal(advice.kind, 'code-error', 'syntax/traceback text must be classified as code-error');
  assert.equal(advice.action, 'revise-code');

  advice = service.recordFailure('rank', { kind: 'model-mismatch' }, 1);
  assert.equal(advice.kind, 'model-mismatch');
  assert.equal(advice.action, 'substitute-model');

  advice = service.recordFailure('rank', { message: 'socket hang up' }, 1);
  assert.equal(advice.kind, 'unknown', 'unrecognized errors must be classified as unknown');
  assert.equal(advice.action, 'retry');

  advice = service.recordFailure('rank', { kind: 'invalid-input' }, 2);
  assert.equal(advice.kind, 'invalid-input');
  assert.equal(advice.action, 'retry', 'an invalid-input failure below the attempt limit must be retried');
  assert.equal(advice.exhausted, false);
  assert.equal(service.getState().phase, 'execute');
  assert.equal(service.getState().failures.length, 5);

  assembly = await ctx.systemPrompt.assemble({});
  text = stateText(assembly);
  assert.match(text, /^phase=execute$/m);
  assert.match(text, /^lastFailure=invalid-input:retry$/m, 'the prompt must surface the most recent failure and fix action');

  // ---- execute success -> critic -----------------------------------------
  assert.equal(service.recordSuccess('rank'), 'critic');
  assert.equal(service.getState().phase, 'critic');
  assembly = await ctx.systemPrompt.assemble({});
  text = stateText(assembly);
  assert.match(text, /^phase=critic$/m);
  assert.match(text, /^lastFailure=invalid-input:retry$/m);

  // ---- critic rejects invalid criteria/output without a transition --------
  mustThrow(assert, 'critic must reject an empty criterion list', () => service.critique([], {}));
  mustThrow(assert, 'critic must reject an unknown criterion kind', () =>
    service.critique([{ kind: 'vibes', name: 'target' }], { target: 'TNFSF11' }),
  );
  mustThrow(assert, 'critic must reject a non-object output', () =>
    service.critique([{ kind: 'semantic', name: 'target' }], null),
  );
  mustThrow(assert, 'reporter must reject an empty summary', () => service.report(''));
  assert.equal(service.getState().phase, 'critic', 'rejected critic/report input must not change the phase');

  // ---- critic fail -> replan (bounded) -> execute again ------------------
  let verdict = service.critique(
    [
      { kind: 'structural', name: 'sections', check: (value) => Array.isArray(value) && value.length >= 2 },
      { kind: 'statistical', name: 'pvalue', check: (value) => typeof value === 'number' && value < 0.05 },
      { kind: 'semantic', name: 'target', check: (value) => value === 'TNFSF11' },
    ],
    { sections: ['only-one'], pvalue: 0.2, target: 'PD-1' },
  );
  assert.equal(verdict.decision, 'replan');
  assert.deepEqual(verdict.failed.map((item) => item.name), ['sections', 'pvalue', 'target']);
  assert.equal(verdict.phase, 'assign', 'a failed critique must return to assign for the next attempt');
  assert.equal(verdict.replans, 1, 'the replan budget must be consumed exactly once');
  assert.equal(service.getState().replans, 1);
  assert.deepEqual(lastMessage(service.getState()).payload.decision, 'replan');

  assembly = await ctx.systemPrompt.assemble({});
  text = stateText(assembly);
  assert.match(text, /^phase=assign$/m);
  assert.match(text, /^replans=1$/m);

  const reassembled = service.assemble([
    { taskId: 'mine', modules: ['literature', 'kb'] },
    { taskId: 'rank', modules: ['kb', 'ranking'] },
  ]);
  assert.equal(reassembled.coherent, true);
  assert.equal(service.getState().phase, 'execute');
  assert.equal(service.recordSuccess('mine'), 'critic');

  // ---- critic accept -> report -> done -----------------------------------
  verdict = service.critique(
    [
      { kind: 'structural', name: 'sections', check: (value) => Array.isArray(value) && value.length >= 2 },
      { kind: 'statistical', name: 'pvalue', check: (value) => typeof value === 'number' && value < 0.05 },
      { kind: 'semantic', name: 'target', check: (value) => value === 'TNFSF11' },
    ],
    { sections: ['targets', 'ranking'], pvalue: 0.01, target: 'TNFSF11' },
  );
  assert.equal(verdict.decision, 'accept');
  assert.equal(verdict.failed.length, 0);
  assert.equal(verdict.phase, 'report');
  assert.equal(service.report('TNFSF11 target prioritized; 2 modules assembled; provenance in message bus'), 'done');
  assert.equal(service.getState().phase, 'done');

  assembly = await ctx.systemPrompt.assemble({});
  text = stateText(assembly);
  assert.match(text, /^phase=done$/m);
  assert.match(text, /^goal=prioritize CRISPR targets for TNFSF11$/m);
  assert.match(text, /^order=mine>rank$/m);
  assert.match(text, /^replans=1$/m);
  assert.match(text, /^lastFailure=invalid-input:retry$/m);
  assert.equal(occurrences(text, STATE_MARKER), 1, 'the state snapshot must not be duplicated in the prompt context');

  // ---- structured, sequenced message bus ---------------------------------
  state = service.getState();
  assert.deepEqual(
    state.messages.map((message) => message.kind),
    [
      'plan',
      'assign',
      'assign',
      'execute',
      'reflect',
      'execute',
      'reflect',
      'execute',
      'reflect',
      'execute',
      'reflect',
      'execute',
      'reflect',
      'execute',
      'critic',
      'assign',
      'execute',
      'critic',
      'report',
    ],
    'every state change must be recorded on the ordered message bus',
  );
  state.messages.forEach((message, index) => {
    assert.equal(message.seq, index + 1, 'message sequence numbers must be strictly monotonic with no gaps');
    assert.ok(typeof message.kind === 'string' && message.kind.length > 0);
    assert.ok(message.payload && typeof message.payload === 'object');
  });
  assert.deepEqual(state.messages[4].payload, {
    taskId: 'rank',
    kind: 'timeout',
    action: 'retry',
    attempt: 1,
    exhausted: false,
  });
  assert.deepEqual(state.messages[18].payload, {
    summary: 'TNFSF11 target prioritized; 2 modules assembled; provenance in message bus',
  });

  // ---- terminal state guards ---------------------------------------------
  mustThrow(assert, 'done must reject a new plan', () =>
    service.plan('again', [{ id: 'again', goal: 'again', assignee: 'planner' }]),
  );
  mustThrow(assert, 'done must reject a coherent assembly', () =>
    service.assemble([
      { taskId: 'mine', modules: ['x'] },
      { taskId: 'rank', modules: ['y'] },
    ]),
  );
  mustThrow(assert, 'done must reject execution records', () => service.recordSuccess('mine'));
  mustThrow(assert, 'done must reject failure records', () => service.recordFailure('rank', { kind: 'timeout' }, 1));
  mustThrow(assert, 'done must reject a critique', () =>
    service.critique([{ kind: 'semantic', name: 'target' }], { target: 'TNFSF11' }),
  );
  mustThrow(assert, 'done must reject a second report', () => service.report('again'));
  assert.equal(service.getState().phase, 'done', 'a terminal state must not be reopened by rejected operations');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration', 'Entry harness role must be orchestration');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real task helper');

  const service = ctx.reflect.get('biolabHierOrchService');
  assert.ok(service && typeof service.plan === 'function', 'the Entry must provide biolabHierOrchService in the fresh profile');

  let phaseBefore = '';
  let messagesBefore = 0;
  let pluginTools = [];

  // ---- one real Agent turn against a live execute/retry orchestration ------
  await runTask({
    prompt: 'Execute the planned TNFSF11 antibody target workflow and report the first failed attempt.',
    responses: ['Recorded the failed attempt; continuing under the orchestration decision.'],
    async before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id, 'runTask must expose a real Agent');
      assert.ok(agent.session && agent.session.id === agent.id, 'the Agent must own a real DSH session');

      const planned = service.plan('prioritize antibody targets for TNFSF11', [
        { id: 'mine', goal: 'mine target evidence', assignee: 'planner' },
        { id: 'rank', goal: 'rank candidate targets', assignee: 'executor', dependsOn: ['mine'] },
      ]);
      assert.deepEqual(planned.order, ['mine', 'rank']);
      const assembled = service.assemble([
        { taskId: 'mine', modules: ['literature'] },
        { taskId: 'rank', modules: ['ranking'] },
      ]);
      assert.equal(assembled.coherent, true);
      const advice = service.recordFailure('rank', { kind: 'timeout' }, 1);
      assert.equal(advice.action, 'retry');

      const before = service.getState();
      assert.equal(before.phase, 'execute', 'the setup must leave a live execute phase');
      phaseBefore = before.phase;
      messagesBefore = before.messages.length;
      pluginTools = ctx.tools.definitions()
        .filter((definition) => /biolab/i.test(definition.name))
        .map((definition) => definition.name);

      const assembly = await ctx.systemPrompt.assemble({});
      assert.ok(findStateContext(assembly), 'the state context must be registered in the fresh profile');
      const text = stateText(assembly);
      assert.match(text, /^phase=execute$/m);
      assert.match(text, /^lastFailure=timeout:retry$/m);
    },
    async after(agent, { requests, events }) {
      // 1) Host behavior that already exists: the live state reaches the model.
      assert.ok(requests.length >= 1, 'the real Agent turn must issue at least one model request');
      const body = requestText(requests[requests.length - 1]);
      assert.match(body, /^phase=execute$/m, 'the model request must contain the live execute phase');
      assert.ok(body.includes('goal=prioritize antibody targets for TNFSF11'), 'the model request must contain the goal');
      assert.ok(body.includes('order=mine>rank'), 'the model request must contain the planned task order');
      assert.ok(body.includes('lastFailure=timeout:retry'), 'the model request must contain the latest failure advice');
      assert.equal(
        occurrences(body, STATE_MARKER),
        1,
        'the orchestration snapshot must appear exactly once in a single request body',
      );
      const hits = snapshotMessage(requests[requests.length - 1]);
      assert.equal(hits.length, 1, 'the state snapshot must be carried by exactly one message');
      assert.equal(hits[0].role, 'user', 'a dynamic prompt context must materialize as a user-role snapshot');
      assert.ok(
        userText(events).includes('Execute the planned TNFSF11 antibody target workflow'),
        'the user turn must carry the requested task text',
      );
      assert.ok(
        assistantText(events).includes('Recorded the failed attempt;'),
        'the assistant turn must carry the deterministic response',
      );

      // 2) Required host behavior: the paper's decisions must drive execution.
      // A prompt context and plain return values are advisory; after a real
      // completed turn the Entry itself must have consumed the execution result
      // and advanced the state machine (or terminated the run) without the
      // check calling another mutating service method.
      const stateAfter = service.getState();
      assert.ok(
        stateAfter.messages.length > messagesBefore && stateAfter.phase !== phaseBefore,
        'the paper control flow must be driven by real DSH execution: a completed Agent turn must advance the orchestration state without the check mutating it again. ' +
          'Observed before phase=' +
          phaseBefore +
          ' messages=' +
          messagesBefore +
          '; after phase=' +
          stateAfter.phase +
          ' messages=' +
          stateAfter.messages.length +
          '; model-visible plugin tools=[' +
          pluginTools.join(', ') +
          ']. ' +
          'This Entry exposes only plain service methods (plan/assemble/recordFailure/critique/report) plus a systemPrompt context, so the retry / next-phase / abort decisions are never consumed by the native Agent loop: they run only when an external caller happens to invoke them. ' +
          'Bind the state machine to a real host path (observe session/turn/tool events and advance or terminate, or expose a model-visible tool whose returned decision the Agent must follow) before claiming the orchestration mechanism.',
      );
    },
  });
}