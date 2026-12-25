function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function gatherStrings(value, out = [], depth = 0, seen = new Set()) {
  if (value === null || value === undefined || depth > 12) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (typeof value !== 'object') return out;
  if (seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) gatherStrings(item, out, depth + 1, seen);
    return out;
  }
  for (const key of Object.keys(value)) gatherStrings(value[key], out, depth + 1, seen);
  return out;
}

function unwrapToolContent(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  return raw;
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function releaseListener(off) {
  try {
    if (typeof off === 'function') off();
    else if (off && typeof off.dispose === 'function') off.dispose();
  } catch (error) {}
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const tag = globalThis.crypto.randomUUID();
  const manual = `FIXED OPERATING MANUAL M0 SYNTHETIC ${tag}. NO CLINICAL CONTENT.`;
  const patient = {
    patientId: `synthetic-patient-${tag}`,
    workingDiagnosis: 'synthetic working diagnosis formed',
    currentChecks: [],
    currentMedications: [],
    currentProcedures: []
  };
  const originalPatient = cloneJson(patient);
  const createdAgents = [];
  const listeners = [];
  let parentHandle = null;
  let parentSessionId = null;
  let callSeq = 0;

  async function callTool(name, args, agent) {
    callSeq += 1;
    const callId = `med-check:rt:${tag}:${callSeq}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
    const hit = batch.results.find((row) => row.callId === callId);
    assert.ok(hit, `missing result for ${name}`);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message ?? `${name} returned error`);
    return item.value;
  }

  try {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tool definitions must be an array');
    const names = defs.map((def) => def.name);
    for (const expectedName of ['medSubagentSyncPatient', 'medSubagentPlaceOrder', 'medSubagentCollect', 'medSubagentResetSession']) {
      assert.ok(names.includes(expectedName), `tool not registered: ${expectedName}`);
    }

    const offCreated = ctx.on('agent/created', (payload) => {
      const agent = payload && payload.agent ? payload.agent : payload;
      if (agent && typeof agent.id === 'string' && !createdAgents.some((known) => known.id === agent.id)) {
        createdAgents.push(agent);
      }
    });
    listeners.push(offCreated);

    parentSessionId = `med-check:runtime:parent:${tag}`;
    parentHandle = await ctx.agents.create({ sessionId: parentSessionId });
    assert.ok(parentHandle && parentHandle.agent, 'host agent create failed');
    assert.equal(parentHandle.agent.id, parentSessionId);
    const parentAgent = parentHandle.agent;

    const actingInput = cloneJson(originalPatient);
    const beforeActingAgents = createdAgents.length;
    const actingSync = await callTool('medSubagentSyncPatient', {
      patient: actingInput,
      manualPrompt: manual,
      variant: 'acting',
      enabled: true
    }, parentAgent);
    assert.equal(actingSync.accepted, true);
    assert.equal(actingSync.sessionId, parentSessionId);
    assert.equal(actingSync.patientId, originalPatient.patientId);
    assert.equal(actingSync.hasWorkingDiagnosis, true);
    assert.equal(actingSync.variant, 'acting');
    assert.equal(actingSync.enabled, true);
    assert.equal(actingSync.started, true, `acting subagent not started: ${actingSync.startReason}`);
    assert.ok(typeof actingSync.childSessionId === 'string' && actingSync.childSessionId.length > 0);
    const actingNewAgents = createdAgents.slice(beforeActingAgents);
    assert.equal(actingNewAgents.length, 1, 'acting sync must create exactly one isolated subagent');
    assert.equal(actingNewAgents[0].id, actingSync.childSessionId);
    assert.notEqual(actingNewAgents[0].id, parentAgent.id);
    assert.deepEqual(actingInput, originalPatient);

    const collectBefore = await callTool('medSubagentCollect', { clearRecommendations: false }, parentAgent);
    assert.equal(collectBefore.ok, true);
    assert.equal(collectBefore.patientId, originalPatient.patientId);
    assert.deepEqual(collectBefore.placedOrders, []);
    assert.ok(Array.isArray(collectBefore.recommendations));

    const parentOrderAttempt = await callTool('medSubagentPlaceOrder', {
      kind: 'test',
      item: `synthetic missing test ${tag}`
    }, parentAgent);
    assert.equal(parentOrderAttempt.placed, false);
    assert.equal(parentOrderAttempt.reason, 'not_a_registered_active_treatment_completion_subagent');
    assert.equal(parentOrderAttempt.order, null);

    const collectAfterParentAttempt = await callTool('medSubagentCollect', { clearRecommendations: false }, parentAgent);
    assert.equal(collectAfterParentAttempt.ok, true);
    assert.deepEqual(collectAfterParentAttempt.placedOrders, []);

    const resetActing = await callTool('medSubagentResetSession', { sessionId: parentSessionId }, parentAgent);
    assert.equal(resetActing.ok, true);
    assert.equal(resetActing.sessionId, parentSessionId);
    assert.equal(resetActing.reset, true);
    const collectAfterReset = await callTool('medSubagentCollect', { sessionId: parentSessionId }, parentAgent);
    assert.equal(collectAfterReset.ok, false);
    assert.equal(collectAfterReset.reason, 'session_state_missing');

    const disabledInput = cloneJson(originalPatient);
    const beforeDisabledAgents = createdAgents.length;
    const disabledSync = await callTool('medSubagentSyncPatient', {
      patient: disabledInput,
      manualPrompt: manual,
      variant: 'acting',
      enabled: false
    }, parentAgent);
    assert.equal(disabledSync.accepted, true);
    assert.equal(disabledSync.enabled, false);
    assert.equal(disabledSync.started, false);
    assert.equal(disabledSync.startReason, 'subagent_disabled');
    assert.equal(disabledSync.childSessionId, null);
    assert.equal(createdAgents.length, beforeDisabledAgents, 'disabled subagent must not create a child agent');
    assert.deepEqual(disabledInput, originalPatient);
    const collectDisabled = await callTool('medSubagentCollect', { clearRecommendations: false }, parentAgent);
    assert.equal(collectDisabled.ok, true);
    assert.equal(collectDisabled.patientId, originalPatient.patientId);
    assert.deepEqual(collectDisabled.placedOrders, []);
    assert.deepEqual(collectDisabled.recommendations, []);
    const resetDisabled = await callTool('medSubagentResetSession', { sessionId: parentSessionId }, parentAgent);
    assert.equal(resetDisabled.ok, true);
    assert.equal(resetDisabled.reset, true);

    const noDiagInput = cloneJson(originalPatient);
    noDiagInput.workingDiagnosis = null;
    const noDiagExpected = cloneJson(noDiagInput);
    const beforeNoDiagAgents = createdAgents.length;
    const noDiagSync = await callTool('medSubagentSyncPatient', {
      patient: noDiagInput,
      manualPrompt: manual,
      variant: 'acting',
      enabled: true
    }, parentAgent);
    assert.equal(noDiagSync.accepted, true);
    assert.equal(noDiagSync.hasWorkingDiagnosis, false);
    assert.equal(noDiagSync.started, false);
    assert.equal(noDiagSync.startReason, 'no_working_diagnosis');
    assert.equal(noDiagSync.childSessionId, null);
    assert.equal(createdAgents.length, beforeNoDiagAgents, 'no-diagnosis patient must not create a child agent');
    assert.deepEqual(noDiagInput, noDiagExpected);
    const collectNoDiag = await callTool('medSubagentCollect', { clearRecommendations: false }, parentAgent);
    assert.equal(collectNoDiag.ok, true);
    assert.equal(collectNoDiag.patientId, originalPatient.patientId);
    assert.deepEqual(collectNoDiag.placedOrders, []);
    assert.deepEqual(collectNoDiag.recommendations, []);
    await callTool('medSubagentResetSession', { sessionId: parentSessionId }, parentAgent);

    const beforeManualAgents = createdAgents.length;
    const missingManualSync = await callTool('medSubagentSyncPatient', {
      patient: cloneJson(originalPatient),
      manualPrompt: '',
      variant: 'acting',
      enabled: true
    }, parentAgent);
    assert.equal(missingManualSync.accepted, true);
    assert.equal(missingManualSync.started, false);
    assert.equal(missingManualSync.startReason, 'missing_fixed_manual_M0');
    assert.equal(missingManualSync.childSessionId, null);
    assert.equal(createdAgents.length, beforeManualAgents);
    await callTool('medSubagentResetSession', { sessionId: parentSessionId }, parentAgent);

    const advisoryInput = cloneJson(originalPatient);
    const beforeAdvisoryAgents = createdAgents.length;
    const advisorySync = await callTool('medSubagentSyncPatient', {
      patient: advisoryInput,
      manualPrompt: manual,
      variant: 'advisory',
      enabled: true
    }, parentAgent);
    assert.equal(advisorySync.accepted, true);
    assert.equal(advisorySync.variant, 'advisory');
    assert.equal(advisorySync.enabled, true);
    assert.equal(advisorySync.started, true, `advisory subagent not started: ${advisorySync.startReason}`);
    assert.ok(typeof advisorySync.childSessionId === 'string' && advisorySync.childSessionId.length > 0);
    const advisoryNewAgents = createdAgents.slice(beforeAdvisoryAgents);
    assert.equal(advisoryNewAgents.length, 1);
    assert.equal(advisoryNewAgents[0].id, advisorySync.childSessionId);
    assert.deepEqual(advisoryInput, originalPatient);
    await callTool('medSubagentResetSession', { sessionId: parentSessionId }, parentAgent);

    const invalidSync = await callTool('medSubagentSyncPatient', {
      patient: { workingDiagnosis: 'synthetic diagnosis' },
      manualPrompt: manual,
      variant: 'acting',
      enabled: true
    }, parentAgent);
    assert.equal(invalidSync.accepted, false);
    assert.equal(invalidSync.reason, 'missing_patient_id');
  } finally {
    try {
      if (parentSessionId) {
        await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: `med-check:rt:${tag}:cleanup`,
            name: 'medSubagentResetSession',
            arguments: JSON.stringify({ sessionId: parentSessionId })
          }],
          signal: new AbortController().signal
        });
      }
    } catch (error) {}
    try {
      if (parentHandle && typeof parentHandle.dispose === 'function') await parentHandle.dispose();
    } catch (error) {}
    for (const off of listeners) releaseListener(off);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const tag = globalThis.crypto.randomUUID();
  const manual = `FIXED OPERATING MANUAL M0 SYNTHETIC ${tag}. NO CLINICAL CONTENT.`;
  const patient = {
    patientId: `synthetic-patient-${tag}`,
    workingDiagnosis: 'synthetic working diagnosis formed',
    currentChecks: [],
    currentMedications: [],
    currentProcedures: []
  };

  async function execToolRaw(name, callId, args, agent) {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
    const hit = batch.results.find((row) => row.callId === callId);
    assert.ok(hit, `missing tool result for ${name}`);
    return hit.result;
  }

  async function execToolValue(name, callId, args, agent) {
    const item = await execToolRaw(name, callId, args, agent);
    assert.equal(item.isError, false, item.error?.message ?? `${name} returned error`);
    return item.value;
  }

  async function runSubagentScenario(options) {
    const label = options.label;
    const variant = options.variant;
    const childSecondResponse = options.childSecondResponse;
    const mainFinalResponse = options.mainFinalResponse;
    const recommendationText = options.recommendationText ?? null;
    const expectedOrderItem = `synthetic missing test ${label} ${tag}`;
    const taskAgentIds = [];
    const createdAgents = [];
    const observed = {
      childTurnStartSessionId: null,
      childTurnEndSessionId: null,
      childToolCalls: [],
      childToolResults: []
    };
    let resolveChildTurnEnd = null;
    const childTurnEndPromise = new Promise((resolve) => { resolveChildTurnEnd = resolve; });
    let childTurnEndResolved = false;
    let syncPayload = null;
    let parentSessionId = null;
    let pollSeq = 0;
    const syncCallId = `med-check:it:${tag}:${label}:sync`;
    const listeners = [];

    const offCreated = ctx.on('agent/created', (payload) => {
      const agent = payload && payload.agent ? payload.agent : payload;
      if (agent && typeof agent.id === 'string' && !createdAgents.some((known) => known.id === agent.id)) {
        createdAgents.push(agent);
      }
    });
    listeners.push(offCreated);

    const offSession = ctx.on('session/event', (session, event) => {
      if (!session || typeof session.id !== 'string' || !event) return;
      const taskId = taskAgentIds[0];
      if (!taskId || session.id === taskId) return;
      if (event.type === 'turn/start') {
        if (!observed.childTurnStartSessionId) observed.childTurnStartSessionId = session.id;
      } else if (event.type === 'turn/end') {
        if (!observed.childTurnEndSessionId) observed.childTurnEndSessionId = session.id;
        if (!childTurnEndResolved) {
          childTurnEndResolved = true;
          resolveChildTurnEnd(session.id);
        }
      } else if (event.type === 'tool/call') {
        observed.childToolCalls.push({
          sessionId: session.id,
          name: event.data?.name,
          callId: event.data?.callId,
          arguments: event.data?.arguments
        });
      } else if (event.type === 'tool/result') {
        observed.childToolResults.push({
          sessionId: session.id,
          toolCallId: event.data?.message?.toolCallId,
          isError: event.data?.message?.isError,
          content: event.data?.message?.content
        });
      }
    });
    listeners.push(offSession);

    let thrown = null;
    try {
      const taskResult = await runTask({
        prompt: `Synthetic acceptance task ${label}: register the synthetic patient state with fixed manual and report completion.`,
        responses: [
          { tool: 'medSubagentPlaceOrder', arguments: { kind: 'test', item: expectedOrderItem } },
          childSecondResponse,
          mainFinalResponse
        ],
        before: async (agent) => {
          taskAgentIds[0] = agent.id;
          const syncItem = await execToolRaw('medSubagentSyncPatient', syncCallId, {
            patient: cloneJson(patient),
            manualPrompt: manual,
            variant,
            enabled: true
          }, agent);
          assert.equal(syncItem.isError, false, syncItem.error?.message);
          syncPayload = syncItem.value;
          assert.equal(syncPayload.accepted, true);
          assert.equal(syncPayload.sessionId, agent.id);
          assert.equal(syncPayload.patientId, patient.patientId);
          assert.equal(syncPayload.hasWorkingDiagnosis, true);
          assert.equal(syncPayload.variant, variant);
          assert.equal(syncPayload.enabled, true);
          assert.equal(syncPayload.started, true, `subagent not started: ${syncPayload.startReason}`);
          assert.ok(typeof syncPayload.childSessionId === 'string' && syncPayload.childSessionId.length > 0);
          parentSessionId = syncPayload.sessionId;
          const endedSessionId = await Promise.race([childTurnEndPromise, waitMs(5000).then(() => null)]);
          assert.equal(endedSessionId, syncPayload.childSessionId, 'treatment-completion subagent turn did not complete');
          if (variant === 'advisory') {
            let delivered = null;
            const deadline = Date.now() + 2500;
            while (Date.now() < deadline) {
              pollSeq += 1;
              const pollItem = await execToolRaw('medSubagentCollect', `med-check:it:${tag}:${label}:waitrec:${pollSeq}`, { sessionId: parentSessionId, clearRecommendations: false }, agent);
              assert.equal(pollItem.isError, false, pollItem.error?.message);
              const pollValue = pollItem.value;
              if (pollValue && pollValue.ok === true && pollValue.recommendations.length >= 1) {
                delivered = pollValue;
                break;
              }
              await waitMs(20);
            }
            assert.ok(delivered, 'advisory recommendation was not delivered after subagent turn completed');
          }
        }
      });

      assert.ok(syncPayload, 'sync dispatch was not executed');
      assert.ok(Array.isArray(taskResult.requests) && taskResult.requests.length >= 3, `expected child and main model requests, got ${taskResult.requests?.length ?? 0}`);
      assert.ok(Array.isArray(taskResult.events));

      const taskAgentId = taskAgentIds[0];
      const childAgents = createdAgents.filter((agent) => agent.id !== taskAgentId);
      assert.equal(childAgents.length, 1, 'expected exactly one isolated treatment-completion subagent agent');
      const childAgent = childAgents[0];
      assert.equal(childAgent.id, syncPayload.childSessionId);
      assert.equal(observed.childTurnStartSessionId, childAgent.id);
      assert.equal(observed.childTurnEndSessionId, childAgent.id);

      const requestTexts = taskResult.requests.map((request) => gatherStrings(request).join('\n'));
      const childRequestIndex = requestTexts.findIndex((text) => text.includes('medSubagent treatment-completion protocol'));
      assert.ok(childRequestIndex >= 0, 'no isolated subagent model request carrying treatment-completion protocol');
      assert.ok(childRequestIndex < taskResult.requests.length - 1, 'subagent model request must precede later main request');
      const childRequestText = requestTexts[childRequestIndex];
      assert.ok(childRequestText.includes(manual), 'fixed manual M0 not passed to subagent');
      assert.ok(childRequestText.includes(patient.patientId), 'patient id snapshot not passed to subagent');
      assert.ok(childRequestText.includes(patient.workingDiagnosis), 'working diagnosis snapshot not passed to subagent');
      assert.ok(childRequestText.includes(`variant: ${variant}`), 'subagent variant missing from prompt');
      if (variant === 'acting') {
        assert.ok(childRequestText.includes('medSubagentPlaceOrder'), 'acting prompt missing scoped order tool protocol');
      } else {
        assert.ok(childRequestText.includes('Do not call any tools.'), 'advisory prompt missing no-tool protocol');
      }

      const orderCalls = observed.childToolCalls.filter((call) => call.name === 'medSubagentPlaceOrder');
      assert.equal(orderCalls.length, 1, 'expected exactly one subagent order tool attempt');
      const orderCall = orderCalls[0];
      assert.equal(orderCall.sessionId, childAgent.id);
      const orderArgs = JSON.parse(orderCall.arguments);
      assert.equal(orderArgs.kind, 'test');
      assert.equal(orderArgs.item, expectedOrderItem);
      const orderResultEntry = observed.childToolResults.find((entry) => entry.toolCallId === orderCall.callId);
      assert.ok(orderResultEntry, 'missing order tool result in child session');
      assert.notEqual(orderResultEntry.isError, true);
      const orderOutcome = unwrapToolContent(orderResultEntry.content);

      if (variant === 'acting') {
        assert.equal(orderOutcome.placed, true, `acting subagent order rejected: ${orderOutcome.reason}`);
        assert.equal(orderOutcome.duplicate, false);
        assert.equal(orderOutcome.reason, 'ordered');
        assert.ok(orderOutcome.order && orderOutcome.order.kind === 'test' && orderOutcome.order.item === expectedOrderItem && orderOutcome.order.patientId === patient.patientId);
        const collected = await execToolValue('medSubagentCollect', `med-check:it:${tag}:${label}:collect`, { sessionId: parentSessionId, clearRecommendations: false }, null);
        assert.equal(collected.ok, true);
        assert.equal(collected.patientId, patient.patientId);
        const matching = collected.placedOrders.filter((order) => order.kind === 'test' && order.item === expectedOrderItem && order.patientId === patient.patientId);
        assert.equal(matching.length, 1, 'acting order was not recorded in synthetic patient orders');
        assert.equal(matching[0].source, 'treatment-completion-subagent');
        assert.equal(matching[0].childSessionId, childAgent.id);
        assert.ok(Array.isArray(collected.recommendations));
        assert.equal(collected.recommendations.length, 0);
      } else {
        assert.equal(orderOutcome.placed, false, 'advisory subagent must not be allowed to place orders');
        assert.equal(orderOutcome.reason, 'advisory_subagent_has_no_tool_access');
        const collected = await execToolValue('medSubagentCollect', `med-check:it:${tag}:${label}:collect`, { sessionId: parentSessionId, clearRecommendations: false }, null);
        assert.equal(collected.ok, true);
        assert.equal(collected.patientId, patient.patientId);
        assert.equal(collected.placedOrders.length, 0, 'advisory subagent must not create placed orders');
        assert.ok(collected.recommendations.length >= 1, 'advisory recommendation not available in parent session');
        const recommendation = collected.recommendations.find((entry) => entry.childSessionId === childAgent.id);
        assert.ok(recommendation, 'advisory recommendation missing child session linkage');
        assert.equal(recommendation.patientId, patient.patientId);
        assert.ok(typeof recommendation.text === 'string' && recommendation.text.includes(recommendationText), 'advisory text recommendation mismatch');
        const cleared = await execToolValue('medSubagentCollect', `med-check:it:${tag}:${label}:clear`, { sessionId: parentSessionId, clearRecommendations: true }, null);
        assert.equal(cleared.ok, true);
        assert.ok(cleared.recommendations.length >= 1);
        assert.equal(cleared.placedOrders.length, 0);
        const afterClear = await execToolValue('medSubagentCollect', `med-check:it:${tag}:${label}:afterclear`, { sessionId: parentSessionId, clearRecommendations: false }, null);
        assert.equal(afterClear.ok, true);
        assert.equal(afterClear.recommendations.length, 0);
      }
    } catch (error) {
      thrown = error;
    } finally {
      try {
        if (parentSessionId) {
          await execToolRaw('medSubagentResetSession', `med-check:it:${tag}:${label}:cleanup`, { sessionId: parentSessionId }, null);
        }
      } catch (error) {}
      for (const off of listeners) releaseListener(off);
    }
    if (thrown) throw thrown;
  }

  await runSubagentScenario({
    label: 'acting',
    variant: 'acting',
    childSecondResponse: `SYNTHETIC_ACTING_CHILD_DONE ${tag}`,
    mainFinalResponse: `SYNTHETIC_ACTING_MAIN_DONE ${tag}`
  });

  await runSubagentScenario({
    label: 'advisory',
    variant: 'advisory',
    childSecondResponse: `SYNTHETIC_ADVISORY_RECOMMENDATION ${tag}`,
    mainFinalResponse: `SYNTHETIC_ADVISORY_MAIN_DONE ${tag}`,
    recommendationText: `SYNTHETIC_ADVISORY_RECOMMENDATION ${tag}`
  });
}
