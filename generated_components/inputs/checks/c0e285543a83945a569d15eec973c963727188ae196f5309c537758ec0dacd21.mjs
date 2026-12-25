function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const gate = ctx.reflect.get('medTaskEligibilityGate');
  assert.ok(gate, 'medTaskEligibilityGate service must be registered');
  assert.equal(typeof gate.configure, 'function', 'gate.configure must be a function');
  assert.equal(typeof gate.getDecision, 'function', 'gate.getDecision must be a function');
  assert.equal(typeof gate.getState, 'function', 'gate.getState must be a function');
  assert.equal(typeof ctx.tools.register, 'function', 'ctx.tools.register must be available');
  assert.equal(typeof ctx.tools.execute, 'function', 'ctx.tools.execute must be available');

  const prior = gate.getState();
  const priorEnabled = typeof prior?.enabled === 'boolean' ? prior.enabled : true;
  const priorTargets = Array.isArray(prior?.targetToolNames) ? [...prior.targetToolNames] : [];

  const rid = globalThis.crypto.randomUUID();
  const probeName = 'med-gate-runtime-probe-' + rid;
  let executed = 0;

  const disposeProbe = ctx.tools.register({
    name: probeName,
    description: 'Runtime probe for task eligibility skip gate acceptance.',
    parameters: {
      type: 'object',
      properties: {
        tag: { type: 'string' },
        medTaskEligibility: { type: 'object' }
      },
      required: ['tag']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      executed = executed + 1;
      return { executed: true, tag: args.tag };
    }
  });

  const releaseProbe = () => {
    if (typeof disposeProbe === 'function') {
      disposeProbe();
      return;
    }
    if (disposeProbe && typeof disposeProbe.dispose === 'function') {
      disposeProbe.dispose();
    }
  };

  async function callTool(id, args) {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: probeName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === id);
    assert.ok(hit, 'tool call result must exist for ' + id);
    return hit.result;
  }

  const hasRefusal = (item) => {
    if (!item) return false;
    return item.isError === true ||
      String(item.error?.message ?? '').includes('medTaskEligibilityGate') ||
      JSON.stringify(item.value ?? null).includes('medTaskEligibilityGate');
  };

  try {
    gate.configure({ enabled: true, targetToolNames: [probeName] });

    // Exactly 40 assessable patients with two classes is NOT fewer than 40 and is NOT single-class, so it must be allowed.
    const allowTaskId = 'runtime-allow-' + rid;
    let before = executed;
    const allowItem = await callTool('runtime-call-allow-' + rid, {
      tag: 'allow',
      medTaskEligibility: { taskId: allowTaskId, patients: 40, classes: ['A', 'B'] }
    });
    assert.equal(allowItem.isError, false, allowItem.error?.message);
    assert.equal(executed, before + 1, '40 patients with 2 classes must execute the controlled tool');
    assert.ok(allowItem.value && allowItem.value.executed === true, 'allowed call must return the target tool result');
    const allowDecision = gate.getDecision(allowTaskId);
    assert.ok(allowDecision, 'allowed decision must be recorded');
    assert.equal(allowDecision.skip, false, '40 patients with 2 classes must not be skipped');
    assert.equal(allowDecision.reason, null, 'allowed decision must have no skip reason');

    // 39 < 40 assessable patients triggers the numeric skip rule.
    const lowTaskId = 'runtime-low-' + rid;
    before = executed;
    const lowItem = await callTool('runtime-call-low-' + rid, {
      tag: 'low',
      medTaskEligibility: { taskId: lowTaskId, patients: 39, classes: ['A', 'B'] }
    });
    assert.equal(executed, before, '39 assessable patients must be skipped before the controlled tool executes');
    assert.ok(hasRefusal(lowItem), 'low-patient call must be intercepted or expose the gate refusal');
    const lowDecision = gate.getDecision(lowTaskId);
    assert.ok(lowDecision, 'low-patient decision must be recorded');
    assert.equal(lowDecision.skip, true, '39 assessable patients must be marked skip');
    assert.equal(lowDecision.reason, 'patients_below_40', 'low-patient skip reason must be recorded');

    // Duplicate class entries still represent only one distinct outcome class.
    const singleTaskId = 'runtime-single-' + rid;
    before = executed;
    const singleItem = await callTool('runtime-call-single-' + rid, {
      tag: 'single',
      medTaskEligibility: { taskId: singleTaskId, patients: 150, classes: ['only', 'only'] }
    });
    assert.equal(executed, before, 'single distinct class must be skipped before the controlled tool executes');
    assert.ok(hasRefusal(singleItem), 'single-class call must be intercepted or expose the gate refusal');
    const singleDecision = gate.getDecision(singleTaskId);
    assert.ok(singleDecision, 'single-class decision must be recorded');
    assert.equal(singleDecision.skip, true, 'single-class task must be marked skip');
    assert.equal(singleDecision.reason, 'single_class', 'single-class skip reason must be recorded');

    // A targeted controlled call without metadata must fail closed while the gate is enabled.
    before = executed;
    const missingItem = await callTool('runtime-call-missing-' + rid, { tag: 'missing' });
    assert.equal(executed, before, 'targeted call without metadata must not execute the controlled tool');
    assert.ok(hasRefusal(missingItem), 'missing metadata call must expose the gate refusal');

    // Invalid metadata must fail closed and must not record a fabricated allow/skip decision.
    const invalidTaskId = 'runtime-invalid-' + rid;
    before = executed;
    const invalidItem = await callTool('runtime-call-invalid-' + rid, {
      tag: 'invalid',
      medTaskEligibility: { taskId: invalidTaskId, patients: -1, classes: ['A', 'B'] }
    });
    assert.equal(executed, before, 'invalid metadata must not execute the controlled tool');
    assert.ok(hasRefusal(invalidItem), 'invalid metadata call must expose the gate refusal');
    assert.equal(gate.getDecision(invalidTaskId), null, 'invalid metadata must not create a permissive decision');

    // With no configured target list, unmarked calls pass through and marked calls are evaluated.
    gate.configure({ enabled: true, targetToolNames: [] });
    before = executed;
    const unmarkedItem = await callTool('runtime-call-unmarked-' + rid, { tag: 'unmarked' });
    assert.equal(unmarkedItem.isError, false, unmarkedItem.error?.message);
    assert.equal(executed, before + 1, 'unmarked call must pass when no target tool list is configured');
    assert.ok(unmarkedItem.value && unmarkedItem.value.executed === true, 'unmarked call must execute the target tool');

    const defaultLowTaskId = 'runtime-default-low-' + rid;
    before = executed;
    const defaultLowItem = await callTool('runtime-call-default-low-' + rid, {
      tag: 'default-low',
      medTaskEligibility: { taskId: defaultLowTaskId, patients: 39, classes: ['A', 'B'] }
    });
    assert.equal(executed, before, 'marked low-patient call must still be skipped without an explicit target list');
    assert.ok(hasRefusal(defaultLowItem), 'marked low-patient refusal must be visible');
    const defaultLowDecision = gate.getDecision(defaultLowTaskId);
    assert.ok(defaultLowDecision, 'marked low-patient decision must be recorded');
    assert.equal(defaultLowDecision.skip, true, 'marked low-patient task must be skipped');
    assert.equal(defaultLowDecision.reason, 'patients_below_40', 'marked low-patient reason must be recorded');

    // Disabling the gate must pass through both skip-triggering shapes without recording skips.
    gate.configure({ enabled: false, targetToolNames: [probeName] });

    const offLowTaskId = 'runtime-off-low-' + rid;
    before = executed;
    const offLowItem = await callTool('runtime-call-off-low-' + rid, {
      tag: 'off-low',
      medTaskEligibility: { taskId: offLowTaskId, patients: 39, classes: ['A', 'B'] }
    });
    assert.equal(offLowItem.isError, false, offLowItem.error?.message);
    assert.equal(executed, before + 1, 'disabled gate must allow 39-patient task to execute the controlled tool');
    assert.ok(offLowItem.value && offLowItem.value.executed === true, 'disabled low-patient call must return the target tool result');
    assert.equal(gate.getDecision(offLowTaskId), null, 'disabled gate must not record a decision for low-patient task');

    const offSingleTaskId = 'runtime-off-single-' + rid;
    before = executed;
    const offSingleItem = await callTool('runtime-call-off-single-' + rid, {
      tag: 'off-single',
      medTaskEligibility: { taskId: offSingleTaskId, patients: 150, classes: ['only'] }
    });
    assert.equal(offSingleItem.isError, false, offSingleItem.error?.message);
    assert.equal(executed, before + 1, 'disabled gate must allow single-class task to execute the controlled tool');
    assert.ok(offSingleItem.value && offSingleItem.value.executed === true, 'disabled single-class call must return the target tool result');
    assert.equal(gate.getDecision(offSingleTaskId), null, 'disabled gate must not record a decision for single-class task');
  } finally {
    try {
      gate.configure({ enabled: priorEnabled, targetToolNames: priorTargets });
    } catch (_ignored) {}
    releaseProbe();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.equal(typeof runTask, 'function', 'runTask must be provided by the host');
  const gate = ctx.reflect.get('medTaskEligibilityGate');
  assert.ok(gate, 'medTaskEligibilityGate service must be registered');
  assert.equal(typeof gate.configure, 'function', 'gate.configure must be a function');
  assert.equal(typeof gate.getDecision, 'function', 'gate.getDecision must be a function');
  assert.equal(typeof gate.getState, 'function', 'gate.getState must be a function');
  assert.equal(typeof ctx.tools.register, 'function', 'ctx.tools.register must be available');

  const prior = gate.getState();
  const priorEnabled = typeof prior?.enabled === 'boolean' ? prior.enabled : true;
  const priorTargets = Array.isArray(prior?.targetToolNames) ? [...prior.targetToolNames] : [];

  const rid = globalThis.crypto.randomUUID();
  const probeName = 'med-gate-integration-probe-' + rid;
  let executed = 0;

  const disposeProbe = ctx.tools.register({
    name: probeName,
    description: 'Integration probe for task eligibility skip gate acceptance.',
    parameters: {
      type: 'object',
      properties: {
        tag: { type: 'string' },
        medTaskEligibility: { type: 'object' }
      },
      required: ['tag']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      executed = executed + 1;
      return { executed: true, tag: args.tag };
    }
  });

  const releaseProbe = () => {
    if (typeof disposeProbe === 'function') {
      disposeProbe();
      return;
    }
    if (disposeProbe && typeof disposeProbe.dispose === 'function') {
      disposeProbe.dispose();
    }
  };

  const provoke = async (tag, metadata) => {
    const args = { tag };
    if (metadata !== undefined) args.medTaskEligibility = metadata;
    return runTask({
      prompt: 'Run the task eligibility skip gate integration probe for tag ' + tag + '.',
      responses: [
        { tool: probeName, arguments: args },
        'Probe completed.'
      ]
    });
  };

  const messageFor = (result) => {
    const call = result.events.find((entry) => entry.type === 'tool/call' && entry.data.name === probeName);
    assert.ok(call && call.data && call.data.callId, 'tool/call event must exist with a callId');
    const message = result.events.find((entry) =>
      entry.type === 'tool/result' && entry.data.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'tool/result event must match the tool callId');
    return message;
  };

  const messageShowsRefusal = (message) => {
    const payload = unwrap(message.content);
    return message.isError === true ||
      String(message.error?.message ?? '').includes('medTaskEligibilityGate') ||
      JSON.stringify(message.content ?? null).includes('medTaskEligibilityGate') ||
      JSON.stringify(payload).includes('medTaskEligibilityGate');
  };

  try {
    gate.configure({ enabled: true, targetToolNames: [probeName] });

    // 40 patients with two classes satisfies both publication-specified inclusion conditions.
    const allowTaskId = 'integration-allow-' + rid;
    let before = executed;
    const allowResult = await provoke('allow', { taskId: allowTaskId, patients: 40, classes: ['A', 'B'] });
    assert.ok(allowResult.requests.length >= 2, 'allowed integration turn must include tool call and completion request');
    const allowMessage = messageFor(allowResult);
    assert.notEqual(allowMessage.isError, true, 'allowed tool call must not be an error');
    const allowPayload = unwrap(allowMessage.content);
    assert.ok(allowPayload && allowPayload.executed === true, 'allowed integration tool call must return the target tool payload');
    assert.equal(executed, before + 1, 'allowed integration call must execute the controlled tool');
    const allowDecision = gate.getDecision(allowTaskId);
    assert.ok(allowDecision, 'allowed integration decision must be recorded');
    assert.equal(allowDecision.skip, false, '40-patient two-class integration task must not be skipped');
    assert.equal(allowDecision.reason, null, 'allowed integration decision must have no reason');

    // 39 < 40 assessable patients must be stopped before target execution.
    const lowTaskId = 'integration-low-' + rid;
    before = executed;
    const lowResult = await provoke('low', { taskId: lowTaskId, patients: 39, classes: ['A', 'B'] });
    assert.ok(lowResult.requests.length >= 2, 'skipped low-patient turn must still complete the requested agent sequence');
    const lowMessage = messageFor(lowResult);
    assert.ok(messageShowsRefusal(lowMessage), 'skipped low-patient tool result must expose the gate refusal');
    assert.equal(executed, before, 'skipped low-patient integration call must not execute the controlled tool');
    const lowDecision = gate.getDecision(lowTaskId);
    assert.ok(lowDecision, 'skipped low-patient integration decision must be recorded');
    assert.equal(lowDecision.skip, true, '39-patient integration task must be marked skip');
    assert.equal(lowDecision.reason, 'patients_below_40', 'low-patient integration skip reason must be recorded');

    // A single distinct class must be stopped even with enough patients.
    const singleTaskId = 'integration-single-' + rid;
    before = executed;
    const singleResult = await provoke('single', { taskId: singleTaskId, patients: 200, classes: ['only'] });
    assert.ok(singleResult.requests.length >= 2, 'skipped single-class turn must still complete the requested agent sequence');
    const singleMessage = messageFor(singleResult);
    assert.ok(messageShowsRefusal(singleMessage), 'skipped single-class tool result must expose the gate refusal');
    assert.equal(executed, before, 'skipped single-class integration call must not execute the controlled tool');
    const singleDecision = gate.getDecision(singleTaskId);
    assert.ok(singleDecision, 'skipped single-class integration decision must be recorded');
    assert.equal(singleDecision.skip, true, 'single-class integration task must be marked skip');
    assert.equal(singleDecision.reason, 'single_class', 'single-class integration skip reason must be recorded');

    // Disabling the gate must allow the same two skip-triggering shapes to reach the controlled tool.
    gate.configure({ enabled: false, targetToolNames: [probeName] });

    const offLowTaskId = 'integration-off-low-' + rid;
    before = executed;
    const offLowResult = await provoke('off-low', { taskId: offLowTaskId, patients: 39, classes: ['A', 'B'] });
    assert.ok(offLowResult.requests.length >= 2, 'disabled low-patient turn must include tool call and completion request');
    const offLowMessage = messageFor(offLowResult);
    assert.notEqual(offLowMessage.isError, true, 'disabled low-patient tool call must not be an error');
    const offLowPayload = unwrap(offLowMessage.content);
    assert.ok(offLowPayload && offLowPayload.executed === true, 'disabled low-patient tool call must execute and return the target payload');
    assert.equal(executed, before + 1, 'disabled gate must execute the controlled tool for 39 patients');
    assert.equal(gate.getDecision(offLowTaskId), null, 'disabled gate must not record a decision for low-patient task');

    const offSingleTaskId = 'integration-off-single-' + rid;
    before = executed;
    const offSingleResult = await provoke('off-single', { taskId: offSingleTaskId, patients: 200, classes: ['only'] });
    assert.ok(offSingleResult.requests.length >= 2, 'disabled single-class turn must include tool call and completion request');
    const offSingleMessage = messageFor(offSingleResult);
    assert.notEqual(offSingleMessage.isError, true, 'disabled single-class tool call must not be an error');
    const offSinglePayload = unwrap(offSingleMessage.content);
    assert.ok(offSinglePayload && offSinglePayload.executed === true, 'disabled single-class tool call must execute and return the target payload');
    assert.equal(executed, before + 1, 'disabled gate must execute the controlled tool for a single-class task');
    assert.equal(gate.getDecision(offSingleTaskId), null, 'disabled gate must not record a decision for single-class task');
  } finally {
    try {
      gate.configure({ enabled: priorEnabled, targetToolNames: priorTargets });
    } catch (_ignored) {}
    releaseProbe();
  }
}
