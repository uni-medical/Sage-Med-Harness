export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const suffix = globalThis.crypto.randomUUID();
  const toolName = 'skinmind_slow_fast_route';
  const serviceName = 'skinmindSlowFastRouteControl';
  const needKeys = ['needExternalEvidence', 'needMultimodalRetrieval', 'needMultiStepReasoning'];
  const signal = new AbortController().signal;

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(definitions.some((definition) => definition && definition.name === toolName),
    'SkinMind route tool must be registered');

  const baseArgs = (changes = {}) => ({
    query: 'synthetic orchestration query ' + suffix,
    needExternalEvidence: false,
    needMultimodalRetrieval: false,
    needMultiStepReasoning: false,
    ...changes
  });

  const errorText = (item) => {
    const error = item.error;
    if (error && typeof error.message === 'string') return error.message;
    if (typeof error === 'string') return error;
    return JSON.stringify(error ?? item.value ?? '');
  };

  const callRoute = async (args, options = {}) => {
    const callId = 'skinmind-route-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'route tool result missing for ' + callId);
    const result = hit.result;
    if (options.expectError) {
      assert.equal(result.isError, true, 'invalid route input must be rejected');
      return { result, errorText: errorText(result) };
    }
    assert.equal(result.isError, false, result.error?.message);
    return { result, value: result.value };
  };

  // FAST path: all three host-provided evidence-need signals are false.
  const fast = (await callRoute(baseArgs())).value;
  assert.equal(fast.active, true);
  assert.equal(fast.route, 'FAST');
  assert.equal(fast.branch, 'direct-generation');
  assert.equal(fast.action, 'direct-generate');
  assert.equal(fast.startsProbeLoop, false);

  // SLOW path: any single evidence-need signal true selects graph probing.
  for (const key of needKeys) {
    const slow = (await callRoute(baseArgs({ [key]: true }))).value;
    assert.equal(slow.active, true, key + ' must activate routing');
    assert.equal(slow.route, 'SLOW', key + ' must select SLOW');
    assert.equal(slow.branch, 'graph-probing-loop', key + ' must enter graph probing branch');
    assert.equal(slow.action, 'enter-graph-probing-loop');
    assert.equal(slow.startsProbeLoop, true, key + ' must start probe loop transition');
  }

  // An optional image reference alone does not add an evidence need.
  const withImage = (await callRoute(baseArgs({ image: 'synthetic-image-ref-' + suffix }))).value;
  assert.equal(withImage.route, 'FAST');
  assert.equal(withImage.startsProbeLoop, false);

  // Missing or mistyped inputs fail closed and name the offending field.
  for (const key of needKeys) {
    const missing = baseArgs();
    delete missing[key];
    const missingResult = await callRoute(missing, { expectError: true });
    assert.ok(missingResult.errorText.includes(key), 'missing ' + key + ' error must name field: ' + missingResult.errorText);
  }

  const mistyped = await callRoute(baseArgs({ needExternalEvidence: 'true' }), { expectError: true });
  assert.ok(mistyped.errorText.includes('needExternalEvidence'), 'mistyped signal error must name field');

  const noQuery = baseArgs();
  delete noQuery.query;
  const noQueryResult = await callRoute(noQuery, { expectError: true });
  assert.ok(noQueryResult.errorText.includes('query'), 'missing query error must name query');

  const emptyQueryResult = await callRoute(baseArgs({ query: '   ' }), { expectError: true });
  assert.ok(emptyQueryResult.errorText.includes('query'), 'empty query error must name query');

  const badImage = await callRoute(baseArgs({ image: 42 }), { expectError: true });
  assert.ok(badImage.errorText.includes('image'), 'invalid image error must name image');

  // Orchestration service is the second public route entry and must apply the same rules.
  const control = ctx.reflect.get(serviceName);
  assert.ok(control, serviceName + ' service must be provided');
  assert.equal(typeof control.route, 'function');
  assert.equal(typeof control.enabled, 'function');
  assert.equal(control.enabled(), true);

  for (const key of needKeys) {
    const serviceSlow = control.route({ ...baseArgs(), [key]: true });
    assert.equal(serviceSlow.active, true);
    assert.equal(serviceSlow.route, 'SLOW', 'service ' + key + ' must select SLOW');
    assert.equal(serviceSlow.branch, 'graph-probing-loop');
    assert.equal(serviceSlow.action, 'enter-graph-probing-loop');
    assert.equal(serviceSlow.startsProbeLoop, true);
  }

  const serviceFast = control.route({ ...baseArgs(), image: null });
  assert.equal(serviceFast.route, 'FAST');
  assert.equal(serviceFast.branch, 'direct-generation');
  assert.equal(serviceFast.startsProbeLoop, false);

  let serviceError = null;
  try {
    control.route({
      query: 'synthetic service query ' + suffix,
      needExternalEvidence: false,
      needMultimodalRetrieval: false
    });
  } catch (error) {
    serviceError = error;
  }
  assert.ok(serviceError instanceof Error, 'service route must reject missing signals');
  assert.ok(serviceError.message.includes('needMultiStepReasoning'), 'service error must name missing signal');
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  assert.equal(typeof runTask, 'function', 'runTask helper must be provided');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask helper must be provided');

  const toolName = 'skinmind_slow_fast_route';
  const needKeys = ['needExternalEvidence', 'needMultimodalRetrieval', 'needMultiStepReasoning'];
  const suffix = globalThis.crypto.randomUUID();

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

  const slowState = {
    query: 'synthetic external-evidence query ' + suffix,
    needExternalEvidence: true,
    needMultimodalRetrieval: false,
    needMultiStepReasoning: false
  };

  const fastState = {
    query: 'synthetic internal-knowledge query ' + suffix,
    needExternalEvidence: false,
    needMultimodalRetrieval: false,
    needMultiStepReasoning: false
  };

  const promptFor = (label, state) =>
    'Route this synthetic query event and report the selected branch (' + label + ' ' + suffix + '): ' + JSON.stringify(state);

  const slowPrompt = promptFor('slow', slowState);
  const fastPrompt = promptFor('fast', fastState);

  const runEnabledRoute = async (prompt, state, label) => {
    const result = await runTask({
      prompt,
      responses: [
        { tool: toolName, arguments: state },
        'route task completed for ' + label + ' ' + suffix
      ]
    });
    assert.ok(result.requests.length >= 2, label + ': expected a route call turn and a completion turn');

    const routeCalls = result.events.filter((event) =>
      event.type === 'tool/call' && event.data?.name === toolName);
    assert.equal(routeCalls.length, 1, label + ': each synthetic event must produce exactly one route decision');

    const call = routeCalls[0];
    assert.ok(call?.data?.callId, label + ': route callId is missing');

    const decodedArgs = JSON.parse(call.data.arguments);
    assert.equal(decodedArgs.query, state.query, label + ': routed query must match the synthetic event');
    for (const key of needKeys) {
      assert.equal(decodedArgs[key], state[key], label + ': routed signal must match ' + key);
    }

    const message = result.events.find((event) =>
      event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, label + ': route tool result is missing');
    assert.notEqual(message.isError, true, label + ': route tool must succeed');

    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', label + ': route payload must be an object');
    const nextRequestText = JSON.stringify(result.requests[result.requests.length - 1]);
    return { result, payload, call, message, nextRequestText };
  };

  const slow = await runEnabledRoute(slowPrompt, slowState, 'slow');
  assert.equal(slow.payload.active, true);
  assert.equal(slow.payload.route, 'SLOW');
  assert.equal(slow.payload.branch, 'graph-probing-loop');
  assert.equal(slow.payload.action, 'enter-graph-probing-loop');
  assert.equal(slow.payload.startsProbeLoop, true);
  assert.ok(slow.nextRequestText.includes('graph-probing-loop'),
    'SLOW branch transition must be visible to the next model step');

  const fast = await runEnabledRoute(fastPrompt, fastState, 'fast');
  assert.equal(fast.payload.active, true);
  assert.equal(fast.payload.route, 'FAST');
  assert.equal(fast.payload.branch, 'direct-generation');
  assert.equal(fast.payload.action, 'direct-generate');
  assert.equal(fast.payload.startsProbeLoop, false);
  assert.ok(fast.nextRequestText.includes('direct-generation'),
    'FAST branch transition must be visible to the next model step');
  const fastToolCalls = fast.result.events.filter((event) => event.type === 'tool/call');
  assert.equal(fastToolCalls.length, 1, 'FAST path must not start graph-probing tool calls');

  assert.notEqual(slow.payload.route, fast.payload.route, 'enabled routing must distinguish evidence need');

  // Invalid route input through a real turn must be rejected without producing a branch transition.
  const invalidState = {
    query: 'synthetic missing-signal query ' + suffix,
    needExternalEvidence: false,
    needMultimodalRetrieval: false
  };
  const invalidPrompt = promptFor('invalid', invalidState);
  const invalidResult = await runTask({
    prompt: invalidPrompt,
    responses: [
      { tool: toolName, arguments: invalidState },
      'invalid route handling completed ' + suffix
    ]
  });
  assert.ok(invalidResult.requests.length >= 2, 'invalid route task must complete');
  const invalidCalls = invalidResult.events.filter((event) =>
    event.type === 'tool/call' && event.data?.name === toolName);
  assert.equal(invalidCalls.length, 1, 'invalid event must still produce one route call attempt');
  const invalidCall = invalidCalls[0];
  assert.ok(invalidCall?.data?.callId);
  const invalidMessage = invalidResult.events.find((event) =>
    event.type === 'tool/result' && event.data?.message?.toolCallId === invalidCall.data.callId)?.data?.message;
  assert.ok(invalidMessage);
  assert.equal(invalidMessage.isError, true, 'missing route signal must be rejected');
  assert.ok(JSON.stringify(invalidMessage.content).includes('needMultiStepReasoning'),
    'invalid route error must name needMultiStepReasoning');

  // Negative control: with the route plugin absent, the same synthetic query states
  // both go straight to generation with no routing call, so FAST/SLOW routing disappears.
  const baselineSlow = await runBaselineTask({
    prompt: slowPrompt,
    responses: ['baseline direct generation for slow state ' + suffix]
  });
  assert.equal(baselineSlow.requests.length, 1,
    'without the route plugin the slow-state query must go straight to generation');
  assert.equal(baselineSlow.events.some((event) => event.type === 'tool/call'), false,
    'baseline slow task must not record a routing tool call');

  const baselineFast = await runBaselineTask({
    prompt: fastPrompt,
    responses: ['baseline direct generation for fast state ' + suffix]
  });
  assert.equal(baselineFast.requests.length, 1,
    'without the route plugin the fast-state query must go straight to generation');
  assert.equal(baselineFast.events.some((event) => event.type === 'tool/call'), false,
    'baseline fast task must not record a routing tool call');

  assert.equal(baselineSlow.requests.length, baselineFast.requests.length,
    'disabled routing must remove the request-count difference between slow and fast states');
  assert.equal(
    baselineSlow.events.some((event) => event.type === 'tool/call'),
    baselineFast.events.some((event) => event.type === 'tool/call'),
    'disabled routing must remove the tool-call branch difference between slow and fast states'
  );
}
