export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const uid = globalThis.crypto.randomUUID();
  const control = ctx.reflect.get('progressiveGuidanceLoadControl');
  assert.ok(control, 'progressiveGuidanceLoadControl service is not available');
  for (const method of ['getConfig', 'replaceConfig', 'setStaticFull', 'clearSession']) {
    assert.equal(typeof control[method], 'function', 'missing service method: ' + method);
  }

  const toolName = 'progressive_guidance_load';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tools.definitions() must return an array');
  assert.ok(definitions.some((entry) => entry && entry.name === toolName), 'progressive_guidance_load is not registered');

  let emptyKeyRejected = false;
  try {
    control.clearSession('');
  } catch {
    emptyKeyRejected = true;
  }
  assert.equal(emptyKeyRejected, true, 'clearSession must reject an empty sessionKey');

  const previous = control.getConfig();
  assert.ok(previous && typeof previous === 'object', 'getConfig() must return an object');
  assert.ok(Array.isArray(previous.workflowScaffolds), 'workflowScaffolds must be an array');
  assert.ok(Array.isArray(previous.domainPlaybooks), 'domainPlaybooks must be an array');

  const meta = 'PGLC_META_' + uid;
  const task = 'PGLC_TASK_' + uid;
  const scaffoldId = 'pglc-scaffold-' + uid;
  const scaffoldText = 'PGLC_SCAFFOLD_TEXT_' + uid;
  const playbookAId = 'pglc-playbook-alpha-' + uid;
  const playbookAText = 'PGLC_PLAYBOOK_ALPHA_TEXT_' + uid;
  const playbookBId = 'pglc-playbook-beta-' + uid;
  const playbookBText = 'PGLC_PLAYBOOK_BETA_TEXT_' + uid;
  const unknownId = 'pglc-unknown-' + uid;

  const augmented = {
    staticFull: true,
    metadata: previous.metadata.length > 0 ? previous.metadata + '\n' + meta : meta,
    taskContract: previous.taskContract.length > 0 ? previous.taskContract + '\n' + task : task,
    workflowScaffolds: [...previous.workflowScaffolds, { id: scaffoldId, text: scaffoldText }],
    domainPlaybooks: [
      ...previous.domainPlaybooks,
      { id: playbookAId, text: playbookAText },
      { id: playbookBId, text: playbookBText }
    ]
  };

  try {
    control.clearSession('default');
    const replaced = control.replaceConfig(augmented);
    assert.equal(replaced.staticFull, true, 'replaceConfig must apply staticFull');
    const readBack = control.getConfig();
    assert.equal(readBack.staticFull, true, 'getConfig must reflect replaced staticFull');
    assert.equal(readBack.workflowScaffolds.some((entry) => entry.id === scaffoldId), true, 'replaced scaffold is missing');
    assert.equal(readBack.domainPlaybooks.some((entry) => entry.id === playbookAId), true, 'replaced playbook is missing');

    const fullPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(fullPrompt.includes(meta), true, 'metadata must be injected');
    assert.equal(fullPrompt.includes(task), true, 'task contract must be injected');
    assert.equal(fullPrompt.includes(scaffoldText), true, 'staticFull must expose workflow scaffold before any request');
    assert.equal(fullPrompt.includes(playbookAText), true, 'staticFull must expose all domain playbooks before any request');
    assert.equal(fullPrompt.includes(playbookBText), true, 'staticFull must expose every configured playbook');

    const progressive = control.setStaticFull(false);
    assert.equal(progressive.staticFull, false, 'setStaticFull(false) must switch to progressive mode');

    const beforePrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(beforePrompt.includes(meta), true, 'progressive metadata must remain always available');
    assert.equal(beforePrompt.includes(task), true, 'progressive task contract must remain always available');
    assert.equal(beforePrompt.includes(scaffoldText), false, 'progressive mode must not preload workflow scaffold');
    assert.equal(beforePrompt.includes(playbookAText), false, 'progressive mode must not preload playbook A');
    assert.equal(beforePrompt.includes(playbookBText), false, 'progressive mode must not preload playbook B');

    const invalidCallId = globalThis.crypto.randomUUID();
    const invalidBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: invalidCallId,
        name: toolName,
        arguments: JSON.stringify({ componentIds: [] })
      }],
      signal: new AbortController().signal
    });
    assert.ok(Array.isArray(invalidBatch.results), 'tool batch results must be an array');
    const invalidHit = invalidBatch.results.find((entry) => entry.callId === invalidCallId);
    assert.ok(invalidHit, 'invalid tool result was not returned');
    const invalidItem = invalidHit.result;
    assert.equal(invalidItem.isError, true, 'empty componentIds must be rejected');
    assert.ok(invalidItem.error, 'rejected tool call must report an error');

    const invalidAfterPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(invalidAfterPrompt.includes(scaffoldText), false, 'rejected request must not load any scaffold');
    assert.equal(invalidAfterPrompt.includes(playbookAText), false, 'rejected request must not load any playbook');

    const unknownCallId = globalThis.crypto.randomUUID();
    const unknownBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: unknownCallId,
        name: toolName,
        arguments: JSON.stringify({ componentIds: [unknownId] })
      }],
      signal: new AbortController().signal
    });
    const unknownHit = unknownBatch.results.find((entry) => entry.callId === unknownCallId);
    assert.ok(unknownHit, 'unknown-component tool result was not returned');
    const unknownItem = unknownHit.result;
    assert.equal(unknownItem.isError, false, unknownItem.error?.message ?? 'unknown component request failed');
    const unknownValue = unknownItem.value;
    assert.equal(unknownValue.mode, 'progressive', 'unknown request should run in progressive mode');
    assert.ok(Array.isArray(unknownValue.unknown), 'unknown component ids must be reported');
    assert.equal(unknownValue.unknown.includes(unknownId), true, 'unknown component id must be present');
    assert.ok(Array.isArray(unknownValue.newlyLoaded), 'newlyLoaded must be an array');
    assert.equal(unknownValue.newlyLoaded.length, 0, 'unknown component must not be loaded');

    const unknownAfterPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(unknownAfterPrompt.includes(scaffoldText), false, 'unknown request must not load scaffold');
    assert.equal(unknownAfterPrompt.includes(playbookAText), false, 'unknown request must not load playbook A');

    const firstCallId = globalThis.crypto.randomUUID();
    const firstBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: firstCallId,
        name: toolName,
        arguments: JSON.stringify({ componentIds: [scaffoldId] })
      }],
      signal: new AbortController().signal
    });
    const firstHit = firstBatch.results.find((entry) => entry.callId === firstCallId);
    assert.ok(firstHit, 'first tool result was not returned');
    const firstItem = firstHit.result;
    assert.equal(firstItem.isError, false, firstItem.error?.message ?? 'first tool request failed');
    const firstValue = firstItem.value;
    assert.equal(firstValue.mode, 'progressive', 'first request must use progressive mode');
    assert.ok(Array.isArray(firstValue.newlyLoaded), 'newlyLoaded must be an array');
    assert.equal(firstValue.newlyLoaded.length, 1, 'exactly one requested component should load');
    assert.equal(firstValue.newlyLoaded[0], scaffoldId, 'requested scaffold should be newly loaded');
    assert.ok(Array.isArray(firstValue.unLoaded ?? firstValue.unknown), 'unexpected component list must be an array');
    assert.equal((firstValue.unLoaded ?? firstValue.unknown).length, 0, 'valid request must not report unknown ids');

    const firstAfterPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(firstAfterPrompt.includes(meta), true, 'metadata must remain after loading');
    assert.equal(firstAfterPrompt.includes(task), true, 'task contract must remain after loading');
    assert.equal(firstAfterPrompt.includes(scaffoldText), true, 'requested scaffold must enter prompt context');
    assert.equal(firstAfterPrompt.includes(playbookAText), false, 'unrequested playbook A must stay out of context');
    assert.equal(firstAfterPrompt.includes(playbookBText), false, 'unrequested playbook B must stay out of context');

    const secondCallId = globalThis.crypto.randomUUID();
    const secondBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: secondCallId,
        name: toolName,
        arguments: JSON.stringify({ componentIds: [playbookAId, scaffoldId] })
      }],
      signal: new AbortController().signal
    });
    const secondHit = secondBatch.results.find((entry) => entry.callId === secondCallId);
    assert.ok(secondHit, 'second tool result was not returned');
    const secondItem = secondHit.result;
    assert.equal(secondItem.isError, false, secondItem.error?.message ?? 'second tool request failed');
    const secondValue = secondItem.value;
    assert.equal(secondValue.mode, 'progressive', 'second request must use progressive mode');
    assert.ok(Array.isArray(secondValue.newlyLoaded), 'second newlyLoaded must be an array');
    assert.equal(secondValue.newlyLoaded.length, 1, 'second request should newly load one component');
    assert.equal(secondValue.newlyLoaded[0], playbookAId, 'only the unrequested playbook should be newly loaded');
    assert.ok(Array.isArray(secondValue.alreadyLoaded), 'alreadyLoaded must be an array');
    assert.equal(secondValue.alreadyLoaded.length, 1, 'previously loaded scaffold should be reported');
    assert.equal(secondValue.alreadyLoaded[0], scaffoldId, 'scaffold should be reported as already loaded');

    const secondAfterPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(secondAfterPrompt.includes(scaffoldText), true, 'previously requested scaffold must remain loaded');
    assert.equal(secondAfterPrompt.includes(playbookAText), true, 'newly requested playbook must enter context');
    assert.equal(secondAfterPrompt.includes(playbookBText), false, 'unrequested playbook B must remain absent');

    control.clearSession('default');
    const clearedPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(clearedPrompt?.length > 0, true, 'cleared prompt must be renderable');
    assert.equal(clearedPrompt.includes(meta), true, 'metadata must remain after clearing session loads');
    assert.equal(clearedPrompt.includes(task), true, 'task contract must remain after clearing session loads');
    assert.equal(clearedPrompt.includes(scaffoldText), false, 'clearSession must remove loaded scaffold from context');
    assert.equal(clearedPrompt.includes(playbookAText), false, 'clearSession must remove loaded playbook from context');
  } finally {
    control.clearSession('default');
    control.replaceConfig(previous);
  }
}

