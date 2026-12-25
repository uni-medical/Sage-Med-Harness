export async function runtimeCheck(ctx, assert, { role }) {
  const toolName = 'med_orchestration_step';
  const serviceName = 'medOrchestration';
  const service = ctx.reflect.get(serviceName);
  assert.ok(service, 'medOrchestration service must be provided by plugin');
  assert.equal(typeof service.registerPlan, 'function');
  assert.equal(typeof service.getState, 'function');
  assert.equal(typeof service.processStep, 'function');
  assert.equal(typeof service.submitStep, 'function');
  assert.equal(typeof service.triggerNext, 'function');
  assert.equal(typeof service.clear, 'function');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const hasTool = definitions.some((entry) => entry && (entry.name === toolName || entry.toolName === toolName || (entry.tool && entry.tool.name === toolName) || (entry.function && entry.function.name === toolName)));
  assert.ok(hasTool, 'med_orchestration_step must be registered in tool definitions');

  const suffix = globalThis.crypto.randomUUID();
  const scopePos = 'checks-runtime-pos-' + suffix;
  const scopeNeg = 'checks-runtime-neg-' + suffix;
  const scopeBad = 'checks-runtime-bad-' + suffix;
  const scopePause = 'checks-runtime-pause-' + suffix;

  try {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify({
          scopeId: scopePos,
          executeNext: false,
          plan: [
            { stepId: 'r1', tool: 'checks-collect-tool', args: { fixed: 'keep' } },
            { stepId: 'r2', tool: 'checks-followup-tool', args: { base: 1 } }
          ],
          toolResult: {
            kind: 'tool-result',
            stepId: 'r1',
            output: 'first-mid-output',
            parameterName: 'priorOutput',
            additionalSteps: [{ stepId: 'r3', tool: 'checks-extra-tool', args: {} }]
          }
        })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit && hit.result, 'positive tool call must return a result entry');
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'positive step tool must succeed');
    const value = item.value;
    assert.equal(value.status, 'running');
    // initial [r1, r2]; completed r1 leaves [r2]; appended r3 yields [r2, r3]
    assert.equal(value.completed.length, 1);
    assert.equal(value.completed[0], 'r1');
    assert.equal(value.plan.length, 2);
    assert.equal(value.plan[0].stepId, 'r2');
    assert.equal(value.plan[1].stepId, 'r3');
    assert.ok(value.nextCall, 'positive path must produce a next call');
    assert.equal(value.nextCall.tool, 'checks-followup-tool');
    assert.equal(value.nextCall.arguments.base, 1);
    assert.equal(value.nextCall.arguments.priorOutput, 'first-mid-output');
    assert.equal(value.pendingOutput, null);
    assert.equal(value.userRequest, null);
    assert.equal(value.trigger, null);
  } finally {
    if (service && typeof service.clear === 'function') service.clear(scopePos);
  }

  try {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify({
          scopeId: scopeNeg,
          executeNext: false,
          plan: [
            { stepId: 'n1', tool: 'checks-collect-tool', args: { keep: 1 } },
            { stepId: 'n2', tool: 'checks-followup-tool', args: { base: 2 } }
          ],
          toolResult: {
            kind: 'tool-result',
            stepId: 'n1',
            output: 'unbound-output'
          }
        })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit && hit.result, 'unbound-parameter call must return a result entry');
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'unbound-parameter step tool must succeed');
    const value = item.value;
    assert.equal(value.status, 'running');
    assert.equal(value.completed.length, 1);
    assert.equal(value.completed[0], 'n1');
    assert.equal(value.plan.length, 1);
    assert.equal(value.plan[0].stepId, 'n2');
    assert.ok(value.nextCall, 'unbound-parameter path must produce a next call');
    assert.equal(value.nextCall.tool, 'checks-followup-tool');
    assert.equal(value.nextCall.arguments.base, 2);
    assert.equal(value.nextCall.arguments.priorOutput, undefined);
    assert.ok(value.pendingOutput, 'unbound output should be retained as pendingOutput');
    assert.equal(value.pendingOutput.value, 'unbound-output');
    assert.equal(value.pendingOutput.parameterName, null);
  } finally {
    if (service && typeof service.clear === 'function') service.clear(scopeNeg);
  }

  try {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify({
          scopeId: scopeBad,
          executeNext: false,
          plan: '{not-valid-json'
        })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit && hit.result, 'invalid-plan call must return a result entry');
    assert.equal(hit.result.isError, true, 'invalid plan JSON must be rejected by the tool');
    assert.ok(hit.result.error, 'invalid plan JSON must include an error');
  } finally {
    if (service && typeof service.clear === 'function') service.clear(scopeBad);
  }

  try {
    service.registerPlan(scopePause, [
      { stepId: 'p1', tool: 'checks-collect-tool', args: {} },
      { stepId: 'p2', tool: 'checks-followup-tool', args: {} }
    ]);
    const paused = service.processStep(scopePause, {
      kind: 'tool-result',
      stepId: 'p1',
      output: 'partial-output',
      parameterName: 'priorOutput'
    }, {
      needUserInfo: true,
      question: '请补充后续工具所需的信息'
    });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.nextCall, null);
    assert.ok(paused.userRequest, 'pause must carry a user request');
    assert.equal(paused.userRequest.type, 'user-info-request');
    assert.equal(paused.userRequest.question, '请补充后续工具所需的信息');
    // p1 completed and removed, leaving planned p2 while execution is paused
    assert.equal(paused.completed.length, 1);
    assert.equal(paused.completed[0], 'p1');
    assert.equal(paused.plan.length, 1);
    assert.equal(paused.plan[0].stepId, 'p2');

    const stillPaused = service.processStep(scopePause, {
      kind: 'tool-result',
      stepId: 'p2',
      output: 'later-output',
      parameterName: 'laterParam'
    }, {});
    assert.equal(stillPaused.status, 'paused');
    assert.equal(stillPaused.nextCall, null);
    assert.ok(stillPaused.userRequest, 'paused state must retain user request');
    assert.equal(stillPaused.userRequest.question, '请补充后续工具所需的信息');
    assert.equal(stillPaused.plan.length, 1);
  } finally {
    if (service && typeof service.clear === 'function') service.clear(scopePause);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  const unwrapContent = (raw) => {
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
    if (raw && typeof raw.text === 'string') {
      try { return JSON.parse(raw.text); } catch (error) { return raw; }
    }
    return raw;
  };

  const toolName = 'med_orchestration_step';
  const suffix = globalThis.crypto.randomUUID();
  const scopeId = 'checks-integration-' + suffix;
  const result = await runTask({
    prompt: '执行一次步骤边界重规划，并报告更新后的计划状态。',
    responses: [
      {
        tool: toolName,
        arguments: {
          scopeId,
          executeNext: false,
          plan: [
            { stepId: 'i1', tool: 'checks-integration-first', args: { seed: 7 } },
            { stepId: 'i2', tool: 'checks-integration-second', args: { fixed: 'yes' } }
          ],
          toolResult: {
            kind: 'tool-result',
            stepId: 'i1',
            output: 'integration-mid-output',
            parameterName: 'priorOutput',
            additionalSteps: [{ stepId: 'i3', tool: 'checks-integration-extra', args: {} }]
          }
        }
      },
      '完成确认'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
  assert.ok(result.requests.length >= 2, 'agent turn must issue a tool call and a follow-up response');
  assert.ok(Array.isArray(result.events), 'runTask must return events array');

  const call = result.events.find((entry) => entry.type === 'tool/call' && entry.data && entry.data.name === toolName);
  assert.ok(call && call.data && call.data.callId, 'must find tool/call event for med_orchestration_step');
  const resultEvent = result.events.find((entry) => entry.type === 'tool/result' && entry.data && entry.data.message && entry.data.message.toolCallId === call.data.callId);
  assert.ok(resultEvent && resultEvent.data && resultEvent.data.message, 'must correlate tool/result by toolCallId');
  const message = resultEvent.data.message;
  assert.notEqual(message.isError, true, 'med_orchestration_step integration call must not error');
  const payload = unwrapContent(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool payload must be an object');
  assert.equal(payload.status, 'running');
  // initial [i1, i2]; completed i1 leaves [i2]; appended i3 yields [i2, i3]
  assert.equal(payload.completed.length, 1);
  assert.equal(payload.completed[0], 'i1');
  assert.equal(payload.plan.length, 2);
  assert.equal(payload.plan[0].stepId, 'i2');
  assert.equal(payload.plan[1].stepId, 'i3');
  assert.ok(payload.nextCall, 'integration step must produce next call');
  assert.equal(payload.nextCall.tool, 'checks-integration-second');
  assert.equal(payload.nextCall.arguments.priorOutput, 'integration-mid-output');
  assert.equal(payload.nextCall.arguments.fixed, 'yes');
  assert.equal(payload.pendingOutput, null);
  assert.equal(payload.trigger, null);
  const service = ctx.reflect.get('medOrchestration');
  if (service && typeof service.clear === 'function') service.clear(scopeId);
}
