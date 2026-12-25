function registerDeps(tools, suffix) {
  const mapTool = 'medpaoCheckMap' + suffix;
  const catTool = 'medpaoCheckCat' + suffix;
  const state = { mapCalls: 0, catCalls: 0, mapFail: false, catFail: false, order: [] };
  tools.register({
    name: mapTool,
    description: 'synthetic abstract mapping dependency for acceptance',
    parameters: {
      type: 'object',
      properties: {
        conceptKey: { type: 'string' },
        ontologyTarget: { type: 'string' }
      },
      required: ['conceptKey', 'ontologyTarget']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      state.mapCalls += 1;
      state.order.push('mapping');
      if (state.mapFail) throw new Error('synthetic mapping failure');
      return {
        mapped: 'M:' + args.conceptKey + ':' + args.ontologyTarget,
        mappingInvocation: state.mapCalls
      };
    }
  });
  tools.register({
    name: catTool,
    description: 'synthetic abstract categorizer dependency for acceptance',
    parameters: {
      type: 'object',
      properties: {
        conceptKey: { type: 'string' },
        ontologyTarget: { type: 'string' },
        mapping: { type: 'object' }
      },
      required: ['conceptKey', 'ontologyTarget', 'mapping']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      state.catCalls += 1;
      state.order.push('categorizer');
      if (state.catFail) throw new Error('synthetic categorizer failure');
      return {
        category: 'C:' + String(args.mapping?.mapped ?? 'none'),
        categorizationInvocation: state.catCalls
      };
    }
  });
  return { mapTool, catTool, state };
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const tools = ctx?.tools;
  assert.ok(tools && typeof tools.register === 'function' && typeof tools.execute === 'function', 'ctx.tools is required');
  const routeTool = 'medpaoDynamicConceptCacheControlRoute';
  const definitions = tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some((d) => d && d.name === routeTool), 'route tool must be registered');

  const suffix = String(globalThis.crypto.randomUUID()).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
  const deps = registerDeps(tools, suffix);
  const mapTool = deps.mapTool;
  const catTool = deps.catTool;
  const state = deps.state;

  async function callRoute(args, agent) {
    const callId = globalThis.crypto.randomUUID();
    const request = {
      calls: [{ type: 'tool-call', id: callId, name: routeTool, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    };
    if (agent) request.agent = agent;
    const batch = await tools.execute(request);
    assert.ok(Array.isArray(batch?.results), 'tool batch results must be an array');
    const hit = batch.results.find((entry) => entry?.callId === callId);
    assert.ok(hit, 'route tool result must exist for callId');
    assert.ok(hit.result, 'route tool hit must include result');
    return hit.result;
  }

  const ontologyTarget = 'ontoBase' + suffix;
  const conceptKey = 'conceptBare' + suffix;
  const base = {
    conceptKey,
    ontologyTarget,
    mappingTool: mapTool,
    categorizerTool: catTool
  };
  const expectedMapped = 'M:' + conceptKey + ':' + ontologyTarget;
  const expectedCategory = 'C:' + expectedMapped;

  let mapBefore = state.mapCalls;
  let catBefore = state.catCalls;
  const orderBefore = state.order.length;

  const firstItem = await callRoute(base);
  assert.equal(firstItem.isError, false, firstItem.error?.message);
  const first = firstItem.value;
  assert.equal(first.status, 'ok');
  assert.equal(first.cacheEnabled, true);
  assert.equal(first.cacheHit, false);
  assert.equal(first.bypassed, false);
  assert.equal(first.cacheWritten, true);
  assert.equal(first.mapping?.mapped, expectedMapped);
  assert.equal(first.categorization?.category, expectedCategory);
  assert.equal(state.mapCalls, mapBefore + 1);
  assert.equal(state.catCalls, catBefore + 1);
  assert.deepEqual(state.order.slice(orderBefore), ['mapping', 'categorizer']);

  const secondItem = await callRoute({ ...base, cacheEnabled: true });
  assert.equal(secondItem.isError, false, secondItem.error?.message);
  const second = secondItem.value;
  assert.equal(second.status, 'ok');
  assert.equal(second.cacheEnabled, true);
  assert.equal(second.cacheHit, true);
  assert.equal(second.bypassed, true);
  assert.equal(second.cacheWritten, false);
  assert.equal(second.mapping?.mapped, expectedMapped);
  assert.equal(second.categorization?.category, expectedCategory);
  assert.equal(second.mapping?.mappingInvocation, first.mapping?.mappingInvocation);
  assert.equal(second.categorization?.categorizationInvocation, first.categorization?.categorizationInvocation);
  assert.equal(state.mapCalls, mapBefore + 1);
  assert.equal(state.catCalls, catBefore + 1);

  const disabledItem = await callRoute({ ...base, cacheEnabled: false });
  assert.equal(disabledItem.isError, false, disabledItem.error?.message);
  const disabled = disabledItem.value;
  assert.equal(disabled.status, 'ok');
  assert.equal(disabled.cacheEnabled, false);
  assert.equal(disabled.cacheHit, false);
  assert.equal(disabled.bypassed, false);
  assert.equal(disabled.cacheWritten, false);
  assert.equal(disabled.mapping?.mapped, expectedMapped);
  assert.equal(disabled.categorization?.category, expectedCategory);
  assert.equal(state.mapCalls, mapBefore + 2);
  assert.equal(state.catCalls, catBefore + 2);
  assert.equal(state.order[orderBefore + 2], 'mapping');
  assert.equal(state.order[orderBefore + 3], 'categorizer');

  const freshKey = 'conceptFresh' + suffix;
  const freshBase = { conceptKey: freshKey, ontologyTarget, mappingTool: mapTool, categorizerTool: catTool };
  mapBefore = state.mapCalls;
  catBefore = state.catCalls;
  const freshDisabledItem = await callRoute({ ...freshBase, cacheEnabled: false });
  assert.equal(freshDisabledItem.isError, false, freshDisabledItem.error?.message);
  const freshDisabled = freshDisabledItem.value;
  assert.equal(freshDisabled.status, 'ok');
  assert.equal(freshDisabled.cacheHit, false);
  assert.equal(freshDisabled.cacheWritten, false);
  assert.equal(state.mapCalls, mapBefore + 1);
  assert.equal(state.catCalls, catBefore + 1);

  const freshEnabledItem = await callRoute({ ...freshBase, cacheEnabled: true });
  assert.equal(freshEnabledItem.isError, false, freshEnabledItem.error?.message);
  const freshEnabled = freshEnabledItem.value;
  assert.equal(freshEnabled.status, 'ok');
  assert.equal(freshEnabled.cacheHit, false);
  assert.equal(freshEnabled.cacheWritten, true);
  const freshExpectedMapped = 'M:' + freshKey + ':' + ontologyTarget;
  assert.equal(freshEnabled.mapping?.mapped, freshExpectedMapped);
  assert.equal(freshEnabled.categorization?.category, 'C:' + freshExpectedMapped);
  assert.equal(state.mapCalls, mapBefore + 2);
  assert.equal(state.catCalls, catBefore + 2);

  const failMapKey = 'conceptFailMap' + suffix;
  const failMapBase = { conceptKey: failMapKey, ontologyTarget, mappingTool: mapTool, categorizerTool: catTool };
  const failMapExpected = 'M:' + failMapKey + ':' + ontologyTarget;
  mapBefore = state.mapCalls;
  catBefore = state.catCalls;
  state.mapFail = true;
  const failMapItem = await callRoute({ ...failMapBase, cacheEnabled: true });
  state.mapFail = false;
  assert.equal(failMapItem.isError, false, failMapItem.error?.message);
  const failMap = failMapItem.value;
  assert.equal(failMap.status, 'dependency-error');
  assert.equal(failMap.stage, 'mapping');
  assert.equal(failMap.cacheHit, false);
  assert.equal(failMap.cacheWritten, false);
  assert.equal(failMap.bypassed, false);
  assert.equal(state.mapCalls, mapBefore + 1);
  assert.equal(state.catCalls, catBefore);
  assert.equal(state.order[state.order.length - 1], 'mapping');

  const retryMapItem = await callRoute({ ...failMapBase, cacheEnabled: true });
  assert.equal(retryMapItem.isError, false, retryMapItem.error?.message);
  const retryMap = retryMapItem.value;
  assert.equal(retryMap.status, 'ok');
  assert.equal(retryMap.cacheHit, false);
  assert.equal(retryMap.cacheWritten, true);
  assert.equal(retryMap.mapping?.mapped, failMapExpected);
  assert.equal(retryMap.categorization?.category, 'C:' + failMapExpected);
  assert.equal(state.mapCalls, mapBefore + 2);
  assert.equal(state.catCalls, catBefore + 1);

  const failCatKey = 'conceptFailCat' + suffix;
  const failCatBase = { conceptKey: failCatKey, ontologyTarget, mappingTool: mapTool, categorizerTool: catTool };
  const failCatExpected = 'M:' + failCatKey + ':' + ontologyTarget;
  mapBefore = state.mapCalls;
  catBefore = state.catCalls;
  state.catFail = true;
  const failCatItem = await callRoute({ ...failCatBase, cacheEnabled: true });
  state.catFail = false;
  assert.equal(failCatItem.isError, false, failCatItem.error?.message);
  const failCat = failCatItem.value;
  assert.equal(failCat.status, 'dependency-error');
  assert.equal(failCat.stage, 'categorizer');
  assert.equal(failCat.cacheHit, false);
  assert.equal(failCat.cacheWritten, false);
  assert.equal(failCat.bypassed, false);
  assert.equal(failCat.mapping?.mapped, failCatExpected);
  assert.equal(state.mapCalls, mapBefore + 1);
  assert.equal(state.catCalls, catBefore + 1);

  const retryCatItem = await callRoute({ ...failCatBase, cacheEnabled: true });
  assert.equal(retryCatItem.isError, false, retryCatItem.error?.message);
  const retryCat = retryCatItem.value;
  assert.equal(retryCat.status, 'ok');
  assert.equal(retryCat.cacheHit, false);
  assert.equal(retryCat.cacheWritten, true);
  assert.equal(retryCat.mapping?.mapped, failCatExpected);
  assert.equal(retryCat.categorization?.category, 'C:' + failCatExpected);
  assert.equal(state.mapCalls, mapBefore + 2);
  assert.equal(state.catCalls, catBefore + 2);

  const invalidItem = await callRoute({
    ontologyTarget,
    mappingTool: mapTool,
    categorizerTool: catTool,
    cacheEnabled: true
  });
  assert.equal(invalidItem.isError, true);
  assert.ok(invalidItem.error, 'invalid input must surface an error');

  const sessionKey = 'conceptSession' + suffix;
  const sessionBase = {
    conceptKey: sessionKey,
    ontologyTarget,
    mappingTool: mapTool,
    categorizerTool: catTool
  };
  mapBefore = state.mapCalls;
  catBefore = state.catCalls;
  const bareSessionItem = await callRoute({ ...sessionBase, cacheEnabled: true });
  assert.equal(bareSessionItem.isError, false, bareSessionItem.error?.message);
  assert.equal(bareSessionItem.value.cacheHit, false);
  assert.equal(bareSessionItem.value.cacheWritten, true);
  assert.equal(state.mapCalls, mapBefore + 1);
  assert.equal(state.catCalls, catBefore + 1);

  assert.ok(ctx?.agents && typeof ctx.agents.create === 'function', 'ctx.agents.create is required');
  let createdA;
  let createdB;
  try {
    createdA = await ctx.agents.create({ sessionId: 'sessionA' + suffix });
    createdB = await ctx.agents.create({ sessionId: 'sessionB' + suffix });
    assert.ok(createdA?.agent, 'agent A create must return agent handle');
    assert.ok(createdB?.agent, 'agent B create must return agent handle');

    mapBefore = state.mapCalls;
    catBefore = state.catCalls;
    const aFirstItem = await callRoute({ ...sessionBase, cacheEnabled: true }, createdA.agent);
    assert.equal(aFirstItem.isError, false, aFirstItem.error?.message);
    const aFirst = aFirstItem.value;
    assert.equal(aFirst.status, 'ok');
    assert.equal(aFirst.cacheHit, false);
    assert.equal(aFirst.cacheWritten, true);
    assert.equal(state.mapCalls, mapBefore + 1);
    assert.equal(state.catCalls, catBefore + 1);

    const aSecondItem = await callRoute({ ...sessionBase, cacheEnabled: true }, createdA.agent);
    assert.equal(aSecondItem.isError, false, aSecondItem.error?.message);
    const aSecond = aSecondItem.value;
    assert.equal(aSecond.cacheHit, true);
    assert.equal(aSecond.bypassed, true);
    assert.equal(aSecond.mapping?.mappingInvocation, aFirst.mapping?.mappingInvocation);
    assert.equal(aSecond.categorization?.categorizationInvocation, aFirst.categorization?.categorizationInvocation);
    assert.equal(state.mapCalls, mapBefore + 1);
    assert.equal(state.catCalls, catBefore + 1);

    const bFirstItem = await callRoute({ ...sessionBase, cacheEnabled: true }, createdB.agent);
    assert.equal(bFirstItem.isError, false, bFirstItem.error?.message);
    const bFirst = bFirstItem.value;
    assert.equal(bFirst.status, 'ok');
    assert.equal(bFirst.cacheHit, false);
    assert.equal(bFirst.cacheWritten, true);
    assert.equal(state.mapCalls, mapBefore + 2);
    assert.equal(state.catCalls, catBefore + 2);
  } finally {
    if (createdB && typeof createdB.dispose === 'function') {
      await createdB.dispose();
    }
    if (createdA && typeof createdA.dispose === 'function') {
      await createdA.dispose();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask must be provided');
  const tools = ctx?.tools;
  assert.ok(tools && typeof tools.register === 'function', 'ctx.tools.register is required');
  const routeTool = 'medpaoDynamicConceptCacheControlRoute';
  const definitions = tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some((d) => d && d.name === routeTool), 'route tool must be registered');

  const suffix = String(globalThis.crypto.randomUUID()).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
  const deps = registerDeps(tools, suffix);
  const mapTool = deps.mapTool;
  const catTool = deps.catTool;
  const state = deps.state;

  const conceptKey = 'conceptIntegration' + suffix;
  const ontologyTarget = 'ontoIntegration' + suffix;
  const baseArgs = { conceptKey, ontologyTarget, mappingTool: mapTool, categorizerTool: catTool };
  const expectedMapped = 'M:' + conceptKey + ':' + ontologyTarget;
  const expectedCategory = 'C:' + expectedMapped;

  const result = await runTask({
    prompt: 'Use the concept cache route tool for the same abstract item with cache enabled twice, then once with cache disabled, and finish.',
    responses: [
      { tool: routeTool, arguments: { ...baseArgs, cacheEnabled: true } },
      { tool: routeTool, arguments: { ...baseArgs, cacheEnabled: true } },
      { tool: routeTool, arguments: { ...baseArgs, cacheEnabled: false } },
      'Completed the abstract cache route checks.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask result requests required');
  assert.ok(Array.isArray(result.events), 'runTask result events required');
  assert.ok(result.requests.length >= 4, 'expected at least four model requests for three route calls and final completion');

  const routeCalls = result.events.filter((e) => e?.type === 'tool/call' && e?.data?.name === routeTool);
  assert.equal(routeCalls.length, 3, 'expected three route tool calls in the real turn');
  const payloads = [];
  for (const call of routeCalls) {
    assert.ok(call.data.callId, 'route tool call must carry callId');
    let decodedArgs;
    try {
      decodedArgs = JSON.parse(call.data.arguments);
    } catch {
      assert.fail('route tool call arguments must be JSON');
    }
    assert.equal(decodedArgs.conceptKey, conceptKey);
    assert.equal(decodedArgs.ontologyTarget, ontologyTarget);
    assert.equal(decodedArgs.mappingTool, mapTool);
    assert.equal(decodedArgs.categorizerTool, catTool);
    const message = result.events.find((e) => e?.type === 'tool/result' && e?.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'tool/result must match route callId');
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'route payload must be an object');
    payloads.push(payload);
  }

  assert.equal(payloads[0].status, 'ok');
  assert.equal(payloads[0].cacheEnabled, true);
  assert.equal(payloads[0].cacheHit, false);
  assert.equal(payloads[0].bypassed, false);
  assert.equal(payloads[0].cacheWritten, true);
  assert.equal(payloads[0].mapping?.mapped, expectedMapped);
  assert.equal(payloads[0].categorization?.category, expectedCategory);

  assert.equal(payloads[1].status, 'ok');
  assert.equal(payloads[1].cacheEnabled, true);
  assert.equal(payloads[1].cacheHit, true);
  assert.equal(payloads[1].bypassed, true);
  assert.equal(payloads[1].cacheWritten, false);
  assert.equal(payloads[1].mapping?.mapped, expectedMapped);
  assert.equal(payloads[1].categorization?.category, expectedCategory);
  assert.equal(payloads[1].mapping?.mappingInvocation, payloads[0].mapping?.mappingInvocation);
  assert.equal(payloads[1].categorization?.categorizationInvocation, payloads[0].categorization?.categorizationInvocation);

  assert.equal(payloads[2].status, 'ok');
  assert.equal(payloads[2].cacheEnabled, false);
  assert.equal(payloads[2].cacheHit, false);
  assert.equal(payloads[2].bypassed, false);
  assert.equal(payloads[2].cacheWritten, false);
  assert.equal(payloads[2].mapping?.mapped, expectedMapped);
  assert.equal(payloads[2].categorization?.category, expectedCategory);

  assert.equal(state.mapCalls, 2, 'mapping dependency must run on miss and when cache is disabled, not on cache hit');
  assert.equal(state.catCalls, 2, 'categorizer dependency must run on miss and when cache is disabled, not on cache hit');
  assert.deepEqual(state.order, ['mapping', 'categorizer', 'mapping', 'categorizer']);
}
