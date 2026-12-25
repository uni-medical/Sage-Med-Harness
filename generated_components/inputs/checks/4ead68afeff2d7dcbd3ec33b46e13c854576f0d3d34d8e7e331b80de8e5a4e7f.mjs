const TOOL_NAME = 'subtask_retry_routing_submit';
const SERVICE_NAME = 'subtaskRetryRoutingControl';

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'subtaskRetryRoutingControl service must be registered');
  assert.equal(typeof service.submit, 'function', 'service.submit must be a function');
  assert.equal(typeof service.getState, 'function', 'service.getState must be a function');
  assert.equal(typeof service.reset, 'function', 'service.reset must be a function');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const toolDefinition = definitions.find((entry) => entry && entry.name === TOOL_NAME);
  assert.ok(toolDefinition, 'registered routing tool must be present');

  const runTool = async (args) => {
    const callId = `strc-call-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch must include a results array');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result matching callId must be present');
    const item = hit.result;
    assert.ok(item, 'tool result item must be present');
    assert.equal(item.isError, false, item.error?.message ?? 'routing tool call failed');
    return item.value;
  };

  const suffix = globalThis.crypto.randomUUID();
  const sessionA = `strc-runtime-a-${suffix}`;
  const sessionB = `strc-runtime-b-${suffix}`;
  const sessionC = `strc-runtime-c-${suffix}`;
  const sessionD = `strc-runtime-d-${suffix}`;
  const sessionE = `strc-runtime-e-${suffix}`;

  const feedbackA = `synthetic plot label missing ${suffix}`;
  const feedbackBPrior = `earlier axis mismatch ${suffix}`;
  const feedbackBNew = `legend is unreadable ${suffix}`;
  const feedbackConflict = `conflict feedback ${suffix}`;
  const feedbackTool = `axis label clipped ${suffix}`;

  try {
    assert.equal(service.getState(sessionA), null, 'new session A must start without routing state');
    assert.equal(service.getState(sessionB), null, 'new session B must start without routing state');

    const aRedo = service.submit(sessionA, {
      reset: true,
      currentSubtaskIndex: 1,
      totalSubtasks: 3,
      routerDecision: 'continue',
      validationFailed: true,
      failureFeedback: feedbackA
    });
    assert.equal(aRedo.action.kind, 'redo');
    assert.equal(aRedo.action.subtaskIndex, 1);
    assert.equal(aRedo.action.reason, 'validation_failed');
    assert.deepEqual(aRedo.action.failureFeedback, [feedbackA]);
    assert.equal(aRedo.state.currentSubtaskIndex, 1);
    assert.equal(aRedo.state.stopped, false);

    const aContinue = service.submit(sessionA, {
      routerDecision: 'continue',
      validationFailed: false
    });
    assert.equal(aContinue.action.kind, 'continue');
    assert.equal(aContinue.action.fromSubtaskIndex, 1);
    assert.equal(aContinue.action.nextSubtaskIndex, 2);
    assert.equal(aContinue.action.totalSubtasks, 3);
    assert.equal(aContinue.state.currentSubtaskIndex, 2);
    assert.deepEqual(aContinue.state.failureFeedback, []);

    const bRedo = service.submit(sessionB, {
      reset: true,
      currentSubtaskIndex: 1,
      totalSubtasks: 3,
      routerDecision: 'redo',
      validationFailed: false,
      failureFeedback: feedbackBPrior
    });
    assert.equal(bRedo.action.kind, 'redo');
    assert.equal(bRedo.action.subtaskIndex, 1);
    assert.equal(bRedo.action.reason, 'router_redo');
    assert.deepEqual(bRedo.action.failureFeedback, [feedbackBPrior]);
    assert.equal(bRedo.state.currentSubtaskIndex, 1);

    const bFix = service.submit(sessionB, {
      routerDecision: 'fix',
      validationFailed: false,
      failureFeedback: feedbackBNew
    });
    assert.equal(bFix.action.kind, 'fix');
    assert.equal(bFix.action.subtaskIndex, 1);
    assert.equal(bFix.action.reason, 'router_fix');
    assert.deepEqual(bFix.action.failureFeedback, [feedbackBPrior, feedbackBNew]);
    assert.equal(bFix.state.currentSubtaskIndex, 1);
    assert.equal(bFix.state.stopped, false);

    const aAfterB = service.getState(sessionA);
    assert.ok(aAfterB, 'session A state must remain readable');
    assert.equal(aAfterB.currentSubtaskIndex, 2);
    assert.deepEqual(aAfterB.failureFeedback, []);

    const conflict = service.submit(sessionC, {
      reset: true,
      currentSubtaskIndex: 0,
      totalSubtasks: 2,
      routerDecision: 'fix',
      validationFailed: true,
      failureFeedback: feedbackConflict
    });
    assert.equal(conflict.action.kind, 'blocked');
    assert.equal(conflict.action.code, 'ambiguous_validation_failure_and_fix');
    const conflictReport = String(conflict.action.reason || '') + ' ' + String(conflict.action.missingConfig || '');
    assert.ok(/Priority/i.test(conflictReport), 'blocked conflict must report the missing conflictPriority config');

    const alter = service.submit(sessionD, {
      reset: true,
      currentSubtaskIndex: 1,
      totalSubtasks: 4,
      routerDecision: 'alter plan',
      validationFailed: false
    });
    assert.equal(alter.action.kind, 'stop');
    assert.equal(alter.action.reason, 'alter_plan');
    assert.equal(alter.action.lastCompletedSubtaskIndex, 1);
    assert.equal(alter.state.stopped, true);

    const afterStop = service.submit(sessionD, {
      routerDecision: 'continue',
      validationFailed: false
    });
    assert.equal(afterStop.action.kind, 'blocked');
    assert.equal(afterStop.action.code, 'terminal_stopped');
    assert.equal(afterStop.state.stopped, true);

    const restarted = service.submit(sessionD, {
      reset: true,
      currentSubtaskIndex: 1,
      totalSubtasks: 4,
      routerDecision: 'continue',
      validationFailed: false
    });
    assert.equal(restarted.action.kind, 'continue');
    assert.equal(restarted.action.nextSubtaskIndex, 2);
    assert.equal(restarted.state.stopped, false);
    assert.equal(restarted.state.currentSubtaskIndex, 2);

    const complete = service.submit(sessionE, {
      reset: true,
      currentSubtaskIndex: 1,
      totalSubtasks: 2,
      routerDecision: 'continue',
      validationFailed: false,
      allSubtasksCompleted: true
    });
    assert.equal(complete.action.kind, 'stop');
    assert.equal(complete.action.reason, 'all_subtasks_completed');
    assert.equal(complete.action.lastCompletedSubtaskIndex, 1);
    assert.equal(complete.state.stopped, true);

    const toolContinue = await runTool({
      reset: true,
      currentSubtaskIndex: 0,
      totalSubtasks: 2,
      routerDecision: 'continue',
      validationFailed: false
    });
    assert.equal(toolContinue.action.kind, 'continue');
    assert.equal(toolContinue.action.nextSubtaskIndex, 1);
    assert.equal(toolContinue.state.currentSubtaskIndex, 1);
    assert.deepEqual(toolContinue.state.failureFeedback, []);

    const toolRedo = await runTool({
      routerDecision: 'redo',
      validationFailed: false,
      failureFeedback: feedbackTool
    });
    assert.equal(toolRedo.action.kind, 'redo');
    assert.equal(toolRedo.action.subtaskIndex, 1);
    assert.deepEqual(toolRedo.action.failureFeedback, [feedbackTool]);
    assert.equal(toolRedo.state.currentSubtaskIndex, 1);

    const toolStop = await runTool({
      allSubtasksCompleted: true
    });
    assert.equal(toolStop.action.kind, 'stop');
    assert.equal(toolStop.action.reason, 'all_subtasks_completed');
    assert.equal(toolStop.state.stopped, true);

    const toolTerminal = await runTool({
      routerDecision: 'continue',
      validationFailed: false
    });
    assert.equal(toolTerminal.action.kind, 'blocked');
    assert.equal(toolTerminal.action.code, 'terminal_stopped');

    const toolMissingDecision = await runTool({
      reset: true,
      currentSubtaskIndex: 0,
      totalSubtasks: 2,
      validationFailed: false
    });
    assert.equal(toolMissingDecision.action.kind, 'blocked');
    assert.equal(toolMissingDecision.action.code, 'missing_router_decision');
  } finally {
    try {
      service.reset(sessionA);
      service.reset(sessionB);
      service.reset(sessionC);
      service.reset(sessionD);
      service.reset(sessionE);
      service.reset();
    } catch (_error) {
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const redoFeedback = `synthetic visual axis clipped ${suffix}`;

  const runRoutingTurn = async (args) => {
    const result = await runTask({
      prompt: `Execute one synthetic subtask routing step for probe ${suffix} and report the outcome.`,
      responses: [
        { tool: TOOL_NAME, arguments: args },
        'Routing step completed.'
      ]
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
    assert.ok(Array.isArray(result.events), 'runTask must return an events array');
    assert.ok(result.requests.length >= 2, 'routing turn must issue a tool request and a completion request');

    const call = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME);
    assert.ok(call && call.data && typeof call.data.callId === 'string', 'matching tool/call event with callId must exist');

    const toolResultEvent = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
    assert.ok(toolResultEvent, 'matching tool/result event must exist');

    const message = toolResultEvent.data.message;
    assert.notEqual(message.isError, true, message.error?.message ?? 'routing tool call failed');

    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'tool result content must decode to a routing payload');
    return payload;
  };

  const redoPayload = await runRoutingTurn({
    reset: true,
    currentSubtaskIndex: 1,
    totalSubtasks: 3,
    routerDecision: 'continue',
    validationFailed: true,
    failureFeedback: redoFeedback
  });
  assert.equal(redoPayload.action.kind, 'redo');
  assert.equal(redoPayload.action.subtaskIndex, 1);
  assert.equal(redoPayload.action.reason, 'validation_failed');
  assert.deepEqual(redoPayload.action.failureFeedback, [redoFeedback]);
  assert.equal(redoPayload.state.currentSubtaskIndex, 1);
  assert.equal(redoPayload.state.stopped, false);

  const blockedPayload = await runRoutingTurn({
    reset: true,
    currentSubtaskIndex: 0,
    totalSubtasks: 2,
    validationFailed: false
  });
  assert.equal(blockedPayload.action.kind, 'blocked');
  assert.equal(blockedPayload.action.code, 'missing_router_decision');
}
