// Independent acceptance checks for output-budget-finalization-control.
// Pure JavaScript ESM (no imports, no external dependencies).

function contentToText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    let joined = '';
    for (let index = 0; index < value.length; index += 1) {
      joined += '\n' + contentToText(value[index]);
    }
    return joined;
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.content)) return contentToText(value.content);
    if (Array.isArray(value.parts)) return contentToText(value.parts);
    if (value.message && typeof value.message === 'object') return contentToText(value.message);
  }
  return '';
}

function requestToText(request) {
  if (!request) return '';
  if (typeof request === 'string') return request;
  if (Array.isArray(request.messages)) {
    let joined = '';
    for (let index = 0; index < request.messages.length; index += 1) {
      joined += contentToText(request.messages[index]) + '\n';
    }
    return joined;
  }
  return contentToText(request);
}

function countText(text, search) {
  if (typeof text !== 'string' || typeof search !== 'string' || search.length === 0) return 0;
  let count = 0;
  let index = text.indexOf(search);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(search, index + search.length);
  }
  return count;
}

async function waitForClosed(service, sessionId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const state = service.getSessionState(sessionId);
    if (state && state.status === 'closed') return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return service.getSessionState(sessionId);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('medOutputBudgetFinalization');
    assert.ok(service, 'medOutputBudgetFinalization service is registered');
    assert.equal(typeof service.handleSessionEvent, 'function', 'handleSessionEvent is available');
    assert.equal(typeof service.getSessionState, 'function', 'getSessionState is available');
    assert.equal(typeof service.canStartTurn, 'function', 'canStartTurn is available');
    assert.equal(typeof service.canUseTool, 'function', 'canUseTool is available');

    const suffix = globalThis.crypto.randomUUID();
    const made = [];

    try {
      // Unaffected session: a normal finish does not create control state.
      const normalSessionId = 'obfc-check-normal-' + suffix;
      const createdNormal = await ctx.agents.create({ sessionId: normalSessionId });
      made.push(createdNormal);
      const normalAgent = createdNormal?.agent;
      assert.ok(normalAgent && normalAgent.session, 'normal agent exposes a session');
      assert.equal(service.getSessionState(normalSessionId), null, 'fresh session has no control state');
      assert.equal(service.canStartTurn(normalSessionId), true, 'fresh session allows turns');
      assert.equal(service.canUseTool(normalSessionId, 'search_ehr'), true, 'fresh session allows retrieval tools');

      const normalEnd = await service.handleSessionEvent(
        normalAgent.session,
        { type: 'turn/end', data: { reason: 'finish' } },
        { enqueue: false, agent: normalAgent }
      );
      assert.equal(normalEnd.action, 'ignore', 'normal finish does not trigger an answer-only round');
      assert.equal(service.getSessionState(normalSessionId), null, 'normal finish leaves no control state');

      // Positive path: budget exhaustion triggers exactly one answer-only round.
      const mainSessionId = 'obfc-check-main-' + suffix;
      const createdMain = await ctx.agents.create({ sessionId: mainSessionId });
      made.push(createdMain);
      const mainAgent = createdMain?.agent;
      assert.ok(mainAgent && mainAgent.session, 'main agent exposes a session');

      const triggered = await service.handleSessionEvent(
        mainAgent.session,
        { type: 'turn/end', data: { reason: 'length' } },
        { enqueue: false, agent: mainAgent }
      );
      assert.equal(triggered.action, 'trigger-answer-only', 'budget exhaustion triggers the answer-only round');

      const pending = service.getSessionState(mainSessionId);
      assert.ok(pending, 'control state exists after budget exhaustion');
      assert.equal(pending.status, 'answer-only-pending', 'session awaits the answer-only round');
      assert.equal(pending.triggered, true, 'session is marked triggered');
      assert.equal(pending.answerOnlyRounds, 1, 'exactly one answer-only round is scheduled');
      assert.equal(pending.answerRoundStarted, false, 'answer-only round has not started yet');
      assert.equal(service.canStartTurn(mainSessionId), true, 'pending answer-only session still allows its round start');
      assert.equal(service.canUseTool(mainSessionId, 'search_ehr'), false, 'retrieval tools are denied in the answer-only round');
      assert.equal(service.canUseTool(mainSessionId, 'finish'), true, 'finish remains allowed in the answer-only round');

      const duplicate = await service.handleSessionEvent(
        mainAgent.session,
        { type: 'output-budget-exhausted' },
        { enqueue: false, agent: mainAgent }
      );
      assert.equal(duplicate.action, 'ignore', 'duplicate budget exhaustion is ignored');
      assert.equal(service.getSessionState(mainSessionId).answerOnlyRounds, 1, 'duplicate trigger does not add another answer-only round');

      const started = await service.handleSessionEvent(
        mainAgent.session,
        { type: 'turn/start' },
        { enqueue: false, agent: mainAgent }
      );
      assert.equal(started.action, 'mark-answer-round-start', 'answer-only round start is observed');
      assert.equal(service.getSessionState(mainSessionId).answerRoundStarted, true, 'answer-only round is marked started');

      const finalized = await service.handleSessionEvent(
        mainAgent.session,
        { type: 'turn/end', data: { reason: 'finish' } },
        { enqueue: false, agent: mainAgent }
      );
      assert.equal(finalized.action, 'finalize', 'answer-only round end finalizes the session');

      const closed = service.getSessionState(mainSessionId);
      assert.ok(closed, 'closed state is observable');
      assert.equal(closed.status, 'closed', 'session is closed after the answer-only round');
      assert.equal(closed.triggered, true, 'closed session keeps the triggered marker');
      assert.equal(closed.answerOnlyRounds, 1, 'closed session used exactly one answer-only round');
      assert.equal(service.canStartTurn(mainSessionId), false, 'closed session rejects later turns');
      assert.equal(service.canUseTool(mainSessionId, 'search_ehr'), false, 'closed session rejects later retrieval tools');
      assert.equal(service.canUseTool(mainSessionId, 'finish'), false, 'closed session rejects later finish tool calls');

      const laterTurn = await service.handleSessionEvent(
        mainAgent.session,
        { type: 'turn/start' },
        { enqueue: false, agent: mainAgent }
      );
      assert.equal(laterTurn.action, 'reject', 'a later turn is rejected after closure');

      const laterTool = await service.handleSessionEvent(
        mainAgent.session,
        { type: 'tool/call', name: 'finish' },
        { enqueue: false, agent: mainAgent }
      );
      assert.equal(laterTool.action, 'reject', 'a later tool call is rejected after closure');

      // Boundary path: retrieval tool calls are rejected during the answer-only round itself.
      const deniedSessionId = 'obfc-check-deny-' + suffix;
      const createdDenied = await ctx.agents.create({ sessionId: deniedSessionId });
      made.push(createdDenied);
      const deniedAgent = createdDenied?.agent;
      assert.ok(deniedAgent && deniedAgent.session, 'denied agent exposes a session');

      const deniedTrigger = await service.handleSessionEvent(
        deniedAgent.session,
        { type: 'output-budget-exhausted' },
        { enqueue: false, agent: deniedAgent }
      );
      assert.equal(deniedTrigger.action, 'trigger-answer-only', 'budget exhaustion triggers a pending answer-only state');

      const deniedTool = await service.handleSessionEvent(
        deniedAgent.session,
        { type: 'tool/call', name: 'search_ehr' },
        { enqueue: false, agent: deniedAgent }
      );
      assert.equal(deniedTool.action, 'reject', 'retrieval tool call is rejected during the answer-only round');
      assert.equal(service.getSessionState(deniedSessionId).status, 'answer-only-pending', 'rejected retrieval leaves the answer-only round pending');
    } finally {
      for (let index = made.length - 1; index >= 0; index -= 1) {
        const item = made[index];
        if (item && typeof item.dispose === 'function') {
          try {
            await item.dispose();
          } catch (_) {}
        }
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('medOutputBudgetFinalization');
    assert.ok(service, 'medOutputBudgetFinalization service is registered');

    const suffix = globalThis.crypto.randomUUID();

    // Enabled path: budget exhaustion appends an answer-only round, parses the
    // answer block into the finish-compatible object, and closes the session.
    let triggeredSessionId = null;
    let beforeTriggerRan = false;
    const finalValue = 'final-' + suffix;
    const finalObject = { answer: finalValue };

    const triggeredRun = await runTask({
      prompt: 'Synthetic clinical question (existing evidence marker ' + suffix + '): use the evidence already in the conversation and finish.',
      responses: ['Final reply <answer>' + JSON.stringify(finalObject) + '</answer>'],
      before: async (agent) => {
        beforeTriggerRan = true;
        assert.ok(agent && agent.session, 'triggered runTask agent exposes a session');
        triggeredSessionId = agent.session.id;
        assert.ok(typeof triggeredSessionId === 'string' && triggeredSessionId.length > 0, 'triggered agent session has an id');

        const out = await service.handleSessionEvent(
          agent.session,
          { type: 'turn/end', data: { reason: 'length' } },
          { enqueue: true, agent }
        );
        assert.equal(out.action, 'trigger-answer-only', 'budget exhaustion triggers one answer-only round');
        assert.equal(out.drove, true, 'answer-only instruction is appended to the agent');

        const pending = service.getSessionState(triggeredSessionId);
        assert.ok(pending, 'triggered session has control state');
        assert.equal(pending.status, 'answer-only-pending', 'triggered session waits for the answer-only round');
        assert.equal(service.canUseTool(triggeredSessionId, 'search_ehr'), false, 'retrieval tool is denied in the real answer-only round');
        assert.equal(service.canUseTool(triggeredSessionId, 'finish'), true, 'finish tool is allowed in the real answer-only round');
      }
    });

    assert.ok(beforeTriggerRan, 'before hook ran for the triggered session');
    assert.ok(Array.isArray(triggeredRun.requests) && triggeredRun.requests.length >= 1, 'triggered task issued at least one request');
    const requestTexts = triggeredRun.requests.map((request) => requestToText(request));
    const answerOnlyTexts = requestTexts.filter((text) => text.includes('Replay the conversation so far') && text.includes('Do not call any retrieval tool'));
    assert.equal(answerOnlyTexts.length, 1, 'exactly one request carries the answer-only instruction');
    const triggeredText = answerOnlyTexts[0];
    assert.ok(triggeredText.includes('existing evidence marker ' + suffix), 'answer-only request replays the conversation so far');
    assert.ok(triggeredText.includes('Replay the conversation so far'), 'answer-only round asks the model to replay the conversation');
    assert.ok(triggeredText.includes('Do not call any retrieval tool'), 'answer-only round forbids further retrieval');
    assert.ok(triggeredText.toLowerCase().includes('finish'), 'answer-only round names the finish tool');
    assert.equal(countText(triggeredText, 'Do not call any retrieval tool'), 1, 'exactly one answer-only instruction was appended');

    const closed = await waitForClosed(service, triggeredSessionId);
    assert.ok(closed, 'closed session state is observable after the real answer-only round');
    assert.equal(closed.status, 'closed', 'the real answer-only round closes the session');
    assert.equal(closed.triggered, true, 'the real session is marked triggered');
    assert.equal(closed.answerOnlyRounds, 1, 'only one answer-only round was used');
    assert.deepEqual(closed.finalAnswer, finalObject, 'answer block is parsed into the finish-compatible answer object');
    assert.equal(service.canStartTurn(triggeredSessionId), false, 'closed real session rejects later turns');
    assert.equal(service.canUseTool(triggeredSessionId, 'search_ehr'), false, 'closed real session rejects later tools');
    assert.equal(service.canUseTool(triggeredSessionId, 'finish'), false, 'closed real session rejects later finish tool calls');

    // Negative control: a normal run without budget exhaustion receives no
    // answer-only instruction and creates no control state.
    let normalSessionId = null;
    const normalRun = await runTask({
      prompt: 'Answer the synthetic clinical question normally.',
      responses: ['Completed normally.'],
      before: (agent) => {
        assert.ok(agent && agent.session, 'normal runTask agent exposes a session');
        normalSessionId = agent.session.id;
        assert.ok(typeof normalSessionId === 'string' && normalSessionId.length > 0, 'normal agent session has an id');
      }
    });

    assert.ok(Array.isArray(normalRun.requests) && normalRun.requests.length >= 1, 'normal task issued at least one request');
    const normalText = requestToText(normalRun.requests[0]);
    assert.ok(!normalText.includes('Do not call any retrieval tool'), 'normal run receives no answer-only instruction');
    assert.equal(service.getSessionState(normalSessionId), null, 'normal run leaves no control state');
    assert.equal(service.canStartTurn(normalSessionId), true, 'normal run still permits turns');
    assert.equal(service.canUseTool(normalSessionId, 'search_ehr'), true, 'normal run still permits retrieval tools');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
