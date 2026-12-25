const TOOL_NAME = 'med_sufficiency_loop_round';
const ROLE = 'orchestration';

function isArray(value) {
  return Array.isArray(value);
}

function deepEqual(left, right) {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  const leftIsArray = isArray(left);
  const rightIsArray = isArray(right);
  if (leftIsArray !== rightIsArray) return false;
  if (leftIsArray) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!deepEqual(left[index], right[index])) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (rightKeys.indexOf(key) === -1) return false;
    if (!deepEqual(left[key], right[key])) return false;
  }
  return true;
}

function stringify(value) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    return String(value);
  }
}

function assertDeep(assert, actual, expected, label) {
  if (!deepEqual(actual, expected)) {
    assert.ok(false, `${label}: expected ${stringify(expected)}, got ${stringify(actual)}`);
  }
}

function containsText(value, target, depth = 10, seen = new Set()) {
  if (typeof value === 'string') return value.includes(target);
  if (value === null || typeof value !== 'object') return false;
  if (depth < 0 || seen.has(value)) return false;
  seen.add(value);
  if (isArray(value)) {
    for (const item of value) {
      if (containsText(item, target, depth - 1, seen)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    if (containsText(value[key], target, depth - 1, seen)) return true;
  }
  return false;
}

function decodeToolPayload(raw) {
  if (isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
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
  if (raw && isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

async function executeRound(ctx, assert, agent, callId, args) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal,
    agent
  });
  assert.ok(batch && isArray(batch.results), 'tool batch results must be an array');
  const hit = batch.results.find((result) => result.callId === callId);
  assert.ok(hit, `tool result for ${callId} must exist`);
  const item = hit.result;
  assert.ok(item, `tool result item for ${callId} must exist`);
  assert.equal(item.isError, false, item.error?.message ?? 'tool call must not fail at protocol level');
  return item.value;
}

function decodeToolResult(assert, taskResult, toolName) {
  assert.ok(taskResult && isArray(taskResult.requests), 'task result requests must be an array');
  assert.ok(isArray(taskResult.events), 'task result events must be an array');
  const call = taskResult.events.find((event) => event.type === 'tool/call' && event.data?.name === toolName);
  assert.ok(call?.data?.callId, `tool/call callId must exist for ${toolName}`);
  const message = taskResult.events.find(
    (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, `tool/result message must exist for ${call.data.callId}`);
  assert.notEqual(message.isError, true);
  return decodeToolPayload(message.content);
}

async function performRuntimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const definitions = await ctx.tools.definitions();
  assert.ok(isArray(definitions), 'tool definitions must be an array');
  const definition = definitions.find((entry) => entry?.name === TOOL_NAME);
  assert.ok(definition, `registered tool must exist: ${TOOL_NAME}`);

  const handles = [];
  async function createAgent(label) {
    const sessionId = `sufficiency-loop-runtime-${runId}-${label}`;
    const handle = await ctx.agents.create({ sessionId });
    handles.push(handle);
    assert.ok(handle?.agent, 'agent handle must expose agent');
    return handle.agent;
  }

  try {
    const docOne = { id: `doc-one-${runId}`, text: 'synthetic one' };
    const docTwo = { id: `doc-two-${runId}`, text: 'synthetic two' };
    const duplicateOne = { id: docOne.id, text: 'duplicate one' };
    const anchor = `synthetic-anchor-${runId}`;
    const initialQuery = `initial-query-${runId}`;
    const followOne = `follow-up-one-${runId}`;
    const followTwo = `follow-up-two-${runId}`;

    const agentA = await createAgent('a');

    const continued = await executeRound(ctx, assert, agentA, `call-${runId}-continue`, {
      anchor,
      querySet: [initialQuery],
      previousEvidence: [docOne],
      retrieved: [docTwo, duplicateOne],
      sufficiency: 0,
      gap: 'missing synthetic condition',
      nextQuerySet: [followOne, followTwo],
      t: 1,
      Tmax: 3,
      m: 2
    });
    assert.equal(continued.ok, true);
    assert.equal(continued.action, 'continue');
    assert.equal(continued.reason, 'insufficient');
    assert.equal(continued.closedEvidence, null);
    assert.equal(continued.nextRound, 2);
    assert.equal(continued.autoFollowupScheduled, true);
    assertDeep(assert, continued.nextQuerySet, [followOne, followTwo], 'continuation must issue nextQuerySet');
    assertDeep(assert, continued.evidence, [docOne, docTwo], 'continuation evidence must be deterministically deduplicated by id');

    const atTmax = await executeRound(ctx, assert, agentA, `call-${runId}-tmax`, {
      anchor,
      querySet: [initialQuery],
      evidence: [docOne, docTwo, duplicateOne],
      sufficiency: 0,
      gap: 'still missing synthetic condition',
      nextQuerySet: [followOne, followTwo],
      t: 3,
      Tmax: 3,
      m: 2
    });
    assert.equal(atTmax.ok, true);
    assert.equal(atTmax.action, 'terminate');
    assert.equal(atTmax.reason, 'Tmax');
    assert.equal(atTmax.autoFollowupScheduled, false);
    assertDeep(assert, atTmax.nextQuerySet, [], 'Tmax termination must not schedule another round');
    assertDeep(assert, atTmax.closedEvidence, [docOne, docTwo], 'Tmax termination must close current evidence');

    const sufficient = await executeRound(ctx, assert, agentA, `call-${runId}-sufficient`, {
      anchor,
      querySet: [initialQuery],
      evidence: [docOne, docTwo],
      sufficiency: 1,
      gap: 'none',
      nextQuerySet: [followOne, followTwo],
      t: 1,
      Tmax: 3,
      m: 2
    });
    assert.equal(sufficient.ok, true);
    assert.equal(sufficient.action, 'terminate');
    assert.equal(sufficient.reason, 'sufficient');
    assert.equal(sufficient.autoFollowupScheduled, false);
    assertDeep(assert, sufficient.nextQuerySet, [], 'st=1 must force nextQuerySet to empty');
    assertDeep(assert, sufficient.closedEvidence, [docOne, docTwo], 'st=1 must close current evidence');

    const stagnant = await executeRound(ctx, assert, agentA, `call-${runId}-stagnant`, {
      anchor,
      querySet: [initialQuery],
      evidence: [docOne],
      sufficiency: 0,
      gap: 'missing condition with no generated follow-up',
      nextQuerySet: [],
      t: 1,
      Tmax: 3,
      m: 2
    });
    assert.equal(stagnant.ok, true);
    assert.equal(stagnant.action, 'terminate');
    assert.equal(stagnant.reason, 'stagnation');
    assert.equal(stagnant.autoFollowupScheduled, false);
    assertDeep(assert, stagnant.nextQuerySet, [], 'stagnation must terminate without next queries');
    assertDeep(assert, stagnant.closedEvidence, [docOne], 'stagnation must close current evidence');

    const agentB = await createAgent('b');

    const missingBoth = await executeRound(ctx, assert, agentB, `call-${runId}-missing-both`, {
      anchor,
      querySet: [initialQuery],
      evidence: [docOne],
      sufficiency: 0,
      gap: 'missing loop limits',
      nextQuerySet: [followOne, followTwo],
      t: 1
    });
    assert.equal(missingBoth.ok, false);
    assert.equal(missingBoth.reason, 'missing_config');
    assert.notEqual(missingBoth.autoFollowupScheduled, true);
    assertDeep(assert, missingBoth.missing, ['Tmax', 'm'], 'missing Tmax and m must be reported without defaults');

    const missingOne = await executeRound(ctx, assert, agentB, `call-${runId}-missing-m`, {
      anchor,
      querySet: [initialQuery],
      evidence: [docOne],
      sufficiency: 0,
      gap: 'missing m only',
      nextQuerySet: [followOne, followTwo],
      t: 1,
      Tmax: 3
    });
    assert.equal(missingOne.ok, false);
    assert.equal(missingOne.reason, 'missing_config');
    assert.notEqual(missingOne.autoFollowupScheduled, true);
    assertDeep(assert, missingOne.missing, ['m'], 'missing m must be reported without defaults');

    const countMismatch = await executeRound(ctx, assert, agentB, `call-${runId}-mismatch`, {
      anchor,
      querySet: [initialQuery],
      evidence: [docOne],
      sufficiency: 0,
      gap: 'wrong follow-up count',
      nextQuerySet: [followOne],
      t: 1,
      Tmax: 3,
      m: 2
    });
    assert.equal(countMismatch.ok, false);
    assert.equal(countMismatch.action, 'invalid');
    assert.equal(countMismatch.reason, 'nextQuerySet_count_mismatch');
    assert.equal(countMismatch.expected, 2);
    assert.equal(countMismatch.actual, 1);
    assert.notEqual(countMismatch.autoFollowupScheduled, true);
  } finally {
    for (const handle of handles) {
      if (typeof handle?.dispose === 'function') {
        try {
          await handle.dispose();
        } catch (error) {
        }
      }
    }
  }
}

async function performIntegrationCheck(ctx, assert, runTask) {
  assert.equal(typeof runTask, 'function', 'runTask must be a function');
  const runId = globalThis.crypto.randomUUID();
  const marker = '[sufficiency-retrieval-loop] Round 2';

  const priorDoc = { id: `doc-prior-${runId}`, text: 'prior evidence' };
  const retrievedDoc = { id: `doc-retrieved-${runId}`, text: 'retrieved evidence' };
  const duplicatePrior = { id: priorDoc.id, text: 'duplicate prior' };
  const followOne = `integration-follow-one-${runId}`;
  const followTwo = `integration-follow-two-${runId}`;
  const anchor = `integration-anchor-${runId}`;

  const positive = await runTask({
    prompt: `Synthetic retrieval task ${runId}. Call the registered sufficiency loop tool once, then finish.`,
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          anchor,
          querySet: [`integration-initial-${runId}`],
          previousEvidence: [priorDoc],
          retrieved: [retrievedDoc, duplicatePrior],
          sufficiency: 0,
          gap: 'missing synthetic condition in integration',
          nextQuerySet: [followOne, followTwo],
          t: 1,
          Tmax: 3,
          m: 2
        }
      },
      'round complete',
      'follow-up turn acknowledged'
    ]
  });
  assert.ok(positive && isArray(positive.requests), 'positive task requests must be an array');
  assert.ok(positive.requests.length >= 2, 'positive task must produce at least two requests');
  const positivePayload = decodeToolResult(assert, positive, TOOL_NAME);
  assert.equal(positivePayload.ok, true);
  assert.equal(positivePayload.action, 'continue');
  assert.equal(positivePayload.reason, 'insufficient');
  assert.equal(positivePayload.nextRound, 2);
  assert.equal(positivePayload.autoFollowupScheduled, true);
  assertDeep(assert, positivePayload.nextQuerySet, [followOne, followTwo], 'integration continuation nextQuerySet');
  assertDeep(assert, positivePayload.evidence, [priorDoc, retrievedDoc], 'integration evidence deduplication');

  const positiveObserved = containsText(positive.requests, marker) || containsText(positive.events, marker);
  assert.equal(positiveObserved, true, 'enabled plugin must auto-issue the next-round prompt after turn/end');
  const firstQueryObserved = containsText(positive, `1. ${followOne}`) || containsText(positive.requests, `1. ${followOne}`) || containsText(positive.events, `1. ${followOne}`);
  const secondQueryObserved = containsText(positive, `2. ${followTwo}`) || containsText(positive.requests, `2. ${followTwo}`) || containsText(positive.events, `2. ${followTwo}`);
  assert.equal(firstQueryObserved, true, 'next-round prompt must include first follow-up query');
  assert.equal(secondQueryObserved, true, 'next-round prompt must include second follow-up query');

  const forbiddenFollowUp = `forbidden-follow-up-${runId}`;
  const sufficientEvidence = { id: `doc-sufficient-${runId}`, text: 'sufficient evidence' };
  const negative = await runTask({
    prompt: `Synthetic sufficient task ${runId}. Call the registered sufficiency loop tool once, then finish.`,
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          anchor: `integration-sufficient-anchor-${runId}`,
          querySet: [`integration-sufficient-initial-${runId}`],
          evidence: [sufficientEvidence],
          sufficiency: 1,
          gap: 'none',
          nextQuerySet: [forbiddenFollowUp],
          t: 1,
          Tmax: 3,
          m: 1
        }
      },
      'sufficient closed',
      'unexpected follow-up acknowledgement'
    ]
  });
  assert.ok(negative && isArray(negative.requests), 'negative task requests must be an array');
  assert.ok(negative.requests.length >= 2, 'negative task must produce at least two requests');
  const negativePayload = decodeToolResult(assert, negative, TOOL_NAME);
  assert.equal(negativePayload.ok, true);
  assert.equal(negativePayload.action, 'terminate');
  assert.equal(negativePayload.reason, 'sufficient');
  assert.equal(negativePayload.autoFollowupScheduled, false);
  assertDeep(assert, negativePayload.nextQuerySet, [], 'integration st=1 must clear nextQuerySet');
  assertDeep(assert, negativePayload.closedEvidence, [sufficientEvidence], 'integration st=1 must close current evidence');
  const negativeObserved = containsText(negative.requests, marker) || containsText(negative.events, marker);
  assert.equal(negativeObserved, false, 'st=1 must not auto-issue the next-round prompt after turn/end');

  const bypass = await runTask({
    prompt: `Synthetic bypass task ${runId}. Do not call the sufficiency loop tool.`,
    responses: ['bypass complete']
  });
  assert.ok(bypass && isArray(bypass.requests), 'bypass task requests must be an array');
  assert.ok(bypass.requests.length >= 1, 'bypass task must produce at least one request');
  const bypassObserved = containsText(bypass.requests, marker) || containsText(bypass.events, marker);
  assert.equal(bypassObserved, false, 'bypass host behavior must remain unchanged');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === ROLE) {
    await performRuntimeCheck(ctx, assert);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === ROLE) {
    await performIntegrationCheck(ctx, assert, runTask);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
