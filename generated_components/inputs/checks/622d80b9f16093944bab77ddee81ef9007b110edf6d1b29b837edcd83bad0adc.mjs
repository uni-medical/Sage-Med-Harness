// Independent acceptance checks for the tester-failure-iteration-loop control.

function unwrap(raw) {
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

async function callHostTool(ctx, assert, toolName, args, agent) {
  const callId = globalThis.crypto.randomUUID();
  const calls = [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }];
  const request = { calls, signal: new AbortController().signal };
  if (agent) {
    request.agent = agent;
  }
  const batch = await ctx.tools.execute(request);
  assert.ok(batch && Array.isArray(batch.results), 'batch.results must be an array');
  const hit = batch.results.find((entry) => entry && entry.callId === callId);
  assert.ok(hit, 'missing tool result for ' + toolName);
  const item = hit.result;
  assert.ok(item, 'missing tool result envelope for ' + toolName);
  assert.equal(item.isError, false, item.error && typeof item.error.message === 'string' ? item.error.message : 'tool execution error');
  return item.value;
}

function recordFollowups(agent) {
  const calls = [];
  const original = agent.followup;
  agent.followup = function(payload) {
    const first = payload && Array.isArray(payload.content) ? payload.content[0] : null;
    calls.push({ id: payload && payload.id, role: payload && payload.role, text: first && typeof first.text === 'string' ? first.text : '' });
    return typeof original === 'function' ? original.call(this, payload) : undefined;
  };
  return calls;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration', 'unexpected role: ' + role);
  const suffix = globalThis.crypto.randomUUID();
  const pmSessionId = 'tfi-pm-' + suffix;
  const workerSessionId = 'tfi-worker-' + suffix;
  const ghostSessionId = 'tfi-ghost-' + suffix;
  const testerSessionId = 'tfi-tester-' + suffix;
  let pmCreated = null;
  let workerCreated = null;

  try {
    pmCreated = await ctx.agents.create({ sessionId: pmSessionId });
    assert.ok(pmCreated && pmCreated.agent, 'ctx.agents.create must return an object with agent');
    const pmAgent = pmCreated.agent;
    const pmFollowupCalls = recordFollowups(pmAgent);

    const defs = await ctx.tools.definitions(pmAgent);
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions(agent) must return an array');
    const names = defs.map((def) => typeof def === 'string' ? def : def?.name);
    assert.ok(names.includes('testerFailureIterationReport'), 'testerFailureIterationReport must be registered');
    assert.ok(names.includes('testerFailureIterationReassign'), 'testerFailureIterationReassign must be registered');

    const failureReport = 'synthetic non-sensitive validation failure: constraint c1 is violated';
    const agentOutputs = { candidate: 'synthetic-output-v1' };

    // Positive: failure while iteration count 0 < user-selected T=2 and iterate=true.
    const loopOn = 'tfi-on-' + suffix;
    const onValue = await callHostTool(ctx, assert, 'testerFailureIterationReport', {
      loopId: loopOn,
      valid: false,
      failureReport,
      agentOutputs,
      config: {
        maxIterations: 2,
        iterate: true,
        projectManagerSessionId: pmSessionId,
        testerSessionId,
        workerSessionIds: [pmSessionId]
      }
    }, pmAgent);
    assert.equal(onValue.action, 'iterate');
    assert.equal(onValue.iteration, 1); // 0 < T=2 => increment to 1
    assert.equal(onValue.maxIterations, 2);
    assert.equal(onValue.iterate, true);
    assert.equal(onValue.followups.length, 1);
    assert.equal(onValue.followups[0].kind, 'project-manager');
    assert.equal(onValue.followups[0].sessionId, pmSessionId);
    assert.ok(typeof onValue.followups[0].id === 'string' && onValue.followups[0].id.trim().length > 0, 'PM followup must carry an id');
    assert.equal(pmFollowupCalls.length, 1, 'PM must receive one followup');
    assert.equal(pmFollowupCalls[0].id, onValue.followups[0].id);
    assert.ok(pmFollowupCalls[0].text.includes(failureReport), 'PM followup must carry report');

    // Negative control: identical failure input but iterate=false keeps the failure, no increment, no followup.
    const loopOff = 'tfi-off-' + suffix;
    const offValue = await callHostTool(ctx, assert, 'testerFailureIterationReport', {
      loopId: loopOff,
      valid: false,
      failureReport,
      agentOutputs,
      config: {
        maxIterations: 2,
        iterate: false,
        projectManagerSessionId: pmSessionId,
        testerSessionId
      }
    }, pmAgent);
    assert.equal(offValue.action, 'disabled');
    assert.equal(offValue.iteration, 0);
    assert.equal(offValue.iterate, false);
    assert.equal(offValue.followups.length, 0);

    // Failure without any error report/problem cannot start an iteration.
    const loopNoReport = 'tfi-noreport-' + suffix;
    const noReportValue = await callHostTool(ctx, assert, 'testerFailureIterationReport', {
      loopId: loopNoReport,
      valid: false,
      failureReport: '   ',
      config: {
        maxIterations: 2,
        iterate: true,
        projectManagerSessionId: pmSessionId,
        testerSessionId
      }
    }, pmAgent);
    assert.equal(noReportValue.action, 'invalid-input');
    assert.equal(noReportValue.iteration, 0);
    assert.equal(noReportValue.followups.length, 0);

    // Missing maxIterations on a fresh loop must not fall back to an invented default T.
    const loopMissConfig = 'tfi-missconfig-' + suffix;
    const missConfigValue = await callHostTool(ctx, assert, 'testerFailureIterationReport', {
      loopId: loopMissConfig,
      valid: false,
      failureReport,
      config: {
        iterate: true,
        projectManagerSessionId: pmSessionId,
        testerSessionId
      }
    }, pmAgent);
    assert.equal(missConfigValue.action, 'missing-config');
    assert.ok(Array.isArray(missConfigValue.missing) && missConfigValue.missing.includes('config.maxIterations'), 'missing config.maxIterations must be reported');
    assert.equal(missConfigValue.followups.length, 0);

    // Non-positive T is rejected as invalid config.
    const loopInvalidConfig = 'tfi-invalidcfg-' + suffix;
    const invalidConfigValue = await callHostTool(ctx, assert, 'testerFailureIterationReport', {
      loopId: loopInvalidConfig,
      valid: false,
      failureReport,
      config: {
        maxIterations: 0,
        iterate: true,
        projectManagerSessionId: pmSessionId,
        testerSessionId
      }
    }, pmAgent);
    assert.equal(invalidConfigValue.action, 'invalid-config');
    assert.equal(invalidConfigValue.iteration, 0);
    assert.equal(invalidConfigValue.followups.length, 0);

    // Missing Project Manager session id must stop before incrementing the count.
    const loopNoPm = 'tfi-nopm-' + suffix;
    const noPmValue = await callHostTool(ctx, assert, 'testerFailureIterationReport', {
      loopId: loopNoPm,
      valid: false,
      failureReport,
      config: {
        maxIterations: 2,
        iterate: true,
        testerSessionId
      }
    }, pmAgent);
    assert.equal(noPmValue.action, 'missing-config');
    assert.ok(Array.isArray(noPmValue.missing) && noPmValue.missing.includes('config.projectManagerSessionId'), 'missing config.projectManagerSessionId must be reported');
    assert.equal(noPmValue.iteration, 0);
    assert.equal(noPmValue.followups.length, 0);

    // Configured Project Manager must exist as a real agent; unresolved id yields no dispatch or increment.
    const loopMissingAgent = 'tfi-missingagent-' + suffix;
    const missingAgentValue = await callHostTool(ctx, assert, 'testerFailureIterationReport', {
      loopId: loopMissingAgent,
      valid: false,
      failureReport,
      config: {
        maxIterations: 2,
        iterate: true,
        projectManagerSessionId: ghostSessionId,
        testerSessionId
      }
    }, pmAgent);
    assert.equal(missingAgentValue.action, 'missing-agent');
    assert.equal(missingAgentValue.missingSessionId, ghostSessionId);
    assert.equal(missingAgentValue.iteration, 0);
    assert.equal(missingAgentValue.followups.length, 0);

    // Feasible solution terminates the loop without any followup.
    const loopValid = 'tfi-valid-' + suffix;
    const validValue = await callHostTool(ctx, assert, 'testerFailureIterationReport', {
      loopId: loopValid,
      valid: true,
      config: {
        maxIterations: 2,
        iterate: true,
        projectManagerSessionId: pmSessionId,
        testerSessionId
      }
    }, pmAgent);
    assert.equal(validValue.action, 'stop-valid');
    assert.equal(validValue.iteration, 0);
    assert.equal(validValue.followups.length, 0);

    // Once stopped, a further failure report must not restart or increment this loop.
    const afterStop = await callHostTool(ctx, assert, 'testerFailureIterationReport', {
      loopId: loopValid,
      valid: false,
      failureReport,
      agentOutputs
    }, pmAgent);
    assert.equal(afterStop.action, 'stopped');
    assert.equal(afterStop.iteration, 0);
    assert.equal(afterStop.followups.length, 0);

    // User-selected T=1: the one permitted iteration is counted and the result does not exceed T.
    const loopT1 = 'tfi-t1-' + suffix;
    const t1Value = await callHostTool(ctx, assert, 'testerFailureIterationReport', {
      loopId: loopT1,
      valid: false,
      failureReport,
      agentOutputs,
      config: {
        maxIterations: 1,
        iterate: true,
        projectManagerSessionId: pmSessionId,
        testerSessionId
      }
    }, pmAgent);
    assert.equal(t1Value.action, 'iterate');
    assert.equal(t1Value.iteration, 1);
    assert.equal(t1Value.maxIterations, 1);
    assert.ok(t1Value.iteration <= t1Value.maxIterations, 'iteration count must not exceed T');
    assert.equal(t1Value.followups.length, 1);
    assert.equal(t1Value.followups[0].kind, 'project-manager');
    assert.equal(pmFollowupCalls.length, 2, 'T=1 iteration must reach PM');
    assert.equal(pmFollowupCalls[1].id, t1Value.followups[0].id);
    assert.ok(pmFollowupCalls[1].text.includes(failureReport));
    const t1Beyond = await callHostTool(ctx, assert, 'testerFailureIterationReport', { loopId: loopT1, valid: false, failureReport: 'constraint c2 violated after T', agentOutputs }, pmAgent);
    assert.notEqual(t1Beyond.action, 'iterate');
    assert.equal(t1Beyond.iteration, 1);
    assert.equal(pmFollowupCalls.length, 2, 'no PM followup after T');

    // Project Manager reassigns the awaiting loop to a registered target; this dispatches revision followup.
    const reassignValue = await callHostTool(ctx, assert, 'testerFailureIterationReassign', {
      loopId: loopOn,
      targetSessionIds: [pmSessionId],
      task: 'Revise the formulation to satisfy constraint c1.'
    }, pmAgent);
    assert.equal(reassignValue.action, 'revise-dispatched');
    assert.equal(reassignValue.iteration, 1);
    assert.equal(reassignValue.followups.length, 1);
    assert.equal(reassignValue.followups[0].kind, 'revision');
    assert.equal(reassignValue.followups[0].sessionId, pmSessionId);
    assert.equal(pmFollowupCalls.length, 3, 'revision must reach the target');
    assert.equal(pmFollowupCalls[2].id, reassignValue.followups[0].id);
    assert.equal(pmFollowupCalls[2].role, 'user');
    assert.ok(pmFollowupCalls[2].text.includes('Revise the formulation to satisfy constraint c1.'));
    assert.ok(pmFollowupCalls[2].text.includes(failureReport));

    // Reassignment from a non-Project-Manager session is rejected without dispatching.
    workerCreated = await ctx.agents.create({ sessionId: workerSessionId });
    assert.ok(workerCreated && workerCreated.agent, 'ctx.agents.create must return an object with agent');
    const workerFollowupCalls = recordFollowups(workerCreated.agent);
    const ignoredReassign = await callHostTool(ctx, assert, 'testerFailureIterationReassign', {
      loopId: loopOn,
      targetSessionIds: [pmSessionId],
      task: 'Revise the formulation to satisfy constraint c1.'
    }, workerCreated.agent);
    assert.equal(ignoredReassign.action, 'ignored');
    assert.equal(ignoredReassign.iteration, 1);
    assert.equal(ignoredReassign.followups.length, 0);

    // Separate loop: PM reassign with empty task is rejected, then a valid task dispatches to worker.
    const loopReassign = 'tfi-reassign-' + suffix;
    const reStart = await callHostTool(ctx, assert, 'testerFailureIterationReport', {
      loopId: loopReassign,
      valid: false,
      failureReport,
      agentOutputs,
      config: {
        maxIterations: 2,
        iterate: true,
        projectManagerSessionId: pmSessionId,
        testerSessionId,
        workerSessionIds: [workerSessionId]
      }
    }, pmAgent);
    assert.equal(reStart.action, 'iterate');
    assert.equal(reStart.iteration, 1);

    const emptyTaskValue = await callHostTool(ctx, assert, 'testerFailureIterationReassign', {
      loopId: loopReassign,
      targetSessionIds: [workerSessionId],
      task: '   '
    }, pmAgent);
    assert.equal(emptyTaskValue.action, 'invalid-input');
    assert.equal(emptyTaskValue.followups.length, 0);

    const properReassign = await callHostTool(ctx, assert, 'testerFailureIterationReassign', {
      loopId: loopReassign,
      targetSessionIds: [workerSessionId],
      task: 'Revise the model constraints.'
    }, pmAgent);
    assert.equal(properReassign.action, 'revise-dispatched');
    assert.equal(properReassign.iteration, 1);
    assert.equal(properReassign.followups.length, 1);
    assert.equal(properReassign.followups[0].kind, 'revision');
    assert.equal(properReassign.followups[0].sessionId, workerSessionId);
    assert.equal(workerFollowupCalls.length, 1, 'worker must receive revision');
    assert.equal(workerFollowupCalls[0].id, properReassign.followups[0].id);
    assert.equal(workerFollowupCalls[0].role, 'user');
    assert.ok(workerFollowupCalls[0].text.includes('Revise the model constraints.'));
    assert.ok(workerFollowupCalls[0].text.includes(failureReport));
  } finally {
    if (workerCreated && typeof workerCreated.dispose === 'function') {
      try { await workerCreated.dispose(); } catch (error) { void error; }
    }
    if (pmCreated && typeof pmCreated.dispose === 'function') {
      try { await pmCreated.dispose(); } catch (error) { void error; }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration', 'unexpected role: ' + role);
  assert.ok(typeof runTask === 'function', 'runTask must be provided');
  const suffix = globalThis.crypto.randomUUID();
  const pmSessionId = 'tfi-int-pm-' + suffix;
  let pmCreated = null;

  try {
    pmCreated = await ctx.agents.create({ sessionId: pmSessionId });
    assert.ok(pmCreated && pmCreated.agent, 'ctx.agents.create must return an object with agent');
    // Ensure the Project Manager agent is known to the plugin through its public tool entry.
    const warmValue = await callHostTool(ctx, assert, 'testerFailureIterationReport', { valid: true }, pmCreated.agent);
    assert.equal(warmValue.action, 'missing-config');

    const failureReport = 'synthetic non-sensitive validation failure: constraint c1 is violated';

    // Enabled control in a real agent turn: failed validation below T increments and schedules PM.
    const loopOn = 'tfi-int-on-' + suffix;
    const onResult = await runTask({
      prompt: 'Execute the Tester validation failure scenario with iteration correction enabled.',
      responses: [
        {
          tool: 'testerFailureIterationReport',
          arguments: {
            loopId: loopOn,
            valid: false,
            failureReport,
            agentOutputs: { candidate: 'synthetic-output-v1' },
            config: {
              maxIterations: 2,
              iterate: true,
              projectManagerSessionId: pmSessionId
            }
          }
        },
        'Validation failure reported and iteration path completed.'
      ]
    });
    assert.ok(onResult && Array.isArray(onResult.requests) && onResult.requests.length >= 2, 'expected tool-call request followed by completion request');
    assert.ok(Array.isArray(onResult.events), 'runTask must return events');
    const onCall = onResult.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === 'testerFailureIterationReport');
    assert.ok(onCall && onCall.data && onCall.data.callId, 'tool/call event for testerFailureIterationReport is missing');
    const onResultEvent = onResult.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === onCall.data.callId);
    assert.ok(onResultEvent, 'tool/result event for testerFailureIterationReport is missing');
    const onMessage = onResultEvent.data.message;
    assert.notEqual(onMessage.isError, true);
    const onPayload = unwrap(onMessage.content);
    assert.ok(onPayload && typeof onPayload === 'object', 'report result payload must decode to an object');
    assert.equal(onPayload.action, 'iterate');
    assert.equal(onPayload.iteration, 1); // 0 < T=2
    assert.equal(onPayload.maxIterations, 2);
    assert.equal(onPayload.followups.length, 1);
    assert.equal(onPayload.followups[0].kind, 'project-manager');
    assert.equal(onPayload.followups[0].sessionId, pmSessionId);

    // Disabled control in a real agent turn: same failure retained, no increment, no followup.
    const loopOff = 'tfi-int-off-' + suffix;
    const offResult = await runTask({
      prompt: 'Execute the Tester validation failure scenario with iteration correction disabled.',
      responses: [
        {
          tool: 'testerFailureIterationReport',
          arguments: {
            loopId: loopOff,
            valid: false,
            failureReport,
            agentOutputs: { candidate: 'synthetic-output-v1' },
            config: {
              maxIterations: 2,
              iterate: false,
              projectManagerSessionId: pmSessionId
            }
          }
        },
        'Disabled path retained the validation failure without reassignment.'
      ]
    });
    assert.ok(offResult && Array.isArray(offResult.requests) && offResult.requests.length >= 2, 'expected tool-call request followed by completion request');
    assert.ok(Array.isArray(offResult.events), 'runTask must return events');
    const offCall = offResult.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === 'testerFailureIterationReport');
    assert.ok(offCall && offCall.data && offCall.data.callId, 'tool/call event for testerFailureIterationReport is missing');
    const offResultEvent = offResult.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === offCall.data.callId);
    assert.ok(offResultEvent, 'tool/result event for testerFailureIterationReport is missing');
    const offMessage = offResultEvent.data.message;
    assert.notEqual(offMessage.isError, true);
    const offPayload = unwrap(offMessage.content);
    assert.ok(offPayload && typeof offPayload === 'object', 'report result payload must decode to an object');
    assert.equal(offPayload.action, 'disabled');
    assert.equal(offPayload.iteration, 0);
    assert.equal(offPayload.followups.length, 0);

    // Valid solution in a real agent turn stops without any reassignment dispatch.
    const loopValid = 'tfi-int-valid-' + suffix;
    const validResult = await runTask({
      prompt: 'Execute the Tester validation success path.',
      responses: [
        {
          tool: 'testerFailureIterationReport',
          arguments: {
            loopId: loopValid,
            valid: true,
            config: {
              maxIterations: 2,
              iterate: true,
              projectManagerSessionId: pmSessionId
            }
          }
        },
        'Valid solution accepted and loop stopped.'
      ]
    });
    assert.ok(validResult && Array.isArray(validResult.requests) && validResult.requests.length >= 2, 'expected tool-call request followed by completion request');
    assert.ok(Array.isArray(validResult.events), 'runTask must return events');
    const validCall = validResult.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === 'testerFailureIterationReport');
    assert.ok(validCall && validCall.data && validCall.data.callId, 'tool/call event for testerFailureIterationReport is missing');
    const validResultEvent = validResult.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === validCall.data.callId);
    assert.ok(validResultEvent, 'tool/result event for testerFailureIterationReport is missing');
    const validMessage = validResultEvent.data.message;
    assert.notEqual(validMessage.isError, true);
    const validPayload = unwrap(validMessage.content);
    assert.ok(validPayload && typeof validPayload === 'object', 'report result payload must decode to an object');
    assert.equal(validPayload.action, 'stop-valid');
    assert.equal(validPayload.iteration, 0);
    assert.equal(validPayload.followups.length, 0);
  } finally {
    if (pmCreated && typeof pmCreated.dispose === 'function') {
      try { await pmCreated.dispose(); } catch (error) { void error; }
    }
  }
}
