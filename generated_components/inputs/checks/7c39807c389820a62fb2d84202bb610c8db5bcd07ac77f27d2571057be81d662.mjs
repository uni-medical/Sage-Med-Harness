export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('ctFlowReprobe');
    assert.ok(service, 'ctFlowReprobe service must be mounted');
    assert.equal(typeof service.processObservation, 'function', 'processObservation must be a function');
    assert.equal(typeof service.setControlEnabled, 'function', 'setControlEnabled must be a function');
    assert.equal(typeof service.getSessionState, 'function', 'getSessionState must be a function');
    assert.equal(typeof service.resetSession, 'function', 'resetSession must be a function');

    const runId = globalThis.crypto.randomUUID();
    const probeSession = 'ctFlowReprobe-runtime-probe-' + runId;
    const offSession = 'ctFlowReprobe-runtime-off-' + runId;
    const suffSession = 'ctFlowReprobe-runtime-suff-' + runId;
    const reasoningMarker = 'st-plus-one-' + runId;
    const candidateAnswer = 'synthetic final answer ' + runId;
    const probeReceived = [];
    const offReceived = [];
    let created = null;
    let createdOff = null;
    try {
      created = await ctx.agents.create({ sessionId: probeSession });
      const agent = created && created.agent ? created.agent : created;
      assert.ok(agent, 'runtimeCheck requires a real agent');
      assert.equal(typeof agent.followup, 'function', 'runtimeCheck agent must support followup');
      assert.equal(agent.id, probeSession, 'agent.id must correspond to the created session');
      const realProbeFollowup = agent.followup.bind(agent);
      agent.followup = (msg, ...rest) => {
        probeReceived.push({ session: probeSession, msg });
        return realProbeFollowup(msg, ...rest);
      };
      await service.setControlEnabled(probeSession, true);
      const baseInput = {
        query: 'synthetic runtime query ' + runId,
        observation: { kind: 'synthetic-observation', runId },
        reasoningState: { hypothesis: 'updated hypothesis', stPlusOne: reasoningMarker, runId },
        sufficiency: false,
        trajactory: []
      };
      const probeCountBefore = probeReceived.length;
      const positive = await service.processObservation(probeSession, baseInput, { agent });
      assert.equal(positive.action, 'probe', 'insufficient observation must produce probe decision: ' + JSON.stringify(positive));
      assert.equal(positive.triggered, true, 'insufficient observation must trigger host probing');
      assert.equal(positive.via, 'followup', 'runtime positive should use the real agent followup path');
      assert.equal(positive.allowFinalAnswer, false, 'insufficient observation must not release final answer');
      assert.ok(positive.probeCallRequest && positive.probeCallRequest.type === 'probe-call-request');
      assert.equal(probeReceived.length, probeCountBefore + 1, 'insufficient observation must append exactly one followup message to the real agent');
      const appended = probeReceived[probeReceived.length - 1];
      assert.equal(appended.session, probeSession, 'followup must be delivered to the created agent session');
      assert.ok(appended.msg && Array.isArray(appended.msg.content) && typeof appended.msg.content[0]?.text === 'string');
      assert.ok(appended.msg.content[0].text.includes(reasoningMarker), 'followup must carry the updated reasoning state st+1 for the next probe');
      assert.ok(appended.msg.content[0].text.includes(runId), 'followup message must carry the latest synthetic observation context');
      assert.ok(appended.msg.id !== undefined, 'followup message must have an id');
      const posState = service.getSessionState(probeSession);
      assert.ok(posState, 'session state should exist after probe');
      assert.equal(posState.probeCount, 1, 'probeCount should increment after trigger');
      assert.equal(posState.trajactoryLength, 1, 'trajectory should accumulate the latest (s,a,o) step');
      assert.ok(posState.lastDecision && posState.lastDecision.action === 'probe');

      createdOff = await ctx.agents.create({ sessionId: offSession });
      const agentOff = createdOff && createdOff.agent ? createdOff.agent : createdOff;
      assert.ok(agentOff && typeof agentOff.followup === 'function', 'negative control requires a real agent with followup');
      assert.equal(agentOff.id, offSession, 'negative agent.id must correspond to its created session');
      const realOffFollowup = agentOff.followup.bind(agentOff);
      agentOff.followup = (msg, ...rest) => {
        offReceived.push({ session: offSession, msg });
        return realOffFollowup(msg, ...rest);
      };
      await service.setControlEnabled(offSession, false);
      const offCountBefore = offReceived.length;
      // Same query, same insufficient observation, and same available followup tool as the enabled path.
      const negative = await service.processObservation(offSession, { ...baseInput }, { agent: agentOff });
      assert.equal(negative.action, 'end', 'disabled control must end without probing: ' + JSON.stringify(negative));
      assert.equal(negative.triggered, false, 'disabled control must not trigger probing');
      assert.equal(negative.probeCallRequest, null, 'disabled control must not create a probe request');
      assert.equal(offReceived.length, offCountBefore, 'disabled control must not append any followup message to the real agent');
      assert.equal(service.getSessionState(offSession).probeCount, 0, 'disabled control must not increment probe count');

      await service.setControlEnabled(suffSession, true);
      const sufficient = await service.processObservation(suffSession, {
        ...baseInput,
        sufficiency: true,
        candidateAnswer
      }, {});
      assert.equal(sufficient.action, 'answer', 'sufficient observation must allow final answer: ' + JSON.stringify(sufficient));
      assert.equal(sufficient.triggered, false, 'sufficient observation must not trigger probing');
      assert.equal(sufficient.allowFinalAnswer, true, 'sufficient observation must allow final answer');
      assert.equal(sufficient.diagnosticAnswer, candidateAnswer, 'final answer must be released as provided');
      assert.equal(sufficient.probeCallRequest, null, 'sufficient observation must not create a probe request');

      const invalid = await service.processObservation(probeSession, {
        query: '',
        observation: { kind: 'obs' },
        reasoningState: { hypothesis: 'h' },
        sufficiency: false
      }, {});
      assert.equal(invalid.action, 'invalid', 'invalid input must be rejected: ' + JSON.stringify(invalid));
      assert.ok(Array.isArray(invalid.missing) && invalid.missing.includes('query'), 'invalid input must report missing query');
    } finally {
      for (const sid of [probeSession, offSession, suffSession]) {
        try { service.resetSession(sid); } catch (err) {}
      }
      if (created) {
        try { if (typeof created.dispose === 'function') await created.dispose(); } catch (err) {}
      }
      if (createdOff) {
        try { if (typeof createdOff.dispose === 'function') await createdOff.dispose(); } catch (err) {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('ctFlowReprobe');
    assert.ok(service && typeof service.processObservation === 'function', 'ctFlowReprobe service must be mounted');
    const runId = globalThis.crypto.randomUUID();
    const reasoningMarker = 'integration-st-plus-one-' + runId;
    const followupRecords = [];
    let agentId = null;
    let stateAfter = null;
    let decision = null;
    try {
      const result = await runTask({
        prompt: 'ct-flow reprobe integration task ' + runId,
        responses: [
          { tool: '__med_probe__', arguments: { value: 'synthetic targeted probe ' + runId } },
          'synthetic final answer ' + runId,
          'synthetic final answer after initial prompt ' + runId
        ],
        before: async (agent, context) => {
          assert.ok(agent && typeof agent.followup === 'function', 'integration requires a real agent');
          assert.ok(context && typeof context.probeTool === 'string' && context.probeTool.length > 0, 'integration requires the host probe tool');
          agentId = agent.id;
          const realFollowup = agent.followup.bind(agent);
          agent.followup = (msg, ...rest) => {
            followupRecords.push({ agentId: agent.id, msg });
            return realFollowup(msg, ...rest);
          };
          await service.setControlEnabled(agent.id, true);
          decision = await service.processObservation(agent.id, {
            query: 'integration query ' + runId,
            observation: { kind: 'synthetic-observation', runId },
            reasoningState: { hypothesis: 'updated hypothesis', stPlusOne: reasoningMarker, runId },
            sufficiency: false,
            trajactory: []
          }, { agent });
        },
        after: async (agent, taskResult) => {
          stateAfter = service.getSessionState(agent.id);
        }
      });

      assert.ok(agentId, 'integration must capture the real agent id');
      assert.ok(decision, 'integration must obtain the plugin decision');
      assert.equal(decision.action, 'probe', 'insufficient observation must select probing: ' + JSON.stringify(decision));
      assert.equal(decision.triggered, true, 'insufficient observation must trigger host probing');
      assert.equal(decision.executed, true, 'host probing action must execute');
      assert.equal(decision.via, 'followup', 'integration positive path should append a targeted followup');
      assert.equal(decision.allowFinalAnswer, false, 'insufficient observation must not release final answer');

      assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
      assert.ok(result.requests.length >= 2, 'host must continue with a targeted probe model request before final completion');
      assert.ok(Array.isArray(result.events), 'runTask must return events');
      assert.ok(typeof result.probeTool === 'string' && result.probeTool.length > 0, 'runTask must expose the actual probe tool name');
      const probeCall = result.events.find(e => e.type === 'tool/call' && e.data && e.data.name === result.probeTool);
      assert.ok(probeCall && probeCall.data.callId, 'host must issue a targeted probe tool call after the insufficient observation');
      const probeHit = result.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === probeCall.data.callId);
      assert.ok(probeHit && probeHit.data.message, 'targeted probe tool call must produce a correlated tool result');
      assert.notEqual(probeHit.data.message.isError, true, 'targeted probe tool must complete successfully');
      const turnEnds = result.events.filter(e => e.type === 'turn/end');
      assert.ok(turnEnds.length >= 1, 'task run must contain a turn/end event');

      assert.ok(result.initialMessageId !== undefined && result.initialMessageId !== null, 'runTask must expose the initial message id');
      const initialRecord = followupRecords.find(entry => entry.msg && entry.msg.id === result.initialMessageId);
      assert.ok(initialRecord, 'host initial submission must be captured as a followup with its message id');
      const pluginFollowups = followupRecords.filter(entry => entry.agentId === agentId && entry.msg && entry.msg.id !== result.initialMessageId);
      assert.equal(pluginFollowups.length, 1, 'insufficient observation must append exactly one plugin followup distinct from the initial message');
      const pluginMessage = pluginFollowups[0].msg;
      assert.ok(Array.isArray(pluginMessage.content) && typeof pluginMessage.content[0]?.text === 'string', 'plugin followup must carry text content');
      assert.ok(pluginMessage.content[0].text.includes(reasoningMarker), 'plugin followup must carry the updated reasoning state st+1');
      assert.ok(pluginMessage.content[0].text.includes(runId), 'plugin followup must carry the synthetic observation context');

      assert.ok(stateAfter, 'session state snapshot must be captured before agent release');
      assert.equal(stateAfter.sessionId, agentId, 'session state must correspond to the real agent session');
      assert.equal(stateAfter.probeCount, 1, 'probe count must accumulate after the targeted followup');
      assert.equal(stateAfter.trajactoryLength, 1, 'trajectory must accumulate the latest (s,a,o) step');
      assert.ok(stateAfter.lastDecision && stateAfter.lastDecision.action === 'probe');
    } finally {
      if (agentId) {
        try { service.resetSession(agentId); } catch (err) {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
