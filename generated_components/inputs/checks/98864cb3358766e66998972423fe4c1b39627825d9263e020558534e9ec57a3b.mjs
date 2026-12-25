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

function errorText(value) {
  if (value && typeof value.message === 'string') return value.message;
  if (typeof value === 'string') return value;
  return 'tool error';
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('validationRepairGate');
  assert.ok(service, 'validationRepairGate service must be provided');
  assert.equal(typeof service.getConfig, 'function');
  assert.equal(typeof service.configure, 'function');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(
    definitions.some((entry) => entry && entry.name === 'validationRepairGate'),
    'validationRepairGate tool must be registered'
  );

  const previous = service.getConfig();
  const suffix = globalThis.crypto.randomUUID().replace(/-/g, '');
  const fixToolName = 'gateFixHelper' + suffix;
  const recompileToolName = 'gateRecompileHelper' + suffix;
  const handoffToolName = 'gateHandoffHelper' + suffix;
  const helperCalls = [];
  let recompilePass = true;

  async function callGate(input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'validationRepairGate',
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch must return results');
    const hit = batch.results.find((entry) => entry && entry.callId === callId);
    assert.ok(hit, 'tool batch must contain the matching callId');
    const item = hit.result;
    assert.ok(item, 'tool result item must exist');
    assert.equal(item.isError, false, errorText(item.error));
    return item.value;
  }

  function gateInput(workflowId) {
    return {
      workflowId: workflowId,
      workflow: {
        nodes: [{ id: 'synthetic-node-' + suffix, type: 'synthetic-op' }]
      },
      validation: { errors: ['synthetic structural or parameter mismatch'] }
    };
  }

  try {
    await ctx.tools.register({
      name: fixToolName,
      description: 'Synthetic host fix tool used by standalone checks to observe repair dispatch.',
      parameters: {
        type: 'object',
        properties: {
          phase: { type: 'string' },
          workflowId: { type: 'string' },
          workflow: { type: 'object' },
          validation: { type: 'object' }
        },
        required: ['phase', 'workflowId', 'workflow']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        helperCalls.push({
          phase: 'fix',
          workflowId: args.workflowId,
          workflow: args.workflow,
          validation: args.validation
        });
        return { workflow: { ...args.workflow, repairedMarker: suffix } };
      }
    });

    await ctx.tools.register({
      name: recompileToolName,
      description: 'Synthetic host recompile tool used by standalone checks to observe recompile dispatch.',
      parameters: {
        type: 'object',
        properties: {
          phase: { type: 'string' },
          workflowId: { type: 'string' },
          workflow: { type: 'object' },
          validation: { type: 'object' }
        },
        required: ['phase', 'workflowId', 'workflow']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        helperCalls.push({
          phase: 'recompile',
          workflowId: args.workflowId,
          workflow: args.workflow,
          validation: args.validation
        });
        return { passed: recompilePass };
      }
    });

    await ctx.tools.register({
      name: handoffToolName,
      description: 'Synthetic host handoff tool used by standalone checks to observe execution entry delivery.',
      parameters: {
        type: 'object',
        properties: {
          phase: { type: 'string' },
          workflowId: { type: 'string' },
          workflow: { type: 'object' }
        },
        required: ['phase', 'workflowId', 'workflow']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        helperCalls.push({
          phase: 'handoff',
          workflowId: args.workflowId,
          workflow: args.workflow
        });
        return { received: true };
      }
    });

    const configured = service.configure({
      gateEnabled: true,
      fixTool: fixToolName,
      recompileTool: recompileToolName,
      handoffTool: handoffToolName
    });
    assert.equal(configuredSafe(configured), true);

    helperCalls.length = 0;
    recompilePass = true;
    const positiveInput = gateInput('gate-runtime-positive-' + suffix);
    const positive = await callGate(positiveInput);
    assert.equal(positive.gateEnabled, true);
    assert.equal(positive.status, 'released');
    assert.equal(positive.blocked, false);
    assert.equal(positive.allowedToExecution, true);
    assert.equal(positive.attempts, 1);
    assert.equal(positive.fixCalled, true);
    assert.equal(positive.recompileCalled, true);
    assert.equal(positive.handoffCalled, true);
    assert.equal(positive.handoffDelivered, true);
    assert.equal(positive.missingConfig.length, 0);
    assert.equal(helperCalls.map((call) => call.phase).join('>'), 'fix>recompile>handoff');
    assert.equal(helperCalls.length, 3);
    assert.equal(helperCalls[0].workflowId, positiveInput.workflowId);
    assert.equal(helperCalls[0].workflow.nodes[0].id, positiveInput.workflow.nodes[0].id);
    assert.equal(helperCalls[0].validation.errors[0], positiveInput.validation.errors[0]);
    assert.equal(helperCalls[1].workflow.repairedMarker, suffix);
    assert.equal(helperCalls[2].workflow.repairedMarker, suffix);

    helperCalls.length = 0;
    recompilePass = false;
    const blockedWorkflowId = 'gate-runtime-blocked-' + suffix;
    const blocked = await callGate(gateInput(blockedWorkflowId));
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.allowedToExecution, false);
    assert.equal(blocked.attempts, 1);
    assert.equal(blocked.fixCalled, true);
    assert.equal(blocked.recompileCalled, true);
    assert.equal(blocked.handoffCalled, false);
    assert.equal(blocked.handoffDelivered, false);
    assert.ok(blocked.errors.length > 0, 'failed recompile must be observable');
    assert.equal(helperCalls.map((call) => call.phase).join('>'), 'fix>recompile');
    assert.equal(helperCalls.length, 2);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(helperCalls.length, 2, 'failed recompile must not auto-retry or hand off');

    helperCalls.length = 0;
    recompilePass = true;
    const retried = await callGate(gateInput(blockedWorkflowId));
    assert.equal(retried.attempts, 2);
    assert.equal(retried.status, 'released');
    assert.equal(retried.blocked, false);
    assert.equal(retried.allowedToExecution, true);
    assert.equal(retried.handoffDelivered, true);
    assert.equal(helperCalls.map((call) => call.phase).join('>'), 'fix>recompile>handoff');

    helperCalls.length = 0;
    service.configure({ gateEnabled: false });
    const disabled = await callGate(gateInput('gate-runtime-disabled-' + suffix));
    assert.equal(disabled.gateEnabled, false);
    assert.equal(disabled.status, 'pass-through');
    assert.equal(disabled.blocked, false);
    assert.equal(disabled.allowedToExecution, true);
    assert.equal(disabled.fixCalled, false);
    assert.equal(disabled.recompileCalled, false);
    assert.equal(disabled.handoffCalled, false);
    assert.equal(disabled.handoffDelivered, false);
    assert.equal(disabled.missingConfig.length, 0);
    assert.equal(helperCalls.length, 0);

    helperCalls.length = 0;
    service.configure({
      gateEnabled: true,
      fixTool: null,
      recompileTool: null,
      handoffTool: null
    });
    const missingAll = await callGate(gateInput('gate-runtime-missing-all-' + suffix));
    assert.equal(missingAll.status, 'blocked');
    assert.equal(missingAll.blocked, true);
    assert.equal(missingAll.allowedToExecution, false);
    assert.equal(missingAll.missingConfig.join('>'), 'fixTool>recompileTool>handoffTool');
    assert.equal(helperCalls.length, 0);

    helperCalls.length = 0;
    service.configure({
      gateEnabled: true,
      fixTool: fixToolName,
      recompileTool: null,
      handoffTool: handoffToolName
    });
    const missingPartial = await callGate(gateInput('gate-runtime-missing-partial-' + suffix));
    assert.equal(missingPartial.status, 'blocked');
    assert.equal(missingPartial.blocked, true);
    assert.equal(missingPartial.allowedToExecution, false);
    assert.equal(missingPartial.missingConfig.join('>'), 'recompileTool');
    assert.equal(helperCalls.length, 0);

    const badCallId = globalThis.crypto.randomUUID();
    const badBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: badCallId,
        name: 'validationRepairGate',
        arguments: JSON.stringify({ workflowId: '   ', workflow: [], validation: null })
      }],
      signal: new AbortController().signal
    });
    assert.ok(badBatch && Array.isArray(badBatch.results), 'invalid tool batch must return results');
    const badHit = badBatch.results.find((entry) => entry && entry.callId === badCallId);
    assert.ok(badHit && badHit.result, 'invalid tool call must return a result item');
    assert.equal(badHit.result.isError, true, 'invalid gate arguments must be rejected');
  } finally {
    service.configure({ gateEnabled: false });
    service.configure(previous);
  }
}

