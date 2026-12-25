const ROLE_NAME = 'contextMemory';
const TOOL_NAME = 'ragSemanticSubmitTask';

function resolvePatternField(ctx, assert) {
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs));
  const def = defs.find((entry) => entry && entry.name === TOOL_NAME);
  assert.ok(def);
  let parameters = def.parameters;
  if (typeof parameters === 'string') {
    try { parameters = JSON.parse(parameters); } catch (error) { void error; }
  }
  const props = parameters?.properties?.records?.items?.properties;
  assert.ok(props && typeof props === 'object');
  assert.ok(props.semanticScore);
  assert.ok(props.tags);
  assert.ok(props.codeStructures);
  const patternKey = Object.keys(props).find((key) => key.toLowerCase().includes('pattern'));
  assert.ok(patternKey);
  return patternKey;
}

async function invokeTool(ctx, assert, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  const hit = batch?.results?.find((entry) => entry.callId === callId);
  assert.ok(hit);
  return hit.result;
}

function collectPromptText(value, chunks) {
  if (typeof value === 'string') {
    chunks.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPromptText(item, chunks);
    return;
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') chunks.push(value.text);
    if (typeof value.content === 'string') chunks.push(value.content);
  }
}

function readPromptText(assembled) {
  const chunks = [];
  collectPromptText(assembled?.sections, chunks);
  collectPromptText(assembled?.contexts, chunks);
  return chunks.join('\n');
}

function guidanceOf(value) {
  if (!value || typeof value !== 'object') return '';
  for (const key of Object.keys(value)) {
    if (key.toLowerCase().includes('guid') && typeof value[key] === 'string') return value[key];
  }
  return '';
}

function messageText(message) {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return '';
  const chunks = [];
  if (typeof message.content === 'string') chunks.push(message.content);
  if (typeof message.text === 'string') chunks.push(message.text);
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (typeof part === 'string') chunks.push(part);
      else if (part && typeof part.text === 'string') chunks.push(part.text);
    }
  }
  return chunks.join('\n');
}

