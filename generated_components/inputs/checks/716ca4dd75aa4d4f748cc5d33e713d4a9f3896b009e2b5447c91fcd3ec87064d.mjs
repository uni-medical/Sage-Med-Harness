export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uniq = globalThis.crypto.randomUUID();
  const taskId = 'ctxmem-task-' + uniq;
  const instanceId = 'ctxmem-instance-' + uniq;
  const rawAlpha = 'local-alpha-' + uniq;
  const rawBeta = 'local-beta-' + uniq;
  const mergeReason = 'local-merged-reason-' + uniq;
  const rejectedReason = 'local-rejected-reason-' + uniq;
  const toolName = 'care-ctx-memory-tool';

  const rubrics = {
    states: [
      { id: 'S0', semantics: 'unit low', evidenceRequirements: ['alpha', 'beta'] },
      { id: 'S1', semantics: 'unit high', evidenceRequirements: ['alpha', 'gamma'] }
    ],
    transitionStructure: { edges: [{ from: 'S0', to: 'S1' }] }
  };

  const collectText = (value, seen, out) => {
    if (typeof value === 'string') {
      out.push(value);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    for (const key of Object.keys(value)) {
      collectText(value[key], seen, out);
    }
  };

  const assembleText = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const out = [];
    collectText(assembled, new Set(), out);
    return out.join('\n');
  };

  const execute = async (args) => {
    const callId = 'ctxmem-call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new globalThis.AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain results for ' + args.operation);
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result not found for ' + args.operation);
    const item = hit.result;
    assert.ok(item, 'tool result payload missing for ' + args.operation);
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed: ' + args.operation);
    return item.value;
  };

  try {
    const before = await assembleText();
    assert.ok(!before.includes(taskId), 'new task must not be present before loading');

    let res = await execute({ operation: 'loadRubric', taskId, rubric: rubrics });
    assert.equal(res.ok, true, res.reason);
    assert.deepEqual(res.stateIds, ['S0', 'S1'], 'rubric state order must be preserved');

    const changedRubrics = { states: rubrics.states, transitionStructure: { edges: [] } };
    res = await execute({ operation: 'loadRubric', taskId, rubric: changedRubrics });
    assert.equal(res.ok, false, 'changing a task rubrics schema must be rejected');

    res = await execute({
      operation: 'initInstance',
      taskId,
      instanceId,
      initialCategory: 'S0',
      observedValues: { alpha: rawAlpha }
    });
    assert.equal(res.ok, true, res.reason);
    const initCtx = res.context;
    assert.equal(initCtx.initialCategory, 'S0', 'initial category must be bound');
    assert.equal(initCtx.currentCategory, 'S0', 'current category must start at the initial category');
    assert.deepEqual(initCtx.availableFeatureTypes, ['alpha'], 'available feature types must reflect local observations');
    assert.deepEqual(initCtx.selectedFeatures, [], 'features are selected only by selectFeatures');
    assert.equal(initCtx.localEvidence.alpha, rawAlpha, 'local evidence must retain the observed value');
    assert.equal(initCtx.updates.length, 0, 'no update trace before a category change');

    const afterInit = await assembleText();
    assert.ok(afterInit.includes(taskId), 'initialized instance must appear in assembled prompt context');
    assert.ok(
      afterInit.includes('localEvidence: ' + JSON.stringify({ alpha: rawAlpha })),
      'local prompt context must expose local evidence after initInstance'
    );
    assert.ok(afterInit.includes('initialCategory: S0'), 'local prompt context must expose the initial category');

    res = await execute({
      operation: 'initInstance',
      taskId,
      instanceId,
      initialCategory: 'S0',
      observedValues: { alpha: 'ignored-' + uniq }
    });
    assert.equal(res.ok, false, 'duplicate instance id must be rejected');

    res = await execute({ operation: 'getContext', taskId, instanceId });
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.context.localEvidence.alpha, rawAlpha, 'rejected duplicate must not overwrite local values');
    assert.deepEqual(res.context.availableFeatureTypes, ['alpha'], 'rejected duplicate must not add feature types');

    res = await execute({ operation: 'selectFeatures', taskId, instanceId });
    assert.equal(res.ok, true, res.reason);
    assert.deepEqual(res.selectedFeatures, ['beta'], 'S0 requires alpha and beta; with only alpha observed, beta is missing');
    assert.deepEqual(res.context.selectedFeatures, ['beta'], 'selected features must be stored in context');

    const beforeEvidence = await assembleText();
    assert.ok(!beforeEvidence.includes(rawBeta), 'unrecorded evidence must not appear in prompt');
    assert.ok(
      beforeEvidence.includes('selectedFeatures: ' + JSON.stringify(['beta'])),
      'selected pending features must be exposed in prompt'
    );

    res = await execute({ operation: 'recordEvidence', taskId, instanceId, evidence: { beta: rawBeta } });
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.context.localEvidence.alpha, rawAlpha, 'prior local evidence must be preserved');
    assert.equal(res.context.localEvidence.beta, rawBeta, 'new local evidence must be recorded');
    assert.deepEqual(res.context.selectedFeatures, [], 'recording beta satisfies all S0 evidence requirements');
    assert.deepEqual(res.context.availableFeatureTypes, ['alpha', 'beta'], 'available feature types must include newly recorded beta');

    const afterEvidence = await assembleText();
    assert.ok(
      afterEvidence.includes('localEvidence: ' + JSON.stringify({ alpha: rawAlpha, beta: rawBeta })),
      'recorded evidence must change the assembled prompt'
    );

    res = await execute({ operation: 'buildRemoteView', taskId, instanceId });
    assert.equal(res.ok, true, res.reason);
    const view = res.view;
    assert.deepEqual(
      [...Object.keys(view)].sort(),
      ['availableFeatureTypes', 'currentCategory', 'transitionStructure'],
      'remote abstract view must expose only category, feature types and rubric-level transition structure'
    );
    assert.equal(view.currentCategory, 'S0', 'remote abstract view category mismatch');
    assert.deepEqual(view.availableFeatureTypes, ['alpha', 'beta'], 'remote abstract view feature types mismatch');
    assert.deepEqual(
      view.transitionStructure,
      { edges: [{ from: 'S0', to: 'S1' }] },
      'remote abstract view must carry the loaded transition structure'
    );
    const viewText = JSON.stringify(view);
    assert.ok(!viewText.includes(rawAlpha), 'remote abstract view must not contain raw alpha');
    assert.ok(!viewText.includes(rawBeta), 'remote abstract view must not contain raw beta');

    res = await execute({
      operation: 'applyGuidance',
      taskId,
      instanceId,
      guidace: { candidateStateIds: [] },
      localRecompute: {
        category: 'S1',
        reason: rejectedReason,
        evidenceFeatureTypes: ['beta']
      }
    });
    assert.equal(res.ok, false, 'unguided transition must be rejected');
    assert.equal(res.merged, false, 'unguided transition must not merge');
    assert.equal(res.context.currentCategory, 'S0', 'rejected unguided merge must keep current category');
    assert.equal(res.context.updates.length, 0, 'rejected unguided merge must not append update trace');
    assert.equal(res.context.reason, '', 'rejected unguided merge must not change rationale');
    const afterRejectA = await assembleText();
    assert.ok(afterRejectA.includes('updatedCategory: S0'), 'rejected transition must not update prompt category');

    res = await execute({
      operation: 'applyGuidance',
      taskId,
      instanceId,
      guidace: { candidateStateIds: ['S1'] },
      localRecompute: {
        category: 'S1',
        reason: rejectedReason,
        evidenceFeatureTypes: ['gamma']
      }
    });
    assert.equal(res.ok, false, 'transition citing absent local evidence must be rejected');
    assert.equal(res.merged, false, 'transition citing absent local evidence must not merge');
    assert.equal(res.context.currentCategory, 'S0', 'evidence-ungrounded merge must keep current category');
    assert.equal(res.context.updates.length, 0, 'evidence-ungrounded merge must not append update trace');

    res = await execute({
      operation: 'applyGuidance',
      taskId,
      instanceId,
      guidace: { candidateStateIds: ['S1'] },
      localRecompute: {
        category: 'S1',
        reason: mergeReason,
        evidenceFeatureTypes: ['beta']
      }
    });
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.merged, true, 'guided transition grounded in local evidence must merge');
    const mergedCtx = res.context;
    assert.equal(mergedCtx.initialCategory, 'S0', 'initial category must remain in updated context');
    assert.equal(mergedCtx.currentCategory, 'S1', 'merged context must update current category');
    assert.equal(mergedCtx.reason, mergeReason, 'merged context must retain updated rationale');
    assert.equal(mergedCtx.updates.length, 1, 'one category update must be accumulated');
    assert.deepEqual(
      mergedCtx.updates,
      [{ from: 'S0', to: 'S1', reason: mergeReason }],
      'update trace mismatch'
    );
    assert.deepEqual(mergedCtx.selectedFeatures, [], 'category update must clear pending selected features');
    assert.equal(mergedCtx.trace.initialCategory, 'S0', 'trace must retain initial category');
    assert.equal(mergedCtx.trace.updatedCategory, 'S1', 'trace must retain updated category');
    assert.equal(mergedCtx.trace.reason, mergeReason, 'trace must retain updated rationale');
    assert.deepEqual(
      mergedCtx.trace.updates,
      [{ from: 'S0', to: 'S1', reason: mergeReason }],
      'trace updates mismatch'
    );
    const traceText = JSON.stringify(mergedCtx.trace);
    assert.ok(traceText.includes(rawAlpha), 'trace must include acquired local evidence alpha');
    assert.ok(traceText.includes(rawBeta), 'trace must include acquired local evidence beta');

    const afterMerge = await assembleText();
    assert.ok(afterMerge.includes('initialCategory: S0'), 'assembled prompt must expose initial category');
    assert.ok(afterMerge.includes('updatedCategory: S1'), 'assembled prompt must reflect updated category');
    assert.ok(afterMerge.includes('reason: ' + mergeReason), 'assembled prompt must reflect updated rationale');
    assert.ok(
      afterMerge.includes('localEvidence: ' + JSON.stringify({ alpha: rawAlpha, beta: rawBeta })),
      'assembled prompt must expose local evidence after merge'
    );

    res = await execute({ operation: 'getContext', taskId, instanceId });
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.context.currentCategory, 'S1', 'getContext must return updated category');
    assert.equal(res.context.reason, mergeReason, 'getContext must return updated rationale');

    res = await execute({ operation: 'clear', taskId });
    assert.equal(res.ok, true, res.reason);
    const afterClear = await assembleText();
    assert.ok(!afterClear.includes(taskId), 'cleared task must disappear from assembled prompt');

    res = await execute({ operation: 'getContext', taskId, instanceId });
    assert.equal(res.ok, false, 'cleared task must no longer be readable');
  } finally {
    try {
      await execute({ operation: 'clear', taskId });
    } catch (err) {
      void err;
    }
  }
}

