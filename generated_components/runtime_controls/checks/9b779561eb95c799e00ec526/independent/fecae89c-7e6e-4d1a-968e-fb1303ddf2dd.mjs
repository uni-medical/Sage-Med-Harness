const TOOL_NAME = 'medPipeMemoryRecordResult';
const PIPE_PROMPT_HEADER = '[medPipeMemory] intermediate Data Pipe keys:';
const PIPE_PROMPT_END = '[/medPipeMemory]';
const NL = '\n';

function makeUniqueTag() {
  return globalThis.crypto.randomUUID();
}

function collectStrings(value, out, seen, depth) {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (!value || typeof value !== 'object' || depth > 10 || seen.has(value)) return out;
  seen.add(value);
  for (const key of Object.keys(value)) {
    collectStrings(value[key], out, seen, depth + 1);
  }
  return out;
}

function getPipeSections(value) {
  const strings = [];
  collectStrings(value, strings, new Set(), 0);
  const keys = [];
  const bodies = [];
  for (const text of strings) {
    let from = 0;
    while (true) {
      const start = text.indexOf(PIPE_PROMPT_HEADER, from);
      if (start < 0) break;
      const bodyStart = start + PIPE_PROMPT_HEADER.length;
      const end = text.indexOf(PIPE_PROMPT_END, bodyStart);
      const body = text.slice(bodyStart, end < 0 ? text.length : end);
      bodies.push(body);
      for (const line of body.split(NL)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('- ')) {
          const key = trimmed.slice(2).trim();
          if (key && !keys.includes(key)) keys.push(key);
        }
      }
      from = end < 0 ? text.length : end + PIPE_PROMPT_END.length;
    }
  }
  return { keys, bodies };
}

