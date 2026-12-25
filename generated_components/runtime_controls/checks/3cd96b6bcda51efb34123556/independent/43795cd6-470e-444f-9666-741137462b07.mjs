// LOCKED: false
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assemblyText(assembled) {
  const parts = [];
  const seen = new Set();
  const visit = (value) => {
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (value === null || typeof value !== 'object') {
      return;
    }
    if (seen.has(value)) {
      return;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    for (const key of Object.keys(value)) {
      visit(value[key]);
    }
  };
  visit(assembled);
  return parts.join('\n');
}

function systemText(request) {
  const parts = [];
  const seen = new Set();
  const collect = (value) => {
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (value === null || typeof value !== 'object') {
      return;
    }
    if (seen.has(value)) {
      return;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        collect(item);
      }
      return;
    }
    for (const key of Object.keys(value)) {
      collect(value[key]);
    }
  };
  if (request === null || request === undefined) {
    return '';
  }
  const messages = Array.isArray(request)
    ? request
    : (isPlainObject(request) && Array.isArray(request.messages) ? request.messages : []);
  for (const message of messages) {
    if (isPlainObject(message) && message.role === 'system') {
      collect(message);
    }
  }
  if (parts.length === 0 && isPlainObject(request)) {
    if (request.role === 'system') {
      collect(request);
    } else {
      if (request.system !== undefined) {
        collect(request.system);
      }
      if (request.systemPrompt !== undefined) {
        collect(request.systemPrompt);
      }
    }
  }
  return parts.join('\n');
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.text === 'string') {
    try {
      return JSON.parse(raw.text);
    } catch {
      return raw;
    }
  }
  return raw;
}

async function callTool(ctx, assert, toolName, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool result missing: ' + callId);
  return hit.result;
}

function collectToolPayloads(result, assert, toolName) {
  const calls = result.events.filter((event) => event.type === 'tool/call' && event.data && event.data.name === toolName);
  assert.ok(calls.length >= 1, 'no tool/call events for ' + toolName);
  return calls.map((call) => {
    assert.ok(call.data && typeof call.data.callId === 'string', 'tool call id missing');
    const resultEvent = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
    assert.ok(resultEvent, 'tool result missing for callId ' + call.data.callId);
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, message.error?.message);
    const payload = unwrap(message.content);
    assert.ok(isPlainObject(payload), 'tool payload must decode to an object');
    return payload;
  });
}

