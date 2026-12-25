async function disposeCreated(resource) {
  if (!resource) {
    return;
  }
  const target = resource.agent ? resource.agent : resource;
  if (target && typeof target.dispose === 'function') {
    await target.dispose();
    return;
  }
  if (typeof resource.dispose === 'function') {
    await resource.dispose();
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const routing = ctx.reflect.get('firstMessageExceptionRouting');
  assert.ok(routing && typeof routing.routeTurn === 'function', 'firstMessageExceptionRouting.routeTurn must be registered');
  assert.ok(typeof routing.getSessionState === 'function', 'firstMessageExceptionRouting.getSessionState must be registered');
  assert.ok(typeof routing.setEnabled === 'function', 'firstMessageExceptionRouting.setEnabled must be registered');

  const suffix = globalThis.crypto.randomUUID();
  const firstId = 'syn-fmer-first-' + suffix;
  const disabledId = 'syn-fmer-disabled-' + suffix;
  const missingId = 'syn-fmer-missing-' + suffix;

  const template = 'SYNTH-FMER|人格={{personality}}|合成病历={{vignette}}';
  const personality = '合成人格乙';
  const vignette = '合成病历乙';
  const expectedPrompt = 'SYNTH-FMER|人格=合成人格乙|合成病历=合成病历乙';
  const firstMessage = '合成首条消息-' + suffix;
  const secondMessage = '合成第二条消息-' + suffix;

  const previousEnabled = routing.setEnabled(true).previous;
  let firstResource = null;
  let disabledResource = null;
  let missingResource = null;

  try {
    if (ctx.agents && typeof ctx.agents.create === 'function') {
      firstResource = await ctx.agents.create({ sessionId: firstId, meta: { synthetic: true } });
      disabledResource = await ctx.agents.create({ sessionId: disabledId, meta: { synthetic: true } });
      missingResource = await ctx.agents.create({ sessionId: missingId, meta: { synthetic: true } });
    }

    const first = await routing.routeTurn({
      sessionId: firstId,
      message: firstMessage,
      customFirstPromptTemplate: template,
      personality: personality,
      vignette: vignette
    });
    assert.ok(first && typeof first === 'object', 'first route must return an object');
    assert.equal(first.ok, true, first.error || 'first route must succeed');
    assert.equal(first.mode, 'custom-first-message', 'first message must use the custom first-message route');
    assert.equal(first.isFirstMessage, true, 'first route must identify the message as the first message');
    const firstFlow = first.controlFlow;
    assert.ok(firstFlow && typeof firstFlow === 'object', 'first route must return a control flow');
    assert.equal(firstFlow.firstMessagePromptText, expectedPrompt, 'custom prompt must contain rendered personality and vignette');
    assert.ok(Array.isArray(firstFlow.selectedSteps) && firstFlow.selectedSteps.length === 1 && firstFlow.selectedSteps[0] === 'first-message-prompt', 'first message must select only first-message-prompt');
    assert.ok(Array.isArray(firstFlow.skipSteps) && firstFlow.skipSteps.includes('utterance-preprocessing'), 'first message must skip utterance preprocessing');
    assert.ok(firstFlow.skipSteps.includes('info-retrieval'), 'first message must skip the next info-retrieval step');
    assert.ok(Array.isArray(firstFlow.steps) && firstFlow.steps.some((item) => item && item.step === 'first-message-prompt' && item.action === 'select'), 'control flow must select the custom first prompt');
    assert.ok(firstFlow.steps.some((item) => item && item.step === 'utterance-preprocessing' && item.action === 'skip'), 'control flow must record skipped preprocessing');
    assert.ok(firstFlow.steps.some((item) => item && item.step === 'info-retrieval' && item.action === 'skip'), 'control flow must record skipped retrieval');
    assert.equal(routing.getSessionState(firstId).firstMessageHandled, true, 'first message success must mark the session state');

    const second = await routing.routeTurn({ sessionId: firstId, message: secondMessage });
    assert.ok(second && typeof second === 'object', 'second route must return an object');
    assert.equal(second.ok, true, second.error || 'second route must succeed');
    assert.equal(second.mode, 'standard-multi-step', 'second message must use the standard multi-step route');
    assert.equal(second.isFirstMessage, false, 'second message must not be routed as first message');
    assert.equal(second.controlFlow.firstMessagePromptText, null, 'second message must not receive a first-message prompt');
    assert.ok(Array.isArray(second.controlFlow.skipSteps) && second.controlFlow.skipSteps.length === 0, 'second message must not skip standard steps');
    assert.ok(Array.isArray(second.controlFlow.steps) && second.controlFlow.steps.some((item) => item && item.step === 'utterance-preprocessing' && item.action === 'enter'), 'second message must enter standard preprocessing');
    assert.ok(!second.controlFlow.steps.some((item) => item && item.step === 'first-message-prompt'), 'second message must not select the first-message prompt');
    assert.equal(routing.getSessionState(firstId).firstMessageHandled, true, 'second message must not clear the handled state');

    routing.setEnabled(false);
    const disabled = await routing.routeTurn({
      sessionId: disabledId,
      message: firstMessage,
      customFirstPromptTemplate: template,
      personality: personality,
      vignette: vignette
    });
    assert.ok(disabled && typeof disabled === 'object', 'disabled route must return an object');
    assert.equal(disabled.ok, true, disabled.error || 'disabled route must succeed');
    assert.equal(disabled.mode, 'standard-multi-step', 'disabled exception must send the first message to standard routing');
    assert.equal(disabled.isFirstMessage, true, 'disabled route must still recognize first message status');
    assert.equal(disabled.controlFlow.firstMessagePromptText, null, 'disabled exception must not render a first-message prompt');
    assert.ok(Array.isArray(disabled.controlFlow.skipSteps) && disabled.controlFlow.skipSteps.length === 0, 'disabled exception must not skip preprocessing or retrieval');
    assert.ok(disabled.controlFlow.steps.some((item) => item && item.step === 'utterance-preprocessing' && item.action === 'enter'), 'disabled exception must enter standard preprocessing');
    assert.ok(!disabled.controlFlow.steps.some((item) => item && item.step === 'first-message-prompt'), 'disabled exception must not select first-message prompt');
    assert.equal(routing.getSessionState(disabledId).firstMessageHandled, true, 'disabled first message must be marked handled');

    routing.setEnabled(true);
    const afterReenable = await routing.routeTurn({ sessionId: disabledId, message: secondMessage });
    assert.equal(afterReenable.ok, true, afterReenable.error || 'post-reenable route must succeed');
    assert.equal(afterReenable.mode, 'standard-multi-step', 'an already-handled session must not retrigger the first-message exception after re-enabling');
    assert.ok(Array.isArray(afterReenable.controlFlow.skipSteps) && afterReenable.controlFlow.skipSteps.length === 0, 'already-handled session must not skip standard steps');

    const blocked = await routing.routeTurn({ sessionId: missingId, message: firstMessage });
    assert.ok(blocked && typeof blocked === 'object', 'blocked route must return an object');
    assert.equal(blocked.ok, false, 'missing first-message config must block routing');
    assert.equal(blocked.error, 'missing-first-message-config', 'missing first-message config must report the exact error');
    assert.ok(Array.isArray(blocked.missing) && blocked.missing.includes('customFirstPromptTemplate'), 'missing report must include the template');
    assert.ok(blocked.missing.includes('personality'), 'missing report must include personality');
    assert.ok(blocked.missing.includes('vignette'), 'missing report must include vignette');
    assert.equal(routing.getSessionState(missingId).firstMessageHandled, false, 'blocked missing config must not mark the session handled');

    const badTemplate = await routing.routeTurn({
      sessionId: missingId,
      message: firstMessage,
      customFirstPromptTemplate: '无占位符',
      personality: personality,
      vignette: vignette
    });
    assert.equal(badTemplate.ok, false, 'template without placeholders must block routing');
    assert.equal(badTemplate.error, 'missing-first-message-config', 'template missing placeholders must report missing config');
    assert.ok(Array.isArray(badTemplate.missing) && badTemplate.missing.includes('customFirstPromptTemplate.{{personality}}'), 'missing report must include the personality placeholder');
    assert.ok(badTemplate.missing.includes('customFirstPromptTemplate.{{vignette}}'), 'missing report must include the vignette placeholder');
    assert.equal(routing.getSessionState(missingId).firstMessageHandled, false, 'placeholdermissing block must not mark the session handled');

    const retry = await routing.routeTurn({
      sessionId: missingId,
      message: firstMessage,
      customFirstPromptTemplate: template,
      personality: personality,
      vignette: vignette
    });
    assert.equal(retry.ok, true, retry.error || 'retry with complete config must succeed');
    assert.equal(retry.mode, 'custom-first-message', 'retry after blocking must use the custom first-message route');
    assert.equal(routing.getSessionState(missingId).firstMessageHandled, true, 'successful retry must mark the session handled');

    const invalid = await routing.routeTurn({ sessionId: '', message: 'x' });
    assert.equal(invalid.ok, false, 'invalid session id must be rejected');
    assert.equal(invalid.error, 'invalid-input', 'invalid input must report invalid-input');
    assert.ok(Array.isArray(invalid.issues) && invalid.issues.includes('sessionId'), 'invalid input must report sessionId as an issue');

    let rejected = false;
    try {
      routing.setEnabled('yes');
    } catch (error) {
      rejected = true;
    }
    assert.equal(rejected, true, 'setEnabled must reject a non-boolean value');
  } finally {
    routing.setEnabled(previousEnabled);
    await disposeCreated(missingResource);
    await disposeCreated(disabledResource);
    await disposeCreated(firstResource);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const turn = await runTask({
    prompt: '请完成一次合成对话回合，以验证首条消息例外路由。',
    responses: ['简短完成确认']
  });
  assert.ok(turn && typeof turn === 'object', 'runTask must return an object');
  assert.ok(Array.isArray(turn.requests), 'runTask must return a requests array');
  assert.ok(turn.requests.length >= 1, 'runTask must issue at least one request');
  assert.ok(turn.requests[0] && Array.isArray(turn.requests[0].messages), 'the first request must contain a messages array');
  assert.ok(turn.requests[0].messages.length >= 1, 'the first request must contain at least one message');

  const routing = ctx.reflect.get('firstMessageExceptionRouting');
  assert.ok(routing && typeof routing.routeTurn === 'function', 'firstMessageExceptionRouting.routeTurn must be available during integration');
  assert.ok(typeof routing.getSessionState === 'function', 'firstMessageExceptionRouting.getSessionState must be available during integration');
  assert.ok(typeof routing.setEnabled === 'function', 'firstMessageExceptionRouting.setEnabled must be available during integration');

  const suffix = globalThis.crypto.randomUUID();
  const enabledId = 'syn-fmer-int-enabled-' + suffix;
  const disabledId = 'syn-fmer-int-disabled-' + suffix;
  const template = 'SYNTH-FMER-INT|人格={{personality}}|合成病历={{vignette}}';
  const personality = '合成人格丙';
  const vignette = '合成病历丙';
  const expectedPrompt = 'SYNTH-FMER-INT|人格=合成人格丙|合成病历=合成病历丙';
  const firstMessage = '合成集成首条消息-' + suffix;
  const secondMessage = '合成集成第二条消息-' + suffix;

  const previousEnabled = routing.setEnabled(true).previous;
  let enabledResource = null;
  let disabledResource = null;

  try {
    if (ctx.agents && typeof ctx.agents.create === 'function') {
      enabledResource = await ctx.agents.create({ sessionId: enabledId, meta: { synthetic: true } });
      disabledResource = await ctx.agents.create({ sessionId: disabledId, meta: { synthetic: true } });
    }

    const first = await routing.routeTurn({
      sessionId: enabledId,
      message: firstMessage,
      customFirstPromptTemplate: template,
      personality: personality,
      vignette: vignette
    });
    assert.equal(first.ok, true, first.error || 'integration first route must succeed');
    assert.equal(first.mode, 'custom-first-message', 'integration first message must use custom-first-message');
    assert.equal(first.controlFlow.firstMessagePromptText, expectedPrompt, 'integration first prompt must render personality and vignette');
    assert.ok(Array.isArray(first.controlFlow.skipSteps) && first.controlFlow.skipSteps.includes('utterance-preprocessing') && first.controlFlow.skipSteps.includes('info-retrieval'), 'integration first route must skip preprocessing and retrieval');
    assert.equal(routing.getSessionState(enabledId).firstMessageHandled, true, 'integration first message must be marked handled');

    const second = await routing.routeTurn({ sessionId: enabledId, message: secondMessage });
    assert.equal(second.ok, true, second.error || 'integration second route must succeed');
    assert.equal(second.mode, 'standard-multi-step', 'integration second message must use standard-multi-step');
    assert.ok(Array.isArray(second.controlFlow.skipSteps) && second.controlFlow.skipSteps.length === 0, 'integration second message must not skip steps');
    assert.ok(second.controlFlow.steps.some((item) => item && item.step === 'utterance-preprocessing' && item.action === 'enter'), 'integration second message must enter preprocessing');

    routing.setEnabled(false);
    const disabled = await routing.routeTurn({
      sessionId: disabledId,
      message: firstMessage,
      customFirstPromptTemplate: template,
      personality: personality,
      vignette: vignette
    });
    assert.equal(disabled.ok, true, disabled.error || 'integration disabled first route must succeed');
    assert.equal(disabled.mode, 'standard-multi-step', 'integration disabled first message must use standard-multi-step');
    assert.ok(Array.isArray(disabled.controlFlow.skipSteps) && disabled.controlFlow.skipSteps.length === 0, 'integration disabled first message must not skip steps');
    assert.ok(disabled.controlFlow.steps.some((item) => item && item.step === 'utterance-preprocessing' && item.action === 'enter'), 'integration disabled first message must enter preprocessing');

    const invalid = await routing.routeTurn({ sessionId: '', message: 'x' });
    assert.equal(invalid.ok, false, 'integration invalid session id must be rejected');
    assert.equal(invalid.error, 'invalid-input', 'integration invalid input must report invalid-input');
  } finally {
    routing.setEnabled(previousEnabled);
    await disposeCreated(disabledResource);
    await disposeCreated(enabledResource);
  }
}
