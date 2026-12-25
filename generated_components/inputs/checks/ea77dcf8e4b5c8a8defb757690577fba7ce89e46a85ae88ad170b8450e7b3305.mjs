const ROUTE_TOOL = 'singleModalityToolRoute';
const MRI_TOOL = 'TMRI';
const PET_TOOL = 'TPET';

function errorText(error, fallback) {
  if (error && typeof error.message === 'string' && error.message.length > 0) {
    return error.message;
  }
  if (typeof error === 'string' && error.length > 0) {
    return error;
  }
  return fallback;
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

async function executeRegisteredTool(ctx, assert, toolName, args, agent) {
  const callId = globalThis.crypto.randomUUID();
  const request = {
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  };
  if (agent) {
    request.agent = agent;
  }
  const batch = await ctx.tools.execute(request);
  assert.ok(batch && Array.isArray(batch.results), 'tools.execute must return a results array');
  const hit = batch.results.find((entry) => entry && entry.callId === callId);
  assert.ok(hit, 'tools.execute must return the result associated with the callId');
  assert.ok(hit.result, 'tools.execute must return a result envelope');
  return hit.result;
}

async function callRoute(ctx, assert, args) {
  const item = await executeRegisteredTool(ctx, assert, ROUTE_TOOL, args, null);
  assert.equal(item.isError, false, errorText(item.error, 'singleModalityToolRoute tool call failed'));
  assert.ok(item.value && typeof item.value === 'object', 'route tool must return an object value');
  return item.value;
}

function installHostProbe(ctx, toolName, argKey, bucket) {
  const definitions = ctx.tools.definitions();
  if (!Array.isArray(definitions)) {
    throw new Error('ctx.tools.definitions() must return an array');
  }
  // Register the synthetic receiver probe unconditionally so routed host calls are observed.
  ctx.tools.register({
    name: toolName,
    description: 'Synthetic host-registered single-modality tool used only to observe routed arguments; performs no clinical inference.',
    parameters: {
      type: 'object',
      properties: { [argKey]: {} },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: (args) => {
      const actual = args && typeof args === 'object' ? args : {};
      const receivedKeys = Object.keys(actual).sort();
      const received = actual[argKey];
      bucket.push({ receivedKeys, received });
      return { probe: toolName, receivedKeys, received };
    }
  });
  return true;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const definitionsBefore = ctx.tools.definitions();
  assert.ok(Array.isArray(definitionsBefore), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitionsBefore.some((entry) => entry && entry.name === ROUTE_TOOL),
    'singleModalityToolRoute must be registered by the plugin'
  );

  const hits = { TMRI: [], TPET: [] };
  const installed = {
    TMRI: installHostProbe(ctx, MRI_TOOL, 'X_MRI', hits.TMRI),
    TPET: installHostProbe(ctx, PET_TOOL, 'X_PET', hits.TPET)
  };

  const unique = globalThis.crypto.randomUUID();
  const mriPayload = 'synthetic-mri-' + unique;
  const petPayload = 'synthetic-pet-' + unique;

  try {
    await callRoute(ctx, assert, { action: 'clear' });

    const invalidMissing = await callRoute(ctx, assert, {
      action: 'set-availability',
      mriAvailable: true,
      petAvailable: false
    });
    assert.equal(invalidMissing.action, 'set-availability');
    assert.equal(invalidMissing.set, false);
    assert.ok(
      typeof invalidMissing.reason === 'string' && invalidMissing.reason.length > 0,
      'missing available modality input must be rejected with a reason'
    );

    const afterInvalid = await callRoute(ctx, assert, { action: 'route' });
    assert.equal(afterInvalid.routed, false);
    assert.equal(afterInvalid.reason, 'invalid-state');
    assert.equal(afterInvalid.attempted, false);

    const invalidType = await callRoute(ctx, assert, {
      action: 'set-availability',
      mriAvailable: 'true',
      petAvailable: false,
      mriInput: mriPayload
    });
    assert.equal(invalidType.set, false);
    assert.ok(
      typeof invalidType.reason === 'string' && invalidType.reason.length > 0,
      'non-boolean availability flags must be rejected with a reason'
    );

    const setMri = await callRoute(ctx, assert, {
      action: 'set-availability',
      mriAvailable: true,
      petAvailable: false,
      mriInput: mriPayload,
      petInput: petPayload
    });
    assert.equal(setMri.set, true);
    assert.equal(setMri.mriAvailable, true);
    assert.equal(setMri.petAvailable, false);

    const beforeMriT = hits.TMRI.length;
    const beforeMriP = hits.TPET.length;
    const positiveMri = await callRoute(ctx, assert, { action: 'route' });
    assert.equal(positiveMri.action, 'route');
    assert.equal(positiveMri.routed, true);
    assert.equal(positiveMri.reason, 'single-modality-available');
    assert.equal(positiveMri.targetTool, MRI_TOOL);
    assert.equal(positiveMri.attempted, true);
    assert.ok(
      positiveMri.targetArguments && typeof positiveMri.targetArguments === 'object',
      'MRI-only route must supply targetArguments'
    );
    const mriKeys = Object.keys(positiveMri.targetArguments).sort();
    assert.equal(mriKeys.length, 1);
    assert.equal(mriKeys[0], 'X_MRI');
    assert.equal(positiveMri.targetArguments.X_MRI, mriPayload);
    assert.equal('X_PET' in positiveMri.targetArguments, false);
    if (installed.TMRI) {
      assert.equal(positiveMri.executed, true, errorText(positiveMri.error, 'TMRI host tool must execute'));
      assert.equal(hits.TMRI.length, beforeMriT + 1, 'TMRI must be invoked exactly once for MRI-only route');
      const received = hits.TMRI[hits.TMRI.length - 1];
      assert.equal(received.received, mriPayload);
      assert.equal(received.receivedKeys.length, 1);
      assert.equal(received.receivedKeys[0], 'X_MRI');
      assert.equal(positiveMri.toolResult.received, mriPayload);
      assert.equal(positiveMri.toolResult.receivedKeys.length, 1);
      assert.equal(positiveMri.toolResult.receivedKeys[0], 'X_MRI');
    } else {
      assert.fail('TMRI probe must be installed to observe the routed host call');
    }
    assert.equal(hits.TPET.length, beforeMriP, 'MRI-only route must not invoke TPET');

    const setBoth = await callRoute(ctx, assert, {
      action: 'set-availability',
      mriAvailable: true,
      petAvailable: true,
      mriInput: mriPayload,
      petInput: petPayload
    });
    assert.equal(setBoth.set, true);

    const beforeBothT = hits.TMRI.length;
    const beforeBothP = hits.TPET.length;
    const noInterventionBoth = await callRoute(ctx, assert, { action: 'route' });
    assert.equal(noInterventionBoth.routed, false);
    assert.equal(noInterventionBoth.reason, 'both-modalities-available');
    assert.equal(noInterventionBoth.targetTool, null);
    assert.equal(noInterventionBoth.targetArguments, null);
    assert.equal(noInterventionBoth.attempted, false);
    assert.equal(hits.TMRI.length, beforeBothT, 'both available must not call TMRI');
    assert.equal(hits.TPET.length, beforeBothP, 'both available must not call TPET');

    const setPet = await callRoute(ctx, assert, {
      action: 'set-availability',
      mriAvailable: false,
      petAvailable: true,
      mriInput: mriPayload,
      petInput: petPayload
    });
    assert.equal(setPet.set, true);
    assert.equal(setPet.mriAvailable, false);
    assert.equal(setPet.petAvailable, true);

    const beforePetT = hits.TMRI.length;
    const beforePetP = hits.TPET.length;
    const positivePet = await callRoute(ctx, assert, { action: 'route' });
    assert.equal(positivePet.action, 'route');
    assert.equal(positivePet.routed, true);
    assert.equal(positivePet.reason, 'single-modality-available');
    assert.equal(positivePet.targetTool, PET_TOOL);
    assert.equal(positivePet.attempted, true);
    assert.ok(
      positivePet.targetArguments && typeof positivePet.targetArguments === 'object',
      'PET-only route must supply targetArguments'
    );
    const petKeys = Object.keys(positivePet.targetArguments).sort();
    assert.equal(petKeys.length, 1);
    assert.equal(petKeys[0], 'X_PET');
    assert.equal(positivePet.targetArguments.X_PET, petPayload);
    assert.equal('X_MRI' in positivePet.targetArguments, false);
    if (installed.TPET) {
      assert.equal(positivePet.executed, true, errorText(positivePet.error, 'TPET host tool must execute'));
      assert.equal(hits.TPET.length, beforePetP + 1, 'TPET must be invoked exactly once for PET-only route');
      const received = hits.TPET[hits.TPET.length - 1];
      assert.equal(received.received, petPayload);
      assert.equal(received.receivedKeys.length, 1);
      assert.equal(received.receivedKeys[0], 'X_PET');
      assert.equal(positivePet.toolResult.received, petPayload);
      assert.equal(positivePet.toolResult.receivedKeys.length, 1);
      assert.equal(positivePet.toolResult.receivedKeys[0], 'X_PET');
    } else {
      assert.fail('TPET probe must be installed to observe the routed host call');
    }
    assert.equal(hits.TMRI.length, beforePetT, 'PET-only route must not invoke TMRI');

    const setNone = await callRoute(ctx, assert, {
      action: 'set-availability',
      mriAvailable: false,
      petAvailable: false
    });
    assert.equal(setNone.set, true);

    const beforeNoneT = hits.TMRI.length;
    const beforeNoneP = hits.TPET.length;
    const noInterventionNone = await callRoute(ctx, assert, { action: 'route' });
    assert.equal(noInterventionNone.routed, false);
    assert.equal(noInterventionNone.reason, 'no-modality-available');
    assert.equal(noInterventionNone.targetTool, null);
    assert.equal(noInterventionNone.targetArguments, null);
    assert.equal(noInterventionNone.attempted, false);
    assert.equal(hits.TMRI.length, beforeNoneT, 'no available modality must not call TMRI');
    assert.equal(hits.TPET.length, beforeNoneP, 'no available modality must not call TPET');
  } finally {
    try {
      const callId = globalThis.crypto.randomUUID();
      await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: ROUTE_TOOL,
          arguments: JSON.stringify({ action: 'clear' })
        }],
        signal: new AbortController().signal
      });
    } catch (error) {
      return undefined;
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some((entry) => entry && entry.name === ROUTE_TOOL),
    'singleModalityToolRoute must be registered by the plugin'
  );

  const hits = { TMRI: [], TPET: [] };
  const installed = {
    TMRI: installHostProbe(ctx, MRI_TOOL, 'X_MRI', hits.TMRI),
    TPET: installHostProbe(ctx, PET_TOOL, 'X_PET', hits.TPET)
  };
  const baseTMRI = hits.TMRI.length;
  const baseTPET = hits.TPET.length;

  const unique = globalThis.crypto.randomUUID();
  const mriPayload = 'synthetic-mri-' + unique;
  const petPayload = 'synthetic-pet-' + unique;

  const result = await runTask({
    prompt: 'Use the single-modality route tool to set synthetic MRI-only, both-modalities, and PET-only availability states, route each state, and then confirm completion.',
    responses: [
      {
        tool: ROUTE_TOOL,
        arguments: {
          action: 'set-availability',
          mriAvailable: true,
          petAvailable: false,
          mriInput: mriPayload,
          petInput: petPayload
        }
      },
      { tool: ROUTE_TOOL, arguments: { action: 'route' } },
      {
        tool: ROUTE_TOOL,
        arguments: {
          action: 'set-availability',
          mriAvailable: true,
          petAvailable: true,
          mriInput: mriPayload,
          petInput: petPayload
        }
      },
      { tool: ROUTE_TOOL, arguments: { action: 'route' } },
      {
        tool: ROUTE_TOOL,
        arguments: {
          action: 'set-availability',
          mriAvailable: false,
          petAvailable: true,
          mriInput: mriPayload,
          petInput: petPayload
        }
      },
      { tool: ROUTE_TOOL, arguments: { action: 'route' } },
      'Synthetic single-modality routing acceptance complete.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
  assert.ok(
    result.requests.length >= 7,
    'expected at least seven model requests for the scripted route-tool turn'
  );
  assert.ok(Array.isArray(result.events), 'runTask must return an events array');

  const routeCalls = result.events.filter((event) => {
    return event && event.type === 'tool/call' && event.data && event.data.name === ROUTE_TOOL;
  });
  assert.ok(routeCalls.length >= 6, 'expected six singleModalityToolRoute tool calls in the turn');

  const expectedActions = [
    'set-availability',
    'route',
    'set-availability',
    'route',
    'set-availability',
    'route'
  ];
  const payloads = [];

  for (let index = 0; index < 6; index += 1) {
    const call = routeCalls[index];
    assert.ok(
      typeof call.data.callId === 'string' && call.data.callId.length > 0,
      'tool/call event must provide a non-empty callId'
    );
    const decodedArgs = JSON.parse(call.data.arguments);
    assert.equal(decodedArgs.action, expectedActions[index], 'tool call action must preserve scripted order');
    if (index === 0) {
      assert.equal(decodedArgs.mriAvailable, true);
      assert.equal(decodedArgs.petAvailable, false);
      assert.equal(decodedArgs.mriInput, mriPayload);
      assert.equal(decodedArgs.petInput, petPayload);
    }
    if (index === 2) {
      assert.equal(decodedArgs.mriAvailable, true);
      assert.equal(decodedArgs.petAvailable, true);
    }
    if (index === 4) {
      assert.equal(decodedArgs.mriAvailable, false);
      assert.equal(decodedArgs.petAvailable, true);
    }

    const resultEvent = result.events.find((event) => {
      return event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId;
    });
    assert.ok(resultEvent, 'every route tool call must have a matching tool/result via toolCallId');
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, 'route tool call must not end in a protocol error');
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'route tool result must decode to a business object');
    payloads.push(payload);
  }

  assert.equal(payloads[0].action, 'set-availability');
  assert.equal(payloads[0].set, true);
  assert.equal(payloads[0].mriAvailable, true);
  assert.equal(payloads[0].petAvailable, false);

  const mriRoute = payloads[1];
  assert.equal(mriRoute.action, 'route');
  assert.equal(mriRoute.routed, true);
  assert.equal(mriRoute.reason, 'single-modality-available');
  assert.equal(mriRoute.targetTool, MRI_TOOL);
  assert.equal(mriRoute.attempted, true);
  assert.ok(
    mriRoute.targetArguments && typeof mriRoute.targetArguments === 'object',
    'MRI-only route payload must include targetArguments'
  );
  const mriKeys = Object.keys(mriRoute.targetArguments).sort();
  assert.equal(mriKeys.length, 1);
  assert.equal(mriKeys[0], 'X_MRI');
  assert.equal(mriRoute.targetArguments.X_MRI, mriPayload);
  assert.equal('X_PET' in mriRoute.targetArguments, false);
  if (installed.TMRI) {
    assert.equal(mriRoute.executed, true, errorText(mriRoute.error, 'TMRI host probe must execute'));
    assert.ok(mriRoute.toolResult && typeof mriRoute.toolResult === 'object', 'route must return TMRI host result');
    assert.equal(mriRoute.toolResult.received, mriPayload);
    assert.equal(mriRoute.toolResult.receivedKeys.length, 1);
    assert.equal(mriRoute.toolResult.receivedKeys[0], 'X_MRI');
  } else {
    assert.fail('TMRI probe must be installed to observe the routed host call');
  }

  assert.equal(payloads[2].action, 'set-availability');
  assert.equal(payloads[2].set, true);
  assert.equal(payloads[2].mriAvailable, true);
  assert.equal(payloads[2].petAvailable, true);

  const bothRoute = payloads[3];
  assert.equal(bothRoute.action, 'route');
  assert.equal(bothRoute.routed, false);
  assert.equal(bothRoute.reason, 'both-modalities-available');
  assert.equal(bothRoute.targetTool, null);
  assert.equal(bothRoute.targetArguments, null);
  assert.equal(bothRoute.attempted, false);

  assert.equal(payloads[4].action, 'set-availability');
  assert.equal(payloads[4].set, true);
  assert.equal(payloads[4].mriAvailable, false);
  assert.equal(payloads[4].petAvailable, true);

  const petRoute = payloads[5];
  assert.equal(petRoute.action, 'route');
  assert.equal(petRoute.routed, true);
  assert.equal(petRoute.reason, 'single-modality-available');
  assert.equal(petRoute.targetTool, PET_TOOL);
  assert.equal(petRoute.attempted, true);
  assert.ok(
    petRoute.targetArguments && typeof petRoute.targetArguments === 'object',
    'PET-only route payload must include targetArguments'
  );
  const petKeys = Object.keys(petRoute.targetArguments).sort();
  assert.equal(petKeys.length, 1);
  assert.equal(petKeys[0], 'X_PET');
  assert.equal(petRoute.targetArguments.X_PET, petPayload);
  assert.equal('X_MRI' in petRoute.targetArguments, false);
  if (installed.TPET) {
    assert.equal(petRoute.executed, true, errorText(petRoute.error, 'TPET host probe must execute'));
    assert.ok(petRoute.toolResult && typeof petRoute.toolResult === 'object', 'route must return TPET host result');
    assert.equal(petRoute.toolResult.received, petPayload);
    assert.equal(petRoute.toolResult.receivedKeys.length, 1);
    assert.equal(petRoute.toolResult.receivedKeys[0], 'X_PET');
  } else {
    assert.fail('TPET probe must be installed to observe the routed host call');
  }

  if (installed.TMRI) {
    assert.equal(hits.TMRI.length, baseTMRI + 1, 'TMRI must be invoked exactly once across the turn');
    const hit = hits.TMRI[baseTMRI];
    assert.equal(hit.received, mriPayload);
    assert.equal(hit.receivedKeys.length, 1);
    assert.equal(hit.receivedKeys[0], 'X_MRI');
  }
  if (installed.TPET) {
    assert.equal(hits.TPET.length, baseTPET + 1, 'TPET must be invoked exactly once across the turn');
    const hit = hits.TPET[baseTPET];
    assert.equal(hit.received, petPayload);
    assert.equal(hit.receivedKeys.length, 1);
    assert.equal(hit.receivedKeys[0], 'X_PET');
  }
}
