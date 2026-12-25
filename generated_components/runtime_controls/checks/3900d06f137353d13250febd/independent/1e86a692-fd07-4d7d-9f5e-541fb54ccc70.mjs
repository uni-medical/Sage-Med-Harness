function countOccurrences(text, fragment) {
  if (typeof text !== 'string' || typeof fragment !== 'string' || fragment.length === 0) return 0;
  return text.split(fragment).length - 1;
}

function findSchemaProps(value, depth = 0, seen = new Set()) {
  if (value === null || value === undefined || depth > 7) return [];
  if (typeof value === 'string') {
    try {
      return findSchemaProps(JSON.parse(value), depth + 1, seen);
    } catch {
      return [];
    }
  }
  if (typeof value !== 'object') return [];
  if (seen.has(value)) return [];
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findSchemaProps(item, depth + 1, seen);
      if (found.length > 0) return found;
    }
    return [];
  }
  if (value.properties && typeof value.properties === 'object' && !Array.isArray(value.properties)) {
    const keys = Object.keys(value.properties);
    if (keys.length > 0) return keys;
  }
  for (const key of Object.keys(value)) {
    const found = findSchemaProps(value[key], depth + 1, seen);
    if (found.length > 0) return found;
  }
  return [];
}

function resolveStepFields(defs) {
  let stepDef = null;
  if (Array.isArray(defs)) {
    stepDef = defs.find((entry) => entry && (
      entry.name === 'medpao_self_correction_step'
      || (entry.function && entry.function.name === 'medpao_self_correction_step')
    ));
  }
  let props = [];
  if (stepDef) props = findSchemaProps(stepDef);
  if (props.length === 0) props = findSchemaProps(defs);
  let raw = '';
  try {
    raw = JSON.stringify(defs);
  } catch {
    raw = '';
  }
  const sectionMatch = raw.match(/\\?"([A-Za-z0-9_]*pancySections)\\?"/i);
  const markerMatch = raw.match(/\\?"([A-Za-z0-9_]*pancy)\\?"/i);
  const marker = props.find((key) => /^dis.*pancy$/i.test(key) && !/Sections$/i.test(key))
    || (markerMatch(markerMatch))
    || 'disprepancy';
  const sections = props.find((key) => /^dis.*pancySections$/i.test(key))
    || props.find((key) => /Sections$/i.test(key))
    || (sectionMatch ? sectionMatch[1] : null)
    || 'discrepancySections';
  return { marker, sections };
}

function markerMatch(match) {
  return match ? match[1] : null;
}

