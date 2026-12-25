function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toolNameOf(definition) {
  if (typeof definition === 'string') return definition;
  if (!isPlainObject(definition)) return null;
  const candidates = [
    definition.name,
    definition.toolName,
    definition.tool?.name,
    definition.definition?.name,
    definition.id,
  ];
  for (const candidate of candidates) {
    if (isNonEmptyString(candidate)) return candidate;
  }
  return null;
}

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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(intervalMs);
  }
  return predicate();
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const service = ctx.reflect.get('openfdaVectorFallback');
  assert.ok(service, 'openfdaVectorFallback service is unavailable');
  assert.equal(typeof service.configure, 'function');
  assert.equal(typeof service.reportVectorResult, 'function');
  assert.equal(typeof service.readState, 'function');
  assert.equal(typeof service.clear, 'function');

  const suffix = globalThis.crypto.randomUUID();
  const toolName = 'openfda-label-runtime-' + suffix;
  const probeCalls = [];
  const registered = ctx.tools.register({
    name: toolName,
    description: 'Synthetic OpenFDA label probe for runtime acceptance checks.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      probeCalls.push(args.query);
      return { label: 'synthetic-label', query: args.query };
    },
  });

  const positiveSession = 'runtime-positive-' + suffix;
  const presentSession = 'runtime-present-' + suffix;
  const disabledSession = 'runtime-disabled-' + suffix;
  const missingToolSession = 'runtime-missing-tool-' + suffix;
  const defaultSession = 'runtime-default-' + suffix;
  const missingQuerySession = 'runtime-missing-query-' + suffix;

  try {
    const startupState = service.readState(defaultSession);
    assert.ok(
      startupState === null ||
        (startupState.fallbackEnabled === false && startupState.openfdaToolName === null),
      'default state must keep fallback disabled and tool name unset',
    );
    assert.equal(
      ctx.tools.definitions(undefined).some((definition) => toolNameOf(definition) === toolName),
      true,
      'probe tool must be visible before fallback validation',
    );

    const defaultResult = await service.reportVectorResult(defaultSession, {
      kind: 'vector-query-result',
      query: 'default disabled query ' + suffix,
      hasRelevantInfo: false,
    });
    assert.equal(defaultResult.action, 'none');
    assert.equal(defaultResult.invoked, false);
    assert.equal(defaultResult.path, 'vector');
    assert.equal(defaultResult.reason, 'fallback-disabled');
    assert.equal(probeCalls.length, 0, 'unconfigured session must not invoke OpenFDA');

    const positiveConfig = service.configure(positiveSession, {
      fallbackEnabled: true,
      openfdaToolName: toolName,
    });
    assert.equal(positiveConfig.ok, true, positiveConfig.reason);

    const positive = await service.reportVectorResult(positiveSession, {
      kind: 'vector-query-result',
      query: 'synthetic openfda question ' + suffix,
      hasRelevantInfo: false,
    });
    assert.equal(positive.action, 'call-openfda');
    assert.equal(positive.invoked, true, positive.reason);
    assert.equal(positive.path, 'openfda');
    assert.equal(positive.toolName, toolName);
    assert.equal(positive.isError, false);
    assert.equal(probeCalls.length, 1);
    assert.equal(probeCalls[0], 'synthetic openfda question ' + suffix);

    const presentConfig = service.configure(presentSession, {
      fallbackEnabled: true,
      openfdaToolName: toolName,
    });
    assert.equal(presentConfig.ok, true, presentConfig.reason);
    const present = await service.reportVectorResult(presentSession, {
      kind: 'vector-query-result',
      query: 'synthetic openfda question ' + suffix,
      hasRelevantInfo: true,
    });
    assert.equal(present.action, 'none');
    assert.equal(present.invoked, false);
    assert.equal(present.path, 'vector');
    assert.equal(present.reason, 'relevant-info-present');
    assert.equal(probeCalls.length, 1);

    const disabledConfig = service.configure(disabledSession, {
      fallbackEnabled: false,
      openfdaToolName: toolName,
    });
    assert.equal(disabledConfig.ok, true, disabledConfig.reason);
    const disabled = await service.reportVectorResult(disabledSession, {
      kind: 'vector-query-result',
      query: 'synthetic openfda question ' + suffix,
      hasRelevantInfo: false,
    });
    assert.equal(disabled.action, 'none');
    assert.equal(disabled.invoked, false);
    assert.equal(disabled.path, 'vector');
    assert.equal(disabled.reason, 'fallback-disabled');
    assert.equal(probeCalls.length, 1);

    const missingQueryConfig = service.configure(missingQuerySession, {
      fallbackEnabled: true,
      openfdaToolName: toolName,
    });
    assert.equal(missingQueryConfig.ok, true, missingQueryConfig.reason);
    const missingQuery = await service.reportVectorResult(missingQuerySession, {
      kind: 'vector-query-result',
      query: '   ',
      hasRelevantInfo: false,
    });
    assert.equal(missingQuery.action, 'none');
    assert.equal(missingQuery.invoked, false);
    assert.equal(missingQuery.reason, 'query-missing');
    assert.equal(probeCalls.length, 1);

    const missingToolConfig = service.configure(missingToolSession, {
      fallbackEnabled: true,
      openfdaToolName: 'missing-openfda-tool-' + suffix,
    });
    assert.equal(missingToolConfig.ok, true, missingToolConfig.reason);
    const missingTool = await service.reportVectorResult(missingToolSession, {
      kind: 'vector-query-result',
      query: 'synthetic openfda question ' + suffix,
      hasRelevantInfo: false,
    });
    assert.equal(missingTool.action, 'none');
    assert.equal(missingTool.invoked, false);
    assert.equal(missingTool.reason, 'openfda-tool-unavailable');
    assert.equal(probeCalls.length, 1);

    const invalidResult = await service.reportVectorResult(positiveSession, {
      type: 'vector-query-result',
      query: 'synthetic openfda question ' + suffix,
    });
    assert.equal(invalidResult.action, 'none');
    assert.equal(invalidResult.invoked, false);
    assert.equal(invalidResult.reason, 'invalid-vector-result');
    assert.equal(probeCalls.length, 1);

    const invalidPatch = service.configure(disabledSession, { fallbackEnabled: 'yes' });
    assert.equal(invalidPatch.ok, false);
    assert.equal(invalidPatch.reason, 'invalid-fallback-switch');
  } finally {
    if (typeof registered === 'function') {
      try { registered(); } catch {}
    }
    service.clear(positiveSession);
    service.clear(presentSession);
    service.clear(disabledSession);
    service.clear(missingToolSession);
    service.clear(defaultSession);
    service.clear(missingQuerySession);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const service = ctx.reflect.get('openfdaVectorFallback');
  assert.ok(service, 'openfdaVectorFallback service is unavailable');

  const suffix = globalThis.crypto.randomUUID();
  const vectorToolName = 'vector-query-probe-' + suffix;
  const openfdaToolName = 'openfda-label-turn-' + suffix;
  const vectorCalls = [];
  const openfdaCalls = [];

  const registeredVector = ctx.tools.register({
    name: vectorToolName,
    description: 'Synthetic vector query probe for fallback acceptance.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      vectorCalls.push(args.query);
      return {
        kind: 'vector-query-result',
        query: args.query,
        hasRelevantInfo: false,
      };
    },
  });

  const registeredOpenfda = ctx.tools.register({
    name: openfdaToolName,
    description: 'Synthetic OpenFDA label probe used by the fallback turn.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      openfdaCalls.push(args.query);
      return { label: 'synthetic-label', query: args.query };
    },
  });

  let enabledSessionId = null;
  let disabledSessionId = null;

  try {
    const queryOne = 'synthetic empty vector query ' + suffix;
    const enabled = await runTask({
      prompt: 'Run the synthetic vector query probe and report completion. ' + suffix,
      responses: [
        {
          tool: vectorToolName,
          arguments: { query: queryOne },
        },
        'The synthetic vector query observation is complete.',
      ],
      before: (agent) => {
        enabledSessionId = agent.id;
        const configured = service.configure(agent.id, {
          fallbackEnabled: true,
          openfdaToolName,
        });
        assert.equal(configured.ok, true, configured.reason);
      },
    });

    assert.ok(enabledSessionId, 'runTask must expose the real agent identity to before');
    assert.ok(enabled.requests.length >= 2, 'the turn must include the tool follow-up request');
    assert.equal(vectorCalls.length, 1);
    assert.equal(vectorCalls[0], queryOne);

    const vectorCall = enabled.events.find(
      (event) => event.type === 'tool/call' && event.data?.name === vectorToolName,
    );
    assert.ok(vectorCall?.data?.callId, 'the vector probe must have been called in the real turn');
    const decodedArguments = JSON.parse(vectorCall.data.arguments);
    assert.equal(decodedArguments.query, queryOne);

    const fallbackDelivered = await waitFor(() => openfdaCalls.length >= 1, 1000, 10);
    assert.equal(
      fallbackDelivered,
      true,
      'listener must invoke the configured OpenFDA tool after an empty vector result event',
    );
    assert.equal(openfdaCalls.length, 1, 'the fallback tool must be invoked exactly once');
    assert.equal(openfdaCalls[0], queryOne);

    const baselineOpenfdaCount = openfdaCalls.length;
    const queryTwo = 'synthetic default-disabled vector query ' + suffix;
    const disabled = await runTask({
      prompt: 'Run another synthetic vector query probe and report completion. ' + suffix,
      responses: [
        {
          tool: vectorToolName,
          arguments: { query: queryTwo },
        },
        'The second synthetic vector query observation is complete.',
      ],
      before: (agent) => {
        disabledSessionId = agent.id;
      },
    });

    assert.ok(disabledSessionId, 'runTask must expose the real agent identity for the disabled turn');
    assert.ok(disabled.requests.length >= 2, 'the disabled turn must include the tool follow-up request');
    assert.equal(vectorCalls.length, 2);
    assert.equal(vectorCalls[1], queryTwo);

    const unexpectedCall = await waitFor(
      () => openfdaCalls.length > baselineOpenfdaCount,
      300,
      10,
    );
    assert.equal(
      unexpectedCall,
      false,
      'unconfigured session must not invoke OpenFDA after an empty vector result',
    );
    assert.equal(openfdaCalls.length, baselineOpenfdaCount);
  } finally {
    for (const dispose of [registeredOpenfda, registeredVector]) {
      if (typeof dispose === 'function') {
        try { dispose(); } catch {}
      }
    }
    if (enabledSessionId) service.clear(enabledSessionId);
    if (disabledSessionId) service.clear(disabledSessionId);
  }
}
