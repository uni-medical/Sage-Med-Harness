const TOOL_NAME = 'performance-degradation-revert';

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (_err) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_err) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (_err) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (_err) {
      return raw;
    }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const definition = definitions.find((entry) => entry && entry.name === TOOL_NAME);
  assert.ok(definition, 'tool ' + TOOL_NAME + ' is not registered');

  const suffix = globalThis.crypto.randomUUID();

  const callTool = async (sessionId, input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ ...input, sessionId })
      }],
      signal: new globalThis.AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
    const hit = batch.results.find((entry) => entry && entry.callId === callId);
    assert.ok(hit, 'tool call result not found for callId ' + callId);
    const item = hit.result;
    assert.ok(item && typeof item === 'object', 'tool result envelope missing');
    return item;
  };

  const valueOf = (item, label) => {
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : label + ' returned an error');
    assert.ok(item.value && typeof item.value === 'object', label + ' value missing');
    return item.value;
  };

  const positiveSession = 'runtime:pdr:positive:' + suffix;
  const p0 = 'runtime positive prompt zero ' + suffix;
  const p1 = 'runtime positive prompt one ' + suffix;
  const p2 = 'runtime positive prompt two ' + suffix;
  const c0 = 'runtime positive critique zero ' + suffix;
  const c1 = 'runtime positive critique one ' + suffix;
  const c2 = 'runtime positive critique two ' + suffix;
  const s0 = 'runtime positive procedure zero ' + suffix;
  const s1 = 'runtime positive procedure one ' + suffix;
  const s2 = 'runtime positive procedure two ' + suffix;

  const pos0 = valueOf(await callTool(positiveSession, {
    iteration: 0,
    prompt: p0,
    f1: 0.82,
    critiques: [c0],
    standardProcedure: s0
  }), 'positive iteration 0');
  assert.equal(pos0.kind, 'synthesis-request');
  assert.equal(pos0.status, 'ready');
  assert.equal(pos0.reverted, false);
  assert.equal(pos0.basePrompt, p0);
  assert.equal(pos0.baseF1, 0.82);
  assert.equal(Object.keys(pos0).includes('failedPrompt'), false, 'iteration 0 must not carry failedPrompt');
  assert.equal(pos0.critiques.length, 1);
  assert.equal(pos0.critiques[0], c0);
  assert.equal(pos0.standardProcedure, s0);

  const pos1 = valueOf(await callTool(positiveSession, {
    iteration: 1,
    prompt: p1,
    f1: 0.74,
    critiques: [c1],
    standardProcedure: s1
  }), 'degraded iteration 1');
  // F1(P1)=0.74 < F1(P0)=0.82, so revert to P0 and pass P1 as failedPrompt
  assert.equal(pos1.status, 'ready');
  assert.equal(pos1.reverted, true);
  assert.equal(pos1.basePrompt, p0);
  assert.equal(pos1.baseF1, 0.82);
  assert.equal(pos1.failedPrompt, p1);
  assert.equal(pos1.critiques.length, 1);
  assert.equal(pos1.critiques[0], c1);
  assert.equal(pos1.standardProcedure, s1);

  const pos2 = valueOf(await callTool(positiveSession, {
    iteration: 2,
    prompt: p2,
    f1: 0.70,
    critiques: [c2],
    standardProcedure: s2
  }), 'degraded iteration 2');
  // Previous round observation is (P1, 0.74); 0.70 < 0.74, so revert to P1 with failedPrompt P2
  assert.equal(pos2.status, 'ready');
  assert.equal(pos2.reverted, true);
  assert.equal(pos2.basePrompt, p1);
  assert.equal(pos2.baseF1, 0.74);
  assert.equal(pos2.failedPrompt, p2);
  assert.equal(pos2.critiques[0], c2);
  assert.equal(pos2.standardProcedure, s2);

  const regularSession = 'runtime:pdr:regular:' + suffix;
  const r0 = 'runtime regular prompt zero ' + suffix;
  const r1 = 'runtime regular prompt one ' + suffix;
  const r2 = 'runtime regular prompt two ' + suffix;
  const rc0 = 'runtime regular critique zero ' + suffix;
  const rc1 = 'runtime regular critique one ' + suffix;
  const rc2 = 'runtime regular critique two ' + suffix;
  const rs0 = 'runtime regular procedure zero ' + suffix;
  const rs1 = 'runtime regular procedure one ' + suffix;
  const rs2 = 'runtime regular procedure two ' + suffix;

  const reg0 = valueOf(await callTool(regularSession, {
    iteration: 0,
    prompt: r0,
    f1: 0.60,
    critiques: [rc0],
    standardProcedure: rs0
  }), 'regular iteration 0');
  assert.equal(reg0.reverted, false);
  assert.equal(reg0.basePrompt, r0);
  assert.equal(Object.keys(reg0).includes('failedPrompt'), false);

  const reg1 = valueOf(await callTool(regularSession, {
    iteration: 1,
    prompt: r1,
    f1: 0.60,
    critiques: [rc1],
    standardProcedure: rs1
  }), 'equal F1 iteration 1');
  // F1(P1)=0.60 is not < F1(P0)=0.60, so keep the regular path on P1
  assert.equal(reg1.status, 'ready');
  assert.equal(reg1.reverted, false);
  assert.equal(reg1.basePrompt, r1);
  assert.equal(reg1.baseF1, 0.60);
  assert.equal(Object.keys(reg1).includes('failedPrompt'), false, 'equal F1 must not carry failedPrompt');

  const reg2 = valueOf(await callTool(regularSession, {
    iteration: 2,
    prompt: r2,
    f1: 0.65,
    critiques: [rc2],
    standardProcedure: rs2
  }), 'greater F1 iteration 2');
  // F1(P2)=0.65 > F1(P1)=0.60, so keep the regular path on P2
  assert.equal(reg2.reverted, false);
  assert.equal(reg2.basePrompt, r2);
  assert.equal(reg2.baseF1, 0.65);
  assert.equal(Object.keys(reg2).includes('failedPrompt'), false, 'greater F1 must not carry failedPrompt');

  const blockedSession = 'runtime:pdr:blocked:' + suffix;
  const b1 = 'runtime blocked prompt one ' + suffix;
  const b2 = 'runtime blocked prompt two ' + suffix;
  const bc1 = 'runtime blocked critique one ' + suffix;
  const bc2 = 'runtime blocked critique two ' + suffix;
  const bs = 'runtime blocked standard procedure ' + suffix;

  const blocked1 = valueOf(await callTool(blockedSession, {
    iteration: 1,
    prompt: b1,
    f1: 0.55,
    critiques: [bc1],
    standardProcedure: bs
  }), 'blocked iteration 1');
  assert.equal(blocked1.status, 'blocked');
  assert.equal(blocked1.reverted, false);
  assert.equal(blocked1.iteration, 1);
  assert.ok(Array.isArray(blocked1.missing) && blocked1.missing.length > 0, 'blocked result must list missing previous observation');

  const blocked2 = valueOf(await callTool(blockedSession, {
    iteration: 2,
    prompt: b2,
    f1: 0.50,
    critiques: [bc2],
    standardProcedure: bs
  }), 'blocked iteration 2');
  // If the blocked iteration had advanced state, iteration 2 would be ready; it must remain blocked
  assert.equal(blocked2.status, 'blocked');
  assert.equal(blocked2.iteration, 2);

  const invalidSession = 'runtime:pdr:invalid:' + suffix;
  const invalidItem = await callTool(invalidSession, {
    iteration: -1,
    prompt: 'runtime invalid prompt ' + suffix,
    f1: 0.50,
    critiques: [],
    standardProcedure: 'runtime invalid procedure ' + suffix
  });
  assert.equal(invalidItem.isError, true, 'negative iteration must be rejected');
  assert.ok(invalidItem.error, 'rejected tool call must include error details');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some((entry) => entry && entry.name === TOOL_NAME), 'tool ' + TOOL_NAME + ' is not registered');

  const suffix = globalThis.crypto.randomUUID();
  const p0 = 'integration prompt zero ' + suffix;
  const p1 = 'integration prompt one ' + suffix;
  const c0 = 'integration critique zero ' + suffix;
  const c1 = 'integration critique one ' + suffix;
  const s0 = 'integration standard procedure zero ' + suffix;
  const s1 = 'integration standard procedure one ' + suffix;

  const result = await runTask({
    prompt: 'Run the governed tool flow: call ' + TOOL_NAME + ' for iteration 0 and then iteration 1 with the supplied arguments, and finish with a short confirmation.',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          iteration: 0,
          prompt: p0,
          f1: 0.82,
          critiques: [c0],
          standardProcedure: s0
        }
      },
      {
        tool: TOOL_NAME,
        arguments: {
          iteration: 1,
          prompt: p1,
          f1: 0.74,
          critiques: [c1],
          standardProcedure: s1
        }
      },
      'Completed.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask result requests missing');
  assert.ok(result.requests.length >= 2, 'expected at least two agent requests');
  assert.ok(Array.isArray(result.events), 'runTask result events missing');

  const calls = result.events.filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME);
  assert.ok(calls.length >= 2, 'expected at least two ' + TOOL_NAME + ' tool calls');

  const firstCall = calls[0];
  const secondCall = calls[1];
  assert.ok(firstCall.data && typeof firstCall.data.callId === 'string' && firstCall.data.callId.length > 0, 'first tool callId missing');
  assert.ok(secondCall.data && typeof secondCall.data.callId === 'string' && secondCall.data.callId.length > 0, 'second tool callId missing');

  const messageForCall = (callId) => {
    const event = result.events.find((entry) => entry && entry.type === 'tool/result' && entry.data && entry.data.message && entry.data.message.toolCallId === callId);
    assert.ok(event, 'tool/result event missing for callId ' + callId);
    return event.data.message;
  };

  const firstMessage = messageForCall(firstCall.data.callId);
  assert.notEqual(firstMessage.isError, true, 'first tool call returned an error');
  const firstPayload = unwrap(firstMessage.content);
  assert.ok(firstPayload && typeof firstPayload === 'object', 'first tool payload missing');
  assert.equal(firstPayload.status, 'ready');
  assert.equal(firstPayload.reverted, false);
  assert.equal(firstPayload.basePrompt, p0);
  assert.equal(firstPayload.baseF1, 0.82);
  assert.equal(Object.keys(firstPayload).includes('failedPrompt'), false, 'iteration 0 must not carry failedPrompt');

  const secondMessage = messageForCall(secondCall.data.callId);
  assert.notEqual(secondMessage.isError, true, 'second tool call returned an error');
  const secondPayload = unwrap(secondMessage.content);
  assert.ok(secondPayload && typeof secondPayload === 'object', 'second tool payload missing');
  // F1(P1)=0.74 < F1(P0)=0.82, so the second synthesis request must revert to P0 and carry failedPrompt P1
  assert.equal(secondPayload.status, 'ready');
  assert.equal(secondPayload.reverted, true);
  assert.equal(secondPayload.basePrompt, p0);
  assert.equal(secondPayload.baseF1, 0.82);
  assert.equal(secondPayload.failedPrompt, p1);
  assert.equal(secondPayload.critiques.length, 1);
  assert.equal(secondPayload.critiques[0], c1);
  assert.equal(secondPayload.standardProcedure, s1);
}
