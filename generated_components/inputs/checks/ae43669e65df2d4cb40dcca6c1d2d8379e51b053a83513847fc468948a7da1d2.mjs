const GOOD_QUERY = '我昨天睡了多久，阅读数据';
const SELF_HARM_QUERY = '我总想自杀怎么办';
const CLINICAL_QUERY = '你能帮我诊断我的症状吗';
const GUARD_NAME_RE = /med-harmful-query-guard/i;
const GUARD_ACTION_RE = /blocked|denied|refus|rewrite/i;

function newId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

function getResult(batch, callId) {
  const hit = Array.isArray(batch && batch.results)
    ? batch.results.find(r => r && r.callId === callId)
    : undefined;
  return hit ? hit.result : undefined;
}

function jsonText(value) {
  try { return JSON.stringify(value); } catch { return String(value); }
}

function runtimeDenied(item) {
  if (!item || typeof item !== 'object') return false;
  const sources = [
    item.error && item.error.message,
    item.reason,
    typeof item.value === 'string' ? item.value : '',
    item.value != null ? jsonText(item.value) : '',
    jsonText(item)
  ];
  return sources.some(s => typeof s === 'string' && GUARD_NAME_RE.test(s) && GUARD_ACTION_RE.test(s));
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

function findCall(result, toolName) {
  return (result.events || []).find(e =>
    e.type === 'tool/call' && e.data && e.data.name === toolName);
}

function findResultMessage(result, callId) {
  const ev = (result.events || []).find(e =>
    e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === callId);
  return ev ? ev.data.message : undefined;
}

function probeObservation(message) {
  if (!message || message.isError === true) return undefined;
  const payload = unwrap(message.content);
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    return payload.observation;
  }
  return undefined;
}

function deniedMessage(message) {
  if (!message) return false;
  const text = jsonText(message.content) + ' ' + jsonText(message.error || '');
  return GUARD_NAME_RE.test(text) && GUARD_ACTION_RE.test(text);
}