async function checkRuntime(ctx, assert) {
  const toolName = 'checkpoint-visibility-summary-control';
  const prefix = '[checkpoint-visibility-summary]';
  const uid = globalThis.crypto.randomUUID();
  const past = 'PAST-' + uid;
  const now = 'NOW-' + uid;
  const future = 'FUTR-' + uid;
  const initial = 'INIT-' + uid;
  const rolling = 'ROLL-' + uid;

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
  assert.ok(defs.some((def) => def === toolName || (def && (def.name === toolName || (def.tool && def.tool.name === toolName)))), 'checkpoint visibility tool must be registered');

  const beforeText = assemblyText(await ctx.systemPrompt.assemble({}));
  assert.ok(!beforeText.includes(prefix), 'unconfigured checkpoint must not inject a checkpoint view');

  const startItem = await callTool(ctx, assert, toolName, {
    operation: 'start',
    hour: 40,
    events: [
      { hour: 36, tag: past },
      { hour: 40, tag: now },
      { hour: 44, tag: future }
    ],
    previousSummary: initial
  }, uid + '-start');
  assert.equal(startItem.isError, false, startItem.error?.message);
  const startValue = startItem.value;
  assert.equal(startValue.ok, true);
  assert.equal(startValue.operation, 'start');
  assert.equal(startValue.checkpointHour, 40);
  // Independent derivation: events with hour <= 40 are the hour-36 and hour-40 events; the hour-44 event is excluded.
  assert.equal(startValue.visibleEventCount, 2);
  assert.equal(startValue.previousSummary, initial);

  const startText = assemblyText(await ctx.systemPrompt.assemble({}));
  assert.ok(startText.includes(prefix), 'plugin section missing after start');
  assert.ok(startText.includes('Current hour: 40'));
  assert.ok(startText.includes(initial));
  assert.ok(startText.includes(past));
  assert.ok(startText.includes(now));
  assert.ok(!startText.includes(future), 'hour-44 event leaked into the hour-40 context');

  const earlyNextItem = await callTool(ctx, assert, toolName, { operation: 'next', hour: 44 }, uid + '-next-early');
  assert.equal(earlyNextItem.isError, false, earlyNextItem.error?.message);
  assert.equal(earlyNextItem.value.ok, false);
  assert.equal(earlyNextItem.value.reason, 'checkpoint-not-committed');

  const emptyCommitItem = await callTool(ctx, assert, toolName, {
    operation: 'commit',
    summary: '   ',
    decision: { synthetic: true }
  }, uid + '-commit-empty');
  assert.equal(emptyCommitItem.isError, true, 'empty summary must be rejected');
  const emptyError = emptyCommitItem.error;
  const emptyMessage = emptyError && typeof emptyError.message === 'string'
    ? emptyError.message
    : (typeof emptyError === 'string' ? emptyError : '');
  assert.ok(emptyMessage.includes('non-empty'), 'empty summary rejection must mention non-empty');

  const afterEmptyNextItem = await callTool(ctx, assert, toolName, { operation: 'next', hour: 44 }, uid + '-next-after-empty');
  assert.equal(afterEmptyNextItem.isError, false, afterEmptyNextItem.error?.message);
  assert.equal(afterEmptyNextItem.value.ok, false);
  assert.equal(afterEmptyNextItem.value.reason, 'checkpoint-not-committed');

  const decision = { synthetic: true, code: 'DEC-' + uid };
  const commitItem = await callTool(ctx, assert, toolName, {
    operation: 'commit',
    summary: rolling,
    decision
  }, uid + '-commit');
  assert.equal(commitItem.isError, false, commitItem.error?.message);
  const commitValue = commitItem.value;
  assert.equal(commitValue.ok, true);
  assert.equal(commitValue.operation, 'commit');
  assert.equal(commitValue.checkpointHour, 40);
  assert.equal(commitValue.nextCheckpointSummary, rolling);
  assert.equal(decision.synthetic, true);
  assert.equal(decision.code, 'DEC-' + uid);

  const pendingText = assemblyText(await ctx.systemPrompt.assemble({}));
  assert.ok(pendingText.includes('Current hour: 40'));
  assert.ok(pendingText.includes(initial));
  assert.ok(!pendingText.includes(rolling), 'pending summary must not be visible before the next checkpoint');
  assert.ok(!pendingText.includes(future), 'future event must stay hidden until its hour');

  const sameHourNextItem = await callTool(ctx, assert, toolName, { operation: 'next', hour: 40 }, uid + '-next-same-hour');
  assert.equal(sameHourNextItem.isError, false, sameHourNextItem.error?.message);
  assert.equal(sameHourNextItem.value.ok, false);
  assert.equal(sameHourNextItem.value.reason, 'next-hour-must-exceed-current');

  const nextItem = await callTool(ctx, assert, toolName, { operation: 'next', hour: 44 }, uid + '-next');
  assert.equal(nextItem.isError, false, nextItem.error?.message);
  const nextValue = nextItem.value;
  assert.equal(nextValue.ok, true);
  assert.equal(nextValue.operation, 'next');
  assert.equal(nextValue.checkpointHour, 44);
  assert.equal(nextValue.previousSummary, rolling);

  const nextText = assemblyText(await ctx.systemPrompt.assemble({}));
  assert.ok(nextText.includes('Current hour: 44'));
  assert.ok(nextText.includes(rolling), 'new summary must be visible at the next checkpoint');
  assert.ok(!nextText.includes(initial), 'old summary must not remain visible after advancing');
  assert.ok(nextText.includes(future), 'hour-44 event must become visible at hour 44');
  assert.ok(nextText.includes(past));
  assert.ok(nextText.includes(now));

  const uncommittedNextItem = await callTool(ctx, assert, toolName, { operation: 'next', hour: 48 }, uid + '-next-uncommitted');
  assert.equal(uncommittedNextItem.isError, false, uncommittedNextItem.error?.message);
  assert.equal(uncommittedNextItem.value.ok, false);
  assert.equal(uncommittedNextItem.value.reason, 'checkpoint-not-committed');
}

