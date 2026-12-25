export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get is required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble is required');

  const service = ctx.reflect.get('medMissingVarFill');
  assert.ok(
    service &&
    typeof service.setInputs === 'function' &&
    typeof service.evaluate === 'function' &&
    typeof service.clear === 'function',
    'medMissingVarFill service must expose setInputs, evaluate and clear'
  );

  const suffix = String(globalThis.crypto.randomUUID()).replace(/[^a-zA-Z0-9]/g, '');
  const missingVar = 'runtime_missing_' + suffix;
  const determinedVar = 'runtime_determined_' + suffix;
  const unknownVar = 'runtime_unmapped_' + suffix;
  const invalidVar = 'runtime_invalid_' + suffix;
  const scopedSession = 'runtime_session_' + suffix;
  const scopedVar = 'runtime_scoped_' + suffix;
  const defaultVal = 'synthetic_negative_default_' + suffix;
  const knownVal = 'synthetic_determined_' + suffix;
  const overwriteSentinel = 'synthetic_must_not_overwrite_' + suffix;
  const scopedDefault = 'synthetic_scoped_default_' + suffix;

  service.clear('default');

  try {
    const before = await ctx.systemPrompt.assemble({});
    const beforeText = assembledText(before);
    assert.ok(!beforeText.includes(missingVar), 'clean state must not expose a missing variable');
    assert.ok(!beforeText.includes(defaultVal), 'clean state must not expose a default value');

    const fillResult = service.setInputs({
      required: [missingVar, determinedVar],
      determined: [{ name: determinedVar, value: knownVal }],
      negativeDefaultMap: {
        [missingVar]: defaultVal,
        [determinedVar]: overwriteSentinel
      }
    });

    assert.ok(fillResult && isRecord(fillResult.decisionInput), 'setInputs must return decisionInput');
    assert.ok(Array.isArray(fillResult.filled) && fillResult.filled.length === 1, 'exactly one missing required variable must be filled');
    assert.equal(fillResult.filled[0].name, missingVar);
    assert.equal(fillResult.filled[0].value, defaultVal);
    assert.ok(Array.isArray(fillResult.unresolved) && fillResult.unresolved.length === 0, 'mapped missing variable must not be unresolved');
    assert.equal(fillResult.decisionInput[missingVar], defaultVal);
    assert.equal(fillResult.decisionInput[determinedVar], knownVal);
    assert.equal(hasOwn(fillResult.decisionInput, missingVar), true);

    const evaluated = service.evaluate('default');
    assert.ok(evaluated && isRecord(evaluated.decisionInput), 'evaluate must read stored fill state');
    assert.equal(evaluated.decisionInput[missingVar], defaultVal);
    assert.equal(evaluated.decisionInput[determinedVar], knownVal);
    assert.ok(Array.isArray(evaluated.filled) && evaluated.filled.length === 1, 'evaluated fill result must match current state');

    const after = await ctx.systemPrompt.assemble({});
    const afterText = assembledText(after);
    assert.ok(afterText.includes('[medMissingVarFill]'), 'assembled prompt must contain the plugin fill section');
    assert.ok(afterText.includes(missingVar), 'assembled prompt must expose the filled missing variable');
    assert.ok(afterText.includes(defaultVal), 'assembled prompt must expose the external default value');
    assert.ok(afterText.includes(determinedVar), 'assembled prompt must expose determined variables');
    assert.ok(afterText.includes(knownVal), 'assembled prompt must preserve determined variable values');
    assert.ok(afterText !== beforeText, 'assembled prompt must change after conservative fill');

    const unmappedResult = service.setInputs({
      required: [unknownVar],
      determined: [],
      negativeDefaultMap: {}
    });

    assert.ok(Array.isArray(unmappedResult.filled) && unmappedResult.filled.length === 0, 'unmapped variable must not be filled');
    assert.ok(Array.isArray(unmappedResult.unresolved) && unmappedResult.unresolved.length === 1, 'unmapped variable must be unresolved');
    assert.equal(unmappedResult.unresolved[0], unknownVar);
    assert.equal(hasOwn(unmappedResult.decisionInput, unknownVar), false, 'unmapped variable must not be fabricated into decisionInput');
    assert.equal(Object.keys(unmappedResult.decisionInput).length, 0);

    const afterUnmapped = await ctx.systemPrompt.assemble({});
    const afterUnmappedText = assembledText(afterUnmapped);
    assert.ok(afterUnmappedText.includes(unknownVar), 'unresolved variable must remain visible in prompt state');
    assert.ok(afterUnmappedText.includes('未提供外部负向默认映射'), 'prompt must state that no external negative default was provided');
    assert.ok(!afterUnmappedText.includes(missingVar), 'previous fill state must not remain after state replacement');
    assert.ok(!afterUnmappedText.includes(defaultVal), 'previous default must not remain after state replacement');

    service.clear('default');
    assert.equal(service.evaluate('default'), null, 'clear must remove stored state');

    let missingMapThrew = false;
    try {
      service.setInputs({
        required: [invalidVar],
        determined: []
      });
    } catch (error) {
      missingMapThrew = true;
      const message = error && error.message ? String(error.message) : String(error);
      assert.match(message, /negativeDefaultMap/);
    }
    assert.ok(missingMapThrew, 'missing negativeDefaultMap must throw');
    assert.equal(service.evaluate('default'), null, 'rejected input must not write state');

    const afterInvalid = await ctx.systemPrompt.assemble({});
    const afterInvalidText = assembledText(afterInvalid);
    assert.ok(!afterInvalidText.includes(invalidVar), 'rejected input must not reach assembled prompt');

    service.clear(scopedSession);
    try {
      const scopedResult = service.setInputs({
        sessionId: scopedSession,
        required: [scopedVar],
        determined: [],
        negativeDefaultMap: { [scopedVar]: scopedDefault }
      });
      assert.equal(scopedResult.decisionInput[scopedVar], scopedDefault);
      const scopedEval = service.evaluate(scopedSession);
      assert.ok(scopedEval && scopedEval.decisionInput[scopedVar] === scopedDefault, 'session-scoped state must be independently evaluable');
      assert.equal(service.evaluate('default'), null, 'session-scoped state must not leak into default scope');
      service.clear(scopedSession);
      assert.equal(service.evaluate(scopedSession), null, 'clear(sessionId) must remove only that scoped state');
    } finally {
      service.clear(scopedSession);
    }
  } finally {
    service.clear('default');
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get is required');
  assert.ok(typeof runTask === 'function', 'runTask is required');

  const service = ctx.reflect.get('medMissingVarFill');
  assert.ok(
    service &&
    typeof service.setInputs === 'function' &&
    typeof service.evaluate === 'function' &&
    typeof service.clear === 'function',
    'medMissingVarFill service must be available'
  );

  const suffix = String(globalThis.crypto.randomUUID()).replace(/[^a-zA-Z0-9]/g, '');
  const missingVar = 'integration_missing_' + suffix;
  const determinedVar = 'integration_determined_' + suffix;
  const defaultVal = 'synthetic_integration_negative_default_' + suffix;
  const knownVal = 'synthetic_integration_determined_' + suffix;
  const overwriteSentinel = 'synthetic_integration_must_not_overwrite_' + suffix;

  let activeScope = null;

  try {
    const controlResult = await runTask({
      prompt: '请完成本次合成验收回合，并回复简短确认。',
      responses: ['已确认。']
    });

    assert.ok(controlResult && Array.isArray(controlResult.requests), 'runTask must return requests');
    assert.ok(controlResult.requests.length >= 1, 'control turn must issue at least one model request');
    assert.ok(controlResult.requests[0] && Array.isArray(controlResult.requests[0].messages), 'request must expose messages');
    const controlText = requestText(controlResult.requests[0]);
    assert.ok(!controlText.includes(missingVar), 'control turn without fill state must not inject the missing variable');
    assert.ok(!controlText.includes(defaultVal), 'control turn without fill state must not inject the default value');

    const activeResult = await runTask({
      prompt: '请完成本次合成验收回合，并回复简短确认。',
      responses: ['已确认。'],
      before: (agent) => {
        activeScope = scopeFromAgent(agent);
        assert.ok(activeScope, 'before(agent) must expose the agent session identifier');
        service.clear(activeScope);

        const fill = service.setInputs({
          sessionId: activeScope,
          required: [missingVar, determinedVar],
          determined: [{ name: determinedVar, value: knownVal }],
          negativeDefaultMap: {
            [missingVar]: defaultVal,
            [determinedVar]: overwriteSentinel
          }
        });

        assert.ok(fill && isRecord(fill.decisionInput), 'before hook fill must produce decisionInput');
        assert.ok(Array.isArray(fill.filled) && fill.filled.length === 1, 'before hook must fill the mapped missing variable');
        assert.equal(fill.filled[0].name, missingVar);
        assert.equal(fill.filled[0].value, defaultVal);
        assert.equal(fill.decisionInput[missingVar], defaultVal);
        assert.equal(fill.decisionInput[determinedVar], knownVal);

        const stored = service.evaluate(activeScope);
        assert.ok(stored && isRecord(stored.decisionInput), 'active session state must be stored');
        assert.equal(stored.decisionInput[missingVar], defaultVal);
        assert.equal(stored.decisionInput[determinedVar], knownVal);
      }
    });

    assert.ok(activeResult && Array.isArray(activeResult.requests), 'active runTask must return requests');
    assert.ok(activeResult.requests.length >= 1, 'active turn must issue at least one model request');
    assert.ok(activeResult.requests[0] && Array.isArray(activeResult.requests[0].messages), 'active request must expose messages');
    const activeText = requestText(activeResult.requests[0]);
    assert.ok(activeText.includes('[medMissingVarFill]'), 'active turn must inject the plugin section into the model request');
    assert.ok(activeText.includes(missingVar), 'active turn must expose the filled missing variable in the model request');
    assert.ok(activeText.includes(defaultVal), 'active turn must expose the external default value in the model request');
    assert.ok(activeText.includes(determinedVar), 'active turn must expose determined variables in the model request');
    assert.ok(activeText.includes(knownVal), 'active turn must preserve determined values in the model request');
    assert.ok(activeText !== controlText, 'active and control model requests must differ after fill');
  } finally {
    if (activeScope) service.clear(activeScope);
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function flattenText(value, depth = 0, seen = new Set()) {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object') return '';
  if (depth > 8) return '';
  if (seen.has(value)) return '';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => flattenText(item, depth + 1, seen)).join('\n');
  }

  const parts = [];
  if (typeof value.text === 'string') parts.push(value.text);
  if (typeof value.content === 'string') parts.push(value.content);
  if (Array.isArray(value.content)) parts.push(flattenText(value.content, depth + 1, seen));

  if (parts.length === 0) {
    for (const key of Object.keys(value)) {
      parts.push(flattenText(value[key], depth + 1, seen));
    }
  }

  return parts.join('\n');
}

function assembledText(assembled) {
  if (!assembled || typeof assembled !== 'object') return flattenText(assembled, 0, new Set());
  const seen = new Set();
  return [
    flattenText(assembled.sections, 0, seen),
    flattenText(assembled.contexts, 0, seen)
  ].join('\n');
}

function requestText(request) {
  if (!request) return '';
  if (isRecord(request) && Array.isArray(request.messages)) {
    return flattenText(request.messages, 0, new Set());
  }
  return flattenText(request, 0, new Set());
}

function scopeFromAgent(agent) {
  if (agent && typeof agent.sessionId === 'string' && agent.sessionId.length > 0) return agent.sessionId;
  if (agent && agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) return agent.session.id;
  return null;
}
