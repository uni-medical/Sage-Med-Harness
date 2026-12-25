const TOOL_NAME = 'reuse-standard-dispatch';
const SEP = String.fromCharCode(10) + String.fromCharCode(10);

function collectStrings(value, out, depth) {
  if (depth > 8 || value === null || value === undefined) {
    return;
  }
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectStrings(value[i], out, depth + 1);
    }
    return;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      collectStrings(value[keys[i]], out, depth + 1);
    }
  }
}

function assembledText(assembled) {
  const out = [];
  collectStrings(assembled, out, 0);
  return out.join(String.fromCharCode(10));
}

async function callTool(ctx, assert, name, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'tool result for callId missing');
  return hit.result;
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

function findToolResultMessage(events, callId, assert) {
  const event = events.find((e) =>
    e.type === 'tool/result' &&
    e.data &&
    e.data.message &&
    e.data.message.toolCallId === callId
  );
  assert.ok(event, 'tool/result missing for callId ' + callId);
  return event.data.message;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const suffix = globalThis.crypto.randomUUID();
  const phase = 'runtime-check-' + suffix;
  const stepA = 'step-a-' + suffix;
  const stepB = 'step-b-' + suffix;
  const stepC = 'step-c-' + suffix;

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  assert.ok(defs.some((d) => d && d.name === TOOL_NAME), 'dispatch tool must be registered');

  const baseA = 'runtime step prompt';
  const requestA = 'run deterministic check';
  const itemA = await callTool(ctx, assert, TOOL_NAME, {
    mode: 'dispatch',
    phase,
    stepId: stepA,
    basePrompt: baseA,
    dispatchRequest: requestA
  });
  assert.equal(itemA.isError, false, itemA.error?.message);
  const firstA = itemA.value;
  assert.equal(firstA.created, true);
  assert.equal(firstA.reused, false);
  assert.equal(firstA.recordFound, true);
  assert.equal(firstA.recordVersion, 1);
  const instructionA = firstA.dispatchInstruction;
  assert.ok(typeof instructionA === 'string' && instructionA !== '', 'canonical instruction must be saved');
  assert.ok(instructionA.includes(phase), 'instruction must be bound to phase');
  assert.ok(instructionA.includes(stepA), 'instruction must be bound to step');
  assert.ok(instructionA.includes(requestA), 'instruction must derive from dispatchRequest');
  assert.equal(firstA.promp, baseA + SEP + instructionA);
  const textAfterFirst = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(textAfterFirst.includes(instructionA), 'assembled system prompt must include saved instruction');

  const repeatedA = await callTool(ctx, assert, TOOL_NAME, {
    mode: 'dispatch',
    phase,
    stepId: stepA,
    basePrompt: 'changed dispatch prompt',
    dispatchRequest: 'rewritten request'
  });
  assert.equal(repeatedA.isError, false, repeatedA.error?.message);
  const repeatedResult = repeatedA.value;
  assert.equal(repeatedResult.created, false);
  assert.equal(repeatedResult.reused, true);
  assert.equal(repeatedResult.recordVersion, 1);
  assert.equal(repeatedResult.dispatchInstruction, instructionA);
  assert.equal(repeatedResult.promp, 'changed dispatch prompt' + SEP + instructionA);

  const reissueBase = 'runtime step prompt with reworded framing';
  const reissueA = await callTool(ctx, assert, TOOL_NAME, {
    mode: 'reissue',
    phase,
    stepId: stepA,
    basePrompt: reissueBase
  });
  assert.equal(reissueA.isError, false, reissueA.error?.message);
  const reissuedResult = reissueA.value;
  assert.equal(reissuedResult.created, false);
  assert.equal(reissuedResult.reused, true);
  assert.equal(reissuedResult.recordFound, true);
  assert.equal(reissuedResult.recordVersion, 1);
  assert.equal(reissuedResult.dispatchInstruction, instructionA);
  assert.equal(reissuedResult.promp, reissueBase + SEP + instructionA);
  const textAfterReissue = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(textAfterReissue.includes(instructionA), 'reissue must keep injecting the same instruction');

  const baseB = 'step B prompt';
  const requestB = 'different step task';
  const itemB = await callTool(ctx, assert, TOOL_NAME, {
    mode: 'dispatch',
    phase,
    stepId: stepB,
    basePrompt: baseB,
    dispatchRequest: requestB
  });
  assert.equal(itemB.isError, false, itemB.error?.message);
  const firstB = itemB.value;
  assert.equal(firstB.created, true);
  assert.equal(firstB.recordVersion, 1);
  const instructionB = firstB.dispatchInstruction;
  assert.ok(typeof instructionB === 'string' && instructionB !== '');
  assert.notEqual(instructionB, instructionA, 'different steps must not reuse the same canonical instruction');
  assert.ok(instructionB.includes(stepB) && instructionB.includes(requestB));
  const textAfterB = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(textAfterB.includes(instructionB), 'active instruction must switch to the latest step');
  assert.equal(textAfterB.includes(instructionA), false, 'previous step instruction must not remain active');

  const reactivateA = await callTool(ctx, assert, TOOL_NAME, {
    mode: 'reissue',
    phase,
    stepId: stepA,
    basePrompt: 'reactivated A framing'
  });
  assert.equal(reactivateA.isError, false, reactivateA.error?.message);
  const reactivated = reactivateA.value;
  assert.equal(reactivated.created, false);
  assert.equal(reactivated.reused, true);
  assert.equal(reactivated.recordVersion, 1);
  assert.equal(reactivated.dispatchInstruction, instructionA);
  assert.equal(reactivated.promp, 'reactivated A framing' + SEP + instructionA);
  const textReactivated = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(textReactivated.includes(instructionA), 'reissue must reactivate that step instruction');
  assert.equal(textReactivated.includes(instructionB), false);

  const defaultPrompt = 'host default reissued prompt';
  const noRecord = await callTool(ctx, assert, TOOL_NAME, {
    mode: 'reissue',
    phase,
    stepId: stepC,
    basePrompt: defaultPrompt
  });
  assert.equal(noRecord.isError, false, noRecord.error?.message);
  const noRecordResult = noRecord.value;
  assert.equal(noRecordResult.recordFound, false);
  assert.equal(noRecordResult.reused, false);
  assert.equal(noRecordResult.created, false);
  assert.equal(noRecordResult.recordVersion, null);
  assert.equal(noRecordResult.dispatchInstruction, null);
  assert.equal(noRecordResult.promp, defaultPrompt);
  const textAfterMissing = assembledText(await ctx.systemPrompt.assemble({}));
  assert.equal(textAfterMissing.includes(instructionA), false, 'missing record must not inject stale instruction');
  assert.equal(textAfterMissing.includes(instructionB), false, 'missing record must not inject another step instruction');

  const invalidMode = await callTool(ctx, assert, TOOL_NAME, {
    mode: 'other',
    phase,
    stepId: stepC,
    basePrompt: 'invalid mode prompt'
  });
  assert.equal(invalidMode.isError, true, 'invalid mode must be rejected');
  assert.ok(invalidMode.error, 'rejected call must carry error');

  const missingRequest = await callTool(ctx, assert, TOOL_NAME, {
    mode: 'dispatch',
    phase,
    stepId: 'step-missing-' + suffix,
    basePrompt: 'missing request prompt'
  });
  assert.equal(missingRequest.isError, true, 'dispatch without dispatchRequest must be rejected');
  assert.ok(missingRequest.error, 'missing dispatchRequest must carry error');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const suffix = globalThis.crypto.randomUUID();
  const phase = 'integration-' + suffix;
  const stepA = 'step-' + suffix;
  const dispatchBase = 'integration dispatch prompt';
  const dispatchRequest = 'run deterministic integration check';
  const reissueBase = 'integration reissue framing';

  const result = await runTask({
    prompt: '执行规范调度指令复用检查并完成确认',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          mode: 'dispatch',
          phase,
          stepId: stepA,
          basePrompt: dispatchBase,
          dispatchRequest
        }
      },
      {
        tool: TOOL_NAME,
        arguments: {
          mode: 'reissue',
          phase,
          stepId: stepA,
          basePrompt: reissueBase
        }
      },
      '简短完成确认'
    ]
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask result shape invalid');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests');

  const calls = result.events.filter((e) =>
    e.type === 'tool/call' &&
    e.data &&
    e.data.name === TOOL_NAME
  );
  assert.equal(calls.length, 2, 'expected dispatch and reissue tool calls');
  const callA = calls[0];
  const callB = calls[1];
  assert.ok(callA.data.callId, 'first tool call must have callId');
  assert.ok(callB.data.callId, 'second tool call must have callId');

  const messageA = findToolResultMessage(result.events, callA.data.callId, assert);
  assert.notEqual(messageA.isError, true, messageA.error?.message);
  const payloadA = unwrap(messageA.content);
  assert.ok(payloadA && typeof payloadA === 'object' && !Array.isArray(payloadA), 'dispatch payload must be an object');
  assert.equal(payloadA.created, true);
  assert.equal(payloadA.reused, false);
  assert.equal(payloadA.recordVersion, 1);
  const instruction = payloadA.dispatchInstruction;
  assert.ok(typeof instruction === 'string' && instruction !== '', 'dispatch must return canonical instruction');
  assert.ok(instruction.includes(phase) && instruction.includes(stepA) && instruction.includes(dispatchRequest));
  assert.equal(payloadA.promp, dispatchBase + SEP + instruction);

  const messageB = findToolResultMessage(result.events, callB.data.callId, assert);
  assert.notEqual(messageB.isError, true, messageB.error?.message);
  const payloadB = unwrap(messageB.content);
  assert.ok(payloadB && typeof payloadB === 'object' && !Array.isArray(payloadB), 'reissue payload must be an object');
  assert.equal(payloadB.created, false);
  assert.equal(payloadB.reused, true);
  assert.equal(payloadB.recordVersion, 1);
  assert.equal(payloadB.dispatchInstruction, instruction);
  assert.equal(payloadB.promp, reissueBase + SEP + instruction);
}
