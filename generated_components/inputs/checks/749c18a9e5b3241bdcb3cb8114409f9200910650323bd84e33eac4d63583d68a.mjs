function flattenText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((entry) => flattenText(entry)).join('\n');
  if (value !== null && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    return Object.keys(value).map((key) => flattenText(value[key])).join('\n');
  }
  return '';
}

function collectAssembledPromptText(assembled) {
  if (assembled === null || typeof assembled !== 'object') return '';
  const parts = [];
  if (assembled.sections !== undefined) parts.push(flattenText(assembled.sections));
  if (assembled.contexts !== undefined) parts.push(flattenText(assembled.contexts));
  return parts.join('\n');
}

function collectRequestText(request) {
  if (request === null || typeof request !== 'object') return '';
  if (Array.isArray(request)) return flattenText(request);
  const parts = [];
  if (request.messages !== undefined) parts.push(flattenText(request.messages));
  if (request.system !== undefined) parts.push(flattenText(request.system));
  if (request.prompt !== undefined) parts.push(flattenText(request.prompt));
  if (parts.length === 0) return flattenText(request);
  return parts.join('\n');
}

function sessionIdOfAgent(agent) {
  if (agent !== null && typeof agent === 'object') {
    if (agent.session !== null && typeof agent.session === 'object' &&
        typeof agent.session.id === 'string' && agent.session.id.length > 0) {
      return agent.session.id;
    }
    if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) {
      return agent.sessionId;
    }
  }
  return null;
}