function configuredSafe(configured) {
  return configured !== null
    && typeof configured === 'object'
    && configured.gateEnabled === true
    && typeof configured.fixTool === 'string';
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('validationRepairGate');
  assert.ok(service, 'validationRepairGate service must be provided');
  const previous = service.getConfig();
  const suffix = globalThis.crypto.randomUUID().replace(/-/g, '');
  const fixToolName = 'gateFixReal' + suffix;
  const recompileToolName = 'gateRecompileReal' + suffix;
  const handoffToolName = 'gateHandoffReal' + suffix;
  const helperCalls = [];
  let recompilePass = true;

  function gateInput(workflowId) {
    return {
      workflowId: workflowId,
      workflow: {
        nodes: [{ id: 'synthetic-real-node-' + suffix, type: 'synthetic-op' }]
      },
      validation: { errors: ['synthetic validation failure in real turn'] }
    };
  }

  function findToolPayload(result, expectedWorkflowId) {
    const call = result.events.find(
      (event) => event.type === 'tool/call'
        && event.data
        && event.data.name === 'validationRepairGate'
    );
    assert.ok(call && call.data && call.data.callId, 'tool/call must include callId');
    const callArgs = typeof call.data.arguments === 'string'
      ? JSON.parse(call.data.arguments)
      : call.data.arguments;
    assert.equal(callArgs.workflowId, expectedWorkflowId);
    const message = result.events.find(
      (event) => event.type === 'tool/result'
        && event.data
        && event.data.message
        && event.data.message.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'matching tool/result message must exist');
    assert.notEqual(message.isError, true);
    return unwrap(message.content);
  }

  try {
    await ctx.tools.register({
      name: fixToolName,
      description: 'Synthetic host fix tool used by integration checks to observe repair dispatch.',
      parameters: {
        type: 'object',
        properties: {
          phase: { type: 'string' },
          workflowId: { type: 'string' },
          workflow: { type: 'object' },
          validation: { type: 'object' }
        },
        required: ['phase', 'workflowId', 'workflow']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        helperCalls.push({ phase: 'fix', workflowId: args.workflowId, workflow: args.workflow });
        return { workflow: { ...args.workflow, repairedMarker: suffix } };
      }
    });

    await ctx.tools.register({
      name: recompileToolName,
      description: 'Synthetic host recompile tool used by integration checks to observe recompile dispatch.',
      parameters: {
        type: 'object',
        properties: {
          phase: { type: 'string' },
          workflowId: { type: 'string' },
          workflow: { type: 'object' },
          validation: { type: 'object' }
        },
        required: ['phase', 'workflowId', 'workflow']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        helperCalls.push({ phase: 'recompile', workflowId: args.workflowId, workflow: args.workflow });
        return { passed: recompilePass };
      }
    });

    await ctx.tools.register({
      name: handoffToolName,
      description: 'Synthetic host handoff tool used by integration checks to observe execution delivery.',
      parameters: {
        type: 'object',
        properties: {
          phase: { type: 'string' },
          workflowId: { type: 'string' },
          workflow: { type: 'object' }
        },
        required: ['phase', 'workflowId', 'workflow']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        helperCalls.push({ phase: 'handoff', workflowId: args.workflowId, workflow: args.workflow });
        return { received: true };
      }
    });

    service.configure({
      gateEnabled: true,
      fixTool: fixToolName,
      recompileTool: recompileToolName,
      handoffTool: handoffToolName
    });

    helperCalls.length = 0;
    recompilePass = true;
    const positiveInput = gateInput('gate-integration-positive-' + suffix);
    const positiveResult = await runTask({
      prompt: 'Invoke validationRepairGate for the synthetic failed workflow, then report completion.',
      responses: [
        { tool: 'validationRepairGate', arguments: positiveInput },
        'Positive integration turn complete.'
      ]
    });
    assert.ok(positiveResult.requests.length >= 2, 'tool flow must perform at least two requests');
    const positivePayload = findToolPayload(positiveResult, positiveInput.workflowId);
    assert.ok(positivePayload && typeof positivePayload === 'object', 'tool payload must be an object');
    assert.equal(positivePayload.status, 'released');
    assert.equal(positivePayload.blocked, false);
    assert.equal(positivePayload.allowedToExecution, true);
    assert.equal(positivePayload.handoffDelivered, true);
    assert.equal(helperCalls.map((call) => call.phase).join('>'), 'fix>recompile>handoff');
    assert.equal(helperCalls.length, 3);

    helperCalls.length = 0;
    recompilePass = false;
    const blockedInput = gateInput('gate-integration-blocked-' + suffix);
    const blockedResult = await runTask({
      prompt: 'Invoke validationRepairGate for the synthetic failed workflow whose recompile fails, then report completion.',
      responses: [
        { tool: 'validationRepairGate', arguments: blockedInput },
        'Blocked integration turn complete.'
      ]
    });
    assert.ok(blockedResult.requests.length >= 2, 'blocked tool flow must still complete a real turn');
    const blockedPayload = findToolPayload(blockedResult, blockedInput.workflowId);
    assert.ok(blockedPayload && typeof blockedPayload === 'object', 'tool payload must be an object');
    assert.equal(blockedPayload.status, 'blocked');
    assert.equal(blockedPayload.blocked, true);
    assert.equal(blockedPayload.allowedToExecution, false);
    assert.equal(blockedPayload.fixCalled, true);
    assert.equal(blockedPayload.recompileCalled, true);
    assert.equal(blockedPayload.handoffCalled, false);
    assert.equal(blockedPayload.handoffDelivered, false);
    assert.equal(helperCalls.map((call) => call.phase).join('>'), 'fix>recompile');
    assert.equal(helperCalls.length, 2);

    helperCalls.length = 0;
    service.configure({ gateEnabled: false });
    const disabledInput = gateInput('gate-integration-disabled-' + suffix);
    const disabledResult = await runTask({
      prompt: 'Invoke validationRepairGate for the synthetic failed workflow while the gate is disabled, then report completion.',
      responses: [
        { tool: 'validationRepairGate', arguments: disabledInput },
        'Disabled integration turn complete.'
      ]
    });
    assert.ok(disabledResult.requests.length >= 2, 'disabled gate flow must still complete a real turn');
    const disabledPayload = findToolPayload(disabledResult, disabledInput.workflowId);
    assert.ok(disabledPayload && typeof disabledPayload === 'object', 'tool payload must be an object');
    assert.equal(disabledPayload.status, 'pass-through');
    assert.equal(disabledPayload.blocked, false);
    assert.equal(disabledPayload.allowedToExecution, true);
    assert.equal(disabledPayload.fixCalled, false);
    assert.equal(disabledPayload.recompileCalled, false);
    assert.equal(disabledPayload.handoffCalled, false);
    assert.equal(disabledPayload.handoffDelivered, false);
    assert.equal(helperCalls.length, 0);
  } finally {
    service.configure({ gateEnabled: false });
    service.configure(previous);
  }
}
