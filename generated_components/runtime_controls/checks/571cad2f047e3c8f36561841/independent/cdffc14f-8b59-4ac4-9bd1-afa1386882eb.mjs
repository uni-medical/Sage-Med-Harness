const SERVICE_NAME = 'validationFailureFeedbackControl';
const TOOL_NAME = 'reportValidationFailure';
const PLANNER_RESTART_EVENT = 'validation-failure-feedback-control/planner-restart';
const ESCALATION_EVENT = 'validation-failure-feedback-control/human-escalation';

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

function contentToText(content) {
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part.text === 'string') ? part.text : '').join('\n');
  }
  if (typeof content === 'string') return content;
  return JSON.stringify(content ?? null);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'validationFailureFeedbackControl service must be available');
  assert.equal(typeof service.report, 'function', 'service.report must be a function');
  assert.equal(typeof service.getSessionState, 'function', 'service.getSessionState must be a function');
  assert.equal(typeof service.clearSession, 'function', 'service.clearSession must be a function');

  const restarts = [];
  const escalations = [];
  const suffix = globalThis.crypto.randomUUID();
  const passSid = 'vffc-check-pass-' + suffix;
  const positiveSid = 'vffc-check-positive-' + suffix;
  const escalationSid = 'vffc-check-escalation-' + suffix;
  const invalidSid = 'vffc-check-invalid-' + suffix;
  let offRestart = null;
  let offEscalation = null;

  try {
    offRestart = ctx.on(PLANNER_RESTART_EVENT, (payload) => restarts.push(payload), { global: true });
    offEscalation = ctx.on(ESCALATION_EVENT, (payload) => escalations.push(payload), { global: true });

    // S_total = 1: no control branch, no event, no state.
    const passResult = service.report({
      sessionId: passSid,
      totalScore: 1,
      round: 1,
      maxRounds: 2,
      violations: []
    });
    assert.equal(passResult.ok, true, 'passing score must be accepted');
    assert.equal(passResult.action, 'none', 'passing score must produce action none');
    assert.equal(passResult.reason, 'validation-passed');
    assert.equal(service.getSessionState(passSid), null, 'passing score must not create control state');
    assert.equal(restarts.filter((e) => e && e.sessionId === passSid).length, 0);
    assert.equal(escalations.filter((e) => e && e.sessionId === passSid).length, 0);

    // S_total = 0 and t < T_max: structured F_fb and planner restart event.
    const positiveViolations = [{ constraint: 'synthetic-G4-' + suffix, detail: 'synthetic-margin' }];
    const positiveResult = service.report({
      sessionId: positiveSid,
      totalScore: 0,
      round: 0,
      maxRounds: 2,
      violations: positiveViolations
    });
    assert.equal(positiveResult.ok, true);
    assert.equal(positiveResult.action, 'trigger-planner');
    // Independent expectation from input: F_fb wraps V, round t=0, T_max=2.
    assert.deepEqual(positiveResult.feedbackReport, {
      type: 'validation-feedback-report',
      violations: positiveViolations,
      round: 0,
      maxRounds: 2
    });
    const positiveState = service.getSessionState(positiveSid);
    assert.ok(positiveState, 'positive session state must exist');
    assert.equal(positiveState.halted, false);
    assert.equal(positiveState.manualReviewPending, false);
    assert.deepEqual(positiveState.pendingFeedback, positiveResult.feedbackReport);
    assert.equal(positiveState.dispatchCount, 0);
    const positiveRestarts = restarts.filter((e) => e && e.sessionId === positiveSid);
    assert.equal(positiveRestarts.length, 1, 'planner restart event must be emitted once');
    assert.deepEqual(positiveRestarts[0].feedbackReport, positiveResult.feedbackReport);
    assert.equal(positiveRestarts[0].round, 0);
    assert.equal(positiveRestarts[0].maxRounds, 2);
    assert.equal(escalations.filter((e) => e && e.sessionId === positiveSid).length, 0);

    // S_total = 0 and t >= T_max: halt, manual review flag, escalation event only.
    const candidateRef = 'synthetic-candidate-' + suffix;
    const escalationResult = service.report({
      sessionId: escalationSid,
      totalScore: 0,
      round: 2,
      maxRounds: 2,
      violations: [{ constraint: 'synthetic-G5-' + suffix }],
      lastCandidate: { ref: candidateRef }
    });
    assert.equal(escalationResult.ok, true);
    assert.equal(escalationResult.action, 'escalate-human');
    assert.equal(escalationResult.manualReviewPending, true);
    assert.equal(escalationResult.stopReason, 'max-refinement-rounds-reached');
    const escalationState = service.getSessionState(escalationSid);
    assert.ok(escalationState, 'escalation session state must exist');
    assert.equal(escalationState.halted, true);
    assert.equal(escalationState.manualReviewPending, true);
    assert.equal(escalationState.pendingFeedback, null);
    assert.deepEqual(escalationState.lastCandidate, { ref: candidateRef });
    assert.equal(restarts.filter((e) => e && e.sessionId === escalationSid).length, 0);
    const escalationEvents = escalations.filter((e) => e && e.sessionId === escalationSid);
    assert.equal(escalationEvents.length, 1, 'human escalation event must be emitted once');
    assert.equal(escalationEvents[0].manualReviewPending, true);
    assert.equal(escalationEvents[0].stopReason, 'max-refinement-rounds-reached');
    assert.equal(escalationEvents[0].round, 2);
    assert.equal(escalationEvents[0].maxRounds, 2);
    assert.deepEqual(escalationEvents[0].lastCandidate, { ref: candidateRef });

    // Halted session must not restart again.
    const afterHalt = service.report({
      sessionId: escalationSid,
      totalScore: 0,
      round: 1,
      maxRounds: 2,
      violations: [{ constraint: 'synthetic-G6-' + suffix }]
    });
    assert.equal(afterHalt.ok, true);
    assert.equal(afterHalt.action, 'none');
    assert.equal(afterHalt.reason, 'halted-manual-review');
    assert.equal(afterHalt.manualReviewPending, true);
    const haltedState = service.getSessionState(escalationSid);
    assert.ok(haltedState);
    assert.equal(haltedState.halted, true);
    assert.equal(haltedState.pendingFeedback, null);
    assert.equal(restarts.filter((e) => e && e.sessionId === escalationSid).length, 0);
    assert.equal(escalations.filter((e) => e && e.sessionId === escalationSid).length, 1);

    // Invalid events must be rejected without creating state or emitting action.
    const invalidCases = [
      { sessionId: invalidSid, totalScore: 2, round: 0, maxRounds: 2, violations: [{ constraint: 'synthetic-G7-' + suffix }] },
      { sessionId: invalidSid, totalScore: 0, round: 0, violations: [{ constraint: 'synthetic-G7-' + suffix }] },
      { sessionId: invalidSid, totalScore: 0, round: 0, maxRounds: 2, violations: [] },
      { sessionId: invalidSid, totalScore: 0, round: -1, maxRounds: 2, violations: [{ constraint: 'synthetic-G7-' + suffix }] }
    ];
    for (const invalidInput of invalidCases) {
      const invalidResult = service.report(invalidInput);
      assert.equal(invalidResult.ok, false, 'invalid event must be rejected');
      assert.equal(invalidResult.action, 'none');
      assert.equal(service.getSessionState(invalidSid), null, 'invalid event must not create state');
      assert.equal(restarts.filter((e) => e && e.sessionId === invalidSid).length, 0);
      assert.equal(escalations.filter((e) => e && e.sessionId === invalidSid).length, 0);
    }

    const missingSessionResult = service.report({
      totalScore: 0,
      round: 0,
      maxRounds: 2,
      violations: [{ constraint: 'synthetic-G7-' + suffix }]
    });
    assert.equal(missingSessionResult.ok, false);
    assert.equal(missingSessionResult.action, 'none');
    assert.ok(String(missingSessionResult.error).includes('missing session'));

    // Registered tool outside an Agent session must return a business rejection.
    const callId = 'vffc-tool-' + suffix;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify({
          totalScore: 0,
          round: 0,
          maxRounds: 2,
          violations: [{ constraint: 'synthetic-tool-C1-' + suffix }]
        })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'reportValidationFailure tool result is missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message);
    assert.equal(item.value.ok, false, 'tool without agent must be a business rejection');
    assert.equal(item.value.action, 'none');
    assert.ok(String(item.value.error).includes('missing agent'), 'tool must report missing agent session context');

    // Session state cleanup is isolated by sessionId.
    const clearResult = service.clearSession(positiveSid);
    assert.equal(clearResult, true);
    assert.equal(service.getSessionState(positiveSid), null);
  } finally {
    if (typeof offRestart === 'function') offRestart();
    if (typeof offEscalation === 'function') offEscalation();
    try { service.clearSession(passSid); } catch (error) {}
    try { service.clearSession(positiveSid); } catch (error) {}
    try { service.clearSession(escalationSid); } catch (error) {}
    try { service.clearSession(invalidSid); } catch (error) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'validationFailureFeedbackControl service must be available');

  const restarts = [];
  const escalations = [];
  const suffix = globalThis.crypto.randomUUID();
  const createdSessionIds = [];
  let offRestart = null;
  let offEscalation = null;

  try {
    offRestart = ctx.on(PLANNER_RESTART_EVENT, (payload) => restarts.push(payload), { global: true });
    offEscalation = ctx.on(ESCALATION_EVENT, (payload) => escalations.push(payload), { global: true });

    // Normal branch: S_total=0 and t < T_max => F_fb follow-up restarts planning.
    const tokenA = 'synthetic-integration-C-' + suffix;
    const violationA = { constraint: tokenA, detail: 'synthetic margin violation' };
    const followupsA = [];
    let snapshotA = null;
    const resultA = await runTask({
      prompt: 'Use the validation failure control tool to report one synthetic failed constraint check.',
      responses: [
        { tool: TOOL_NAME, arguments: { totalScore: 0, round: 1, maxRounds: 2, violations: [violationA] } },
        'Synthetic turn completed.',
        'Synthetic planner restart completed.'
      ],
      before(agent) {
        const originalFollowup = agent.followup.bind(agent);
        agent.followup = (message) => {
          followupsA.push({
            id: message && message.id,
            text: contentToText(message && message.content)
          });
          return originalFollowup(message);
        };
      },
      after(agent, result) {
        snapshotA = {
          followups: followupsA.map((entry) => ({ ...entry })),
          initialMessageId: result.initialMessageId,
          requestCount: result.requests.length
        };
      }
    });
    assert.ok(resultA.requests.length >= 2, 'normal tool path must produce multiple model requests');
    assert.ok(snapshotA, 'after hook snapshot must be captured for normal run');

    const callA = resultA.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === TOOL_NAME);
    assert.ok(callA && callA.data.callId, 'normal tool call event must have callId');
    const callArgsA = JSON.parse(callA.data.arguments);
    assert.deepEqual(callArgsA.violations, [violationA]);
    const messageA = resultA.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === callA.data.callId)?.data?.message;
    assert.ok(messageA, 'normal tool result must be present for callId');
    assert.notEqual(messageA.isError, true, 'normal tool result must not be a protocol error');
    const payloadA = unwrap(messageA.content);
    assert.equal(payloadA.ok, true);
    assert.equal(payloadA.action, 'trigger-planner');
    assert.deepEqual(payloadA.feedbackReport, {
      type: 'validation-feedback-report',
      violations: [violationA],
      round: 1,
      maxRounds: 2
    });

    const newRestartsA = restarts.filter((e) => {
      const violations = e && e.feedbackReport ? e.feedbackReport.violations : null;
      return Array.isArray(violations) && violations.length === 1 && violations[0] && violations[0].constraint === tokenA;
    });
    assert.equal(newRestartsA.length, 1, 'normal failure must emit exactly one planner restart event');
    const restartA = newRestartsA[0];
    assert.deepEqual(restartA.feedbackReport, payloadA.feedbackReport);
    assert.ok(typeof restartA.sessionId === 'string' && restartA.sessionId.length > 0, 'restart event must carry sessionId');
    createdSessionIds.push(restartA.sessionId);
    assert.equal(escalations.filter((e) => e && e.sessionId === restartA.sessionId).length, 0);

    const initialRecordA = snapshotA.followups.filter((f) => f.id === snapshotA.initialMessageId);
    assert.equal(initialRecordA.length, 1, 'initial user submission must be recorded exactly once by message id');
    const pluginFollowupsA = snapshotA.followups.filter((f) => f.id !== snapshotA.initialMessageId);
    assert.equal(pluginFollowupsA.length, 1, 'plugin must append exactly one follow-up message after turn/end');
    assert.ok(pluginFollowupsA[0].text.includes('validation-feedback-report'), 'follow-up must contain structured F_fb');
    assert.ok(pluginFollowupsA[0].text.includes(tokenA), 'follow-up must contain the violated constraint identifier');
    assert.ok(pluginFollowupsA[0].text.includes('Re-evaluate the task context'), 'follow-up must instruct planner re-evaluation');

    const feedbackRequestA = resultA.requests.find((request) => {
      const messages = request && request.messages ? request.messages : [];
      return messages.some((message) => {
        const text = JSON.stringify(message);
        return text.includes('validation-feedback-report') && text.includes(tokenA);
      });
    });
    assert.ok(feedbackRequestA, 'plugin follow-up must reach a subsequent model request');

    const stateA = service.getSessionState(restartA.sessionId);
    assert.ok(stateA, 'normal session state must exist');
    assert.equal(stateA.halted, false);
    assert.equal(stateA.manualReviewPending, false);
    assert.equal(stateA.pendingFeedback, null, 'pending feedback must be cleared after turn/end dispatch');
    assert.equal(stateA.dispatchCount, 1);

    // Escalation branch: t >= T_max => stop autonomous execution and human escalation.
    const tokenB = 'synthetic-integration-C-' + suffix + '-limit';
    const candidateB = 'synthetic-integration-candidate-' + suffix;
    const violationB = { constraint: tokenB };
    const followupsB = [];
    let snapshotB = null;
    const resultB = await runTask({
      prompt: 'Use the validation failure control tool to report one synthetic failed constraint check at the retry limit.',
      responses: [
        { tool: TOOL_NAME, arguments: { totalScore: 0, round: 2, maxRounds: 2, violations: [violationB], lastCandidate: { ref: candidateB } } },
        'Synthetic escalation turn completed.'
      ],
      before(agent) {
        const originalFollowup = agent.followup.bind(agent);
        agent.followup = (message) => {
          followupsB.push({
            id: message && message.id,
            text: contentToText(message && message.content)
          });
          return originalFollowup(message);
        };
      },
      after(agent, result) {
        snapshotB = {
          followups: followupsB.map((entry) => ({ ...entry })),
          initialMessageId: result.initialMessageId,
          requestCount: result.requests.length
        };
      }
    });
    assert.ok(resultB.requests.length >= 2, 'escalation tool path must produce model requests');
    assert.ok(snapshotB, 'after hook snapshot must be captured for escalation run');

    const callB = resultB.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === TOOL_NAME);
    assert.ok(callB && callB.data.callId, 'escalation tool call event must have callId');
    const messageB = resultB.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === callB.data.callId)?.data?.message;
    assert.ok(messageB, 'escalation tool result must be present for callId');
    assert.notEqual(messageB.isError, true, 'escalation tool result must not be a protocol error');
    const payloadB = unwrap(messageB.content);
    assert.equal(payloadB.ok, true);
    assert.equal(payloadB.action, 'escalate-human');
    assert.equal(payloadB.manualReviewPending, true);
    assert.equal(payloadB.stopReason, 'max-refinement-rounds-reached');

    const newEscalationsB = escalations.filter((e) => e && e.lastCandidate && e.lastCandidate.ref === candidateB);
    assert.equal(newEscalationsB.length, 1, 'escalation boundary must emit exactly one human escalation event');
    const escalationB = newEscalationsB[0];
    assert.equal(escalationB.manualReviewPending, true);
    assert.equal(escalationB.stopReason, 'max-refinement-rounds-reached');
    assert.equal(escalationB.round, 2);
    assert.equal(escalationB.maxRounds, 2);
    assert.deepEqual(escalationB.lastCandidate, { ref: candidateB });
    assert.ok(typeof escalationB.sessionId === 'string' && escalationB.sessionId.length > 0);
    createdSessionIds.push(escalationB.sessionId);
    assert.equal(restarts.filter((e) => e && e.sessionId === escalationB.sessionId).length, 0, 'escaled session must not trigger planner restart');

    const initialRecordB = snapshotB.followups.filter((f) => f.id === snapshotB.initialMessageId);
    assert.equal(initialRecordB.length, 1, 'initial user submission must be recorded exactly once for escalation run');
    const pluginFollowupsB = snapshotB.followups.filter((f) => f.id !== snapshotB.initialMessageId);
    assert.equal(pluginFollowupsB.length, 0, 'escaled session must not receive a plugin follow-up');

    const stateB = service.getSessionState(escalationB.sessionId);
    assert.ok(stateB, 'escalation session state must exist');
    assert.equal(stateB.halted, true);
    assert.equal(stateB.manualReviewPending, true);
    assert.equal(stateB.pendingFeedback, null);
    assert.equal(stateB.lastDecision, 'escalate-human');
    assert.deepEqual(stateB.lastCandidate, { ref: candidateB });
  } finally {
    if (typeof offRestart === 'function') offRestart();
    if (typeof offEscalation === 'function') offEscalation();
    for (const sid of createdSessionIds) {
      try { service.clearSession(sid); } catch (error) {}
    }
  }
}
