export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration');

  const suffix = globalThis.crypto.randomUUID().split('-').join('').slice(0, 12);
  const childTool = `medAccDepChild${suffix}`;
  const parentTool = `medAccDepParent${suffix}`;
  const leafTool = `medAccDepLeaf${suffix}`;
  const childCalc = `medAccChild${suffix}`;
  const parentCalc = `medAccParent${suffix}`;
  const leafCalc = `medAccLeaf${suffix}`;
  const toolName = 'medDepFirstInvoke';

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions));
  assert.ok(
    definitions.some((def) => def && def.name === toolName),
    'medDepFirstInvoke must be registered by the activated plugin'
  );

  const trace = [];
  const result = (callId) => {
    const item = trace.find((entry) => entry.callId === callId);
    assert.ok(item, `no tool result for ${callId}`);
    return item;
  };

  ctx.tools.register({
    name: childTool,
    description: 'Synthetic subcalculator for dependency orchestration acceptance.',
    parameters: {
      type: 'object',
      properties: {
        weightKg: { type: 'number' },
        heightM: { type: 'number' }
      },
      required: ['weightKg', 'heightM']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      trace.push({ callId: trace.length, tool: childTool, args: { ...args } });
      return { bmi: args.weightKg / (args.heightM * args.heightM) };
    }
  });

  ctx.tools.register({
    name: parentTool,
    description: 'Synthetic parent calculator for dependency orchestration acceptance.',
    parameters: {
      type: 'object',
      properties: {
        weightKg: { type: 'number' },
        bmi: { type: 'number' }
      },
      required: ['weightKg', 'bmi']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      trace.push({ callId: trace.length, tool: parentTool, args: { ...args } });
      return { doseMg: args.bmi * args.weightKg };
    }
  });

  ctx.tools.register({
    name: leafTool,
    description: 'Synthetic leaf calculator for runtime boundary checks.',
    parameters: {
      type: 'object',
      properties: { value: { type: 'number' } },
      required: ['value']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      trace.push({ tool: leafTool, args: { ...args } });
      return { doubled: args.value * 2 };
    }
  });

  const calcDefs = {
    [childCalc]: { tool: childTool, requires: ['weightKg', 'heightM'], outputs: ['bmi'] },
    [parentCalc]: { tool: parentTool, requires: ['weightKg', 'bmi'], outputs: ['doseMg'] }
  };

  const positiveInput = {
    target: parentCalc,
    definitions: calcDefs,
    caseState: { weightKg: 80, heightM: 2 }
  };
  const positiveCallId = globalThis.crypto.randomUUID();
  trace.length = 0;
  const positiveBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: positiveCallId,
      name: toolName,
      arguments: JSON.stringify(positiveInput)
    }],
    signal: new AbortController().signal
  });
  const positiveHit = positiveBatch.results.find((entry) => entry.callId === positiveCallId);
  assert.ok(positiveHit);
  const positiveItem = positiveHit.result;
  assert.equal(positiveItem.isError, false, positiveItem.error?.message);
  assert.equal(positiveItem.value.status, 'ok');
  assert.equal(positiveItem.value.hasDependencies, true);
  assert.equal(positiveItem.value.calls.length, 2);
  assert.equal(positiveItem.value.calls[0].calculator, childCalc);
  assert.equal(positiveItem.value.calls[1].calculator, parentCalc);
  assert.equal(positiveItem.value.calls[1].arguments.bmi, 20);
  assert.equal(positiveItem.value.targetOutput.doseMg, 1600);
  assert.equal(trace.length, 2);
  assert.equal(trace[0].tool, childTool);
  assert.equal(trace[1].tool, parentTool);
  assert.equal(trace[1].args.bmi, 20);

  const negativeInput = {
    target: parentCalc,
    definitions: calcDefs,
    caseState: { weightKg: 80, heightM: 2, bmi: 22 }
  };
  const negativeCallId = globalThis.crypto.randomUUID();
  trace.length = 0;
  const negativeBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: negativeCallId,
      name: toolName,
      arguments: JSON.stringify(negativeInput)
    }],
    signal: new AbortController().signal
  });
  const negativeHit = negativeBatch.results.find((entry) => entry.callId === negativeCallId);
  assert.ok(negativeHit);
  const negativeItem = negativeHit.result;
  assert.equal(negativeItem.isError, false, negativeItem.error?.message);
  assert.equal(negativeItem.value.status, 'ok');
  assert.equal(negativeItem.value.hasDependencies, false);
  assert.equal(negativeItem.value.calls.length, 1);
  assert.equal(negativeItem.value.calls[0].calculator, parentCalc);
  assert.equal(negativeItem.value.calls[0].arguments.bmi, 22);
  assert.equal(negativeItem.value.targetOutput.doseMg, 1760);
  assert.equal(trace.length, 1);
  assert.equal(trace[0].tool, parentTool);

  const missingToolCallId = globalThis.crypto.randomUUID();
  trace.length = 0;
  const missingBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: missingToolCallId,
      name: toolName,
      arguments: JSON.stringify({
        target: 'missingTargetCalc',
        definitions: calcDefs,
        caseState: {}
      })
    }],
    signal: new AbortController().signal
  });
  const missingHit = missingBatch.results.find((entry) => entry.callId === missingToolCallId);
  assert.ok(missingHit);
  const missingItem = missingHit.result;
  assert.equal(missingItem.isError, false, missingItem.error?.message);
  assert.equal(missingItem.value.status, 'blocked');
  assert.equal(missingItem.value.reason, 'unknown_target');
  assert.equal(trace.length, 0);

  const traceNow = (callId) => {
    const found = trace.find((entry) => entry.callId === callId);
    assert.ok(found);
    return found;
  };
  assert.equal(typeof traceNow, 'function');
  const directCallId = globalThis.crypto.randomUUID();
  trace.length = 0;
  const directBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: directCallId,
      name: parentTool,
      arguments: JSON.stringify({ weightKg: 80, bmi: 22 })
    }],
    signal: new AbortController().signal
  });
  const directHit = directBatch.results.find((entry) => entry.callId === directCallId);
  assert.ok(directHit);
  const directItem = directHit.result;
  assert.equal(directItem.isError, false, directItem.error?.message);
  assert.equal(directItem.value.doseMg, 1760);
  assert.equal(trace.length, 1);
  assert.equal(trace[0].tool, parentTool);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof runTask, 'function');

  const suffix = globalThis.crypto.randomUUID().split('-').join('').slice(0, 12);
  const childToolName = `medAccItChild${suffix}`;
  const parentToolName = `medAccItParent${suffix}`;
  const childCalc = `medAccItChildCalc${suffix}`;
  const parentCalc = `medAccItParentCalc${suffix}`;
  const pluginTool = 'medDepFirstInvoke';

  const installTools = () => {
    ctx.tools.register({
      name: childToolName,
      description: 'Synthetic subcalculator for integration dependency orchestration.',
      parameters: {
        type: 'object',
        properties: {
          weightKg: { type: 'number' },
          heightM: { type: 'number' }
        },
        required: ['weightKg', 'heightM']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => ({ bmi: args.weightKg / (args.heightM * args.heightM) })
    });

    ctx.tools.register({
      name: parentToolName,
      description: 'Synthetic parent calculator for integration dependency orchestration.',
      parameters: {
        type: 'object',
        properties: {
          weightKg: { type: 'number' },
          bmi: { type: 'number' }
        },
        required: ['weightKg', 'bmi']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => ({ doseMg: args.bmi * args.weightKg })
    });
  };

  installTools();

  const decode = (raw) => {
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
  };

  const definitions = {
    [childCalc]: { tool: childToolName, requires: ['weightKg', 'heightM'], outputs: ['bmi'] },
    [parentCalc]: { tool: parentToolName, requires: ['weightKg', 'bmi'], outputs: ['doseMg'] }
  };

  const positiveResult = await runTask({
    prompt: 'Run the synthetic dependency orchestration acceptance task.',
    responses: [
      {
        tool: pluginTool,
        arguments: {
          target: parentCalc,
          definitions,
          caseState: { weightKg: 80, heightM: 2 }
        }
      },
      'Completed.'
    ]
  });

  assert.ok(positiveResult.requests.length >= 2);
  const positiveCall = positiveResult.events.find(
    (event) => event.type === 'tool/call' && event.data?.name === pluginTool
  );
  assert.ok(positiveCall?.data?.callId);
  const positiveArguments = JSON.parse(positiveCall.data.arguments);
  assert.equal(positiveArguments.target, parentCalc);
  assert.deepEqual(positiveArguments.caseState, { weightKg: 80, heightM: 2 });

  const positiveMessage = positiveResult.events.find(
    (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === positiveCall.data.callId
  )?.data?.message;
  assert.ok(positiveMessage);
  assert.notEqual(positiveMessage.isError, true);
  const positivePayload = decode(positiveMessage.content);
  assert.equal(positivePayload.status, 'ok');
  assert.equal(positivePayload.hasDependencies, true);
  assert.equal(positivePayload.calls.length, 2);
  assert.equal(positivePayload.calls[0].calculator, childCalc);
  assert.equal(positivePayload.calls[1].calculator, parentCalc);
  assert.equal(positivePayload.calls[1].arguments.bmi, 20);
  assert.equal(positivePayload.targetOutput.doseMg, 1600);

  const negativeResult = await runTask({
    prompt: 'Run the synthetic no-dependency acceptance task.',
    responses: [
      {
        tool: pluginTool,
        arguments: {
          target: parentCalc,
          definitions,
          caseState: { weightKg: 80, heightM: 2, bmi: 22 }
        }
      },
      'Completed.'
    ]
  });

  assert.ok(negativeResult.requests.length >= 2);
  const negativeCall = negativeResult.events.find(
    (event) => event.type === 'tool/call' && event.data?.name === pluginTool
  );
  assert.ok(negativeCall?.data?.callId);
  const negativeArguments = JSON.parse(negativeCall.data.arguments);
  assert.equal(negativeArguments.target, parentCalc);
  assert.equal(negativeArguments.caseState.bmi, 22);

  const negativeMessage = negativeResult.events.find(
    (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === negativeCall.data.callId
  )?.data?.message;
  assert.ok(negativeMessage);
  assert.notEqual(negativeMessage.isError, true);
  const negativePayload = decode(negativeMessage.content);
  assert.equal(negativePayload.status, 'ok');
  assert.equal(negativePayload.hasDependencies, false);
  assert.equal(negativePayload.calls.length, 1);
  assert.equal(negativePayload.calls[0].calculator, parentCalc);
  assert.equal(negativePayload.calls[0].arguments.bmi, 22);
  assert.equal(negativePayload.targetOutput.doseMg, 1760);

  const directResult = await runTask({
    prompt: 'Run the synthetic target calculator directly without orchestration.',
    responses: [
      {
        tool: parentToolName,
        arguments: { weightKg: 80, bmi: 22 }
      },
      'Completed.'
    ]
  });
  assert.ok(directResult.requests.length >= 2);
  const directCall = directResult.events.find(
    (event) => event.type === 'tool/call' && event.data?.name === parentToolName
  );
  assert.ok(directCall?.data?.callId);
  assert.equal(
    directResult.events.some((event) => event.type === 'tool/call' && event.data?.name === childToolName),
    false
  );
  assert.equal(
    directResult.events.some((event) => event.type === 'tool/call' && event.data?.name === pluginTool),
    false
  );
  const directMessage = directResult.events.find(
    (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === directCall.data.callId
  )?.data?.message;
  assert.ok(directMessage);
  assert.notEqual(directMessage.isError, true);
  const directPayload = decode(directMessage.content);
  assert.equal(directPayload.doseMg, 1760);
}
