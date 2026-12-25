const CONTROL_TOOL = 'turn-budget-reminder-control';
const CONTROL_GUIDANCE = '请在该额度内优先获取关键信息，避免重复或无效询问。';

function remiderCore(remaining) {
  return '当前剩余回合数：' + remaining + '。' + CONTROL_GUIDANCE;
}

function textOf(value) {
  if (typeof value === 'string') return value;
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? serialized : '';
  } catch {
    return String(value);
  }
}

function containsText(value, target) {
  return textOf(value).includes(target);
}

function assembledSectionsText(assembled) {
  if (!assembled || typeof assembled !== 'object') return '';
  if (assembled.sections !== undefined) return textOf(assembled.sections);
  return textOf(assembled);
}

function systemPromptTextOf(request) {
  if (!request || typeof request !== 'object') return '';
  if (request.systemPrompt !== undefined) return textOf(request.systemPrompt);
  if (request.system !== undefined) return textOf(request.system);
  if (request.systemMessage !== undefined) return textOf(request.systemMessage);
  const messages = Array.isArray(request.messages) ? request.messages : [];
  const systemMessages = messages.filter((message) =>
    message && typeof message === 'object' &&
    (message.role === 'system' || message.role === 'developer' || message.type === 'system')
  );
  if (systemMessages.length > 0) return textOf(systemMessages);
  if (messages.length > 0) return textOf(messages[0]);
  return textOf(request);
}

function extractReminderCount(value) {
  const raw = textOf(value);
  const match = /当前剩余回合数：([0-9]+)/.exec(raw);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) ? parsed : null;
}

