export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // The plugin reads systemPrompt.context; it registers no tools and provides no services.
  // Observable contract through the real host: assembled prompt contexts.
  const before = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(before?.contexts), 'assemble must return contexts array');
  assert.ok(
    !before.contexts.some(c => c && c.name === 'med-obs-append-context' && typeof c.text === 'string' && c.text.length > 0),
    'observation append context should be empty before any tool call for a fresh session'
  );

  // Host-assisted path: no tool call events can be emitted manually here.
  // A real agent session with no tool events must still yield no appended observation text.
  const sessionId = 'obs-rt-' + globalThis.crypto.randomUUID();
  const created = await ctx.agents.create({ sessionId });
  try {
    const assembled = await ctx.systemPrompt.assemble(created.agent ? { agent: created.agent } : {});
    assert.ok(assembled && Array.isArray(assembled.contexts), 'assembled contexts missing');
    const section = assembled.contexts.find(c => c && c.name === 'med-obs-append-context');
    // Negative control: with no tool call recorded in this session, nothing is appended.
    assert.ok(
      !section || section.text === '',
      'no tool call in session must produce no observation append (H_t = H_{t-1})'
    );
    assert.ok(
      !JSON.stringify(assembled.contexts).includes('observation (ok):'),
      'no fabricated observation text without a real tool result'
    );
  } finally {
    if (created && typeof created.dispose === 'function') {
      await created.dispose();
    }
  }

  // Tool registry must be untouched: plugin registers no tools.
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  assert.ok(
    !defs.some(d => d && d.name === 'med-obs-append-context'),
    'plugin must not register a tool named after its prompt section'
  );
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // Case 1: a real tool call through the host probe; the plugin must append (u_t, o_t)
  // to the prompt context visible to the subsequent model request.
  const seenContexts = [];
  const probeValue = 'observation-value-' + globalThis.crypto.randomUUID();
  const first = await runTask({
    prompt: 'Use the probe tool once with the given value, then report the result.',
    responses: [
      { tool: '__med_probe__', arguments: { value: probeValue, fail: false } },
      'The probe observation has been received.'
    ],
    after(agent, result) {
      // Capture request contexts while the agent is still alive.
      for (const req of result?.requests || []) {
        const contexts = req?.systemPrompt?.contexts ?? req?.contexts ?? req?.prompt?.contexts;
        if (contexts) seenContexts.push(contexts);
      }
    }
  });

  assert.ok(Array.isArray(first.requests) && first.requests.length >= 2, 'expected a follow-up model request after the tool result');
  assert.ok(Array.isArray(first.events), 'events missing');

  const probeTool = first.probeTool;
  assert.ok(typeof probeTool === 'string' && probeTool.length > 0, 'probeTool missing from real run');

  const callEvent = first.events.find(e => e.type === 'tool/call' && e.data && e.data.name === probeTool);
  assert.ok(callEvent && callEvent.data.callId, 'real probe tool/call event missing');
  const callArgs = JSON.parse(callEvent.data.arguments);
  assert.equal(callArgs.value, probeValue, 'tool call arguments must match requested value');

  const resultMessage = first.events.find(
    e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === callEvent.data.callId
  )?.data?.message;
  assert.ok(resultMessage, 'tool/result for the same callId missing');
  assert.notEqual(resultMessage.isError, true, 'probe should not error in positive case');

  // Find the observation append in an actual model request that happened after the tool result.
  // The plugin delivers through systemPrompt.context, so the assembled context must be present
  // in the request following the tool result, and it must contain the paired call + observation.
  const renderedRequests = (first.requests || []).map(r => JSON.stringify(r));
  const withAppend = renderedRequests.filter(s =>
    s.includes('tool_call ' + callEvent.data.callId) &&
    s.includes('observation (ok)') &&
    s.includes(probeValue)
  );
  assert.ok(withAppend.length > 0, 'no model request contained the appended tool observation');
  const appendText = withAppend.join('\n');
  assert.ok(
    appendText.includes(callEvent.data.callId),
    'appended observation must be keyed by the real callId ' + callEvent.data.callId
  );
  assert.ok(
    appendText.includes(probeTool),
    'appended observation must record the real tool name ' + probeTool
  );
  assert.ok(
    appendText.includes(probeValue),
    'appended observation must include the model-visible value passed to the tool'
  );
  assert.ok(
    appendText.includes('observation (ok)'),
    'appended observation must mark the successful result'
  );

  // Case 1b: same reasoning step, same tool call and same initial context H_{t-1},
  // but run in a profile where the plugin is not loaded (append disabled).
  // The follow-up model request must stay H_{t-1}: no appended (u_t, o_t) text.
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask helper is required for the disabled-plugin baseline');
  const baseline = await runBaselineTask({
    prompt: 'Use the probe tool once with the given value, then report the result.',
    responses: [
      { tool: '__med_probe__', arguments: { value: probeValue, fail: false } },
      'The probe observation has been received.'
    ]
  });
  assert.ok(Array.isArray(baseline.requests) && baseline.requests.length >= 2, 'baseline: expected a follow-up model request after the tool result');
  assert.ok(Array.isArray(baseline.events), 'baseline events missing');

  const baselineCall = baseline.events.find(e => {
    if (!e || e.type !== 'tool/call' || !e.data || typeof e.data.callId !== 'string') return false;
    try { return JSON.parse(e.data.arguments).value === probeValue; } catch { return false; }
  });
  assert.ok(baselineCall && baselineCall.data.callId, 'baseline probe call missing');
  assert.ok(baselineCall.data.name, 'baseline probe tool name missing');
  const baselineMessage = baseline.events.find(
    e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === baselineCall.data.callId
  )?.data?.message;
  assert.ok(baselineMessage, 'baseline tool/result missing');
  assert.notEqual(baselineMessage.isError, true, 'baseline probe should not error');

  // Case 2: negative control — a direct final prediction without any tool call.
  // The plugin must not append anything; the follow-up context stays at H_{t-1}.
  const direct = await runTask({
    prompt: 'Answer directly without calling any tool.',
    responses: ['Direct final answer.']
  });
  assert.ok(Array.isArray(direct.events), 'direct events missing');
  const directCalls = direct.events.filter(e => e.type === 'tool/call');
  assert.equal(directCalls.length, 0, 'direct run should not have any tool call');
  const directRequests = (direct.requests || []).map(r => JSON.stringify(r));
  const directAppend = directRequests.filter(s => s.includes('tool_call ') || s.includes('observation (ok)'));
  assert.equal(
    directAppend.length,
    0,
    'no tool call -> no observation appended; context must remain H_{t-1}'
  );

  // Case 3: error observation still paired and appended with error status.
  const failValue = 'err-' + globalThis.crypto.randomUUID();
  const failed = await runTask({
    prompt: 'Use the probe tool once with fail=true, then report the error status.',
    responses: [
      { tool: '__med_probe__', arguments: { value: failValue, fail: true } },
      'The probe reported an error.'
    ],
    after(agent, result) {
      for (const req of result?.requests || []) {
        const contexts = req?.systemPrompt?.contexts ?? req?.contexts ?? req?.prompt?.contexts;
        if (contexts) seenContexts.push(contexts);
      }
    }
  });
  const failedProbeTool = failed.probeTool;
  assert.ok(typeof failedProbeTool === 'string' && failedProbeTool.length > 0, 'probeTool missing in failing case');
  const failedCall = failed.events.find(e => e.type === 'tool/call' && e.data && e.data.name === failedProbeTool);
  assert.ok(failedCall && failedCall.data.callId, 'failed probe tool/call missing');
  const failedMessage = failed.events.find(
    e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === failedCall.data.callId
  )?.data?.message;
  assert.ok(failedMessage, 'failed tool/result missing');
  assert.equal(failedMessage.isError, true, 'fail=true must surface a real error result');

  const failedRendered = (failed.requests || []).map(r => JSON.stringify(r)).join('\n');
  assert.ok(
    failedRendered.includes(failedCall.data.callId),
    'error observation must still be paired by callId'
  );
  assert.ok(
    failedRendered.includes('observation (error)'),
    'error observation must be marked as error in appended context'
  );
  assert.ok(
    failedRendered.includes(failValue),
    'error observation context must include the tool call argument value'
  );

  // Case 1c: disabled-plugin control for the same probe (u_t, o_t): none of its requests
  // may contain the appended call/observation text; the follow-up context stays H_{t-1}.
  const baselineRendered = (baseline.requests || []).map(r => JSON.stringify(r));
  const baselineAppend = baselineRendered.filter(s =>
    s.includes('med-obs-append-context') ||
    s.includes('tool_call ' + baselineCall.data.callId) ||
    s.includes('observation (ok)')
  );
  assert.equal(
    baselineAppend.length,
    0,
    'plugin disabled: no (u_t, o_t) append; follow-up context stays H_{t-1}'
  );
  void seenContexts;
}
