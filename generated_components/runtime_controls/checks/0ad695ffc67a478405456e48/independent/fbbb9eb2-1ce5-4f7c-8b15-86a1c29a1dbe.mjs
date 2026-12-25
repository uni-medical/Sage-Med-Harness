export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
    const definitionName = (entry) => (typeof entry === 'string' ? entry : entry?.name);
    assert.ok(definitions.some((entry) => definitionName(entry) === 'medSchemaGateControl'), 'missing medSchemaGateControl definition');
    assert.ok(definitions.some((entry) => definitionName(entry) === 'medSchemaGateEnterDownstream'), 'missing medSchemaGateEnterDownstream definition');

    const toolErrorText = (item) => {
      const error = item?.error;
      if (error && typeof error === 'object' && typeof error.message === 'string') return error.message;
      if (typeof error === 'string') return error;
      return textOf(error);
    };

    const callTool = async (toolName, args) => {
      const callId = `medGateCheck-${globalThis.crypto.randomUUID()}`;
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal
      });
      const hit = batch.results.find((entry) => entry.callId === callId);
      assert.ok(hit, `missing result for ${toolName}`);
      return hit.result;
    };

    const suffix = globalThis.crypto.randomUUID();
    const graph = {
      nodes: [
        { id: `gate-start-${suffix}`, type: 'start_block', text: 'synthetic start' },
        { id: `gate-end-${suffix}`, type: 'end_block', text: 'synthetic end' }
      ],
      edges: [{ source: `gate-start-${suffix}`, target: `gate-end-${suffix}` }]
    };
    const serializedGraph = JSON.stringify(graph);

    const missingSwitch = await callTool('medSchemaGateEnterDownstream', { graph, validationPassed: true });
    assert.equal(missingSwitch.isError, true, 'unconfigured gate must fail closed');
    assert.ok(toolErrorText(missingSwitch).includes('gateEnabled'), `expected missing gateEnabled report, got: ${toolErrorText(missingSwitch)}`);

    try {
      const on = await callTool('medSchemaGateControl', { gateEnabled: true });
      assert.equal(on.isError, false, toolErrorText(on));
      assert.equal(on.value?.gateEnabled, true);

      const admitted = await callTool('medSchemaGateEnterDownstream', { graph, validationPassed: true });
      assert.equal(admitted.isError, false, toolErrorText(admitted));
      assert.equal(admitted.value?.phase, 'downstream-entered');
      assert.equal(admitted.value?.gated, true);
      assert.deepEqual(admitted.value?.permittedGraph, graph);

      const admittedSerialized = await callTool('medSchemaGateEnterDownstream', { graph: serializedGraph, validationPassed: true });
      assert.equal(admittedSerialized.isError, false, toolErrorText(admittedSerialized));
      assert.equal(admittedSerialized.value?.phase, 'downstream-entered');
      assert.equal(admittedSerialized.value?.gated, true);
      assert.deepEqual(admittedSerialized.value?.permittedGraph, graph);

      const rejected = await callTool('medSchemaGateEnterDownstream', { graph, validationPassed: false });
      assert.equal(rejected.isError, true, 'enabled gate must reject Val(Ghat)!=1');
      assert.ok(toolErrorText(rejected).includes('ValidationError'), `expected ValidationError, got: ${toolErrorText(rejected)}`);
      assert.notEqual(rejected.value?.phase, 'downstream-entered');

      const malformed = await callTool('medSchemaGateEnterDownstream', { graph: `not-json-${suffix}`, validationPassed: true });
      assert.equal(malformed.isError, true, 'enabled gate must reject malformed flowchart graph');
      assert.ok(toolErrorText(malformed).includes('ValidationError'), `expected ValidationError for malformed graph, got: ${toolErrorText(malformed)}`);

      const off = await callTool('medSchemaGateControl', { gateEnabled: false });
      assert.equal(off.isError, false, toolErrorText(off));
      assert.equal(off.value?.gateEnabled, false);

      const bypassed = await callTool('medSchemaGateEnterDownstream', { graph, validationPassed: false });
      assert.equal(bypassed.isError, false, toolErrorText(bypassed));
      assert.equal(bypassed.value?.phase, 'downstream-entered');
      assert.equal(bypassed.value?.gated, false);
      assert.deepEqual(bypassed.value?.permittedGraph, graph);
    } finally {
      try {
        const cleanupId = `medGateCheckCleanup-${globalThis.crypto.randomUUID()}`;
        await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: cleanupId, name: 'medSchemaGateControl', arguments: JSON.stringify({ gateEnabled: false }) }],
          signal: new AbortController().signal
        });
      } catch (cleanupError) {}
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const suffix = globalThis.crypto.randomUUID();
    const graph = {
      nodes: [
        { id: `int-start-${suffix}`, type: 'start_block', text: 'integration synthetic start' },
        { id: `int-end-${suffix}`, type: 'end_block', text: 'integration synthetic end' }
      ],
      edges: [{ source: `int-start-${suffix}`, target: `int-end-${suffix}` }]
    };

    const toolOutcome = (result, toolName) => {
      const call = result.events.find((event) => event.type === 'tool/call' && event.data.name === toolName);
      assert.ok(call?.data?.callId, `missing tool/call for ${toolName}`);
      const message = result.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)?.data?.message;
      assert.ok(message, `missing tool/result for ${toolName}`);
      const payload = unwrap(message.content);
      return { call, message, payload };
    };

    try {
      const admittedRun = await runTask({
        prompt: `Execute schema gate admitted scenario ${suffix}`,
        responses: [
          { tool: 'medSchemaGateControl', arguments: { gateEnabled: true } },
          { tool: 'medSchemaGateEnterDownstream', arguments: { graph, validationPassed: true } },
          'completed admitted scenario'
        ]
      });
      assert.ok(admittedRun.requests.length >= 2, 'admitted scenario must execute at least two requests');
      const admittedOn = toolOutcome(admittedRun, 'medSchemaGateControl');
      assert.notEqual(admittedOn.message.isError, true);
      assert.equal(admittedOn.payload?.gateEnabled, true);
      const admittedEnter = toolOutcome(admittedRun, 'medSchemaGateEnterDownstream');
      assert.notEqual(admittedEnter.message.isError, true);
      assert.equal(admittedEnter.payload?.phase, 'downstream-entered');
      assert.equal(admittedEnter.payload?.gated, true);
      assert.deepEqual(admittedEnter.payload?.permittedGraph, graph);

      const rejectedRun = await runTask({
        prompt: `Execute schema gate rejection scenario ${suffix}`,
        responses: [
          { tool: 'medSchemaGateControl', arguments: { gateEnabled: true } },
          { tool: 'medSchemaGateEnterDownstream', arguments: { graph, validationPassed: false } },
          'completed rejection scenario'
        ]
      });
      assert.ok(rejectedRun.requests.length >= 2, 'rejection scenario must execute at least two requests');
      const rejectedOn = toolOutcome(rejectedRun, 'medSchemaGateControl');
      assert.notEqual(rejectedOn.message.isError, true);
      assert.equal(rejectedOn.payload?.gateEnabled, true);
      const rejectedEnter = toolOutcome(rejectedRun, 'medSchemaGateEnterDownstream');
      assert.equal(rejectedEnter.message.isError, true);
      const rejectionText = textOf(rejectedEnter.message?.error) + ' ' + textOf(rejectedEnter.payload);
      assert.ok(rejectionText.includes('ValidationError'), `expected ValidationError in tool result, got: ${rejectionText}`);
      assert.notEqual(rejectedEnter.payload?.phase, 'downstream-entered');

      const bypassRun = await runTask({
        prompt: `Execute schema gate disabled pass-through scenario ${suffix}`,
        responses: [
          { tool: 'medSchemaGateControl', arguments: { gateEnabled: false } },
          { tool: 'medSchemaGateEnterDownstream', arguments: { graph, validationPassed: false } },
          'completed disabled scenario'
        ]
      });
      assert.ok(bypassRun.requests.length >= 2, 'disabled scenario must execute at least two requests');
      const bypassOff = toolOutcome(bypassRun, 'medSchemaGateControl');
      assert.notEqual(bypassOff.message.isError, true);
      assert.equal(bypassOff.payload?.gateEnabled, false);
      const bypassEnter = toolOutcome(bypassRun, 'medSchemaGateEnterDownstream');
      assert.notEqual(bypassEnter.message.isError, true);
      assert.equal(bypassEnter.payload?.phase, 'downstream-entered');
      assert.equal(bypassEnter.payload?.gated, false);
      assert.deepEqual(bypassEnter.payload?.permittedGraph, graph);
    } finally {
      try {
        const cleanupId = `medGateIntegrationCleanup-${globalThis.crypto.randomUUID()}`;
        await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: cleanupId, name: 'medSchemaGateControl', arguments: JSON.stringify({ gateEnabled: false }) }],
          signal: new AbortController().signal
        });
      } catch (cleanupError) {}
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

function textOf(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value);
  } catch (error) {
    return String(value);
  }
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}
