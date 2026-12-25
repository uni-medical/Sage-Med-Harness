function decodeToolMessage(raw) {
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw === 'object' && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function collectToolPayloads(result, assert, toolName) {
  const calls = result.events.filter(e => e.type === 'tool/call' && e.data && e.data.name === toolName);
  const payloads = [];
  for (const call of calls) {
    const callId = call.data.callId;
    assert.ok(typeof callId === 'string' && callId.length > 0, 'tool call must expose callId');
    const message = result.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === callId)?.data?.message;
    assert.ok(message, 'missing tool result for call ' + callId);
    assert.notEqual(message.isError, true, 'tool result must not be a protocol error');
    payloads.push(decodeToolMessage(message.content));
  }
  return payloads;
}

function extractPlainText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    let joined = '';
    for (const item of value) joined += extractPlainText(item) + '\n';
    return joined;
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (value.content !== undefined) return extractPlainText(value.content);
  }
  return '';
}

function hasUserMessageContaining(result, needle) {
  if (!result || !Array.isArray(result.requests)) return false;
  for (const request of result.requests) {
    const messages = request && request.messages;
    if (!Array.isArray(messages)) continue;
    for (const message of messages) {
      if (!message || message.role !== 'user') continue;
      if (extractPlainText(message.content).includes(needle)) return true;
    }
  }
  return false;
}

function collectOrderedUserTexts(result) {
  if (!result || !Array.isArray(result.requests) || result.requests.length === 0) return [];
  const messages = result.requests[result.requests.length - 1]?.messages;
  if (!Array.isArray(messages)) return [];
  const texts = [];
  for (const message of messages) {
    if (!message || message.role !== 'user') continue;
    const text = extractPlainText(message.content).replace(/\n+$/, '');
    if (text.length > 0) texts.push(text);
  }
  return texts;
}

function hasOrderedUserTexts(result, expected) {
  const texts = collectOrderedUserTexts(result);
  let from = 0;
  for (const needle of expected) {
    const index = texts.indexOf(needle, from);
    if (index === -1) return false;
    from = index + 1;
  }
  return true;
}

