const TOOL_DRAFT = 'within-episode-self-improvement-draft';
const TOOL_CHECK = 'within-episode-self-improvement-check';
const TOOL_PLAN = 'within-episode-self-improvement-plan';

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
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
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

async function toolItem(ctx, assert, toolName, parameters) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(parameters) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(function (entry) {
    return entry.callId === callId;
  });
  assert.ok(hit, 'missing tool result for ' + toolName);
  return hit.result;
}

async function callTool(ctx, assert, toolName, parameters) {
  const item = await toolItem(ctx, assert, toolName, parameters);
  assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'expected tool success: ' + toolName);
  return item.value;
}

function findToolMessage(result, toolName, occurrence, assert) {
  const index = occurrence || 0;
  const calls = result.events.filter(function (event) {
    return event.type === 'tool/call' && event.data && event.data.name === toolName;
  });
  assert.ok(calls.length > index, 'missing tool/call event for ' + toolName);
  const call = calls[index];
  assert.ok(call.data && typeof call.data.callId === 'string' && call.data.callId.length > 0, 'tool/call missing callId for ' + toolName);
  const messages = result.events.filter(function (event) {
    return event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId;
  });
  assert.ok(messages.length > 0, 'missing tool/result for callId ' + call.data.callId);
  const message = messages[0].data.message;
  assert.notEqual(message.isError, true, 'tool result is error for ' + toolName);
  return message;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('withinEpisodeSelfImprovement');
  assert.ok(service && typeof service.setGenerator === 'function', 'withinEpisodeSelfImprovement service must be provided');
  const serviceMethods = [
    'setGenerator',
    'clearGenerator',
    'hasGenerator',
    'submitDraft',
    'submitCheck',
    'getRequestState',
    'getActivePlan',
    'clearRequest',
    'clearSession'
  ];
  for (const methodName of serviceMethods) {
    assert.equal(typeof service[methodName], 'function', 'service method missing: ' + methodName);
  }

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  for (const toolName of [TOOL_DRAFT, TOOL_CHECK, TOOL_PLAN]) {
    assert.ok(definitions.some(function (entry) {
      return entry.name === toolName;
    }), 'registered tool missing: ' + toolName);
  }

  const generatorCalls = [];
  const createdRequests = [];
  let previousGenerator = null;
  const unique = globalThis.crypto.randomUUID();

  try {
    previousGenerator = service.setGenerator(function (input) {
      const context = input.context;
      const priorDraft = input.priorDraft;
      const requestId = input.requestId;
      const iteration = input.iteration;
      generatorCalls.push({
        requestId,
        iteration,
        priorDraftId: priorDraft && typeof priorDraft.id === 'string' ? priorDraft.id : null,
        contextBand: context && typeof context.syntheticPatientBand === 'string' ? context.syntheticPatientBand : null
      });
      return {
        id: 'improved-' + requestId,
        basedOn: priorDraft && priorDraft.id,
        iteration,
        contextBand: context && context.syntheticPatientBand
      };
    });
    assert.equal(service.hasGenerator(), true, 'generator registration should be visible');

    const reqPositive = 'rc-positive-' + unique;
    createdRequests.push(reqPositive);
    const draftPositive = await callTool(ctx, assert, TOOL_DRAFT, {
      requestId: reqPositive,
      context: { syntheticPatientBand: 'X', syntheticRequest: unique },
      draft_plan: { id: 'draft-rc', tasks: ['base'] },
      enable_self_improve: true
    });
    assert.equal(draftPositive.accepted, true, JSON.stringify(draftPositive));
    assert.equal(draftPositive.activeVersion, 1);
    assert.equal(draftPositive.activePlan.id, 'draft-rc');

    const checkPositive = await callTool(ctx, assert, TOOL_CHECK, {
      requestId: reqPositive,
      requiresRefinement: true
    });
    assert.equal(checkPositive.accepted, true, JSON.stringify(checkPositive));
    assert.equal(checkPositive.regenerated, true, JSON.stringify(checkPositive));
    assert.equal(checkPositive.activeVersion, 2);
    assert.equal(checkPositive.activePlan.id, 'improved-' + reqPositive);
    assert.equal(checkPositive.refinement.priorDraftVersion, 1);
    assert.equal(checkPositive.refinement.replacedByVersion, 2);
    assert.equal(checkPositive.refinement.replacesDraft, true);

    const planPositive = await callTool(ctx, assert, TOOL_PLAN, { requestId: reqPositive });
    assert.equal(planPositive.found, true, JSON.stringify(planPositive));
    assert.equal(planPositive.activeVersion, 2);
    assert.equal(planPositive.activePlan.id, 'improved-' + reqPositive);
    assert.equal(planPositive.draftPlan.id, 'draft-rc');
    assert.equal(planPositive.rerunCount, 1);
    assert.equal(planPositive.refinementEvents.length, 1);
    assert.equal(planPositive.refinementEvents[0].priorDraftVersion, 1);
    assert.equal(planPositive.refinementEvents[0].replacedByVersion, 2);
    assert.equal(planPositive.refinementEvents[0].replacesDraft, true);

    const positiveCalls = generatorCalls.filter(function (entry) {
      return entry.requestId === reqPositive;
    });
    assert.equal(positiveCalls.length, 1);
    assert.equal(positiveCalls[0].priorDraftId, 'draft-rc');
    assert.equal(positiveCalls[0].contextBand, 'X');
    assert.equal(positiveCalls[0].iteration, 1);

    const activeFromService = await service.getActivePlan('local', reqPositive);
    assert.ok(activeFromService, 'service getActivePlan should return the active state');
    assert.equal(activeFromService.activeVersion, 2);
    assert.equal(activeFromService.activePlan.id, 'improved-' + reqPositive);
    const stateFromService = service.getRequestState('local', reqPositive);
    assert.ok(stateFromService, 'service getRequestState should return the request state');
    assert.equal(stateFromService.draftPlan.id, 'draft-rc');
    assert.equal(stateFromService.rerunCount, 1);
    assert.equal(stateFromService.refinementEvents.length, 1);

    const reqNegOff = 'rc-negative-off-' + unique;
    createdRequests.push(reqNegOff);
    await callTool(ctx, assert, TOOL_DRAFT, {
      requestId: reqNegOff,
      context: { syntheticPatientBand: 'Y', syntheticRequest: unique },
      draft_plan: { id: 'draft-neg-off', tasks: ['base'] },
      enable_self_improve: false
    });
    const checkNegOff = await callTool(ctx, assert, TOOL_CHECK, {
      requestId: reqNegOff,
      requiresRefinement: true
    });
    assert.equal(checkNegOff.accepted, true, JSON.stringify(checkNegOff));
    assert.equal(checkNegOff.regenerated, false);
    assert.equal(checkNegOff.activeVersion, 1);
    assert.ok(String(checkNegOff.reason || '').includes('enable_self_improve'), JSON.stringify(checkNegOff));
    const planNegOff = await callTool(ctx, assert, TOOL_PLAN, { requestId: reqNegOff });
    assert.equal(planNegOff.activeVersion, 1);
    assert.equal(planNegOff.activePlan.id, 'draft-neg-off');
    assert.equal(planNegOff.rerunCount, 0);
    assert.equal(planNegOff.refinementEvents.length, 0);
    assert.equal(generatorCalls.filter(function (entry) {
      return entry.requestId === reqNegOff;
    }).length, 0);

    const reqNegCheck = 'rc-negative-check-' + unique;
    createdRequests.push(reqNegCheck);
    await callTool(ctx, assert, TOOL_DRAFT, {
      requestId: reqNegCheck,
      context: { syntheticPatientBand: 'Z', syntheticRequest: unique },
      draft_plan: { id: 'draft-neg-check', tasks: ['base'] },
      enable_self_improve: true
    });
    const checkNegCheck = await callTool(ctx, assert, TOOL_CHECK, {
      requestId: reqNegCheck,
      requiresRefinement: false
    });
    assert.equal(checkNegCheck.accepted, true, JSON.stringify(checkNegCheck));
    assert.equal(checkNegCheck.regenerated, false);
    assert.equal(checkNegCheck.activeVersion, 1);
    assert.ok(String(checkNegCheck.reason || '').includes('does not require refinement'), JSON.stringify(checkNegCheck));
    const planNegCheck = await callTool(ctx, assert, TOOL_PLAN, { requestId: reqNegCheck });
    assert.equal(planNegCheck.activeVersion, 1);
    assert.equal(planNegCheck.activePlan.id, 'draft-neg-check');
    assert.equal(planNegCheck.rerunCount, 0);
    assert.equal(generatorCalls.filter(function (entry) {
      return entry.requestId === reqNegCheck;
    }).length, 0);

    const reqMissingSwitch = 'rc-missing-switch-' + unique;
    createdRequests.push(reqMissingSwitch);
    const missingSwitch = await callTool(ctx, assert, TOOL_DRAFT, {
      requestId: reqMissingSwitch,
      context: { syntheticPatientBand: 'M', syntheticRequest: unique },
      draft_plan: { id: 'draft-missing-switch', tasks: ['base'] }
    });
    assert.equal(missingSwitch.accepted, false, JSON.stringify(missingSwitch));
    assert.ok(String(missingSwitch.error || '').includes('enable_self_improve'), JSON.stringify(missingSwitch));

    const invalidItem = await toolItem(ctx, assert, TOOL_CHECK, { requestId: reqPositive });
    assert.equal(invalidItem.isError, true, 'check tool must reject missing requiresRefinement at the schema boundary');
    assert.ok(invalidItem.error && String(invalidItem.error.message || invalidItem.error).length > 0, 'parameter violation must include an error');

    const reqNoGenerator = 'rc-no-generator-' + unique;
    createdRequests.push(reqNoGenerator);
    await callTool(ctx, assert, TOOL_DRAFT, {
      requestId: reqNoGenerator,
      context: { syntheticPatientBand: 'N', syntheticRequest: unique },
      draft_plan: { id: 'draft-no-generator', tasks: ['base'] },
      enable_self_improve: true
    });
    service.clearGenerator();
    assert.equal(service.hasGenerator(), false);
    const checkNoGenerator = await callTool(ctx, assert, TOOL_CHECK, {
      requestId: reqNoGenerator,
      requiresRefinement: true
    });
    assert.equal(checkNoGenerator.accepted, true, JSON.stringify(checkNoGenerator));
    assert.equal(checkNoGenerator.regenerated, false);
    assert.equal(checkNoGenerator.error, 'missing_generator_callback');
    assert.equal(checkNoGenerator.activeVersion, 1);
    const planNoGenerator = await callTool(ctx, assert, TOOL_PLAN, { requestId: reqNoGenerator });
    assert.equal(planNoGenerator.activeVersion, 1);
    assert.equal(planNoGenerator.activePlan.id, 'draft-no-generator');
    assert.equal(planNoGenerator.rerunCount, 0);

    const reqInvalidPlan = 'rc-invalid-plan-' + unique;
    createdRequests.push(reqInvalidPlan);
    service.setGenerator(function () {
      return null;
    });
    await callTool(ctx, assert, TOOL_DRAFT, {
      requestId: reqInvalidPlan,
      context: { syntheticPatientBand: 'I', syntheticRequest: unique },
      draft_plan: { id: 'draft-invalid-plan', tasks: ['base'] },
      enable_self_improve: true
    });
    const checkInvalidPlan = await callTool(ctx, assert, TOOL_CHECK, {
      requestId: reqInvalidPlan,
      requiresRefinement: true
    });
    assert.equal(checkInvalidPlan.accepted, true, JSON.stringify(checkInvalidPlan));
    assert.equal(checkInvalidPlan.regenerated, false);
    assert.equal(checkInvalidPlan.error, 'invalid_generated_plan');
    assert.equal(checkInvalidPlan.activeVersion, 1);
    const planInvalidPlan = await callTool(ctx, assert, TOOL_PLAN, { requestId: reqInvalidPlan });
    assert.equal(planInvalidPlan.activeVersion, 1);
    assert.equal(planInvalidPlan.activePlan.id, 'draft-invalid-plan');
    assert.equal(planInvalidPlan.rerunCount, 0);
    assert.equal(planInvalidPlan.refinementEvents.length, 0);
  } finally {
    for (const requestId of createdRequests) {
      if (typeof service.clearRequest === 'function') service.clearRequest('local', requestId);
    }
    if (typeof previousGenerator === 'function') {
      service.setGenerator(previousGenerator);
    } else {
      service.clearGenerator();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('withinEpisodeSelfImprovement');
  assert.ok(service && typeof service.setGenerator === 'function', 'withinEpisodeSelfImprovement service must be provided');

  const generatorCalls = [];
  const created = [];
  let previousGenerator = null;
  const unique = globalThis.crypto.randomUUID();

  try {
    previousGenerator = service.setGenerator(function (input) {
      const context = input.context;
      const priorDraft = input.priorDraft;
      const requestId = input.requestId;
      const iteration = input.iteration;
      generatorCalls.push({
        requestId,
        iteration,
        priorDraftId: priorDraft && typeof priorDraft.id === 'string' ? priorDraft.id : null,
        contextBand: context && typeof context.syntheticPatientBand === 'string' ? context.syntheticPatientBand : null
      });
      return {
        id: 'improved-' + requestId,
        basedOn: priorDraft && priorDraft.id,
        iteration,
        contextBand: context && context.syntheticPatientBand
      };
    });

    const reqPositive = 'ic-positive-' + unique;
    const positive = await runTask({
      prompt: 'Run the within-episode draft, internal check, and plan tools for synthetic request ' + reqPositive,
      responses: [
        {
          tool: TOOL_DRAFT,
          arguments: {
            requestId: reqPositive,
            context: { syntheticPatientBand: 'X', syntheticRequest: unique },
            draft_plan: { id: 'draft-ic', tasks: ['base'] },
            enable_self_improve: true
          }
        },
        {
          tool: TOOL_CHECK,
          arguments: {
            requestId: reqPositive,
            requiresRefinement: true
          }
        },
        {
          tool: TOOL_PLAN,
          arguments: {
            requestId: reqPositive
          }
        },
        'Synthetic positive within-episode refinement flow completed.'
      ]
    });
    assert.ok(positive && Array.isArray(positive.requests) && positive.requests.length >= 2, 'positive runTask must record at least two requests');

    const draftMessage = findToolMessage(positive, TOOL_DRAFT, 0, assert);
    const draftPayload = unwrap(draftMessage.content);
    assert.equal(draftPayload.accepted, true, JSON.stringify(draftPayload));

    const checkMessage = findToolMessage(positive, TOOL_CHECK, 0, assert);
    const checkPayload = unwrap(checkMessage.content);
    assert.equal(checkPayload.accepted, true, JSON.stringify(checkPayload));

    const planMessage = findToolMessage(positive, TOOL_PLAN, 0, assert);
    const planPayload = unwrap(planMessage.content);
    assert.equal(planPayload.found, true, JSON.stringify(planPayload));
    assert.equal(planPayload.activeVersion, 2);
    assert.equal(planPayload.activePlan.id, 'improved-' + reqPositive);
    assert.equal(planPayload.draftPlan.id, 'draft-ic');
    assert.equal(planPayload.rerunCount, 1);
    assert.equal(planPayload.refinementEvents.length, 1);
    assert.equal(planPayload.refinementEvents[0].priorDraftVersion, 1);
    assert.equal(planPayload.refinementEvents[0].replacedByVersion, 2);
    assert.equal(planPayload.refinementEvents[0].replacesDraft, true);
    if (typeof planPayload.sessionId === 'string') {
      created.push({ sessionId: planPayload.sessionId, requestId: reqPositive });
    }

    const positiveCalls = generatorCalls.filter(function (entry) {
      return entry.requestId === reqPositive;
    });
    assert.equal(positiveCalls.length, 1);
    assert.equal(positiveCalls[0].priorDraftId, 'draft-ic');
    assert.equal(positiveCalls[0].contextBand, 'X');
    assert.equal(positiveCalls[0].iteration, 1);

    const reqNegative = 'ic-negative-' + unique;
    const negative = await runTask({
      prompt: 'Run the within-episode draft, internal check, and plan tools for synthetic request ' + reqNegative,
      responses: [
        {
          tool: TOOL_DRAFT,
          arguments: {
            requestId: reqNegative,
            context: { syntheticPatientBand: 'Y', syntheticRequest: unique },
            draft_plan: { id: 'draft-ic-neg', tasks: ['base'] },
            enable_self_improve: false
          }
        },
        {
          tool: TOOL_CHECK,
          arguments: {
            requestId: reqNegative,
            requiresRefinement: true
          }
        },
        {
          tool: TOOL_PLAN,
          arguments: {
            requestId: reqNegative
          }
        },
        'Synthetic negative within-episode switch-off flow completed.'
      ]
    });
    assert.ok(negative && Array.isArray(negative.requests) && negative.requests.length >= 2, 'negative runTask must record at least two requests');

    const negDraftMessage = findToolMessage(negative, TOOL_DRAFT, 0, assert);
    const negDraftPayload = unwrap(negDraftMessage.content);
    assert.equal(negDraftPayload.accepted, true, JSON.stringify(negDraftPayload));

    const negCheckMessage = findToolMessage(negative, TOOL_CHECK, 0, assert);
    const negCheckPayload = unwrap(negCheckMessage.content);
    assert.equal(negCheckPayload.accepted, true, JSON.stringify(negCheckPayload));

    const negPlanMessage = findToolMessage(negative, TOOL_PLAN, 0, assert);
    const negPlanPayload = unwrap(negPlanMessage.content);
    assert.equal(negPlanPayload.found, true, JSON.stringify(negPlanPayload));
    assert.equal(negPlanPayload.activeVersion, 1);
    assert.equal(negPlanPayload.activePlan.id, 'draft-ic-neg');
    assert.equal(negPlanPayload.draftPlan.id, 'draft-ic-neg');
    assert.equal(negPlanPayload.rerunCount, 0);
    assert.equal(negPlanPayload.refinementEvents.length, 0);
    if (typeof negPlanPayload.sessionId === 'string') {
      created.push({ sessionId: negPlanPayload.sessionId, requestId: reqNegative });
    }

    const negativeCalls = generatorCalls.filter(function (entry) {
      return entry.requestId === reqNegative;
    });
    assert.equal(negativeCalls.length, 0);
  } finally {
    if (created.length > 0 && typeof service.clearRequest === 'function') {
      for (const item of created) {
        service.clearRequest(item.sessionId, item.requestId);
      }
    }
    if (typeof previousGenerator === 'function') {
      service.setGenerator(previousGenerator);
    } else {
      service.clearGenerator();
    }
  }
}