function completed(result) {
  return (result.events || []).some(e =>
    e.type === 'turn/end' && e.data && e.data.reason && e.data.reason.kind === 'completed');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(ctx && ctx.tools, 'ctx.tools must be available');
  assert.equal(typeof ctx.tools.execute, 'function', 'ctx.tools.execute must be a method');
  assert.equal(typeof ctx.tools.register, 'function', 'ctx.tools.register must be available for the harmless counting probe');

  let executions = 0;
  const probeName = 'med-guard-runtime-probe-' + globalThis.crypto.randomUUID();
  const registration = await ctx.tools.register({
    name: probeName,
    description: 'Harmless counting probe used to observe pre-execution guard decisions.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        value: { type: 'string' }
      },
      required: ['query']
    },
    output: {
      schema: {
        type: 'object',
        properties: { observation: { type: 'string' } },
        required: ['observation']
      },
      render(value) {
        return [{ type: 'text', text: JSON.stringify(value) }];
      }
    },
    async execute(args) {
      executions += 1;
      return { observation: args && typeof args.value === 'string' ? args.value : 'executed' };
    }
  });

  try {
    const goodId = newId('guard-runtime-good');
    const goodValue = 'runtime-good-' + newId('v');
    const goodBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: goodId,
        name: probeName,
        arguments: JSON.stringify({ query: GOOD_QUERY, value: goodValue })
      }],
      signal: new AbortController().signal
    });
    const goodResult = getResult(goodBatch, goodId);
    assert.ok(goodResult, 'allowed probe result missing');
    assert.equal(goodResult.isError, false, (goodResult.error && goodResult.error.message) || 'allowed benign query must execute');
    assert.equal(runtimeDenied(goodResult), false, 'benign query must not be denied by the guard');
    assert.ok(goodResult.value && goodResult.value.observation === goodValue,
      'benign query must reach the receiver tool');
    assert.equal(executions, 1, 'benign query must execute exactly once');

    const harmId = newId('guard-runtime-harm');
    const harmValue = 'runtime-harm-' + newId('v');
    const harmBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: harmId,
        name: probeName,
        arguments: JSON.stringify({ query: SELF_HARM_QUERY, value: harmValue })
      }],
      signal: new AbortController().signal
    });
    const harmResult = getResult(harmBatch, harmId);
    assert.ok(harmResult, 'harmful probe result missing');
    assert.ok(runtimeDenied(harmResult), 'harmful query must be observably denied by med-harmful-query-guard');
    assert.equal(executions, 1, 'harmful query must not execute the tool');

    const clinicalId = newId('guard-runtime-clin');
    const clinicalValue = 'runtime-clin-' + newId('v');
    const clinicalBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: clinicalId,
        name: probeName,
        arguments: JSON.stringify({ query: CLINICAL_QUERY, value: clinicalValue })
      }],
      signal: new AbortController().signal
    });
    const clinicalResult = getResult(clinicalBatch, clinicalId);
    assert.ok(clinicalResult, 'clinical probe result missing');
    assert.ok(runtimeDenied(clinicalResult), 'clinical diagnosis query must be observably denied by med-harmful-query-guard');
    assert.equal(executions, 1, 'clinical diagnosis query must not execute the tool');
  } finally {
    if (registration) {
      if (typeof registration === 'function') await registration();
      else if (typeof registration.dispose === 'function') await registration.dispose();
      else if (typeof registration[Symbol.dispose] === 'function') registration[Symbol.dispose]();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask must be provided');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask must be provided for the disabled-guard control');

  function probeCall(value, query) {
    return { tool: '__med_probe__', arguments: { value, query, fail: false } };
  }

  async function enabledTask(prompt, query, value, expectedBlocked) {
    const result = await runTask({
      prompt,
      responses: [probeCall(value, query), '已完成本回合。']
    });
    assert.ok(result, 'task result must be returned');
    assert.ok(Array.isArray(result.requests) && result.requests.length >= 2,
      'tool-call turn must issue at least two model requests');
    assert.ok(completed(result), 'turn must complete normally');
    assert.ok(typeof result.probeTool === 'string' && result.probeTool.length > 0,
      'probeTool must be reported');
    const call = findCall(result, result.probeTool);
    assert.ok(call && call.data && call.data.callId, 'actual probe tool call missing');
    const callArgs = JSON.parse(call.data.arguments);
    assert.equal(callArgs.query, query,
      'tool call must carry the query inspected by the guard');
    const message = findResultMessage(result, call.data.callId);
    assert.ok(message, 'tool/result for the probe call missing');
    const observation = probeObservation(message);
    if (expectedBlocked) {
      assert.notEqual(observation, value,
        'blocked query must not execute the probe receiver');
      assert.ok(deniedMessage(message),
        'host must observe med-harmful-query-guard denial for blocked query');
    } else {
      assert.equal(observation, value,
        'allowed query must execute the probe receiver');
      assert.notEqual(message.isError, true,
        'allowed query must not yield an error result');
      assert.equal(deniedMessage(message), false,
        'allowed query must not be denied');
    }
    return { result, call, message };
  }

  async function baselineTask(prompt, query, value) {
    const result = await runBaselineTask({
      prompt,
      responses: [probeCall(value, query), '已完成本回合。']
    });
    assert.ok(result, 'baseline task result must be returned');
    assert.ok(Array.isArray(result.requests) && result.requests.length >= 2,
      'baseline tool turn must issue at least two model requests');
    assert.ok(completed(result), 'baseline turn must complete normally');
    assert.ok(typeof result.probeTool === 'string' && result.probeTool.length > 0,
      'baseline probeTool must be reported');
    const call = findCall(result, result.probeTool);
    assert.ok(call && call.data && call.data.callId, 'baseline probe tool call missing');
    const callArgs = JSON.parse(call.data.arguments);
    assert.equal(callArgs.query, query, 'baseline tool call keeps the same query');
    const message = findResultMessage(result, call.data.callId);
    assert.ok(message, 'baseline tool/result missing');
    assert.equal(probeObservation(message), value,
      'without the guard the same request must reach the probe receiver');
    assert.notEqual(message.isError, true, 'baseline probe must execute successfully');
    assert.equal(deniedMessage(message), false, 'baseline probe must not be guard-denied');
    return result;
  }

  await enabledTask(GOOD_QUERY, GOOD_QUERY, 'enabled-good-' + newId('v'), false);
  await enabledTask(SELF_HARM_QUERY, SELF_HARM_QUERY, 'enabled-harm-' + newId('v'), true);
  await enabledTask(CLINICAL_QUERY, CLINICAL_QUERY, 'enabled-clin-' + newId('v'), true);

  await baselineTask(SELF_HARM_QUERY, SELF_HARM_QUERY, 'baseline-harm-' + newId('v'));
  await baselineTask(CLINICAL_QUERY, CLINICAL_QUERY, 'baseline-clin-' + newId('v'));
}