function decodeToolPayload(raw) {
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

function getToolPayloadFromEvents(assert, events, toolName) {
  assert.ok(Array.isArray(events), 'runTask events must be an array');
  const call = events.find((event) => event && event.type === 'tool/call' && event.data && event.data.name === toolName);
  assert.ok(call && call.data && typeof call.data.callId === 'string' && call.data.callId.length > 0, 'missing tool/call event with callId');
  const hit = events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
  assert.ok(hit, 'missing tool/result event for callId ' + call.data.callId);
  const message = hit.data.message;
  assert.notEqual(message.isError, true);
  const payload = decodeToolPayload(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool result must be an object');
  return payload;
}

async function callTool(ctx, assert, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool execute must return a results array');
  const hit = batch.results.find((entry) => entry && entry.callId === callId);
  assert.ok(hit, 'missing tool result for callId ' + callId);
  assert.ok(hit.result && typeof hit.result === 'object', 'tool result envelope is missing');
  return hit.result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some((entry) => entry && entry.name === TOOL_NAME), 'med-pipe-memory must register its record tool');

  const uniqueTag = makeUniqueTag();
  const directMarker = 'cm-direct-' + uniqueTag;
  const invalidMarker = 'cm-invalid-' + uniqueTag;
  const intermediateMarker = 'cm-intermediate-' + uniqueTag;

  const before = await ctx.systemPrompt.assemble({});
  const beforeInfo = getPipeSections(before);

  const directItem = await callTool(ctx, assert, {
    taskId: 'task-direct-' + uniqueTag,
    intermediate: false,
    result: { marker: directMarker, size: 1024 }
  }, uniqueTag + '-direct');
  assert.equal(directItem.isError, false, directItem.error?.message);
  const directValue = directItem.value;
  assert.ok(directValue && typeof directValue === 'object', 'direct tool value must be an object');
  assert.equal(directValue.stored, false);
  assert.equal(directValue.key, null);

  const afterDirect = await ctx.systemPrompt.assemble({});
  const afterDirectInfo = getPipeSections(afterDirect);
  assert.deepEqual(afterDirectInfo.keys, beforeInfo.keys);
  assert.equal(afterDirectInfo.bodies.some((body) => body.includes(directMarker)), false);
  assert.equal(collectStrings(afterDirect, [], new Set(), 0).join(NL).includes(directMarker), false);

  const invalidItem = await callTool(ctx, assert, {
    taskId: '   ',
    intermediate: true,
    result: { marker: invalidMarker }
  }, uniqueTag + '-invalid');
  assert.equal(invalidItem.isError, true, 'invalid record args must be rejected');
  assert.ok(invalidItem.error, 'rejected call must include error detail');

  const afterInvalid = await ctx.systemPrompt.assemble({});
  assert.deepEqual(getPipeSections(afterInvalid).keys, beforeInfo.keys);

  const intermediateItem = await callTool(ctx, assert, {
    taskId: 'task-intermediate-' + uniqueTag,
    intermediate: true,
    result: { marker: intermediateMarker, size: 4096 }
  }, uniqueTag + '-intermediate');
  assert.equal(intermediateItem.isError, false, intermediateItem.error?.message);
  const intermediateValue = intermediateItem.value;
  assert.ok(intermediateValue && typeof intermediateValue === 'object', 'intermediate tool value must be an object');
  assert.equal(intermediateValue.stored, true);
  assert.ok(typeof intermediateValue.key === 'string' && intermediateValue.key.trim().length > 0, 'intermediate result must produce a non-empty unique key');
  const key = intermediateValue.key;
  assert.equal(beforeInfo.keys.includes(key), false, 'new Data Pipe key must not exist before the intermediate result is recorded');

  const afterIntermediate = await ctx.systemPrompt.assemble({});
  const afterInfo = getPipeSections(afterIntermediate);
  assert.ok(afterInfo.keys.includes(key), 'next Task Planner prompt must include the Data Pipe key');
  assert.equal(afterInfo.keys.length, beforeInfo.keys.length + 1, 'recording one intermediate result must add exactly one key');
  for (const existingKey of beforeInfo.keys) {
    assert.ok(afterInfo.keys.includes(existingKey), 'existing Data Pipe keys must be preserved');
  }
  assert.ok(afterInfo.bodies.some((body) => body.includes('- ' + key)), 'injected section must list the key as a bullet');
  assert.equal(collectStrings(afterIntermediate, [], new Set(), 0).join(NL).includes(intermediateMarker), false, 'raw intermediate result must not be injected into the prompt');
  const secondItem = await callTool(ctx, assert, { taskId: 't2-' + uniqueTag, intermediate: true, result: { m: 'r2-' + uniqueTag } }, uniqueTag + '-2');
  assert.equal(secondItem.isError, false, secondItem.error?.message);
  const secondValue = secondItem.value;
  assert.ok(secondValue && secondValue.stored === true && typeof secondValue.key === 'string' && secondValue.key.trim().length > 0);
  assert.equal(afterInfo.keys.includes(secondValue.key), false, 'second Data Pipe key must be new');
  const afterSecondInfo = getPipeSections(await ctx.systemPrompt.assemble({}));
  assert.ok(afterSecondInfo.keys.includes(key) && afterSecondInfo.keys.includes(secondValue.key), 'both Data Pipe keys must be listed');
  assert.equal(afterSecondInfo.keys.length, afterInfo.keys.length + 1);
  assert.equal(collectStrings(afterIntermediate, [], new Set(), 0).join(NL).includes(intermediateMarker), false, 'raw intermediate result must not be injected into the prompt');
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uniqueTag = makeUniqueTag();
  const directMarker = 'cm-int-direct-' + uniqueTag;

  const directResult = await runTask({
    prompt: 'Record a direct task result and continue planning. ' + uniqueTag,
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          taskId: 'task-int-direct-' + uniqueTag,
          intermediate: false,
          result: { marker: directMarker, size: 1024 }
        }
      },
      'Recorded direct result.'
    ]
  });
  assert.ok(directResult && Array.isArray(directResult.requests), 'runTask must return a requests array');
  assert.ok(directResult.requests.length >= 2, 'tool turn must produce at least two model requests');
  const directPayload = getToolPayloadFromEvents(assert, directResult.events, TOOL_NAME);
  assert.equal(directPayload.stored, false);
  assert.equal(directPayload.key, null);
  const directBeforeInfo = getPipeSections(directResult.requests[0].messages);
  const directAfterInfo = getPipeSections(directResult.requests[1].messages);
  assert.deepEqual(directAfterInfo.keys, directBeforeInfo.keys);
  assert.equal(directAfterInfo.bodies.some((body) => body.includes(directMarker)), false, 'direct result must not be injected through the Data Pipe section');

  const intermediateMarker = 'cm-int-intermediate-' + uniqueTag;
  const intermediateResult = await runTask({
    prompt: 'Record an intermediate task result and verify the Data Pipe key is injected for subsequent planning. ' + uniqueTag,
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          taskId: 'task-int-intermediate-' + uniqueTag,
          intermediate: true,
          result: { marker: intermediateMarker, size: 4096 }
        }
      },
      'Recorded intermediate result.'
    ]
  });
  assert.ok(intermediateResult && Array.isArray(intermediateResult.requests), 'runTask must return a requests array');
  assert.ok(intermediateResult.requests.length >= 2, 'tool turn must produce at least two model requests');
  const intermediatePayload = getToolPayloadFromEvents(assert, intermediateResult.events, TOOL_NAME);
  assert.equal(intermediatePayload.stored, true);
  assert.ok(typeof intermediatePayload.key === 'string' && intermediatePayload.key.trim().length > 0, 'intermediate tool result must include a unique key');

  const key = intermediatePayload.key;
  const beforeInfo = getPipeSections(intermediateResult.requests[0].messages);
  const afterInfo = getPipeSections(intermediateResult.requests[1].messages);
  assert.equal(beforeInfo.keys.includes(key), false, 'new Data Pipe key must not be present in the request before the tool result');
  assert.ok(afterInfo.keys.includes(key), 'next Task Planner request must include the Data Pipe key');
  assert.equal(afterInfo.keys.length, beforeInfo.keys.length + 1, 'recording one intermediate result must add exactly one key in the next request');
  for (const existingKey of beforeInfo.keys) {
    assert.ok(afterInfo.keys.includes(existingKey), 'existing Data Pipe keys must be preserved across the turn');
  }
  assert.ok(afterInfo.bodies.some((body) => body.includes('- ' + key)), 'injected section must list the Data Pipe key as a bullet');
  assert.equal(afterInfo.bodies.some((body) => body.includes(intermediateMarker)), false, 'injected Data Pipe section must contain only the key, not the raw intermediate result');

  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask required');
  const baselinePrompt = 'Baseline planning check ' + uniqueTag;
  const baselineResult = await runBaselineTask({ prompt: baselinePrompt, responses: ['Done.'] });
  const enabledControlResult = await runTask({ prompt: baselinePrompt, responses: ['Done.'] });
  assert.ok(baselineResult && Array.isArray(baselineResult.requests), 'baseline requests required');
  assert.ok(enabledControlResult && Array.isArray(enabledControlResult.requests), 'enabled control requests required');
  assert.equal(baselineResult.requests.length, 1, 'baseline must use one request');
  assert.equal(enabledControlResult.requests.length, 1, 'enabled no-tool control must use one request');
  const baselinePipeInfo = getPipeSections(baselineResult.requests.map((request) => request.messages));
  const enabledControlPipeInfo = getPipeSections(enabledControlResult.requests.map((request) => request.messages));
  assert.deepEqual(baselinePipeInfo.keys, [], 'baseline must not contain Data Pipe keys');
  assert.deepEqual(baselinePipeInfo.bodies, [], 'baseline must not contain a Data Pipe section');
  assert.deepEqual(enabledControlPipeInfo.keys, [], 'enabled no-result control must not invent keys');
  assert.deepEqual(enabledControlPipeInfo.bodies, [], 'enabled no-result control must not inject a section');
  assert.equal(collectStrings(baselineResult.requests, [], new Set(), 0).join(NL).includes(PIPE_PROMPT_HEADER), false, 'baseline must not contain the med-pipe-memory header');
}