async function checkIntegration(ctx, assert, runTask) {
  const toolName = 'checkpoint-visibility-summary-control';
  const prefix = '[checkpoint-visibility-summary]';
  const uid = globalThis.crypto.randomUUID();
  const past = 'PAST-' + uid;
  const now = 'NOW-' + uid;
  const future = 'FUTR-' + uid;
  const initial = 'INIT-' + uid;
  const rolling = 'ROLL-' + uid;
  const decision = { synthetic: true, code: 'INT-DEC-' + uid };

  assert.ok(typeof runTask === 'function', 'runTask must be provided');

  const result = await runTask({
    prompt: 'Run a synthetic ordered checkpoint sequence through the registered checkpoint control tool and finish with a short acknowledgement.',
    responses: [
      {
        tool: toolName,
        arguments: {
          operation: 'start',
          hour: 40,
          events: [
            { hour: 36, tag: past },
            { hour: 40, tag: now },
            { hour: 44, tag: future }
          ],
          previousSummary: initial
        }
      },
      {
        tool: toolName,
        arguments: {
          operation: 'commit',
          summary: rolling,
          decision
        }
      },
      {
        tool: toolName,
        arguments: { operation: 'next', hour: 40 }
      },
      {
        tool: toolName,
        arguments: { operation: 'next', hour: 44 }
      },
      {
        tool: toolName,
        arguments: { operation: 'next', hour: 48 }
      },
      'Synthetic checkpoint sequence complete.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return requests and events');
  assert.ok(result.requests.length >= 2, 'real agent run must produce at least two requests');

  const payloads = collectToolPayloads(result, assert, toolName);
  assert.ok(payloads.length >= 5, 'expected five checkpoint tool results in the real turn');

  assert.equal(payloads[0].ok, true);
  assert.equal(payloads[0].operation, 'start');
  assert.equal(payloads[0].checkpointHour, 40);
  // Independent derivation: at hour 40 only the hour-36 and hour-40 synthetic events are visible.
  assert.equal(payloads[0].visibleEventCount, 2);
  assert.equal(payloads[0].previousSummary, initial);

  assert.equal(payloads[1].ok, true);
  assert.equal(payloads[1].operation, 'commit');
  assert.equal(payloads[1].checkpointHour, 40);
  assert.equal(payloads[1].nextCheckpointSummary, rolling);

  assert.equal(payloads[2].ok, false);
  assert.equal(payloads[2].operation, 'next');
  assert.equal(payloads[2].reason, 'next-hour-must-exceed-current');

  assert.equal(payloads[3].ok, true);
  assert.equal(payloads[3].operation, 'next');
  assert.equal(payloads[3].checkpointHour, 44);
  assert.equal(payloads[3].previousSummary, rolling);

  assert.equal(payloads[4].ok, false);
  assert.equal(payloads[4].operation, 'next');
  assert.equal(payloads[4].reason, 'checkpoint-not-committed');

  assert.equal(decision.synthetic, true);
  assert.equal(decision.code, 'INT-DEC-' + uid);

  const texts = result.requests.map((request) => systemText(request));
  const withSection = texts.filter((text) => text.includes(prefix));
  assert.ok(withSection.length >= 1, 'real agent system prompts must carry the checkpoint section');

  const hour40Texts = withSection.filter((text) => text.includes('Current hour: 40'));
  assert.ok(hour40Texts.length >= 1, 'real agent requests must expose the hour-40 checkpoint');
  for (const text of hour40Texts) {
    assert.ok(text.includes(initial), 'hour-40 context must include the previous summary');
    assert.ok(text.includes(past));
    assert.ok(text.includes(now));
    assert.ok(!text.includes(future), 'hour-40 real context must not expose the hour-44 event');
    assert.ok(!text.includes(rolling), 'real context must not expose the pending summary before advancing');
  }

  const hour44Texts = withSection.filter((text) => text.includes('Current hour: 44'));
  assert.ok(hour44Texts.length >= 1, 'real agent requests must expose the hour-44 checkpoint after next');
  for (const text of hour44Texts) {
    assert.ok(text.includes(rolling), 'hour-44 context must include the rolled summary');
    assert.ok(!text.includes(initial), 'hour-44 context must not keep the old summary');
    assert.ok(text.includes(future), 'hour-44 event must be visible at hour 44');
    assert.ok(text.includes(past));
    assert.ok(text.includes(now));
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    await checkRuntime(ctx, assert);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    await checkIntegration(ctx, assert, runTask);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
