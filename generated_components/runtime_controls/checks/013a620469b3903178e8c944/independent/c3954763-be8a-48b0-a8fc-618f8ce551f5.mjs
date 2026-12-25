// Pure JavaScript ESM acceptance checks for agent-observation-feedback.
// No imports; uses the injected assert and real host ctx/runTask.

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeText(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

// Unwrap a tool result payload as delivered by the host. Only used in integrationCheck.
function unwrapPayload(raw) {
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

function requireObservedShape(assert, state, label) {
  assert.ok(isPlainObject(state), label + ': state must be an object');
  assert.ok(isPlainObject(state.knowledge), label + ': knowledge must be an object');
  assert.ok(isPlainObject(state.plan), label + ': plan must be an object');
  assert.ok(Array.isArray(state.knowledge.attempts), label + ': knowledge.attempts must be an array');
  assert.ok(Array.isArray(state.knowledge.completed), label + ': knowledge.completed must be an array');
  assert.ok(Array.isArray(state.knowledge.failuers), label + ': knowledge.failuers must be an array');
  assert.ok(Array.isArray(state.plan.instructions), label + ': plan.instructions must be an array');
  assert.equal(typeof state.plan.stepCount, 'number', label + ': plan.stepCount must be a number');
  assert.equal(typeof state.enabled, 'boolean', label + ': enabled must be a boolean');
}

async function callOwnTool(ctx, assert, args) {
  const callId = 'call-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'agent-observation-feedback',
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((item) => item.callId === callId);
  assert.ok(hit, 'agent-observation-feedback tool result not returned for ' + callId);
  return hit.result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const toolName = 'agent-observation-feedback';
  const serviceName = 'agentObservationFeedbackControl';

  // The plugin registers its own tool and service.
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tools.definitions() must return an array');
  const ours = definitions.find((d) => d && d.name === toolName);
  assert.ok(ours, 'registered tool ' + toolName + ' is missing');

  const control = ctx.reflect.get(serviceName);
  assert.ok(control !== undefined && control !== null, 'service ' + serviceName + ' is not registered');
  for (const method of ['record', 'read', 'gate', 'setEnabled', 'clear']) {
    assert.equal(typeof control[method], 'function', 'service method ' + method + ' is missing');
  }

  const unique = globalThis.crypto.randomUUID();
  const sidOn = 'rt-on-' + unique;
  const sidOff = 'rt-off-' + unique;
  const sidMid = 'rt-mid-' + unique;
  const abstractAction = 'abstract-lookup-' + unique;
  const otherAction = 'abstract-verify-' + unique;

  try {
    // ---- Normal path: enabled feedback evaluates an action result and refines state.
    control.setEnabled(sidOn, true);
    const initial = control.read(sidOn);
    requireObservedShape(assert, initial, 'sidOn initial');
    assert.equal(initial.enabled, true);
    assert.equal(initial.plan.mode, 'await-observation');
    assert.equal(initial.plan.stepCount, 0);
    assert.equal(initial.knowledge.attempts.length, 0);

    // A failed action, derived expectation: attempts +1, failuers +1, plan adjusts.
    const failed = control.record(sidOn, {
      callId: 'call-' + unique + '-a',
      toolName: abstractAction,
      isError: true
    });
    requireObservedShape(assert, failed, 'sidOn after failure');
    assert.equal(failed.knowledge.attempts.length, initial.knowledge.attempts.length + 1,
      'one observation must add exactly one attempt');
    assert.equal(failed.knowledge.attempts[0].toolName, abstractAction);
    assert.equal(failed.knowledge.attempts[0].ok, false);
    assert.equal(failed.knowledge.failuers.length, initial.knowledge.failuers.length + 1,
      'a failed result must be recorded as a failure');
    assert.equal(failed.knowledge.completed.length, initial.knowledge.completed.length,
      'a failed result must not add a completion');
    assert.notEqual(failed.knowledge.lastOutcome, null, 'lastOutcome must be recorded');
    assert.equal(failed.knowledge.lastOutcome.ok, false);
    assert.equal(failed.knowledge.lastOutcome.toolName, abstractAction);
    assert.ok(failed.plan.stepCount > initial.plan.stepCount, 'refined plan must advance after feedback');
    assert.equal(failed.plan.mode, 'adjust', 'failure must put plan into adjust mode');
    assert.equal(failed.plan.action, abstractAction);
    assert.ok(failed.plan.instructions.length > 0, 'refined plan must carry guidance');

    // Gate reads the same updated state path.
    const blocked = control.gate(sidOn, abstractAction);
    assert.equal(blocked.allowed, false, 'repeating the failed action unchanged must be blocked');
    assert.equal(blocked.reason, 'repeat-after-failure');
    const adjusted = control.gate(sidOn, otherAction);
    assert.equal(adjusted.allowed, true, 'a different action after failure must be allowed');
    assert.equal(adjusted.reason, 'adjusted-action');

    // Success path: completion list grows, plan proceeds, same action allowed again.
    const beforeSuccess = control.read(sidOn);
    const succeeded = control.record(sidOn, {
      callId: 'call-' + unique + '-b',
      toolName: otherAction,
      isError: false
    });
    requireObservedShape(assert, succeeded, 'sidOn after success');
    assert.equal(succeeded.knowledge.completed.length, beforeSuccess.knowledge.completed.length + 1,
      'a successful result must add a completion');
    assert.equal(succeeded.knowledge.failuers.length, beforeSuccess.knowledge.failuers.length,
      'a successful result must not add a failure');
    assert.equal(succeeded.plan.mode, 'proceed');
    assert.ok(succeeded.plan.stepCount > beforeSuccess.plan.stepCount, 'plan must advance after success');
    const proceedGate = control.gate(sidOn, otherAction);
    assert.equal(proceedGate.allowed, true);
    assert.equal(proceedGate.reason, 'last-action-succeeded');

    // ---- Negative path: disabled control leaves knowledge and plan unchanged.
    control.setEnabled(sidOff, false);
    const offBefore = control.read(sidOff);
    requireObservedShape(assert, offBefore, 'sidOff before');
    assert.equal(offBefore.enabled, false);
    const offAfter = control.record(sidOff, {
      callId: 'call-' + unique + '-off',
      toolName: abstractAction,
      isError: true
    });
    requireObservedShape(assert, offAfter, 'sidOff after');
    assert.equal(offAfter.plan.stepCount, offBefore.plan.stepCount, 'disabled control must not refine plan');
    assert.equal(offAfter.plan.mode, offBefore.plan.mode, 'disabled control must keep plan mode');
    assert.equal(offAfter.knowledge.attempts.length, offBefore.knowledge.attempts.length,
      'disabled control must not record attempts');
    assert.equal(offAfter.knowledge.failuers.length, offBefore.knowledge.failuers.length,
      'disabled control must not record failures');
    assert.equal(offAfter.knowledge.lastOutcome, offBefore.knowledge.lastOutcome);
    const offGate = control.gate(sidOff, abstractAction);
    assert.equal(offGate.allowed, true, 'disabled gate must allow the action');
    assert.equal(offGate.reason, 'feedback-disabled');

    // ---- Boundary: invalid observation is rejected, not silently accepted.
    let rejectedInvalid = false;
    try {
      control.record(sidOn, { callId: 'call-' + unique + '-bad', toolName: abstractAction });
    } catch {
      rejectedInvalid = true;
    }
    assert.ok(rejectedInvalid, 'record must reject observation with missing isError boolean');

    // ---- Registered host tool: read and gate through real execution path.
    control.setEnabled(sidMid, true);
    control.clear(sidMid);
    control.setEnabled(sidMid, true);
    // Ensure default/bare session path used by tool without agent.
    control.clear('__agent_observation_feedback_bare_default__');
    control.setEnabled('__agent_observation_feedback_bare_default__', true);
    control.record('__agent_observation_feedback_bare_default__', {
      callId: 'call-' + unique + '-bare',
      toolName: abstractAction,
      isError: true
    });

    const gatedItem = await callOwnTool(ctx, assert, { operation: 'gate', proposedStep: abstractAction });
    assert.equal(gatedItem.isError, false, gatedItem.error && gatedItem.error.message ? gatedItem.error.message : 'tool failed');
    assert.equal(gatedItem.value.allowed, false, 'gate tool must block repeat-after-failure');
    assert.equal(gatedItem.value.reason, 'repeat-after-failure');

    const readItem = await callOwnTool(ctx, assert, { operation: 'read' });
    assert.equal(readItem.isError, false, readItem.error && readItem.error.message ? readItem.error.message : 'tool failed');
    assert.ok(isPlainObject(readItem.value), 'read tool must return the state object');
    requireObservedShape(assert, readItem.value, 'read tool payload');
    assert.equal(readItem.value.knowledge.attempts.length, 1);

    // ---- Boundary: invalid tool arguments return protocol error.
    const badItem = await callOwnTool(ctx, assert, { operation: 'not-an-operation' });
    assert.equal(badItem.isError, true, 'invalid operation must fail at protocol level');

    // ---- Independent enable switch via service, verified then cleared.
    control.clear(sidOn);
    control.clear(sidOff);
    control.clear(sidMid);
    control.clear('__agent_observation_feedback_bare_default__');
  } finally {
    control.clear(sidOn);
    control.clear(sidOff);
    control.clear(sidMid);
    control.clear('__agent_observation_feedback_bare_default__');
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const control = ctx.reflect.get('agentObservationFeedbackControl');
  assert.ok(control !== undefined && control !== null, 'service agentObservationFeedbackControl is not registered');
  const unique = globalThis.crypto.randomUUID();
  const failedToolName = '__med_probe_' + unique + '_fail';
  const okToolName = '__med_probe_' + unique + '_ok';
  const failedValue = 'abstract-failed-observation-' + unique;
  const okValue = 'abstract-ok-observation-' + unique;

  let failedCallId = null;
  let failedState = null;
  let gateAfterFailure = null;
  let failedResultMessage = null;

  // Task 1: real failing action via probe tool -> tool/call + tool/result reach session/event.
  const task1 = await runTask({
    prompt: 'Perform one abstract probe action with ' + failedValue + ' and report completion.',
    responses: [
      { tool: '__med_probe__', arguments: { value: failedValue, fail: true } },
      'Done.'
    ],
    after: (agent, result) => {
      const sid = normalizeText(agent && agent.id);
      assert.ok(sid, 'real agent.id must be available in after callback');
      const call = result.events.find(
        (e) => e.type === 'tool/call' && e.data && (e.data.name === result.probeTool || e.data.toolName === result.probeTool)
      );
      assert.ok(call && call.data.callId, 'the real probe tool/call event must be present');
      failedCallId = call.data.callId;
      const msg = result.events.find(
        (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === failedCallId
      );
      assert.ok(msg, 'matching tool/result must be present for the failed action');
      failedResultMessage = msg.data.message;

      // Snapshot before agent disposal to observe the plugin's automatic update.
      failedState = control.read(sid);
      gateAfterFailure = control.gate(sid, result.probeTool);
      // Also keep a snapshot keyed by the failed tool name for the later assertion.
      gateAfterFailure = control.gate(sid, result.probeTool);
    }
  });

  assert.equal(failedResultMessage && failedResultMessage.isError, true,
    'the failing probe action must produce an isError tool/result');
  assert.ok(failedCallId, 'failedCallId must be captured');
  assert.ok(failedState, 'state snapshot must be captured in after');
  requireObservedShape(assert, failedState, 'integration after failed action');
  assert.equal(failedState.enabled, true, 'plugin must start enabled by default');
  assert.equal(failedState.knowledge.attempts.length, 1,
    'the real failed tool/result must update attempts exactly once');
  assert.equal(failedState.knowledge.failuers.length, 1,
    'the real failed tool/result must be recorded as a failure');
  assert.equal(failedState.knowledge.lastOutcome && failedState.knowledge.lastOutcome.ok, false,
    'the evaluated outcome of a failed action must be failure');
  assert.equal(failedState.plan.mode, 'adjust',
    'the plan must be refined to adjust mode after a real failure');
  assert.ok(failedState.plan.stepCount >= 1, 'plan stepCount must advance after the real observation');
  assert.ok(failedState.plan.instructions.length > 0, 'refined instructions must be present');
  assert.ok(gateAfterFailure && gateAfterFailure.allowed === false,
    'gate must block repeating the failed action unchanged');
  assert.equal(gateAfterFailure.reason, 'repeat-after-failure');

  // Task 2: a succeeding action through the same host path updates completed knowledge.
  const task2 = await runTask({
    prompt: 'Perform one abstract probe action with ' + okValue + ' and report completion.',
    responses: [
      { tool: '__med_probe__', arguments: { value: okValue, fail: false } },
      'Done.'
    ],
    after: (agent, result) => {
      const sid = normalizeText(agent && agent.id);
      assert.ok(sid, 'real agent.id must be available in after callback');
      const msg = result.events.find(
        (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId
      );
      assert.ok(msg, 'tool/result for the succeeding action must be present');
      const state = control.read(sid);
      requireObservedShape(assert, state, 'integration after success');
      assert.equal(state.knowledge.completed.length, 1,
        'a successful tool/result must add a completion');
      assert.equal(state.knowledge.failuers.length, 0,
        'a successful tool/result must not add a failure');
      assert.equal(state.plan.mode, 'proceed');
    }
  });
  assert.ok(task1 && Array.isArray(task1.requests) && task1.requests.length >= 2,
    'the failing-action task must include a follow-up model request');
  assert.ok(task2 && Array.isArray(task2.requests) && task2.requests.length >= 2,
    'the succeeding-action task must include a follow-up model request');

  // Task 3: disabled control ignores the real failing action event; state and plan stay baseline.
  let disabledBefore = null;
  let disabledAfter = null;
  let disabledGate = null;
  const task3 = await runTask({
    prompt: 'Perform one abstract probe action with ' + failedValue + ' and report completion.',
    responses: [
      { tool: '__med_probe__', arguments: { value: failedValue, fail: true } },
      'Done.'
    ],
    before: (agent) => {
      const sid = normalizeText(agent && agent.id);
      assert.ok(sid, 'real agent.id must be available in before callback');
      control.setEnabled(sid, false);
      disabledBefore = control.read(sid);
    },
    after: (agent) => {
      const sid = normalizeText(agent && agent.id);
      assert.ok(sid, 'real agent.id must be available in after callback');
      disabledAfter = control.read(sid);
      disabledGate = control.gate(sid, '__med_probe__');
    }
  });
  assert.ok(task3 && Array.isArray(task3.requests) && task3.requests.length >= 2,
    'disabled-control task must still execute the probe action and complete');

  requireObservedShape(assert, disabledBefore, 'disabled baseline before');
  requireObservedShape(assert, disabledAfter, 'disabled baseline after');
  assert.equal(disabledAfter.enabled, false);
  assert.equal(disabledAfter.knowledge.attempts.length, disabledBefore.knowledge.attempts.length,
    'disabled control must not record the failed action');
  assert.equal(disabledAfter.knowledge.failuers.length, disabledBefore.knowledge.failuers.length,
    'disabled control must not record a failure');
  assert.equal(disabledAfter.knowledge.lastOutcome, disabledBefore.knowledge.lastOutcome);
  assert.equal(disabledAfter.plan.stepCount, disabledBefore.plan.stepCount,
    'disabled control must not advance plan');
  assert.equal(disabledAfter.plan.mode, disabledBefore.plan.mode,
    'disabled control must keep plan mode');
  assert.ok(disabledGate && disabledGate.allowed === true,
    'disabled gate must allow the action');
  assert.equal(disabledGate.reason, 'feedback-disabled');
}
