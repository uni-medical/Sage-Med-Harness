const TOOL_NAMES = {
  groundNodes: 'planApprovalGate_groundNodes',
  applyRevision: 'planApprovalGate_applyRevision'
};

const PLUGIN_TOOL_PREFIX = 'planApprovalGate_';

function newId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

function resolveSessionId(agent) {
  if (!agent) return null;
  const session = agent.session;
  if (!session) return null;
  if (typeof session.id === 'string' && session.id.trim().length > 0) return session.id;
  if (typeof session.sessionId === 'string' && session.sessionId.trim().length > 0) return session.sessionId;
  if (session.header) {
    if (typeof session.header.id === 'string' && session.header.id.trim().length > 0) return session.header.id;
    if (typeof session.header.sessionId === 'string' && session.header.sessionId.trim().length > 0) return session.header.sessionId;
  }
  return null;
}

async function executeTool(ctx, assert, toolName, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results are unavailable');
  const hit = batch.results.find((entry) => entry && entry.callId === callId);
  assert.ok(hit, 'missing tool result for ' + toolName);
  return hit.result;
}

function decodeToolContent(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  return raw;
}

function findToolMessage(result, toolName, assert) {
  const events = result && Array.isArray(result.events) ? result.events : [];
  const call = events.find((event) => event && event.type === 'tool/call' && event.data && event.data.name === toolName);
  assert.ok(call && call.data && typeof call.data.callId === 'string' && call.data.callId.length > 0, 'missing tool/call event for ' + toolName);
  const callId = call.data.callId;
  const resultEvent = events.find((event) =>
    event &&
    event.type === 'tool/result' &&
    event.data &&
    event.data.message &&
    event.data.message.toolCallId === callId
  );
  assert.ok(resultEvent, 'missing tool/result event for callId ' + callId);
  return resultEvent.data.message;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const gate = ctx.reflect.get('planApprovalGate');
  assert.ok(gate && typeof gate.presentPlan === 'function', 'planApprovalGate service is unavailable');
  assert.ok(typeof gate.requestRevision === 'function', 'planApprovalGate.requestRevision is unavailable');
  assert.ok(typeof gate.submitApproval === 'function', 'planApprovalGate.submitApproval is unavailable');
  assert.ok(typeof gate.getState === 'function', 'planApprovalGate.getState is unavailable');
  assert.ok(typeof gate.reset === 'function', 'planApprovalGate.reset is unavailable');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  const pluginToolNames = definitions
    .map((definition) => definition && definition.name)
    .filter((name) => typeof name === 'string' && name.startsWith(PLUGIN_TOOL_PREFIX));
  assert.equal(pluginToolNames.length, 2, 'only node-grounding and revision tools should be exposed by the gate plugin');
  assert.ok(pluginToolNames.includes(TOOL_NAMES.groundNodes), 'node-grounding tool is not registered');
  assert.ok(pluginToolNames.includes(TOOL_NAMES.applyRevision), 'revision tool is not registered');

  const namedSessions = [];

  try {
    gate.reset({});

    const planId = newId('plan-approval-gate-main');
    const initialOperations = ['load-image', 'segment-tissue'];
    const revisedOperations = ['load-image', 'segment-tissue', 'filter-lymphocytes'];
    const revisionRequest = 'add lymphocyte filtering';

    const presented = gate.presentPlan({ planId, operations: initialOperations });
    assert.equal(presented.ok, true, presented.reason || 'presentPlan failed');
    assert.equal(presented.state.phase, 'pending-review');
    assert.equal(presented.state.version, 1);
    assert.equal(JSON.stringify(presented.state.operations), JSON.stringify(initialOperations));
    assert.equal(presented.state.groundedOperations.length, 0);

    const blockedBeforeApproval = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.groundNodes,
      { planId },
      newId('call-blocked-before-approval')
    );
    assert.equal(blockedBeforeApproval.isError, true, 'node grounding before user approval must be rejected');
    let state = gate.getState({}).state;
    assert.equal(state.phase, 'pending-review');
    assert.equal(state.groundedOperations.length, 0);

    const prematureRevision = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.applyRevision,
      { planId, operations: revisedOperations },
      newId('call-premature-revision')
    );
    assert.equal(prematureRevision.isError, true, 'revision tool must be rejected without a user revision request');
    state = gate.getState({}).state;
    assert.equal(state.version, 1);
    assert.equal(JSON.stringify(state.operations), JSON.stringify(initialOperations));

    const requested = gate.requestRevision({ planId, request: revisionRequest });
    assert.equal(requested.ok, true, requested.reason || 'requestRevision failed');
    assert.equal(requested.state.phase, 'revision-requested');
    assert.equal(requested.state.revisionRequest, revisionRequest);
    assert.equal(requested.state.groundedOperations.length, 0);

    const blockedDuringRevision = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.groundNodes,
      { planId },
      newId('call-blocked-during-revision')
    );
    assert.equal(blockedDuringRevision.isError, true, 'node grounding during a pending revision must be rejected');

    const wrongPlanRevision = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.applyRevision,
      { planId: planId + '-other', operations: revisedOperations },
      newId('call-wrong-plan-revision')
    );
    assert.equal(wrongPlanRevision.isError, true, 'revision tool must reject a mismatched planId');

    const revised = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.applyRevision,
      { planId, operations: revisedOperations },
      newId('call-apply-revision')
    );
    assert.equal(revised.isError, false, revised.error ? revised.error.message : 'revision tool failed after a real revision request');
    assert.equal(revised.value.ok, true);
    assert.equal(revised.value.version, 2);
    assert.equal(revised.value.phase, 'pending-review');
    assert.equal(JSON.stringify(revised.value.operations), JSON.stringify(revisedOperations));
    state = gate.getState({}).state;
    assert.equal(state.version, 2);
    assert.equal(state.phase, 'pending-review');
    assert.equal(state.revisionRequest, null);
    assert.equal(JSON.stringify(state.operations), JSON.stringify(revisedOperations));

    assert.equal(gate.submitApproval({ planId, version: 1 }).ok, false, 'stale approval version must be rejected');
    assert.equal(gate.submitApproval({ planId: planId + '-other', version: 2 }).ok, false, 'approval with mismatched planId must be rejected');
    assert.equal(gate.submitApproval({ planId }).ok, false, 'approval without a version must be rejected');

    const blockedAfterRevision = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.groundNodes,
      { planId },
      newId('call-blocked-after-revision')
    );
    assert.equal(blockedAfterRevision.isError, true, 'node grounding must stay blocked until the revised plan is approved');
    state = gate.getState({}).state;
    assert.equal(state.groundedOperations.length, 0);

    const approved = gate.submitApproval({ planId, version: 2 });
    assert.equal(approved.ok, true, approved.reason || 'submitApproval failed');
    assert.equal(approved.state.phase, 'approved');

    const wrongPlanGrounding = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.groundNodes,
      { planId: planId + '-other' },
      newId('call-wrong-plan-grounding')
    );
    assert.equal(wrongPlanGrounding.isError, true, 'node grounding must reject a mismatched planId');

    const grounded = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.groundNodes,
      { planId },
      newId('call-approved-grounding')
    );
    assert.equal(grounded.isError, false, grounded.error ? grounded.error.message : 'approved node grounding failed');
    assert.equal(grounded.value.ok, true);
    assert.equal(grounded.value.allowed, true);
    assert.equal(grounded.value.version, 2);
    assert.equal(grounded.value.phase, 'approved');
    assert.equal(JSON.stringify(grounded.value.groundedOperations), JSON.stringify(revisedOperations));
    state = gate.getState({}).state;
    assert.equal(JSON.stringify(state.groundedOperations), JSON.stringify(revisedOperations));

    const planIdReapprove = newId('plan-approval-gate-reapprove');
    const firstOperations = ['segment-tissue'];
    const secondOperations = ['segment-tissue', 'filter-lymphocytes'];
    const reapprovePresented = gate.presentPlan({ planId: planIdReapprove, operations: firstOperations });
    assert.equal(reapprovePresented.ok, true, reapprovePresented.reason || 'presentPlan for reapproval failed');
    const firstApproval = gate.submitApproval({ planId: planIdReapprove, version: 1 });
    assert.equal(firstApproval.ok, true, firstApproval.reason || 'initial approval failed');
    const firstGrounding = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.groundNodes,
      { planId: planIdReapprove },
      newId('call-reapprove-first-grounding')
    );
    assert.equal(firstGrounding.isError, false, firstGrounding.error ? firstGrounding.error.message : 'grounding after initial approval failed');
    assert.equal(firstGrounding.value.ok, true);
    assert.equal(firstGrounding.value.allowed, true);
    const groundedStateAfterFirst = gate.getState({}).state;
    assert.ok(groundedStateAfterFirst, 'state read after grounding is unavailable');
    assert.equal(JSON.stringify(groundedStateAfterFirst.groundedOperations), JSON.stringify(firstOperations));

    const reapproveRequested = gate.requestRevision({ planId: planIdReapprove, request: 'change operation sequence' });
    assert.equal(reapproveRequested.ok, true, reapproveRequested.reason || 'requestRevision after approval failed');
    assert.equal(reapproveRequested.state.phase, 'revision-requested');
    assert.equal(reapproveRequested.state.groundedOperations.length, 0);
    const reapproveStateAfterRequest = gate.getState({}).state;
    assert.ok(reapproveStateAfterRequest, 'state read after revision request is unavailable');
    assert.equal(reapproveStateAfterRequest.phase, 'revision-requested');
    assert.equal(reapproveStateAfterRequest.groundedOperations.length, 0);
    const blockedAfterInvaldatedApproval = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.groundNodes,
      { planId: planIdReapprove },
      newId('call-blocked-invaldated-approval')
    );
    assert.equal(blockedAfterInvaldatedApproval.isError, true, 'a revision request must invalidate prior approval');
    assert.equal(gate.submitApproval({ planId: planIdReapprove, version: 1 }).ok, false, 'old version approval must remain invalid during revision');
    const reapproveRevision = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.applyRevision,
      { planId: planIdReapprove, operations: secondOperations },
      newId('call-reapprove-revision')
    );
    assert.equal(reapproveRevision.isError, false, reapproveRevision.error ? reapproveRevision.error.message : 'reapprove revision tool failed');
    assert.equal(reapproveRevision.value.version, 2);
    assert.equal(reapproveRevision.value.phase, 'pending-review');
    const stillBlockedBeforeReapproval = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.groundNodes,
      { planId: planIdReapprove },
      newId('call-still-blocked-reapproval')
    );
    assert.equal(stillBlockedBeforeReapproval.isError, true, 'revised plan must be reapproved before grounding');
    const secondApproval = gate.submitApproval({ planId: planIdReapprove, version: 2 });
    assert.equal(secondApproval.ok, true, secondApproval.reason || 'reapproval failed');
    const reapproveGrounded = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.groundNodes,
      { planId: planIdReapprove },
      newId('call-reapprove-grounded')
    );
    assert.equal(reapproveGrounded.isError, false, reapproveGrounded.error ? reapproveGrounded.error.message : 'reapproved grounding failed');
    assert.equal(JSON.stringify(reapproveGrounded.value.groundedOperations), JSON.stringify(secondOperations));

    const sessionA = newId('session-a');
    const sessionB = newId('session-b');
    const sessionC = newId('session-c');
    namedSessions.push(sessionA, sessionB, sessionC);
    gate.reset({ sessionId: sessionA });
    gate.reset({ sessionId: sessionB });
    gate.reset({ sessionId: sessionC });

    const planA = newId('plan-session-a');
    const planB = newId('plan-session-b');
    assert.equal(gate.presentPlan({ sessionId: sessionA, planId: planA, operations: ['a'] }).ok, true);
    assert.equal(gate.presentPlan({ sessionId: sessionB, planId: planB, operations: ['b'] }).ok, true);
    assert.equal(gate.submitApproval({ sessionId: sessionA, planId: planA, version: 1 }).ok, true);
    const stateA = gate.getState({ sessionId: sessionA }).state;
    const stateB = gate.getState({ sessionId: sessionB }).state;
    assert.equal(stateA.phase, 'approved');
    assert.equal(stateB.phase, 'pending-review');
    assert.equal(gate.submitApproval({ sessionId: sessionB, planId: planB, version: 1 }).ok, true);
    const defaultBeforeShared = gate.getState({}).state;
    assert.equal(defaultBeforeShared.planId, planIdReapprove);

    const sharedPlanId = newId('plan-shared-default-isolation');
    gate.reset({});
    assert.equal(gate.presentPlan({ sessionId: sessionC, planId: sharedPlanId, operations: ['session-only'] }).ok, true);
    assert.equal(gate.submitApproval({ sessionId: sessionC, planId: sharedPlanId, version: 1 }).ok, true);
    assert.equal(gate.presentPlan({ planId: sharedPlanId, operations: ['default-only'] }).ok, true);
    const defaultIsolationBlocked = await executeTool(
      ctx,
      assert,
      TOOL_NAMES.groundNodes,
      { planId: sharedPlanId },
      newId('call-default-session-isolation')
    );
    assert.equal(defaultIsolationBlocked.isError, true, 'tool calls without session information must use the independent default state');
    const sessionCState = gate.getState({ sessionId: sessionC }).state;
    assert.equal(sessionCState.phase, 'approved');
    assert.equal(sessionCState.groundedOperations.length, 0);

    assert.equal(gate.presentPlan({ planId: newId('plan-empty-ops'), operations: [] }).ok, false, 'empty operations must be rejected');
  } finally {
    gate.reset({});
    for (const sessionId of namedSessions) {
      gate.reset({ sessionId });
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const gate = ctx.reflect.get('planApprovalGate');
  assert.ok(gate && typeof gate.presentPlan === 'function', 'planApprovalGate service is unavailable');
  assert.ok(typeof gate.submitApproval === 'function', 'planApprovalGate.submitApproval is unavailable');
  assert.ok(typeof gate.getState === 'function', 'planApprovalGate.getState is unavailable');
  assert.ok(typeof gate.reset === 'function', 'planApprovalGate.reset is unavailable');

  let allowedSessionId = null;
  let blockedSessionId = null;

  const allowedPlanId = newId('run-plan-approved');
  const allowedOperations = ['load-image', 'segment-tissue'];
  const blockedPlanId = newId('run-plan-pending');
  const blockedOperations = ['load-image'];

  try {
    const allowedResult = await runTask({
      prompt: 'Ground the nodes for the synthetic plan using planApprovalGate_groundNodes.',
      responses: [
        { tool: TOOL_NAMES.groundNodes, arguments: { planId: allowedPlanId } },
        'The approved synthetic plan ground request has been submitted.'
      ],
      before(agent) {
        const sessionId = resolveSessionId(agent);
        assert.ok(sessionId, 'runTask before hook did not expose an agent session id');
        allowedSessionId = sessionId;
        gate.reset({ sessionId });
        const presented = gate.presentPlan({ sessionId, planId: allowedPlanId, operations: allowedOperations });
        assert.equal(presented.ok, true, presented.reason || 'presentPlan failed in runTask session');
        const approved = gate.submitApproval({ sessionId, planId: allowedPlanId, version: 1 });
        assert.equal(approved.ok, true, approved.reason || 'submitApproval failed in runTask session');
      }
    });

    assert.ok(Array.isArray(allowedResult.requests) && allowedResult.requests.length >= 2, 'approved grounding turn must issue the tool call and a final response');
    const allowedMessage = findToolMessage(allowedResult, TOOL_NAMES.groundNodes, assert);
    assert.notEqual(allowedMessage.isError, true, 'approved grounding tool call must not be rejected by the gate');
    const allowedPayload = decodeToolContent(allowedMessage.content);
    assert.ok(allowedPayload && allowedPayload.ok === true, 'approved grounding result must report ok');
    assert.equal(allowedPayload.version, 1);
    assert.equal(allowedPayload.phase, 'approved');
    assert.equal(JSON.stringify(allowedPayload.groundedOperations), JSON.stringify(allowedOperations));
    assert.ok(allowedSessionId, 'session id was not captured for the approved runTask');
    const allowedState = gate.getState({ sessionId: allowedSessionId });
    assert.equal(allowedState.ok, true);
    assert.equal(allowedState.state.phase, 'approved');
    assert.equal(JSON.stringify(allowedState.state.groundedOperations), JSON.stringify(allowedOperations));

    const blockedResult = await runTask({
      prompt: 'Attempt node grounding for a synthetic plan that is still awaiting user approval.',
      responses: [
        { tool: TOOL_NAMES.groundNodes, arguments: { planId: blockedPlanId } },
        'The pending synthetic plan ground request was handled.'
      ],
      before(agent) {
        const sessionId = resolveSessionId(agent);
        assert.ok(sessionId, 'runTask before hook did not expose an agent session id');
        blockedSessionId = sessionId;
        gate.reset({ sessionId });
        const presented = gate.presentPlan({ sessionId, planId: blockedPlanId, operations: blockedOperations });
        assert.equal(presented.ok, true, presented.reason || 'presentPlan failed for pending runTask session');
      }
    });

    assert.ok(Array.isArray(blockedResult.requests) && blockedResult.requests.length >= 2, 'pending grounding turn must issue the tool call and a final response');
    const blockedMessage = findToolMessage(blockedResult, TOOL_NAMES.groundNodes, assert);
    assert.equal(blockedMessage.isError, true, 'node grounding without user approval must be rejected in a real agent turn');
    assert.ok(blockedSessionId, 'session id was not captured for the blocked runTask');
    const blockedState = gate.getState({ sessionId: blockedSessionId });
    assert.equal(blockedState.ok, true);
    assert.equal(blockedState.state.phase, 'pending-review');
    assert.equal(blockedState.state.groundedOperations.length, 0);
  } finally {
    if (allowedSessionId) gate.reset({ sessionId: allowedSessionId });
    if (blockedSessionId) gate.reset({ sessionId: blockedSessionId });
  }
}