function systemTextOfRequest(request) {
  if (!request || typeof request !== 'object') return '';
  const chunks = [];
  for (const key of Object.keys(request)) {
    if (key.toLowerCase().includes('system') && typeof request[key] === 'string') {
      chunks.push(request[key]);
    }
  }
  const messages = request.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (message && typeof message === 'object') {
        const role = message.role ?? message.type;
        if (role === 'system' || role === 'developer') chunks.push(messageText(message));
      }
    }
  }
  return chunks.join('\n');
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch (error) { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== ROLE_NAME) {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const patternField = resolvePatternField(ctx, assert);
  const runId = globalThis.crypto.randomUUID();

  const onPatternMatch = `RAGPAN-MATCH-${runId}`;
  const onPatternHigh = `RAGPAN-HIGH-${runId}`;
  const onPatternZeroHigh = `RAGPAN-ZERO-HIGH-${runId}`;
  const onPatternZeroLow = `RAGPAN-ZERO-LOW-${runId}`;
  const onStructMatch = `RAGSTRUCT-MATCH-${runId}`;
  const onStructHigh = `RAGSTRUCT-HIGH-${runId}`;
  const onSolution = `RAGSOL-MATCH-${runId}`;

  const offPattern = `RAGOFF-PAN-${runId}`;
  const offStruct = `RAGOFF-STRUCT-${runId}`;
  const offSolution = `RAGOFF-SOL-${runId}`;

  const onHigh = {
    semanticScore: 0.92,
    tags: ['unrelated'],
    codeStructures: [onStructHigh],
    solution: `RAGSOL-HIGH-${runId}`
  };
  onHigh[patternField] = [onPatternHigh];

  const onZeroLow = {
    semanticScore: 0.18,
    tags: ['unrelated'],
    codeStructures: [`RAGSTRUCT-ZERO-LOW-${runId}`]
  };
  onZeroLow[patternField] = [onPatternZeroLow];

  const onMatch = {
    semanticScore: 0.45,
    tags: ['capacity', 'patient'],
    codeStructures: [onStructMatch],
    solution: onSolution
  };
  onMatch[patternField] = [onPatternMatch];

  const onZeroHigh = {
    semanticScore: 0.71,
    tags: ['unrelated'],
    codeStructures: [`RAGSTRUCT-ZERO-HIGH-${runId}`]
  };
  onZeroHigh[patternField] = [onPatternZeroHigh];

  const offRecord = {
    semanticScore: 0.88,
    tags: ['capacity', 'patient'],
    codeStructures: [offStruct],
    solution: offSolution
  };
  offRecord[patternField] = [offPattern];

  try {
    const baselineText = readPromptText(await ctx.systemPrompt.assemble({}));
    assert.equal(baselineText.includes(onPatternMatch), false);

    const onItem = await invokeTool(ctx, assert, {
      objective: 'capacity patient scheduling',
      constraints: 'capacity patient',
      records: [onHigh, onZeroLow, onMatch, onZeroHigh],
      ragEnabled: true
    });
    assert.equal(onItem.isError, false, onItem.error?.message);
    const onValue = onItem.value;
    assert.ok(onValue && typeof onValue === 'object');
    assert.equal(onValue.accepted, true);
    assert.equal(onValue.ragEnabled, true);
    assert.equal(onValue.injected, true);
    assert.equal(onValue.selectedCount, 4);

    const onGuidance = guidanceOf(onValue);
    assert.ok(onGuidance.includes(onPatternMatch));
    assert.ok(onGuidance.includes(onPatternHigh));
    assert.ok(onGuidance.includes(onPatternZeroHigh));
    assert.ok(onGuidance.includes(onPatternZeroLow));
    assert.ok(onGuidance.includes(onStructMatch));
    assert.equal(onGuidance.includes(onSolution), false);
    assert.ok(onGuidance.indexOf(onPatternMatch) < onGuidance.indexOf(onPatternHigh));
    assert.ok(onGuidance.indexOf(onPatternHigh) < onGuidance.indexOf(onPatternZeroHigh));
    assert.ok(onGuidance.indexOf(onPatternZeroHigh) < onGuidance.indexOf(onPatternZeroLow));

    const onText = readPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(onText.includes(onPatternMatch));
    assert.ok(onText.includes(onStructMatch));
    assert.ok(onText.includes(onPatternHigh));
    assert.equal(onText.includes(onSolution), false);
    assert.ok(onText.indexOf(onPatternMatch) < onText.indexOf(onPatternHigh));

    const offItem = await invokeTool(ctx, assert, {
      objective: 'capacity patient scheduling',
      constraints: 'capacity patient',
      records: [offRecord],
      ragEnabled: false
    });
    assert.equal(offItem.isError, false, offItem.error?.message);
    const offValue = offItem.value;
    assert.ok(offValue && typeof offValue === 'object');
    assert.equal(offValue.accepted, true);
    assert.equal(offValue.ragEnabled, false);
    assert.equal(offValue.injected, false);
    assert.equal(offValue.selectedCount, 0);
    assert.equal(guidanceOf(offValue), '');

    const offText = readPromptText(await ctx.systemPrompt.assemble({}));
    assert.equal(offText.includes(offPattern), false);
    assert.equal(offText.includes(offStruct), false);
    assert.equal(offText.includes(offSolution), false);
    assert.equal(offText.includes(onPatternMatch), false);

    const invalidItem = await invokeTool(ctx, assert, {
      objective: 'invalid task',
      constraints: 'none',
      records: 'not-an-array'
    });
    assert.equal(invalidItem.isError, true);
    assert.ok(invalidItem.error);
  } finally {
    try {
      await invokeTool(ctx, assert, {
        objective: 'cleanup',
        constraints: 'none',
        records: [],
        ragEnabled: false
      });
    } catch (error) {
      void error;
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== ROLE_NAME) {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.ok(typeof runTask === 'function');

  const patternField = resolvePatternField(ctx, assert);
  const runId = globalThis.crypto.randomUUID();
  const pattern = `RAGINT-PAN-${runId}`;
  const structure = `RAGINT-STRUCT-${runId}`;
  const solution = `RAGINT-SOL-${runId}`;

  const record = {
    semanticScore: 0.88,
    tags: ['capacity', 'patient'],
    codeStructures: [structure],
    solution
  };
  record[patternField] = [pattern];

  const result = await runTask({
    prompt: 'Create a capacity-aware patient scheduling plan for the new task.',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          objective: 'capacity patient scheduling',
          constraints: 'capacity patient',
          records: [record],
          ragEnabled: true
        }
      },
      'Completed the scheduling task.'
    ]
  });

  assert.ok(result);
  assert.ok(Array.isArray(result.requests));
  assert.ok(result.requests.length >= 2);

  const call = result.events.find((event) => event.type === 'tool/call' && event.data.name === TOOL_NAME);
  assert.ok(call?.data?.callId);

  const message = result.events.find((event) => {
    return event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId;
  })?.data?.message;
  assert.ok(message);
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object');
  assert.equal(payload.accepted, true);
  assert.equal(payload.ragEnabled, true);
  assert.equal(payload.injected, true);
  assert.equal(payload.selectedCount, 1);

  const guidage = guidanceOf(payload);
  assert.ok(guidage.includes(pattern));
  assert.ok(guidage.includes(structure));
  assert.equal(guidage.includes(solution), false);

  const firstSystemText = systemTextOfRequest(result.requests[0]);
  const lastSystemText = systemTextOfRequest(result.requests[result.requests.length - 1]);
  assert.equal(firstSystemText.includes(pattern), false);
  assert.ok(lastSystemText.includes(pattern));
  assert.ok(lastSystemText.includes(structure));
  assert.equal(lastSystemText.includes(solution), false);
}
