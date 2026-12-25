function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_error) { return raw; }
  }
  return raw;
}

function pickResult(batch, callId) {
  if (!batch || !Array.isArray(batch.results)) return null;
  const hit = batch.results.find((entry) => entry && entry.callId === callId);
  if (!hit || !hit.result) return null;
  return hit.result;
}

async function executeTool(ctx, assert, signal, toolName, toolArgs) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(toolArgs)
    }],
    signal
  });
  const result = pickResult(batch, callId);
  assert.ok(result, 'missing host tool result for ' + toolName + ' call ' + callId);
  return result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(ctx && ctx.tools, 'ctx.tools is unavailable');
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
  assert.ok(defs.find((entry) => entry && entry.name === 'retryBackoff'), 'retryBackoff is not registered');

  const suffix = globalThis.crypto.randomUUID().replace(/-/g, '');
  const probeName = 'retryBackoffProbe_' + suffix;
  const counts = new Map();
  const times = new Map();
  let disposeProbe = null;

  try {
    const registration = ctx.tools.register({
      name: probeName,
      description: 'Local runtime probe for retryBackoff verification.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          mode: { type: 'string' },
          failUntil: { type: 'number' }
        },
        required: ['key']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        const key = typeof args.key === 'string' ? args.key : 'default';
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        const list = times.get(key) ?? [];
        list.push(Date.now());
        times.set(key, list);
        const mode = typeof args.mode === 'string' ? args.mode : '429';
        const failUntil = typeof args.failUntil === 'number' ? args.failUntil : 0;
        if (mode === 'fatal') {
          throw new Error('HTTP 400 invalid request');
        }
        if (count <= failUntil) {
          if (mode === 'timeout') throw new Error('request timed out');
          if (mode === '503') throw new Error('HTTP 503 service unavailable');
          if (mode === '429') throw new Error('HTTP 429 rate limited');
          throw new Error('HTTP 500 transient failure');
        }
        return { key, count };
      }
    });
    if (typeof registration === 'function') {
      disposeProbe = registration;
    } else if (registration && typeof registration.dispose === 'function') {
      disposeProbe = () => registration.dispose();
    }

    const signal = new AbortController().signal;

    const directKey = probeName + '-direct';
    const directItem = await executeTool(ctx, assert, signal, probeName, {
      key: directKey,
      mode: '429',
      failUntil: 1
    });
    assert.ok(directItem, 'direct probe call returned no result');
    assert.equal(directItem.isError, true, 'direct 429 call should fail natively');
    assert.ok(/429/.test(directItem.error?.message ?? ''), 'direct failure should expose HTTP 429');
    assert.equal(counts.get(directKey), 1, 'direct host call must not retry');

    const okKey = probeName + '-ok';
    const okItem = await executeTool(ctx, assert, signal, 'retryBackoff', {
      tool: probeName,
      arguments: { key: okKey, mode: '429', failUntil: 0 },
      policy: { baseDelayMs: 10, factor: 2 }
    });
    assert.equal(okItem.isError, false, 'successful wrapped call must return a business envelope');
    assert.ok(okItem.value && typeof okItem.value === 'object', 'successful wrapped result missing value');
    assert.equal(okItem.value.ok, true, 'successful wrapped call must report ok');
    assert.equal(okItem.value.retries, 0, 'success on first attempt must not consume retries');
    assert.ok(okItem.value.value && typeof okItem.value.value === 'object', 'successful wrapped call missing target value');
    assert.equal(okItem.value.value.count, 1, 'successful wrapped call must forward target result');
    assert.equal(counts.get(okKey), 1, 'successful wrapped call must execute target once');

    const posKey = probeName + '-pos';
    const posBaseDelayMs = 40;
    const posFactor = 2;
    const posStart = Date.now();
    const posItem = await executeTool(ctx, assert, signal, 'retryBackoff', {
      tool: probeName,
      arguments: { key: posKey, mode: '429', failUntil: 2 },
      policy: { baseDelayMs: posBaseDelayMs, factor: posFactor }
    });
    assert.equal(posItem.isError, false, 'retryBackoff should return a business envelope');
    assert.ok(posItem.value && typeof posItem.value === 'object', 'retryBackoff result missing value');
    assert.equal(posItem.value.ok, true, 'wrapped call should succeed after transient failures');
    assert.equal(posItem.value.retries, 2, 'two transient failures require two retries');
    assert.ok(posItem.value.value && typeof posItem.value.value === 'object', 'retried target result missing');
    assert.equal(posItem.value.value.count, 3, 'two retries plus initial attempt produce three target calls');
    assert.equal(counts.get(posKey), 3, 'target must execute once initially and twice as retries');
    const posTimes = times.get(posKey) ?? [];
    assert.equal(posTimes.length, 3, 'positive retry case must record three attempts');
    // Expected waits: baseDelayMs*factor^0 = 40, baseDelayMs*factor^1 = 80.
    assert.ok(posTimes[1] - posTimes[0] >= 35, 'first backoff wait was not observed');
    assert.ok(posTimes[2] - posTimes[1] >= 70, 'second exponential backoff wait was not observed');
    assert.ok(Date.now() - posStart >= 100, 'total exponential backoff wait was not observed');

    const timeoutKey = probeName + '-timeout';
    const timeoutItem = await executeTool(ctx, assert, signal, 'retryBackoff', {
      tool: probeName,
      arguments: { key: timeoutKey, mode: 'timeout', failUntil: 1 },
      policy: { baseDelayMs: 12, factor: 2 }
    });
    assert.equal(timeoutItem.isError, false, 'timeout retry should return a business envelope');
    assert.equal(timeoutItem.value.ok, true, 'timeout after one transient failure should retry and succeed');
    assert.equal(timeoutItem.value.retries, 1, 'one timeout requires one retry');
    assert.equal(timeoutItem.value.value.count, 2, 'timeout retry should produce two target attempts');
    assert.equal(counts.get(timeoutKey), 2, 'timeout target must execute twice');
    const timeoutTimes = times.get(timeoutKey) ?? [];
    assert.equal(timeoutTimes.length, 2, 'timeout case must record two attempts');
    // Expected wait: baseDelayMs*factor^0 = 12.
    assert.ok(timeoutTimes[1] - timeoutTimes[0] >= 8, 'timeout backoff wait was not observed');

    const maxKey = probeName + '-max';
    const maxItem = await executeTool(ctx, assert, signal, 'retryBackoff', {
      tool: probeName,
      arguments: { key: maxKey, mode: '503', failUntil: 6 },
      policy: { baseDelayMs: 1, factor: 2 }
    });
    assert.equal(maxItem.isError, false, 'retry limit should return a business envelope');
    assert.ok(maxItem.value && typeof maxItem.value === 'object', 'retry limit result missing value');
    assert.equal(maxItem.value.ok, false, 'retry limit must not report success');
    assert.equal(maxItem.value.reason, 'retry_limit_reached', 'retry limit reason must be explicit');
    assert.equal(maxItem.value.retries, 5, 'exactly five retries are permitted');
    assert.equal(counts.get(maxKey), 6, 'five retries plus initial attempt equal six target calls');

    const fatalKey = probeName + '-fatal';
    const fatalItem = await executeTool(ctx, assert, signal, 'retryBackoff', {
      tool: probeName,
      arguments: { key: fatalKey, mode: 'fatal' },
      policy: { baseDelayMs: 5, factor: 2 }
    });
    assert.equal(fatalItem.isError, false, 'non-transient failure should return a business envelope');
    assert.equal(fatalItem.value.ok, false, 'non-transient failure must fail');
    assert.equal(fatalItem.value.reason, 'non_transient_error', 'non-transient reason must be explicit');
    assert.equal(fatalItem.value.retries, 0, 'non-transient failure must not retry');
    assert.equal(counts.get(fatalKey), 1, 'non-transient target must execute only once');

    const missingKey = probeName + '-missing';
    const missingItem = await executeTool(ctx, assert, signal, 'retryBackoff', {
      tool: probeName,
      arguments: { key: missingKey, mode: '429', failUntil: 1 }
    });
    assert.equal(missingItem.isError, false, 'missing config should return a business envelope');
    assert.equal(missingItem.value.ok, false, 'missing config must fail');
    assert.equal(missingItem.value.reason, 'missing_config', 'missing policy must report missing_config');
    assert.ok(Array.isArray(missingItem.value.missingConfig), 'missingConfig must list missing policy keys');
    assert.ok(missingItem.value.missingConfig.includes('baseDelayMs'), 'baseDelayMs must be reported missing');
    assert.ok(missingItem.value.missingConfig.includes('factor'), 'factor must be reported missing');
    assert.equal(counts.get(missingKey) ?? 0, 0, 'missing policy must not call the target');

    const badBaseKey = probeName + '-badbase';
    const badBaseItem = await executeTool(ctx, assert, signal, 'retryBackoff', {
      tool: probeName,
      arguments: { key: badBaseKey, mode: '429', failUntil: 1 },
      policy: { baseDelayMs: 0, factor: 2 }
    });
    assert.equal(badBaseItem.isError, false, 'invalid policy should return a business envelope');
    assert.equal(badBaseItem.value.ok, false, 'baseDelayMs 0 must be rejected');
    assert.equal(badBaseItem.value.reason, 'invalid_policy', 'baseDelayMs 0 must report invalid_policy');
    assert.equal(counts.get(badBaseKey) ?? 0, 0, 'invalid baseDelayMs must not call the target');

    const badFactorKey = probeName + '-badfactor';
    const badFactorItem = await executeTool(ctx, assert, signal, 'retryBackoff', {
      tool: probeName,
      arguments: { key: badFactorKey, mode: '429', failUntil: 1 },
      policy: { baseDelayMs: 10, factor: 1 }
    });
    assert.equal(badFactorItem.isError, false, 'invalid factor policy should return a business envelope');
    assert.equal(badFactorItem.value.ok, false, 'factor 1 must be rejected');
    assert.equal(badFactorItem.value.reason, 'invalid_policy', 'factor 1 must report invalid_policy');
    assert.equal(counts.get(badFactorKey) ?? 0, 0, 'invalid factor must not call the target');
  } finally {
    if (typeof disposeProbe === 'function') {
      try { await disposeProbe(); } catch (_error) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(ctx && ctx.tools, 'ctx.tools is unavailable');
  assert.ok(typeof runTask === 'function', 'runTask is unavailable');

  const suffix = globalThis.crypto.randomUUID().replace(/-/g, '');
  const probeName = 'retryBackoffIntegProbe_' + suffix;
  const counts = new Map();
  const times = new Map();
  let disposeProbe = null;

  try {
    const registration = ctx.tools.register({
      name: probeName,
      description: 'Local integration probe for retryBackoff verification.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          mode: { type: 'string' },
          failUntil: { type: 'number' }
        },
        required: ['key']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        const key = typeof args.key === 'string' ? args.key : 'default';
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        const list = times.get(key) ?? [];
        list.push(Date.now());
        times.set(key, list);
        const failUntil = typeof args.failUntil === 'number' ? args.failUntil : 0;
        if (count <= failUntil) {
          throw new Error('HTTP 429 rate limited');
        }
        return { key, count };
      }
    });
    if (typeof registration === 'function') {
      disposeProbe = registration;
    } else if (registration && typeof registration.dispose === 'function') {
      disposeProbe = () => registration.dispose();
    }

    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
    assert.ok(defs.find((entry) => entry && entry.name === 'retryBackoff'), 'retryBackoff is not registered');
    assert.ok(defs.find((entry) => entry && entry.name === probeName), 'integration probe is not registered');

    const key = probeName + '-turn';
    const baseDelayMs = 20;
    const factor = 2;
    const result = await runTask({
      prompt: 'Call retryBackoff once with the provided probe arguments, then confirm completion.',
      responses: [
        {
          tool: 'retryBackoff',
          arguments: {
            tool: probeName,
            arguments: { key, mode: '429', failUntil: 2 },
            policy: { baseDelayMs, factor }
          }
        },
        'The wrapped call completed after transient retries.'
      ]
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask result requests missing');
    assert.ok(result.requests.length >= 2, 'tool round plus completion requires at least two model requests');
    assert.ok(Array.isArray(result.events), 'runTask result events missing');

    const call = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === 'retryBackoff');
    assert.ok(call, 'no tool/call event for retryBackoff');
    assert.ok(call.data && call.data.callId, 'retryBackoff tool/call event missing callId');
    assert.equal(typeof call.data.arguments, 'string', 'tool/call arguments must be a JSON string');
    const callArgs = JSON.parse(call.data.arguments);
    assert.equal(callArgs.tool, probeName, 'wrapper must receive the target tool name');
    assert.ok(callArgs.arguments && typeof callArgs.arguments === 'object', 'wrapper target arguments missing');
    assert.equal(callArgs.arguments.key, key, 'wrapper must forward the target key');
    assert.ok(callArgs.policy && typeof callArgs.policy === 'object', 'wrapper policy missing from call arguments');
    assert.equal(callArgs.policy.baseDelayMs, baseDelayMs, 'wrapper must receive baseDelayMs');
    assert.equal(callArgs.policy.factor, factor, 'wrapper must receive factor');

    const message = result.events.find((event) => (
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === call.data.callId
    ))?.data?.message;
    assert.ok(message, 'no matching tool/result event for retryBackoff call');
    assert.notEqual(message.isError, true, 'retryBackoff tool call should not fail at protocol level');
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'retryBackoff result payload missing');
    assert.equal(payload.ok, true, 'wrapped call should report success after two transient failures');
    assert.equal(payload.retries, 2, 'two transient failures require two retries');
    assert.ok(payload.value && typeof payload.value === 'object', 'wrapped target value missing');
    assert.equal(payload.value.count, 3, 'two retries plus initial attempt produce three target calls');
    assert.equal(counts.get(key), 3, 'integration probe must execute once initially and twice as retries');

    const recorded = times.get(key) ?? [];
    assert.equal(recorded.length, 3, 'integration case must record three probe attempts');
    // Expected waits: baseDelayMs*factor^0 = 20, baseDelayMs*factor^1 = 40.
    assert.ok(recorded[1] - recorded[0] >= 15, 'integration first backoff wait was not observed');
    assert.ok(recorded[2] - recorded[1] >= 30, 'integration second exponential backoff wait was not observed');
  } finally {
    if (typeof disposeProbe === 'function') {
      try { await disposeProbe(); } catch (_error) {}
    }
  }
}