async function invokeTool(ctx, assert, toolName, args) {
  const callId = 'tbr-call-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((row) => row.callId === callId);
  assert.ok(hit, 'control tool result missing for callId ' + callId);
  const item = hit.result;
  assert.ok(item, 'control tool envelope missing for callId ' + callId);
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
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

function payloadsOf(runResult, assert, toolName) {
  const calls = runResult.events.filter((event) =>
    event && event.type === 'tool/call' && event.data?.name === toolName
  );
  const payloads = [];
  for (const call of calls) {
    const callId = call?.data?.callId;
    assert.ok(callId, 'tool/call callId missing');
    const resultEvent = runResult.events.find((event) =>
      event && event.type === 'tool/result' && event.data?.message?.toolCallId === callId
    );
    assert.ok(resultEvent, 'tool/result missing for ' + callId);
    const message = resultEvent?.data?.message;
    assert.ok(message, 'tool result message missing for ' + callId);
    assert.notEqual(message.isError, true, 'tool protocol error for ' + callId);
    payloads.push(unwrap(message.content));
  }
  return payloads;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uid = globalThis.crypto.randomUUID();
  const mainScope = 'tbr-runtime-main-' + uid;
  const wideScope = 'tbr-runtime-wide-' + uid;
  const floorScope = 'tbr-runtime-floor-' + uid;
  const missingScope = 'tbr-runtime-missing-' + uid;

  try {
    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'tools.definitions() must return an array');
    assert.equal(
      definitions.some((definition) => definition && definition.name === CONTROL_TOOL),
      true,
      'turn-budget-reminder-control must be registered'
    );

    const initialAssembled = await ctx.systemPrompt.assemble({ sessionId: mainScope });
    assert.equal(
      containsText(assembledSectionsText(initialAssembled), '当前剩余回合数：'),
      false,
      'no reminder may appear before any configured step'
    );

    const invalidReset = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'reset',
      sessionId: mainScope,
      turnBudget: 0,
      eneabled: true
    });
    assert.equal(invalidReset.ok, false);
    assert.equal(invalidReset.reason, 'invalid-turnBudget');

    const afterInvalid = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'state',
      sessionId: mainScope
    });
    assert.equal(afterInvalid.ok, true);
    assert.equal(afterInvalid.turnBudget, null);
    assert.equal(afterInvalid.usedSteps, 0);
    assert.equal(afterInvalid.remaining, null);
    assert.equal(afterInvalid.reason, 'missing-turnBudget');
    assert.equal(afterInvalid.logs.length, 0);

    const resetMain = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'reset',
      sessionId: mainScope,
      turnBudget: 7,
      eneabled: true
    });
    assert.equal(resetMain.ok, true);
    assert.equal(resetMain.turnBudget, 7);
    assert.equal(resetMain.eneabled, true);
    assert.equal(resetMain.usedSteps, 0);
    assert.equal(resetMain.remaining, 7);
    assert.equal(resetMain.logs.length, 0);

    const afterResetAssembled = await ctx.systemPrompt.assemble({ sessionId: mainScope });
    assert.equal(
      containsText(assembledSectionsText(afterResetAssembled), '当前剩余回合数：'),
      false,
      'no reminder before the first completed step'
    );

    const step1 = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'step',
      sessionId: mainScope
    });
    assert.equal(step1.ok, true);
    assert.equal(step1['step'], 1);
    assert.equal(step1.remaining, 6); // 7 - 1 = 6
    assert.equal(step1.injected, true);
    assert.equal(step1.reason, 'enabled');
    assert.equal(containsText(step1.text, remiderCore(6)), true);

    const assembled1 = await ctx.systemPrompt.assemble({ sessionId: mainScope });
    const prompt1 = assembledSectionsText(assembled1);
    assert.equal(containsText(prompt1, remiderCore(6)), true, 'enabled reminder must enter next system prompt');
    assert.equal(containsText(prompt1, '优先获取关键信息'), true);
    assert.equal(containsText(prompt1, remiderCore(7)), false, 'prompt must use remaining not total budget');

    const step2 = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'step',
      sessionId: mainScope
    });
    assert.equal(step2.ok, true);
    assert.equal(step2['step'], 2);
    assert.equal(step2.remaining, 5); // 7 - 2 = 5
    assert.equal(step2.injected, true);
    assert.equal(containsText(step2.text, remiderCore(5)), true);

    const assembled2 = await ctx.systemPrompt.assemble({ sessionId: mainScope });
    const prompt2 = assembledSectionsText(assembled2);
    assert.equal(containsText(prompt2, remiderCore(5)), true);
    assert.equal(containsText(prompt2, remiderCore(6)), false);

    const state2 = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'state',
      sessionId: mainScope
    });
    assert.equal(state2.ok, true);
    assert.equal(state2.usedSteps, 2);
    assert.equal(state2.remaining, 5);
    assert.equal(state2.eneabled, true);
    assert.equal(state2.logs.length, 2);
    assert.equal(state2.logs[0].step, 1);
    assert.equal(state2.logs[0].remaining, 6);
    assert.equal(state2.logs[0].injected, true);
    assert.equal(state2.logs[1].step, 2);
    assert.equal(state2.logs[1].remaining, 5);
    assert.equal(state2.logs[1].injected, true);

    const disabledConfig = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'configure',
      sessionId: mainScope,
      eneabled: false
    });
    assert.equal(disabledConfig.ok, true);
    assert.equal(disabledConfig.eneabled, false);
    assert.equal(disabledConfig.usedSteps, 2);
    assert.equal(disabledConfig.remaining, 5);

    const disabledBeforeStep = await ctx.systemPrompt.assemble({ sessionId: mainScope });
    assert.equal(
      containsText(assembledSectionsText(disabledBeforeStep), '当前剩余回合数：'),
      false,
      'disabled switch must suppress prompt injection'
    );

    const step3 = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'step',
      sessionId: mainScope
    });
    assert.equal(step3.ok, true);
    assert.equal(step3['step'], 3);
    assert.equal(step3.remaining, 4); // 7 - 3 = 4, counting continues while disabled
    assert.equal(step3.injected, false);
    assert.equal(step3.text, '');
    assert.equal(step3.reason, 'disabled');

    const assembled3 = await ctx.systemPrompt.assemble({ sessionId: mainScope });
    assert.equal(
      containsText(assembledSectionsText(assembled3), '当前剩余回合数：'),
      false,
      'disabled path must not inject on next model call'
    );

    const state3 = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'state',
      sessionId: mainScope
    });
    assert.equal(state3.ok, true);
    assert.equal(state3.usedSteps, 3);
    assert.equal(state3.remaining, 4);
    assert.equal(state3.eneabled, false);
    assert.equal(state3.logs.length, 3);
    assert.equal(state3.logs[2].step, 3);
    assert.equal(state3.logs[2].remaining, 4);
    assert.equal(state3.logs[2].injected, false);
    assert.equal(state3.logs[2].text, '');
    assert.equal(state3.logs[2].reason, 'disabled');

    const reenabledConfig = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'configure',
      sessionId: mainScope,
      eneabled: true
    });
    assert.equal(reenabledConfig.ok, true);
    assert.equal(reenabledConfig.eneabled, true);
    assert.equal(reenabledConfig.usedSteps, 3);
    assert.equal(reenabledConfig.remaining, 4);

    const step4 = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'step',
      sessionId: mainScope
    });
    assert.equal(step4.ok, true);
    assert.equal(step4['step'], 4);
    assert.equal(step4.remaining, 3); // 7 - 4 = 3
    assert.equal(step4.injected, true);
    assert.equal(containsText(step4.text, remiderCore(3)), true);

    const assembled4 = await ctx.systemPrompt.assemble({ sessionId: mainScope });
    assert.equal(containsText(assembledSectionsText(assembled4), remiderCore(3)), true);

    const resetWide = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'reset',
      sessionId: wideScope,
      turnBudget: 10,
      eneabled: true
    });
    assert.equal(resetWide.ok, true);
    assert.equal(resetWide.remaining, 10);

    const wideStep1 = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'step',
      sessionId: wideScope
    });
    assert.equal(wideStep1.ok, true);
    assert.equal(wideStep1['step'], 1);
    assert.equal(wideStep1.remaining, 9); // different total budget 10 - 1 = 9
    assert.equal(wideStep1.injected, true);
    assert.equal(containsText(wideStep1.text, remiderCore(9)), true);

    const assembledWide = await ctx.systemPrompt.assemble({ sessionId: wideScope });
    assert.equal(containsText(assembledSectionsText(assembledWide), remiderCore(9)), true);
    assert.equal(containsText(assembledSectionsText(assembledWide), remiderCore(6)), false);

    const resetFloor = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'reset',
      sessionId: floorScope,
      turnBudget: 1,
      eneabled: true
    });
    assert.equal(resetFloor.ok, true);
    assert.equal(resetFloor.remaining, 1);

    const floorStep1 = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'step',
      sessionId: floorScope
    });
    assert.equal(floorStep1.ok, true);
    assert.equal(floorStep1.remaining, 0); // 1 - 1 = 0
    assert.equal(floorStep1.injected, true);
    assert.equal(containsText(floorStep1.text, remiderCore(0)), true);

    const floorStep2 = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'step',
      sessionId: floorScope
    });
    assert.equal(floorStep2.ok, true);
    assert.equal(floorStep2['step'], 2);
    assert.equal(floorStep2.remaining, 0); // bounded at zero, never negative
    assert.equal(floorStep2.injected, true);
    assert.equal(containsText(floorStep2.text, remiderCore(0)), true);

    const assembledFloor = await ctx.systemPrompt.assemble({ sessionId: floorScope });
    assert.equal(containsText(assembledSectionsText(assembledFloor), remiderCore(0)), true);

    const missingReset = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'reset',
      sessionId: missingScope,
      eneabled: true
    });
    assert.equal(missingReset.ok, false);
    assert.equal(missingReset.turnBudget, null);
    assert.equal(missingReset.remaining, null);
    assert.equal(missingReset.reason, 'missing-turnBudget');

    const missingStep = await invokeTool(ctx, assert, CONTROL_TOOL, {
      action: 'step',
      sessionId: missingScope
    });
    assert.equal(missingStep.ok, false);
    assert.equal(missingStep.remaining, null);
    assert.equal(missingStep.injected, false);
    assert.equal(missingStep.text, '');
    assert.equal(missingStep.reason, 'missing-turnBudget');

    const assembledMissing = await ctx.systemPrompt.assemble({ sessionId: missingScope });
    assert.equal(
      containsText(assembledSectionsText(assembledMissing), '当前剩余回合数：'),
      false,
      'missing budget must not fall back to an invented default reminder'
    );
  } finally {
    for (const scope of [mainScope, wideScope, floorScope, missingScope]) {
      try {
        await invokeTool(ctx, assert, CONTROL_TOOL, {
          action: 'clear',
          sessionId: scope
        });
      } catch {
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const budget = 7;

  const runEnabled = await runTask({
    prompt: '请先调用回合预算控制工具重置预算并推进一步，然后给出简短完成确认。',
    responses: [
      { tool: CONTROL_TOOL, arguments: { action: 'reset', turnBudget: budget, eneabled: true } },
      { tool: CONTROL_TOOL, arguments: { action: 'step' } },
      '回合预算步骤已完成。'
    ]
  });
  assert.ok(
    runEnabled && Array.isArray(runEnabled.requests) && Array.isArray(runEnabled.events),
    'runTask must return requests and events arrays'
  );
  assert.ok(runEnabled.requests.length >= 3, 'expected at least three model requests');
  const enabledPayloads = payloadsOf(runEnabled, assert, CONTROL_TOOL);
  assert.ok(enabledPayloads.length >= 2, 'expected two control tool executions');
  assert.equal(enabledPayloads[0].ok, true);
  assert.equal(enabledPayloads[0].turnBudget, budget);
  assert.equal(enabledPayloads[0].usedSteps, 0);
  assert.equal(enabledPayloads[0].remaining, budget);

  const enabledStep = enabledPayloads[1];
  assert.equal(enabledStep.ok, true);
  assert.ok(Number.isInteger(enabledStep['step']) && enabledStep['step'] >= 1, 'step count must advance');
  assert.ok(
    Number.isInteger(enabledStep.remaining) && enabledStep.remaining >= 0 && enabledStep.remaining < budget,
    'remaining turn count must be below total budget after a step'
  );
  assert.equal(enabledStep.injected, true);
  assert.equal(containsText(enabledStep.text, '当前剩余回合数：' + enabledStep.remaining + '。'), true);
  assert.equal(containsText(enabledStep.text, '优先获取关键信息'), true);

  const firstEnabledPrompt = systemPromptTextOf(runEnabled.requests[0]);
  assert.equal(
    containsText(firstEnabledPrompt, '当前剩余回合数：'),
    false,
    'reminder must not appear before any completed step'
  );

  const finalEnabledPrompt = systemPromptTextOf(
    runEnabled.requests[runEnabled.requests.length - 1]
  );
  const enabledInjectedRemaining = extractReminderCount(finalEnabledPrompt);
  assert.ok(enabledInjectedRemaining !== null, 'next model call must receive remaining-turn reminder');
  assert.ok(
    enabledInjectedRemaining >= 0 && enabledInjectedRemaining < budget,
    'injected remaining turns must be derived below total budget'
  );
  assert.equal(containsText(finalEnabledPrompt, remiderCore(enabledInjectedRemaining)), true);
  assert.equal(containsText(finalEnabledPrompt, '优先获取关键信息'), true);
  assert.ok(
    enabledInjectedRemaining <= enabledStep.remaining,
    'injected remainder must not exceed post-step state'
  );

  const runDisabled = await runTask({
    prompt: '请在停用状态下调用回合预算控制工具重置预算并推进一步，然后给出简短完成确认。',
    responses: [
      { tool: CONTROL_TOOL, arguments: { action: 'reset', turnBudget: budget, eneabled: false } },
      { tool: CONTROL_TOOL, arguments: { action: 'step' } },
      '停用状态下的步骤已完成。'
    ]
  });
  assert.ok(
    runDisabled && Array.isArray(runDisabled.requests) && Array.isArray(runDisabled.events),
    'runTask must return requests and events arrays for disabled case'
  );
  assert.ok(runDisabled.requests.length >= 3, 'expected at least three model requests in disabled case');
  const disabledPayloads = payloadsOf(runDisabled, assert, CONTROL_TOOL);
  assert.ok(disabledPayloads.length >= 2, 'expected two control tool executions in disabled case');
  assert.equal(disabledPayloads[0].ok, true);
  assert.equal(disabledPayloads[0].turnBudget, budget);
  assert.equal(disabledPayloads[0].eneabled, false);
  assert.equal(disabledPayloads[0].usedSteps, 0);
  assert.equal(disabledPayloads[0].remaining, budget);

  const disabledStep = disabledPayloads[1];
  assert.equal(disabledStep.ok, true);
  assert.equal(disabledStep.injected, false);
  assert.equal(disabledStep.text, '');
  assert.equal(disabledStep.reason, 'disabled');
  assert.ok(
    Number.isInteger(disabledStep.remaining) && disabledStep.remaining >= 0 && disabledStep.remaining < budget,
    'disabled mode must still maintain remaining state without injection'
  );

  const finalDisabledPrompt = systemPromptTextOf(
    runDisabled.requests[runDisabled.requests.length - 1]
  );
  assert.equal(
    extractReminderCount(finalDisabledPrompt),
    null,
    'disabled mode must not inject remaining-turn reminder into next model call'
  );
  assert.equal(
    containsText(finalDisabledPrompt, '当前剩余回合数：'),
    false,
    'disabled mode must keep remaining-turn prompt absent'
  );
}