function unwrapToolContent(raw) {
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const uid = globalThis.crypto.randomUUID();
  const control = ctx.reflect.get('progressiveGuidanceLoadControl');
  assert.ok(control, 'progressiveGuidanceLoadControl service is not available');

  const previous = control.getConfig();
  assert.ok(previous && typeof previous === 'object', 'getConfig() must return an object');

  const toolName = 'progressive_guidance_load';
  const meta = 'PGLI_META_' + uid;
  const task = 'PGLI_TASK_' + uid;
  const scaffoldId = 'pgli-scaffold-' + uid;
  const scaffoldText = 'PGLI_SCAFFOLD_TEXT_' + uid;
  const playbookId = 'pgli-playbook-' + uid;
  const playbookText = 'PGLI_PLAYBOOK_TEXT_' + uid;

  const config = {
    staticFull: false,
    metadata: previous.metadata.length > 0 ? previous.metadata + '\n' + meta : meta,
    taskContract: previous.taskContract.length > 0 ? previous.taskContract + '\n' + task : task,
    workflowScaffolds: [...previous.workflowScaffolds, { id: scaffoldId, text: scaffoldText }],
    domainPlaybooks: [...previous.domainPlaybooks, { id: playbookId, text: playbookText }]
  };

  try {
    control.replaceConfig(config);
    const result = await runTask({
      prompt: 'Handle the concept authoring request; use the progressive guidance tool only when detailed procedural guidance is needed.',
      responses: [
        { tool: toolName, arguments: { componentIds: [scaffoldId] } },
        'Completed the concept authoring request.'
      ]
    });

    assert.ok(Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(result.requests.length >= 2, 'tool round must produce at least two model requests');
    assert.ok(Array.isArray(result.events), 'runTask must return events');

    const firstRequestText = JSON.stringify(result.requests[0] ?? {});
    assert.equal(firstRequestText.includes(meta), true, 'metadata must be injected in the real agent turn');
    assert.equal(firstRequestText.includes(task), true, 'task contract must be injected in the real agent turn');
    assert.equal(firstRequestText.includes(scaffoldText), false, 'scaffold must not be preloaded before the agent request');
    assert.equal(firstRequestText.includes(playbookText), false, 'playbook must not be preloaded before the agent request');

    const call = result.events.find((event) => event.type === 'tool/call' && event.data.name === toolName);
    assert.ok(call?.data?.callId, 'tool/call event with callId was not found');
    const message = result.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'tool/result event linked to callId was not found');
    assert.notEqual(message.isError, true, message.error?.message ?? 'progressive_guidance_load execution failed');

    const payload = unwrapToolContent(message.content);
    assert.ok(payload && typeof payload === 'object', 'tool result payload must be an object');
    assert.equal(payload.mode, 'progressive', 'real turn tool result must use progressive mode');
    assert.ok(Array.isArray(payload.newlyLoaded), 'tool result newlyLoaded must be an array');
    assert.equal(payload.newlyLoaded.includes(scaffoldId), true, 'requested scaffold must be newly loaded in the real turn');
    assert.ok(Array.isArray(payload.unknown), 'tool result unknown must be an array');
    assert.equal(payload.unknown.length, 0, 'valid real-turn request must have no unknown component ids');

    const allRequestsText = JSON.stringify(result.requests);
    assert.equal(allRequestsText.includes(scaffoldText), true, 'requested scaffold must enter a later request context');
    assert.equal(allRequestsText.includes(playbookText), false, 'unrequested playbook must stay out of all request contexts');
  } finally {
    control.clearSession('default');
    control.replaceConfig(previous);
  }
}