async function executeRetryTool(ctx, assert, input) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'node_retry_route',
      arguments: JSON.stringify(input)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool execution must return results');
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'missing tool result for callId ' + callId);
  const item = hit.result;
  assert.ok(item, 'missing tool result payload');
  assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool returned protocol error');
  return item.value;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);

  const toolName = 'node_retry_route';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const toolDef = definitions.find(d => d && d.name === toolName);
  assert.ok(toolDef, 'node_retry_route must be registered in ctx.tools');

  const suffix = globalThis.crypto.randomUUID();
  const alphaId = 'rt_alpha_' + suffix;
  const betaId = 'rt_beta_' + suffix;
  const gammaId = 'rt_gamma_' + suffix;
  const nodes = [
    { id: alphaId, prompt: 'RT_ALPHA_PROMPT_' + suffix },
    { id: betaId, prompt: 'RT_BETA_PROMPT_' + suffix },
    { id: gammaId, prompt: 'RT_GAMMA_PROMPT_' + suffix }
  ];

  const enabledRun = 'rt_enabled_' + suffix;
  const regEnabled = await executeRetryTool(ctx, assert, {
    action: 'register',
    runId: enabledRun,
    nodes,
    retryEnabled: true
  });
  assert.equal(regEnabled.ok, true, regEnabled.reason);
  assert.equal(regEnabled.action, 'registered');
  assert.equal(regEnabled.currentNodeId, alphaId);
  assert.equal(regEnabled.retryEnabled, true);

  const errAlpha = 'RT_ERR_ALPHA_' + suffix;
  const failAlpha = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: enabledRun,
    nodeId: alphaId,
    status: 'failure',
    errorTraceback: errAlpha
  });
  assert.equal(failAlpha.ok, true, failAlpha.reason);
  assert.equal(failAlpha.decision.action, 'retry');
  assert.equal(failAlpha.decision.nodeId, alphaId);
  assert.equal(failAlpha.decision.nextNodeId, alphaId);
  assert.equal(failAlpha.decision.skipNodeId, null);
  assert.equal(failAlpha.decision.appededTraceback, true);
  // Paper rule: failure retries up to 2 attempts total with the error traceback appended as a blank-line-separated block.
  assert.equal(failAlpha.decision.prompt, nodes[0].prompt + '\n\n' + errAlpha);
  assert.equal(failAlpha.decision.attempt, 2);
  assert.equal(failAlpha.decision.maxAttempts, 2);
  assert.equal(failAlpha.decision.completed, false);
  assert.equal(failAlpha.followupCalled, false);

  const successAlpha = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: enabledRun,
    nodeId: alphaId,
    status: 'success'
  });
  assert.equal(successAlpha.ok, true, successAlpha.reason);
  assert.equal(successAlpha.decision.action, 'next');
  assert.equal(successAlpha.decision.nodeId, alphaId);
  assert.equal(successAlpha.decision.nextNodeId, betaId);
  assert.equal(successAlpha.decision.skipNodeId, null);
  assert.equal(successAlpha.decision.appededTraceback, false);
  assert.equal(successAlpha.decision.prompt, nodes[1].prompt);
  assert.equal(successAlpha.decision.completed, false);
  assert.equal(successAlpha.followupCalled, false);

  const errBeta1 = 'RT_ERR_BETA_1_' + suffix;
  const failBeta1 = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: enabledRun,
    nodeId: betaId,
    status: 'failure',
    errorTraceback: errBeta1
  });
  assert.equal(failBeta1.ok, true, failBeta1.reason);
  assert.equal(failBeta1.decision.action, 'retry');
  assert.equal(failBeta1.decision.nodeId, betaId);
  assert.equal(failBeta1.decision.nextNodeId, betaId);
  assert.equal(failBeta1.decision.appededTraceback, true);
  assert.equal(failBeta1.decision.prompt, nodes[1].prompt + '\n\n' + errBeta1);
  assert.equal(failBeta1.decision.attempt, 2);
  assert.equal(failBeta1.followupCalled, false);

  const errBeta2 = 'RT_ERR_BETA_2_' + suffix;
  const failBeta2 = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: enabledRun,
    nodeId: betaId,
    status: 'failure',
    errorTraceback: errBeta2
  });
  assert.equal(failBeta2.ok, true, failBeta2.reason);
  assert.equal(failBeta2.decision.action, 'skip');
  assert.equal(failBeta2.decision.nodeId, betaId);
  assert.equal(failBeta2.decision.skipNodeId, betaId);
  assert.equal(failBeta2.decision.nextNodeId, gammaId);
  assert.equal(failBeta2.decision.appededTraceback, false);
  assert.equal(failBeta2.decision.prompt, nodes[2].prompt);
  assert.equal(failBeta2.decision.completed, false);
  assert.equal(failBeta2.decision.attempt, null);
  assert.equal(failBeta2.decision.maxAttempts, 2);
  assert.equal(failBeta2.followupCalled, false);

  const successGamma = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: enabledRun,
    nodeId: gammaId,
    status: 'success'
  });
  assert.equal(successGamma.ok, true, successGamma.reason);
  assert.equal(successGamma.decision.action, 'complete');
  assert.equal(successGamma.decision.completed, true);
  assert.equal(successGamma.decision.prompt, null);
  assert.equal(successGamma.decision.nextNodeId, null);
  assert.equal(successGamma.decision.appededTraceback, false);
  assert.equal(successGamma.followupCalled, false);

  const afterComplete = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: enabledRun,
    nodeId: gammaId,
    status: 'success'
  });
  assert.equal(afterComplete.ok, false);
  assert.equal(afterComplete.reason, 'run-not-found');

  const negAlphaId = 'rt_neg_alpha_' + suffix;
  const negBetaId = 'rt_neg_beta_' + suffix;
  const negNodes = [
    { id: negAlphaId, prompt: 'RT_NEG_ALPHA_' + suffix },
    { id: negBetaId, prompt: 'RT_NEG_BETA_' + suffix }
  ];
  const disabledRun = 'rt_disabled_' + suffix;
  const regDisabled = await executeRetryTool(ctx, assert, {
    action: 'register',
    runId: disabledRun,
    nodes: negNodes,
    retryEnabled: false
  });
  assert.equal(regDisabled.ok, true, regDisabled.reason);
  assert.equal(regDisabled.retryEnabled, false);
  assert.equal(regDisabled.currentNodeId, negAlphaId);

  const errDisabled = 'RT_ERR_DISABLED_' + suffix;
  const failDisabled = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: disabledRun,
    nodeId: negAlphaId,
    status: 'failure',
    errorTraceback: errDisabled
  });
  assert.equal(failDisabled.ok, true, failDisabled.reason);
  assert.equal(failDisabled.decision.action, 'none');
  assert.equal(failDisabled.decision.nodeId, negAlphaId);
  assert.equal(failDisabled.decision.appededTraceback, false);
  assert.equal(failDisabled.decision.prompt, null);
  assert.equal(failDisabled.decision.nextNodeId, null);
  assert.equal(failDisabled.decision.skipNodeId, null);
  assert.equal(failDisabled.decision.completed, false);
  assert.equal(failDisabled.decision.attempt, null);
  assert.equal(failDisabled.decision.maxAttempts, 2);
  assert.equal(failDisabled.followupCalled, false);

  const successDisabledAlpha = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: disabledRun,
    nodeId: negAlphaId,
    status: 'success'
  });
  assert.equal(successDisabledAlpha.ok, true, successDisabledAlpha.reason);
  assert.equal(successDisabledAlpha.decision.action, 'next');
  assert.equal(successDisabledAlpha.decision.nextNodeId, negBetaId);
  assert.equal(successDisabledAlpha.decision.prompt, negNodes[1].prompt);

  const successDisabledBeta = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: disabledRun,
    nodeId: negBetaId,
    status: 'success'
  });
  assert.equal(successDisabledBeta.ok, true, successDisabledBeta.reason);
  assert.equal(successDisabledBeta.decision.action, 'complete');
  assert.equal(successDisabledBeta.decision.completed, true);

  const boundAlphaId = 'rt_bound_alpha_' + suffix;
  const boundBetaId = 'rt_bound_beta_' + suffix;
  const boundNodes = [
    { id: boundAlphaId, prompt: 'RT_BOUND_ALPHA_' + suffix },
    { id: boundBetaId, prompt: 'RT_BOUND_BETA_' + suffix }
  ];
  const boundRun = 'rt_bound_' + suffix;
  const regBound = await executeRetryTool(ctx, assert, {
    action: 'register',
    runId: boundRun,
    nodes: boundNodes,
    retryEnabled: true
  });
  assert.equal(regBound.ok, true, regBound.reason);

  const missingTrace = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: boundRun,
    nodeId: boundAlphaId,
    status: 'failure'
  });
  assert.equal(missingTrace.ok, false);
  assert.equal(missingTrace.reason, 'missing-error-traceback');

  const wrongNode = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: boundRun,
    nodeId: boundBetaId,
    status: 'failure',
    errorTraceback: 'RT_WRONG_' + suffix
  });
  assert.equal(wrongNode.ok, false);
  assert.equal(wrongNode.reason, 'node-not-current');

  const errBound = 'RT_BOUND_ERR_' + suffix;
  const goodAfterInvalid = await executeRetryTool(ctx, assert, {
    action: 'node_result',
    runId: boundRun,
    nodeId: boundAlphaId,
    status: 'failure',
    errorTraceback: errBound
  });
  assert.equal(goodAfterInvalid.ok, true, goodAfterInvalid.reason);
  assert.equal(goodAfterInvalid.decision.action, 'retry');
  assert.equal(goodAfterInvalid.decision.prompt, boundNodes[0].prompt + '\n\n' + errBound);
  assert.equal(goodAfterInvalid.decision.attempt, 2);

  const duplicateId = 'rt_same_' + suffix;
  const dup = await executeRetryTool(ctx, assert, {
    action: 'register',
    runId: 'rt_dup_' + suffix,
    nodes: [
      { id: duplicateId, prompt: 'RT_DUP_1_' + suffix },
      { id: duplicateId, prompt: 'RT_DUP_2_' + suffix }
    ],
    retryEnabled: true
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'node-id-duplicate');

  const again = await executeRetryTool(ctx, assert, {
    action: 'register',
    runId: boundRun,
    nodes: boundNodes,
    retryEnabled: true
  });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'run-exists');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);

  const toolName = 'node_retry_route';
  const suffix = globalThis.crypto.randomUUID();

  const alphaId = 'it_alpha_' + suffix;
  const betaId = 'it_beta_' + suffix;
  const gammaId = 'it_gamma_' + suffix;
  const gammaPrompt = 'IT_GAMMA_PROMPT_' + suffix;
  const betaPrompt = 'IT_BETA_PROMPT_' + suffix;
  const alphaPrompt = 'IT_ALPHA_PROMPT_' + suffix;
  const nodes = [
    { id: alphaId, prompt: alphaPrompt },
    { id: betaId, prompt: betaPrompt },
    { id: gammaId, prompt: gammaPrompt }
  ];
  const enabledRun = 'it_enabled_' + suffix;
  const err1 = 'IT_ERR_ONE_' + suffix;
  const err2 = 'IT_ERR_TWO_' + suffix;
  const err3 = 'IT_ERR_THREE_' + suffix;

  const enabledResult = await runTask({
    prompt: 'Execute the enabled retry routing scenario ' + suffix,
    responses: [
      {
        tool: toolName,
        arguments: { action: 'register', runId: enabledRun, nodes, retryEnabled: true }
      },
      {
        tool: toolName,
        arguments: { action: 'node_result', runId: enabledRun, nodeId: alphaId, status: 'failure', errorTraceback: err1 }
      },
      {
        tool: toolName,
        arguments: { action: 'node_result', runId: enabledRun, nodeId: alphaId, status: 'success' }
      },
      {
        tool: toolName,
        arguments: { action: 'node_result', runId: enabledRun, nodeId: betaId, status: 'failure', errorTraceback: err2 }
      },
      {
        tool: toolName,
        arguments: { action: 'node_result', runId: enabledRun, nodeId: betaId, status: 'failure', errorTraceback: err3 }
      },
      {
        tool: toolName,
        arguments: { action: 'node_result', runId: enabledRun, nodeId: gammaId, status: 'success' }
      },
      'Enabled retry routing scenario finished.'
    ]
  });
  assert.ok(enabledResult && Array.isArray(enabledResult.requests), 'runTask must return requests');
  assert.ok(Array.isArray(enabledResult.events), 'runTask must return events');
  assert.ok(enabledResult.requests.length >= 2, 'registered tool role must drive multiple requests');
  const enabledPayloads = collectToolPayloads(enabledResult, assert, toolName);
  assert.equal(enabledPayloads.length, 6);

  const ep0 = enabledPayloads[0];
  assert.equal(ep0.ok, true, ep0.reason);
  assert.equal(ep0.action, 'registered');
  assert.equal(ep0.currentNodeId, alphaId);
  assert.equal(ep0.retryEnabled, true);

  const ep1 = enabledPayloads[1];
  assert.equal(ep1.ok, true, ep1.reason);
  assert.equal(ep1.decision.action, 'retry');
  assert.equal(ep1.decision.nodeId, alphaId);
  assert.equal(ep1.decision.nextNodeId, alphaId);
  assert.equal(ep1.decision.appededTraceback, true);
  const retryPromptAlpha = alphaPrompt + '\n\n' + err1;
  assert.equal(ep1.decision.prompt, retryPromptAlpha);
  assert.equal(ep1.decision.attempt, 2);
  assert.equal(ep1.decision.maxAttempts, 2);
  assert.equal(ep1.followupCalled, true);
  assert.ok(hasUserMessageContaining(enabledResult, retryPromptAlpha), 'retry must enqueue the prompt with the appended error traceback as a user followup');

  const ep2 = enabledPayloads[2];
  assert.equal(ep2.ok, true, ep2.reason);
  assert.equal(ep2.decision.action, 'next');
  assert.equal(ep2.decision.nodeId, alphaId);
  assert.equal(ep2.decision.nextNodeId, betaId);
  assert.equal(ep2.decision.appededTraceback, false);
  assert.equal(ep2.decision.prompt, betaPrompt);
  assert.equal(ep2.followupCalled, true);
  assert.ok(hasOrderedUserTexts(enabledResult, [retryPromptAlpha, betaPrompt]), 'success transition must enqueue beta prompt after the alpha retry prompt');

  const ep3 = enabledPayloads[3];
  assert.equal(ep3.ok, true, ep3.reason);
  assert.equal(ep3.decision.action, 'retry');
  assert.equal(ep3.decision.nodeId, betaId);
  assert.equal(ep3.decision.nextNodeId, betaId);
  assert.equal(ep3.decision.appededTraceback, true);
  const retryPromptBeta = betaPrompt + '\n\n' + err2;
  assert.equal(ep3.decision.prompt, retryPromptBeta);
  assert.equal(ep3.decision.attempt, 2);
  assert.equal(ep3.followupCalled, true);
  assert.ok(hasOrderedUserTexts(enabledResult, [retryPromptAlpha, betaPrompt, retryPromptBeta]), 'retry followups must be enqueued with exact prompts in route order');

  const ep4 = enabledPayloads[4];
  assert.equal(ep4.ok, true, ep4.reason);
  assert.equal(ep4.decision.action, 'skip');
  assert.equal(ep4.decision.nodeId, betaId);
  assert.equal(ep4.decision.skipNodeId, betaId);
  assert.equal(ep4.decision.nextNodeId, gammaId);
  assert.equal(ep4.decision.appededTraceback, false);
  assert.equal(ep4.decision.prompt, gammaPrompt);
  assert.equal(ep4.decision.completed, false);
  assert.equal(ep4.decision.attempt, null);
  assert.equal(ep4.decision.maxAttempts, 2);
  assert.equal(ep4.followupCalled, true);
  assert.ok(hasOrderedUserTexts(enabledResult, [retryPromptAlpha, betaPrompt, retryPromptBeta, gammaPrompt]), 'skip transition must enqueue gamma prompt after prior retry prompts in order');
  assert.equal(hasUserMessageContaining(enabledResult, betaPrompt + '\n\n' + err3), false, 'exhausted retry must skip without enqueueing another traceback prompt');

  const ep5 = enabledPayloads[5];
  assert.equal(ep5.ok, true, ep5.reason);
  assert.equal(ep5.decision.action, 'complete');
  assert.equal(ep5.decision.nodeId, gammaId);
  assert.equal(ep5.decision.completed, true);
  assert.equal(ep5.decision.prompt, null);
  assert.equal(ep5.decision.nextNodeId, null);
  assert.equal(ep5.decision.appededTraceback, false);
  assert.equal(ep5.followupCalled, false);
  const enabledUserTexts = collectOrderedUserTexts(enabledResult);
  assert.equal(enabledUserTexts.filter(text => text === gammaPrompt).length, 1, 'completion must not enqueue another followup after gamma');

  const dAlphaId = 'it_dis_alpha_' + suffix;
  const dBetaId = 'it_dis_beta_' + suffix;
  const dAlphaPrompt = 'IT_DIS_ALPHA_PROMPT_' + suffix;
  const dBetaPrompt = 'IT_DIS_BETA_PROMPT_' + suffix;
  const disabledNodes = [
    { id: dAlphaId, prompt: dAlphaPrompt },
    { id: dBetaId, prompt: dBetaPrompt }
  ];
  const disabledRun = 'it_disabled_' + suffix;
  const errDisabled = 'IT_DIS_ERR_' + suffix;

  const disabledResult = await runTask({
    prompt: 'Execute the disabled retry routing scenario ' + suffix,
    responses: [
      {
        tool: toolName,
        arguments: { action: 'register', runId: disabledRun, nodes: disabledNodes, retryEnabled: false }
      },
      {
        tool: toolName,
        arguments: { action: 'node_result', runId: disabledRun, nodeId: dAlphaId, status: 'failure', errorTraceback: errDisabled }
      },
      {
        tool: toolName,
        arguments: { action: 'node_result', runId: disabledRun, nodeId: dAlphaId, status: 'success' }
      },
      'Disabled retry routing scenario finished.'
    ]
  });
  assert.ok(disabledResult && Array.isArray(disabledResult.requests), 'runTask must return requests');
  assert.ok(disabledResult.requests.length >= 2, 'disabled scenario must drive multiple requests');
  const disabledPayloads = collectToolPayloads(disabledResult, assert, toolName);
  assert.equal(disabledPayloads.length, 3);

  const dp0 = disabledPayloads[0];
  assert.equal(dp0.ok, true, dp0.reason);
  assert.equal(dp0.action, 'registered');
  assert.equal(dp0.currentNodeId, dAlphaId);
  assert.equal(dp0.retryEnabled, false);

  const dp1 = disabledPayloads[1];
  assert.equal(dp1.ok, true, dp1.reason);
  assert.equal(dp1.decision.action, 'none');
  assert.equal(dp1.decision.nodeId, dAlphaId);
  assert.equal(dp1.decision.appededTraceback, false);
  assert.equal(dp1.decision.prompt, null);
  assert.equal(dp1.decision.nextNodeId, null);
  assert.equal(dp1.decision.skipNodeId, null);
  assert.equal(dp1.decision.completed, false);
  assert.equal(dp1.decision.attempt, null);
  assert.equal(dp1.decision.maxAttempts, 2);
  assert.equal(dp1.followupCalled, false);
  assert.equal(hasUserMessageContaining(disabledResult, dAlphaPrompt + '\n\n' + errDisabled), false, 'disabled retry must not enqueue a traceback retry prompt');

  const dp2 = disabledPayloads[2];
  assert.equal(dp2.ok, true, dp2.reason);
  assert.equal(dp2.decision.action, 'next');
  assert.equal(dp2.decision.nodeId, dAlphaId);
  assert.equal(dp2.decision.nextNodeId, dBetaId);
  assert.equal(dp2.decision.appededTraceback, false);
  assert.equal(dp2.decision.prompt, dBetaPrompt);
  assert.equal(dp2.followupCalled, true);
}