async function getJitService(ctx) {
  if (ctx === null || typeof ctx !== 'object') return null;
  if (ctx.reflect === null || typeof ctx.reflect !== 'object' ||
      typeof ctx.reflect.get !== 'function') return null;
  return await ctx.reflect.get('jitToolSchemaInjection');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const caseId = globalThis.crypto.randomUUID();
  const service = await getJitService(ctx);
  assert.ok(service !== null && service !== undefined, 'jitToolSchemaInjection service is registered');
  assert.ok(typeof service.applyInstruction === 'function', 'applyInstruction service method exists');
  assert.ok(typeof service.activate === 'function', 'activate service method exists');
  assert.ok(typeof service.deactivate === 'function', 'deactivate service method exists');
  assert.ok(typeof service.clear === 'function', 'clear service method exists');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'systemPrompt.assemble is available');

  const alpha = 'jit-alpha-' + caseId;
  const beta = 'jit-beta-' + caseId;
  const gamma = 'jit-gamma-' + caseId;

  const alphaField = 'alphaField-' + caseId;
  const betaField = 'betaField-' + caseId;
  const gammaField = 'gammaField-' + caseId;

  const minimalCompactIndex = [
    { name: alpha, description: 'Alpha synthetic tool for ' + caseId },
    { name: beta, description: 'Beta synthetic tool for ' + caseId },
    { name: gamma, description: 'Gamma synthetic tool for ' + caseId }
  ];
  const rawCompactIndex = [
    { name: alpha, description: minimalCompactIndex[0].description, schema: { hidden: 'alpha-hidden-' + caseId } },
    { name: beta, description: minimalCompactIndex[1].description, schema: { hidden: 'beta-hidden-' + caseId } },
    { name: gamma, description: minimalCompactIndex[2].description, schema: { hidden: 'gamma-hidden-' + caseId } }
  ];

  const alphaSchema = {
    name: alpha,
    description: alpha,
    parameters: { type: 'object', properties: { [alphaField]: { type: 'string' } }, required: [] }
  };
  const betaSchema = {
    name: beta,
    description: beta,
    parameters: { type: 'object', properties: { [betaField]: { type: 'string' } }, required: [] }
  };
  const gammaSchema = {
    name: gamma,
    description: gamma,
    parameters: { type: 'object', properties: { [gammaField]: { type: 'string' } }, required: [] }
  };
  const schemas = {
    [alpha]: alphaSchema,
    [beta]: betaSchema,
    [gamma]: gammaSchema
  };

  const alphaTag = '<jit_tool_schema name=' + JSON.stringify(alpha) + '>';
  const betaTag = '<jit_tool_schema name=' + JSON.stringify(beta) + '>';
  const gammaTag = '<jit_tool_schema name=' + JSON.stringify(gamma) + '>';

  try {
    await service.clear({});

    const instruction = { eventId: caseId, objective: 'select tools for beta and gamma analysis' };
    let selectorCalls = 0;
    let seenInstruction = null;
    let seenIndex = null;

    const submitted = await service.applyInstruction({
      instruction,
      compactIndex: rawCompactIndex,
      compackIndex: rawCompactIndex,
      schemas,
      selectTools: async (givenInstruction, givenIndex) => {
        selectorCalls += 1;
        seenInstruction = givenInstruction;
        seenIndex = givenIndex;
        return [gamma, beta];
      }
    });

    assert.equal(selectorCalls, 1, 'SelectTools callback must run exactly once');
    assert.deepEqual(seenInstruction, instruction, 'selector receives the supervisor instruction I');
    assert.deepEqual(seenIndex, minimalCompactIndex, 'selector receives only compact name and description entries');
    assert.equal(seenIndex.every((entry) => Object.keys(entry).length === 2), true,
      'compact index entries exposed to selector have only name and description');

    assert.ok(Array.isArray(submitted.selectedNames), 'selectedNames is an array');
    assert.equal(submitted.selectedNames.length, 2, 'PI has exactly two selected tools');
    assert.equal(submitted.selectedNames.includes(beta), true, 'PI contains beta');
    assert.equal(submitted.selectedNames.includes(gamma), true, 'PI contains gamma');
    assert.equal(submitted.selectedNames.includes(alpha), false, 'PI excludes alpha');

    const activeText = collectAssembledPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(activeText.includes(betaTag), 'active prompt contains beta schema block');
    assert.ok(activeText.includes(gammaTag), 'active prompt contains gamma schema block');
    assert.ok(!activeText.includes(alphaTag), 'active prompt excludes non-PI alpha schema block');
    assert.ok(activeText.includes(betaField), 'active prompt injects beta full schema');
    assert.ok(activeText.includes(gammaField), 'active prompt injects gamma full schema');
    assert.ok(!activeText.includes(alphaField), 'active prompt excludes non-PI alpha full schema');
    assert.ok(activeText.includes("active='true'"), 'active schema section reports active mode');
    assert.ok(activeText.includes("count='2'"), 'active schema section reports PI count');
    assert.equal(selectorCalls, 1, 'prompt assembly must not re-invoke the selector');

    const deactivated = await service.deactivate({});
    assert.equal(deactivated.active, false, 'deactivate turns off JIT injection');
    assert.equal(deactivated.schemaCount, 3, 'deactivate resolves the full library schema count');

    const disabledText = collectAssembledPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(disabledText.includes(alphaTag), 'disabled prompt contains alpha schema block');
    assert.ok(disabledText.includes(betaTag), 'disabled prompt contains beta schema block');
    assert.ok(disabledText.includes(gammaTag), 'disabled prompt contains gamma schema block');
    assert.ok(disabledText.includes(alphaField), 'disabled prompt includes alpha full schema');
    assert.ok(disabledText.includes(betaField), 'disabled prompt includes beta full schema');
    assert.ok(disabledText.includes(gammaField), 'disabled prompt includes gamma full schema');
    assert.ok(disabledText.includes("active='false'"), 'disabled schema section reports inactive mode');
    assert.ok(disabledText.includes("count='3'"), 'disabled schema section reports full library count');
    assert.equal(selectorCalls, 1, 'deactivation must not re-invoke the selector');

    const activated = await service.activate({});
    assert.equal(activated.active, true, 'activate restores JIT injection mode');
    assert.equal(activated.selectedNames.length, 2, 'activate preserves the PI selection');

    const reactivatedText = collectAssembledPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(reactivatedText.includes(betaField), 'reactivated prompt injects beta full schema');
    assert.ok(reactivatedText.includes(gammaField), 'reactivated prompt injects gamma full schema');
    assert.ok(!reactivatedText.includes(alphaField), 'reactivated prompt excludes alpha full schema');
    assert.ok(reactivatedText.includes("count='2'"), 'reactivated section reports PI count');
    assert.equal(selectorCalls, 1, 'reactivation must not re-invoke the selector');

    await service.clear({});
    const clearedText = collectAssembledPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!clearedText.includes(alphaField), 'cleared session removes alpha full schema');
    assert.ok(!clearedText.includes(betaField), 'cleared session removes beta full schema');
    assert.ok(!clearedText.includes(gammaField), 'cleared session removes gamma full schema');

    await assert.rejects(async () => {
      await service.applyInstruction({
        instruction: { eventId: caseId, objective: 'missing selector check' },
        compactIndex: rawCompactIndex,
        compackIndex: rawCompactIndex,
        schemas
      });
    }, /missing selectTools/);
    const afterMissingSelector = collectAssembledPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!afterMissingSelector.includes(alphaField), 'missing selector injects no alpha schema');
    assert.ok(!afterMissingSelector.includes(betaField), 'missing selector injects no beta schema');
    assert.ok(!afterMissingSelector.includes(gammaField), 'missing selector injects no gamma schema');

    await assert.rejects(async () => {
      await service.applyInstruction({
        instruction: { eventId: caseId, objective: 'unknown selection check' },
        compactIndex: rawCompactIndex,
        compackIndex: rawCompactIndex,
        schemas,
        selectTools: async () => ['unknown-' + caseId]
      });
    }, /not in compact index/);

    let missingSchemaSelectorCalls = 0;
    let missingSchemaGivenInstruction = null;
    let missingSchemaGivenIndex = null;
    const missingSchemaInstruction = { eventId: caseId, objective: 'missing full schema check' };
    await assert.rejects(async () => {
      await service.applyInstruction({
        instruction: missingSchemaInstruction,
        compactIndex: rawCompactIndex,
        compackIndex: rawCompactIndex,
        schemas: { [alpha]: alphaSchema, [gamma]: gammaSchema },
        selectTools: async (givenInstruction, givenIndex) => {
          missingSchemaSelectorCalls += 1;
          missingSchemaGivenInstruction = givenInstruction;
          missingSchemaGivenIndex = givenIndex;
          return [beta];
        }
      });
    }, /missing full schema/);
    assert.equal(missingSchemaSelectorCalls, 1, 'missing-schema case invokes SelectTools exactly once before schema resolution');
    assert.deepEqual(missingSchemaGivenInstruction, missingSchemaInstruction, 'missing-schema selector receives supervisor instruction I');
    assert.deepEqual(missingSchemaGivenIndex, minimalCompactIndex, 'missing-schema selector receives compact index entries only');
    const afterMissingSchemaText = collectAssembledPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!afterMissingSchemaText.includes(alphaField), 'missing-schema failure injects no alpha schema');
    assert.ok(!afterMissingSchemaText.includes(betaField), 'missing-schema failure injects no beta schema');
    assert.ok(!afterMissingSchemaText.includes(gammaField), 'missing-schema failure injects no gamma schema');

    const schemaMap = new Map([
      [alpha, alphaSchema],
      [beta, betaSchema],
      [gamma, gammaSchema]
    ]);
    const schemaForCalls = [];
    let schemaForSelectorCalls = 0;
    const submittedSchemaFor = await service.applyInstruction({
      instruction: { eventId: caseId, objective: 'schemaFor callback check' },
      compactIndex: rawCompactIndex,
      compackIndex: rawCompactIndex,
      schemaFor: async (toolName) => {
        schemaForCalls.push(toolName);
        return schemaMap.get(toolName);
      },
      selectTools: async () => {
        schemaForSelectorCalls += 1;
        return [gamma];
      }
    });

    assert.equal(schemaForSelectorCalls, 1, 'schemaFor case selector runs once');
    assert.equal(submittedSchemaFor.selectedNames.length, 1, 'schemaFor case selects one tool');
    assert.equal(submittedSchemaFor.selectedNames[0], gamma, 'schemaFor case selected gamma');
    assert.equal(schemaForCalls.length, 1, 'schemaFor resolves only the selected tool schema');
    assert.equal(schemaForCalls[0], gamma, 'schemaFor was called for gamma only');

    const schemaForText = collectAssembledPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(schemaForText.includes(gammaField), 'schemaFor prompt injects selected gamma schema');
    assert.ok(!schemaForText.includes(betaField), 'schemaFor prompt excludes unselected beta schema');
    assert.ok(!schemaForText.includes(alphaField), 'schemaFor prompt excludes unselected alpha schema');
    assert.ok(schemaForText.includes("count='1'"), 'schemaFor section reports one selected schema');
  } finally {
    await service.clear({});
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  assert.ok(typeof runTask === 'function', 'runTask is available');
  const caseId = globalThis.crypto.randomUUID();
  const service = await getJitService(ctx);
  assert.ok(service !== null && service !== undefined, 'jitToolSchemaInjection service is registered');
  assert.ok(typeof service.applyInstruction === 'function', 'applyInstruction service method exists');

  const alpha = 'turn-alpha-' + caseId;
  const beta = 'turn-beta-' + caseId;
  const gamma = 'turn-gamma-' + caseId;

  const alphaField = 'turnAlphaField-' + caseId;
  const betaField = 'turnBetaField-' + caseId;
  const gammaField = 'turnGammaField-' + caseId;

  const minimalCompactIndex = [
    { name: alpha, description: 'Turn alpha synthetic tool for ' + caseId },
    { name: beta, description: 'Turn beta synthetic tool for ' + caseId },
    { name: gamma, description: 'Turn gamma synthetic tool for ' + caseId }
  ];
  const rawCompactIndex = [
    { name: alpha, description: minimalCompactIndex[0].description, schema: { hidden: 'turn-alpha-hidden-' + caseId } },
    { name: beta, description: minimalCompactIndex[1].description, schema: { hidden: 'turn-beta-hidden-' + caseId } },
    { name: gamma, description: minimalCompactIndex[2].description, schema: { hidden: 'turn-gamma-hidden-' + caseId } }
  ];

  const schemas = {
    [alpha]: {
      name: alpha,
      description: alpha,
      parameters: { type: 'object', properties: { [alphaField]: { type: 'string' } }, required: [] }
    },
    [beta]: {
      name: beta,
      description: beta,
      parameters: { type: 'object', properties: { [betaField]: { type: 'string' } }, required: [] }
    },
    [gamma]: {
      name: gamma,
      description: gamma,
      parameters: { type: 'object', properties: { [gammaField]: { type: 'string' } }, required: [] }
    }
  };

  const alphaTag = '<jit_tool_schema name=' + JSON.stringify(alpha) + '>';
  const betaTag = '<jit_tool_schema name=' + JSON.stringify(beta) + '>';
  const gammaTag = '<jit_tool_schema name=' + JSON.stringify(gamma) + '>';

  const instruction = { eventId: caseId, objective: 'integration turn selection for beta and gamma' };
  let selectorCalls = 0;
  let seenInstruction = null;
  let seenIndex = null;
  let activeSessionId = null;
  let submittedSelected = null;

  try {
    await service.clear({});

    const result = await runTask({
      prompt: 'Inspect injected tool schemas for turn ' + caseId + ' and report completion.',
      responses: ['Completed.'],
      before: async (agent) => {
        const sessionId = sessionIdOfAgent(agent);
        activeSessionId = sessionId;
        const payload = {
          instruction,
          compactIndex: rawCompactIndex,
          compackIndex: rawCompactIndex,
          schemas,
          selectTools: async (givenInstruction, givenIndex) => {
            selectorCalls += 1;
            seenInstruction = givenInstruction;
            seenIndex = givenIndex;
            return [gamma, beta];
          }
        };
        if (sessionId !== null) payload.sessionId = sessionId;
        const submitted = await service.applyInstruction(payload);
        submittedSelected = submitted.selectedNames;
      }
    });

    assert.equal(selectorCalls, 1, 'SelectTools callback runs exactly once in the turn setup');
    assert.deepEqual(seenInstruction, instruction, 'turn selector receives supervisor instruction I');
    assert.deepEqual(seenIndex, minimalCompactIndex, 'turn selector receives only compact index entries');
    assert.ok(Array.isArray(submittedSelected), 'turn submission returns selectedNames');
    assert.equal(submittedSelected.length, 2, 'turn PI contains two tools');
    assert.equal(submittedSelected.includes(beta), true, 'turn PI contains beta');
    assert.equal(submittedSelected.includes(gamma), true, 'turn PI contains gamma');
    assert.equal(submittedSelected.includes(alpha), false, 'turn PI excludes alpha');

    assert.ok(result !== null && typeof result === 'object', 'runTask returns a result object');
    assert.ok(Array.isArray(result.requests), 'runTask returns requests array');
    assert.ok(result.requests.length >= 1, 'real turn issues at least one model request');

    const requestText = collectRequestText(result.requests[0]);
    assert.ok(requestText.includes(betaTag), 'turn request contains beta schema block');
    assert.ok(requestText.includes(gammaTag), 'turn request contains gamma schema block');
    assert.ok(!requestText.includes(alphaTag), 'turn request excludes non-PI alpha schema block');
    assert.ok(requestText.includes(betaField), 'turn request injects beta full schema');
    assert.ok(requestText.includes(gammaField), 'turn request injects gamma full schema');
    assert.ok(!requestText.includes(alphaField), 'turn request excludes non-PI alpha full schema');
    assert.ok(requestText.includes("active='true'"), 'turn request reports active JIT injection');
    assert.ok(requestText.includes("count='2'"), 'turn request reports PI schema count');
    assert.equal(selectorCalls, 1, 'real turn assembly does not re-invoke the selector');
  } finally {
    if (activeSessionId !== null) {
      await service.clear({ sessionId: activeSessionId });
    }
    await service.clear({});
  }
}