function unWrap(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (err) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (err) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (err) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (err) {
      return raw;
    }
  }
  return raw;
}

function collectText(value, seen, out) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) {
    collectText(value[key], seen, out);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uniq = globalThis.crypto.randomUUID();
  const taskId = 'ctxmem-int-task-' + uniq;
  const instanceId = 'ctxmem-int-instance-' + uniq;
  const rawAlpha = 'int-alpha-' + uniq;
  const rawBeta = 'int-beta-' + uniq;
  const mergeReason = 'int-reason-' + uniq;
  const toolName = 'care-ctx-memory-tool';

  const rubrics = {
    states: [
      { id: 'S0', semantics: 'int low', evidenceRequirements: ['alpha', 'beta'] },
      { id: 'S1', semantics: 'int high', evidenceRequirements: ['alpha', 'gamma'] }
    ],
    transitionStructure: { edges: [{ from: 'S0', to: 'S1' }] }
  };

  const result = await runTask({
    prompt: 'Use the local context memory tool to load the task rubric, initialize the patient instance, select and record missing local evidence, inspect the abstract remote view, apply the guided transition, and finish.',
    responses: [
      { tool: toolName, arguments: { operation: 'loadRubric', taskId, rubric: rubrics } },
      {
        tool: toolName,
        arguments: {
          operation: 'initInstance',
          taskId,
          instanceId,
          initialCategory: 'S0',
          observedValues: { alpha: rawAlpha }
        }
      },
      { tool: toolName, arguments: { operation: 'selectFeatures', taskId, instanceId } },
      {
        tool: toolName,
        arguments: {
          operation: 'recordEvidence',
          taskId,
          instanceId,
          evidence: { beta: rawBeta }
        }
      },
      { tool: toolName, arguments: { operation: 'buildRemoteView', taskId, instanceId } },
      {
        tool: toolName,
        arguments: {
          operation: 'applyGuidance',
          taskId,
          instanceId,
          guidace: { candidateStateIds: ['S1'] },
          localRecompute: {
            category: 'S1',
            reason: mergeReason,
            evidenceFeatureTypes: ['beta']
          }
        }
      },
      'Completed the local state update.'
    ]
  });

  assert.ok(result, 'runTask must return a result');
  assert.ok(Array.isArray(result.requests), 'runTask result must include requests');
  assert.ok(Array.isArray(result.events), 'runTask result must include events');
  assert.ok(result.requests.length >= 2, 'integration turn must issue at least two requests');

  const toolCalls = result.events.filter((event) => {
    return event && event.type === 'tool/call' && event.data && event.data.name === toolName;
  });
  assert.equal(toolCalls.length, 6, 'the scripted context-memory tool calls must all be issued');

  const payloadFor = (callEvent) => {
    const callId = callEvent.data.callId;
    assert.ok(typeof callId === 'string' && callId.length > 0, 'tool call must carry callId');
    const resultEvent = result.events.find((event) => {
      return event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === callId;
    });
    assert.ok(resultEvent, 'tool result event missing for call ' + callId);
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, 'scripted tool call must not fail at protocol level');
    return unWrap(message.content);
  };

  const loaded = payloadFor(toolCalls[0]);
  assert.equal(loaded.ok, true, loaded.reason);
  assert.deepEqual(loaded.stateIds, ['S0', 'S1'], 'loaded rubrics state order mismatch');

  const initialized = payloadFor(toolCalls[1]);
  assert.equal(initialized.ok, true, initialized.reason);
  assert.equal(initialized.context.initialCategory, 'S0', 'tool initInstance must bind initial category');
  assert.equal(initialized.context.currentCategory, 'S0', 'tool initInstance must start at initial category');
  assert.equal(initialized.context.localEvidence.alpha, rawAlpha, 'tool initInstance must keep local alpha');

  const selected = payloadFor(toolCalls[2]);
  assert.equal(selected.ok, true, selected.reason);
  assert.deepEqual(selected.selectedFeatures, ['beta'], 'S0 requires alpha and beta; beta is the missing feature');

  const recorded = payloadFor(toolCalls[3]);
  assert.equal(recorded.ok, true, recorded.reason);
  assert.equal(recorded.context.localEvidence.beta, rawBeta, 'tool recordEvidence must store local beta');
  assert.deepEqual(recorded.context.selectedFeatures, [], 'S0 evidence requirements are satisfied after recording beta');

  const viewed = payloadFor(toolCalls[4]);
  assert.equal(viewed.ok, true, viewed.reason);
  const view = viewed.view;
  assert.deepEqual(
    [...Object.keys(view)].sort(),
    ['availableFeatureTypes', 'currentCategory', 'transitionStructure'],
    'remote view exposed by tool must contain only abstract fields'
  );
  assert.equal(view.currentCategory, 'S0', 'remote view category must precede transition');
  assert.deepEqual(view.availableFeatureTypes, ['alpha', 'beta'], 'remote view feature types must be abstract types only');
  const viewText = JSON.stringify(view);
  assert.ok(!viewText.includes(rawAlpha), 'remote view in real turn must exclude raw alpha');
  assert.ok(!viewText.includes(rawBeta), 'remote view in real turn must exclude raw beta');

  const merged = payloadFor(toolCalls[5]);
  assert.equal(merged.ok, true, merged.reason);
  assert.equal(merged.merged, true, 'guided merge grounded in local beta must succeed');
  assert.equal(merged.context.initialCategory, 'S0', 'merged context must retain initial category');
  assert.equal(merged.context.currentCategory, 'S1', 'merged context must update category to guided S1');
  assert.equal(merged.context.reason, mergeReason, 'merged context must retain local rationale');
  assert.equal(merged.context.updates.length, 1, 'merged context must accumulate one update');
  assert.deepEqual(
    merged.context.updates,
    [{ from: 'S0', to: 'S1', reason: mergeReason }],
    'merged context update trace mismatch'
  );

  const requestTexts = result.requests.map((request) => {
    const parts = [];
    collectText(request, new Set(), parts);
    return parts.join('\n');
  });

  assert.ok(
    !requestTexts[0].includes('[care-ctx-memory] local context only'),
    'no local context should be injected before initialization'
  );

  const initRequestText = requestTexts.find((text) => {
    return text.includes('localEvidence: ' + JSON.stringify({ alpha: rawAlpha }));
  });
  assert.ok(initRequestText, 'a request after initInstance must expose the local evidence in prompt context');
  assert.ok(
    initRequestText.includes('[care-ctx-memory] local context only'),
    'initialized local context must be injected into a subsequent request'
  );
  assert.ok(!initRequestText.includes(rawBeta), 'unrecorded beta must not appear in the request after initInstance');

  const recordedRequestText = requestTexts.find((text) => {
    return text.includes('localEvidence: ' + JSON.stringify({ alpha: rawAlpha, beta: rawBeta }));
  });
  assert.ok(recordedRequestText, 'a request after recordEvidence must expose the new local evidence');
  assert.ok(
    recordedRequestText.includes('selectedFeatures: ' + JSON.stringify([])),
    'pending selected features must be cleared in the request context after recording beta'
  );

  const mergedRequestText = requestTexts.find((text) => {
    return text.includes('updatedCategory: S1') && text.includes('reason: ' + mergeReason);
  });
  assert.ok(mergedRequestText, 'a request after applyGuidance must inject updated category and rationale');
  assert.ok(
    mergedRequestText.includes('initialCategory: S0'),
    'prompt context must retain the initial category after transition'
  );
  assert.ok(
    mergedRequestText.includes('localEvidence: ' + JSON.stringify({ alpha: rawAlpha, beta: rawBeta })),
    'prompt context must carry accumulated local evidence after transition'
  );

  const remoteViewLine = mergedRequestText.split('\n').find((line) => {
    return line.startsWith('remoteAbstractView: ');
  });
  assert.ok(remoteViewLine, 'final prompt context must include the abstract remote view line');
  assert.ok(
    !remoteViewLine.includes(rawAlpha) && !remoteViewLine.includes(rawBeta),
    'abstract remote view in prompt context must exclude raw local values'
  );
}