function buildStepArgs(fields, values) {
  const args = {
    loopId: values.loopId,
    reportText: values.reportText,
    targetConcepts: values.targetConcepts,
    currentFindings: values.currentFindings,
    iterationCount: values.iterationCount
  };
  args[fields.marker] = values.discrepancy;
  args[fields.sections] = values.discrepancySections;
  return args;
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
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
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

function extractToolPayload(events, toolName, assert) {
  const call = events.find((event) => event.type === 'tool/call' && event.data && event.data.name === toolName);
  assert.ok(call && call.data && typeof call.data.callId === 'string' && call.data.callId.length > 0, 'missing tool call for ' + toolName);
  const message = events.find((event) => (
    event.type === 'tool/result'
    && event.data
    && event.data.message
    && event.data.message.toolCallId === call.data.callId
  ))?.data?.message;
  assert.ok(message, 'missing tool result for ' + toolName);
  assert.notEqual(message.isError, true, 'tool ' + toolName + ' returned protocol error');
  return decodeToolPayload(message.content);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const token = globalThis.crypto.randomUUID();
  const handles = [];
  try {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
    assert.ok(defs.some((entry) => entry && entry.name === 'medpao_self_correction_config'), 'config tool must be registered');
    assert.ok(defs.some((entry) => entry && entry.name === 'medpao_self_correction_step'), 'step tool must be registered');
    const fields = resolveStepFields(defs);
    const signal = new AbortController().signal;

    const created = await ctx.agents.create({ sessionId: 'medpao-self-correction-' + token });
    handles.push(created);
    const agent = created?.agent;
    assert.ok(agent, 'agent creation must return an agent');
    const sessionId = typeof agent.session?.id === 'string' && agent.session.id.length > 0
      ? agent.session.id
      : agent.id;
    assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'agent must expose a session id');

    const readHit = (batch, callId) => {
      assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain results');
      const hit = batch.results.find((entry) => entry && entry.callId === callId);
      assert.ok(hit, 'missing tool result for ' + callId);
      const item = hit.result;
      assert.ok(item, 'missing tool result item for ' + callId);
      assert.equal(item.isError, false, item.error?.message);
      return item.value;
    };

    const executeSingle = async (callId, toolName, args, targetAgent = agent) => {
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify(args)
        }],
        signal,
        agent: targetAgent
      });
      return readHit(batch, callId);
    };

    const readSessionText = async (targetSessionId) => JSON.stringify(await ctx.sessionQuery.readSession(targetSessionId));

    const loopId = 'loop-' + token;
    const sectionA = 'section-a-' + token;
    const sectionB = 'section-b-' + token;
    const baseData = {
      loopId,
      reportText: 'synthetic report text ' + token,
      targetConcepts: ['concept-a-' + token, 'concept-b-' + token],
      currentFindings: ['concept-a-' + token],
      discrepancy: true,
      discrepancySections: [sectionA, sectionB],
      iterationCount: 0
    };

    const blockedBeforeConfig = await executeSingle(
      'step-before-config-' + token,
      'medpao_self_correction_step',
      buildStepArgs(fields, baseData)
    );
    assert.equal(blockedBeforeConfig.action, 'blocked', 'without configured loopLimit the step must block');
    assert.equal(blockedBeforeConfig.triggered, false);
    assert.equal(blockedBeforeConfig.delivered, false);
    assert.equal(blockedBeforeConfig.reason, 'missing_or_invalid_loop_limit');
    assert.equal(blockedBeforeConfig.missingConfig, 'loopLimit');
    let sessionText = await readSessionText(sessionId);
    assert.equal(countOccurrences(sessionText, 'Re-Plan/Act'), 0, 'blocked step must not append a rewrite prompt');

    const configured = await executeSingle(
      'config-' + token,
      'medpao_self_correction_config',
      { loopLimit: 2, sessionId }
    );
    assert.equal(configured.ok, true, 'configuring session loopLimit must succeed');
    assert.equal(configured.scope, 'session');
    assert.equal(configured.sessionId, sessionId);
    assert.equal(configured.loopLimit, 2);

    const step1 = await executeSingle(
      'step-1-' + token,
      'medpao_self_correction_step',
      buildStepArgs(fields, baseData)
    );
    assert.equal(step1.action, 'replan_act');
    assert.equal(step1.triggered, true);
    assert.equal(step1.delivered, true);
    assert.equal(step1.handedBack, false);
    assert.equal(step1.iterationCount, 0);
    assert.equal(step1.nextIteration, 1);
    assert.ok(typeof step1.prompt === 'string' && step1.prompt.length > 0, 'rewrite prompt must be non-empty');
    assert.ok(step1.prompt.includes(sectionA), 'rewrite prompt must target the first discrepant section');
    assert.ok(step1.prompt.includes(sectionB), 'rewrite prompt must target the second discrepant section');
    sessionText = await readSessionText(sessionId);
    assert.ok(sessionText.includes(step1.prompt), 'appended rewrite prompt must appear in the session');
    const promptCount1 = countOccurrences(sessionText, step1.prompt);
    assert.ok(promptCount1 >= 1, 'first unresolved step must append the rewrite prompt');

    const step2 = await executeSingle(
      'step-2-' + token,
      'medpao_self_correction_step',
      buildStepArgs(fields, baseData)
    );
    assert.equal(step2.action, 'replan_act');
    assert.equal(step2.triggered, true);
    assert.equal(step2.delivered, true);
    assert.equal(step2.iterationCount, 1);
    assert.equal(step2.nextIteration, 2);
    const sessionText2 = await readSessionText(sessionId);
    const promptCount2 = countOccurrences(sessionText2, step1.prompt);
    assert.ok(promptCount2 > promptCount1, 'second unresolved step below loopLimit must append another rewrite prompt');

    const step3 = await executeSingle(
      'step-3-' + token,
      'medpao_self_correction_step',
      buildStepArgs(fields, baseData)
    );
    assert.equal(step3.action, 'handback');
    assert.equal(step3.triggered, false);
    assert.equal(step3.delivered, false);
    assert.equal(step3.handedBack, true);
    assert.equal(step3.iterationCount, 2);
    assert.equal(step3.reason, 'iteration_limit');
    const sessionText3 = await readSessionText(sessionId);
    assert.equal(
      countOccurrences(sessionText3, step1.prompt),
      promptCount2,
      'when iteration limit is reached no new rewrite prompt may be appended'
    );

    const noDiscrepancyData = {
      loopId: 'loop-none-' + token,
      reportText: 'synthetic report text without discrepancy ' + token,
      targetConcepts: ['concept-a-' + token],
      currentFindings: [],
      discrepancy: false,
      discrepancySections: ['section-none-' + token],
      iterationCount: 0
    };
    const stepNoDiscrepancy = await executeSingle(
      'step-none-' + token,
      'medpao_self_correction_step',
      buildStepArgs(fields, noDiscrepancyData)
    );
    assert.equal(stepNoDiscrepancy.action, 'handback');
    assert.equal(stepNoDiscrepancy.triggered, false);
    assert.equal(stepNoDiscrepancy.delivered, false);
    assert.equal(stepNoDiscrepancy.reason, 'no_discrepancy');
    assert.equal(
      countOccurrences(await readSessionText(sessionId), step1.prompt),
      promptCount2,
      'without discrepancy no rewrite prompt may be appended'
    );

    const coveredData = {
      loopId: 'loop-covered-' + token,
      reportText: 'synthetic report text with covered concepts ' + token,
      targetConcepts: ['concept-a-' + token, 'concept-b-' + token],
      currentFindings: ['concept-a-' + token, 'concept-b-' + token],
      discrepancy: true,
      discrepancySections: ['section-covered-' + token],
      iterationCount: 0
    };
    const stepCovered = await executeSingle(
      'step-covered-' + token,
      'medpao_self_correction_step',
      buildStepArgs(fields, coveredData)
    );
    assert.equal(stepCovered.action, 'handback');
    assert.equal(stepCovered.triggered, false);
    assert.equal(stepCovered.delivered, false);
    assert.equal(stepCovered.reason, 'target_covered');
    assert.equal(
      countOccurrences(await readSessionText(sessionId), step1.prompt),
      promptCount2,
      'when target concepts are covered no rewrite prompt may be appended'
    );

    const emptySectionsData = {
      loopId: 'loop-empty-sections-' + token,
      reportText: 'synthetic report text with empty sections ' + token,
      targetConcepts: ['concept-a-' + token],
      currentFindings: [],
      discrepancy: true,
      discrepancySections: [],
      iterationCount: 0
    };
    const stepEmptySections = await executeSingle(
      'step-empty-sections-' + token,
      'medpao_self_correction_step',
      buildStepArgs(fields, emptySectionsData)
    );
    assert.equal(stepEmptySections.action, 'blocked');
    assert.equal(stepEmptySections.triggered, false);
    assert.equal(stepEmptySections.delivered, false);
    assert.equal(
      countOccurrences(await readSessionText(sessionId), step1.prompt),
      promptCount2,
      'blocked step with empty discrepancy sections must not append a rewrite prompt'
    );

    const otherSessionId = 'medpao-self-correction-other-' + token;
    const otherCreated = await ctx.agents.create({ sessionId: otherSessionId });
    handles.push(otherCreated);
    const otherAgent = otherCreated?.agent;
    assert.ok(otherAgent, 'second agent creation must return an agent');
    const actualOtherSessionId = typeof otherAgent.session?.id === 'string' && otherAgent.session.id.length > 0
      ? otherAgent.session.id
      : otherAgent.id;
    const otherData = {
      loopId: 'loop-other-' + token,
      reportText: 'synthetic report text for other session ' + token,
      targetConcepts: ['concept-other-' + token],
      currentFindings: [],
      discrepancy: true,
      discrepancySections: ['section-other-' + token],
      iterationCount: 0
    };
    const otherStep = await executeSingle(
      'step-other-' + token,
      'medpao_self_correction_step',
      buildStepArgs(fields, otherData),
      otherAgent
    );
    assert.equal(otherStep.action, 'blocked', 'session-scoped loopLimit must not leak to another session');
    assert.equal(otherStep.triggered, false);
    assert.equal(otherStep.delivered, false);
    assert.equal(otherStep.reason, 'missing_or_invalid_loop_limit');
    assert.equal(otherStep.missingConfig, 'loopLimit');
    assert.equal(
      countOccurrences(await readSessionText(actualOtherSessionId), 'Re-Plan/Act'),
      0,
      'blocked step in another session must not append a rewrite prompt'
    );
  } finally {
    for (let index = handles.length - 1; index >= 0; index -= 1) {
      const handle = handles[index];
      if (handle && typeof handle.dispose === 'function') await handle.dispose();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const token = globalThis.crypto.randomUUID();
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
  assert.ok(defs.some((entry) => entry && entry.name === 'medpao_self_correction_config'), 'config tool must be registered');
  assert.ok(defs.some((entry) => entry && entry.name === 'medpao_self_correction_step'), 'step tool must be registered');
  const fields = resolveStepFields(defs);
  const sectionToken = 'section-turn-' + token;
  const stepArgs = buildStepArgs(fields, {
    loopId: 'loop-turn-' + token,
    reportText: 'synthetic report text for real turn ' + token,
    targetConcepts: ['concept-turn-' + token],
    currentFindings: [],
    discrepancy: true,
    discrepancySections: [sectionToken],
    iterationCount: 0
  });

  const result = await runTask({
    prompt: 'Please configure the self-correction loop limit and execute one self-correction checker step.',
    responses: [
      {
        tool: 'medpao_self_correction_config',
        arguments: { loopLimit: 1 }
      },
      {
        tool: 'medpao_self_correction_step',
        arguments: stepArgs
      },
      '完成'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');
  assert.ok(result.requests.length >= 2, 'real agent turn must produce at least two requests');

  const configPayload = extractToolPayload(result.events, 'medpao_self_correction_config', assert);
  assert.ok(configPayload && typeof configPayload === 'object', 'config tool result must be an object');
  assert.equal(configPayload.ok, true);
  assert.equal(configPayload.scope, 'host');
  assert.equal(configPayload.loopLimit, 1);

  const stepPayload = extractToolPayload(result.events, 'medpao_self_correction_step', assert);
  assert.ok(stepPayload && typeof stepPayload === 'object', 'step tool result must be an object');
  assert.equal(stepPayload.action, 'replan_act');
  assert.equal(stepPayload.triggered, true);
  assert.equal(stepPayload.delivered, true);
  assert.equal(stepPayload.nextIteration, 1);
  assert.ok(typeof stepPayload.prompt === 'string' && stepPayload.prompt.includes(sectionToken), 'real turn rewrite prompt must target the discrepant section');
}
