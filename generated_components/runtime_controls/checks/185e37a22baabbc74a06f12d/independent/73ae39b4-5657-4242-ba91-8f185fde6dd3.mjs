export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_PREFIX = 'verify-threshold-feedback-';
  const TOOL_EVALUATE = TOOL_PREFIX + 'evaluate';
  const TOOL_READ = TOOL_PREFIX + 'read';
  const TOOL_NEXT_INPUT = TOOL_PREFIX + 'next-input';
  const THRESHOLD = 0.90;
  const base = 'vtf-rt-' + globalThis.crypto.randomUUID();
  const createdAgents = [];

  async function invoke(ctxArg, assertArg, idBase, toolName, args, agent) {
    const callId = idBase + '-call-' + globalThis.crypto.randomUUID();
    const request = {
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    };
    if (agent) request.agent = agent;
    const batch = await ctxArg.tools.execute(request);
    assertArg.ok(batch && Array.isArray(batch.results), 'tool execution did not return results');
    const hit = batch.results.find(result => result && result.callId === callId);
    assertArg.ok(hit, 'missing result for ' + toolName);
    assertArg.ok(hit.result && typeof hit.result === 'object', 'missing result envelope for ' + toolName);
    return hit.result;
  }

  function collectAppendedFeedback(value, out, seen, depth) {
    if (depth > 14) return;
    if (typeof value === 'string') {
      if (value.indexOf('verify-threshold-feedback') !== -1) {
        try {
          const parsed = JSON.parse(value);
          if (parsed && typeof parsed === 'object') {
            if (
              typeof parsed.candidateId === 'string' &&
              Array.isArray(parsed.errorTraces) &&
              typeof parsed.threshold === 'number' &&
              parsed.threshold === THRESHOLD
            ) {
              out.push(parsed);
            } else {
              collectAppendedFeedback(parsed, out, seen, depth + 1);
            }
          }
        } catch (error) {}
      }
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) collectAppendedFeedback(item, out, seen, depth + 1);
      return;
    }
    const keys = Object.keys(value);
    for (const key of keys) collectAppendedFeedback(value[key], out, seen, depth + 1);
  }

  try {
    const sessionA = base + '-session-a';
    const createdA = await ctx.agents.create({ sessionId: sessionA });
    createdAgents.push(createdA);
    assert.ok(createdA && createdA.agent, 'failed to create session agent A');
    const agentA = createdA.agent;

    const passId = base + '-pass';
    const boundaryId = base + '-boundary';
    const invalidRangeId = base + '-invalid-range';
    const invalidMissingId = base + '-invalid-missing';
    const defaultFailId = base + '-default-fail';
    const justAboveId = base + '-just-above';
    const bFail1 = base + '-b-fail-1';
    const bFail2 = base + '-b-fail-2';

    // Paper rule: accuracy strictly > theta=0.90 accepts; 0.91 must enter the shared library.
    const passItem = await invoke(
      ctx,
      assert,
      base,
      TOOL_EVALUATE,
      { candidateId: passId, accuracy: 0.91, errorTraces: [] },
      agentA
    );
    assert.equal(passItem.isError, false, passItem.error?.message || 'evaluate accepted candidate failed');
    const passResult = passItem.value;
    assert.equal(passResult.accepted, true);
    assert.equal(passResult.action, 'accept');
    assert.equal(passResult.candidateId, passId);
    assert.equal(passResult.accuracy, 0.91);
    assert.ok(passResult.libraryEntry && typeof passResult.libraryEntry === 'object', 'accepted candidate must return library entry');
    assert.equal(passResult.libraryEntry.candidateId, passId);
    assert.equal(passResult.libraryEntry.accuracy, 0.91);

    const readPassItem = await invoke(ctx, assert, base, TOOL_READ, { candidateId: passId }, agentA);
    assert.equal(readPassItem.isError, false, readPassItem.error?.message || 'read accepted candidate failed');
    const readPass = readPassItem.value;
    assert.ok(Array.isArray(readPass.library) && Array.isArray(readPass.pendingFeedback), 'read must return library and pendingFeedback arrays');
    assert.equal(readPass.library.length, 1);
    assert.equal(readPass.library[0].candidateId, passId);
    assert.equal(readPass.library[0].accuracy, 0.91);
    assert.equal(readPass.pendingFeedback.length, 0);

    const invalidRangeItem = await invoke(
      ctx,
      assert,
      base,
      TOOL_EVALUATE,
      { candidateId: invalidRangeId, accuracy: 1.1, errorTraces: [] },
      agentA
    );
    assert.equal(invalidRangeItem.isError, true, 'accuracy outside [0,1] must be rejected');
    const readInvalidRangeItem = await invoke(ctx, assert, base, TOOL_READ, { candidateId: invalidRangeId }, agentA);
    assert.equal(readInvalidRangeItem.isError, false, readInvalidRangeItem.error?.message || 'read invalid candidate failed');
    assert.equal(readInvalidRangeItem.value.library.length, 0);
    assert.equal(readInvalidRangeItem.value.pendingFeedback.length, 0);

    const invalidMissingItem = await invoke(
      ctx,
      assert,
      base,
      TOOL_EVALUATE,
      { candidateId: invalidMissingId, accuracy: 0.95 },
      agentA
    );
    assert.equal(invalidMissingItem.isError, true, 'missing errorTraces must be rejected');

    const traces = [{ questionId: base + '-q1', groundTruth: 'positive', verdict: 'negative', trace: 'verification mismatch ' + base }];
    // Exact boundary 0.90 is not greater than theta=0.90, so it must produce feedback and not enter the library.
    const failItem = await invoke(
      ctx,
      assert,
      base,
      TOOL_EVALUATE,
      { candidateId: boundaryId, accuracy: 0.90, errorTraces: traces },
      agentA
    );
    assert.equal(failItem.isError, false, failItem.error?.message || 'evaluate boundary candidate failed');
    const failResult = failItem.value;
    assert.equal(failResult.accepted, false);
    assert.equal(failResult.action, 'feedback');
    assert.equal(failResult.candidateId, boundaryId);
    assert.equal(failResult.accuracy, 0.90);
    assert.ok(failResult.feedback && typeof failResult.feedback === 'object', 'feedback must be returned for rejected boundary candidate');
    assert.equal(failResult.feedback.candidateId, boundaryId);
    assert.equal(failResult.feedback.accuracy, 0.90);
    assert.equal(failResult.feedback.threshold, THRESHOLD);
    assert.deepEqual(failResult.feedback.errorTraces, traces);

    const readFailItem = await invoke(ctx, assert, base, TOOL_READ, { candidateId: boundaryId }, agentA);
    assert.equal(readFailItem.isError, false, readFailItem.error?.message || 'read rejected candidate failed');
    const readFail = readFailItem.value;
    assert.equal(readFail.library.length, 0);
    assert.equal(readFail.pendingFeedback.length, 1);
    assert.equal(readFail.pendingFeedback[0].candidateId, boundaryId);
    assert.equal(readFail.pendingFeedback[0].accuracy, 0.90);
    assert.equal(readFail.pendingFeedback[0].threshold, THRESHOLD);
    assert.deepEqual(readFail.pendingFeedback[0].errorTraces, traces);

    const nextInputItem = await invoke(ctx, assert, base, TOOL_NEXT_INPUT, { candidateId: boundaryId }, agentA);
    assert.equal(nextInputItem.isError, false, nextInputItem.error?.message || 'next-input failed');
    assert.ok(Array.isArray(nextInputItem.value.feedback), 'next-input must return feedback array');
    assert.equal(nextInputItem.value.feedback.length, 1);
    assert.equal(nextInputItem.value.feedback[0].candidateId, boundaryId);
    assert.equal(nextInputItem.value.feedback[0].threshold, THRESHOLD);
    assert.deepEqual(nextInputItem.value.feedback[0].errorTraces, traces);

    const readAfterConsumeItem = await invoke(ctx, assert, base, TOOL_READ, { candidateId: boundaryId }, agentA);
    assert.equal(readAfterConsumeItem.isError, false, readAfterConsumeItem.error?.message || 'read after next-input failed');
    assert.equal(readAfterConsumeItem.value.pendingFeedback.length, 0);
    assert.equal(readAfterConsumeItem.value.library.length, 0);

    const nextInputAgainItem = await invoke(ctx, assert, base, TOOL_NEXT_INPUT, { candidateId: boundaryId }, agentA);
    assert.equal(nextInputAgainItem.isError, false, nextInputAgainItem.error?.message || 'second next-input failed');
    assert.equal(nextInputAgainItem.value.feedback.length, 0);

    const readAllAItem = await invoke(ctx, assert, base, TOOL_READ, {}, agentA);
    assert.equal(readAllAItem.isError, false, readAllAItem.error?.message || 'read all session A failed');
    assert.equal(readAllAItem.value.library.length, 1);
    assert.equal(readAllAItem.value.library[0].candidateId, passId);
    assert.equal(readAllAItem.value.pendingFeedback.length, 0);

    const sessionLog = await ctx.sessionQuery.readSession(sessionA);
    assert.ok(sessionLog, 'session log must be readable');
    const appened = [];
    collectAppendedFeedback(sessionLog, appened, new Set(), 0);
    const matchingFeedback = appened.filter(item => item.candidateId === boundaryId);
    assert.ok(matchingFeedback.length >= 1, 'rejected candidate feedback must be appended to the real session');
    assert.equal(matchingFeedback[matchingFeedback.length - 1].accuracy, 0.90);
    assert.equal(matchingFeedback[matchingFeedback.length - 1].threshold, THRESHOLD);
    assert.deepEqual(matchingFeedback[matchingFeedback.length - 1].errorTraces, traces);
    assert.equal(appened.some(item => item.candidateId === passId), false, 'accepted candidate must not append error feedback');

    const defaultTraces = [{ questionId: base + '-default-q', groundTruth: 'true', verdict: 'false' }];
    const defaultEvalItem = await invoke(
      ctx,
      assert,
      base,
      TOOL_EVALUATE,
      { candidateId: defaultFailId, accuracy: 0.85, errorTraces: defaultTraces },
      undefined
    );
    assert.equal(defaultEvalItem.isError, false, defaultEvalItem.error?.message || 'default-state evaluate failed');
    assert.equal(defaultEvalItem.value.accepted, false);
    assert.equal(defaultEvalItem.value.action, 'feedback');

    const readDefaultItem = await invoke(ctx, assert, base, TOOL_READ, { candidateId: defaultFailId }, undefined);
    assert.equal(readDefaultItem.isError, false, readDefaultItem.error?.message || 'default-state read failed');
    assert.equal(readDefaultItem.value.library.length, 0);
    assert.equal(readDefaultItem.value.pendingFeedback.length, 1);
    assert.deepEqual(readDefaultItem.value.pendingFeedback[0].errorTraces, defaultTraces);

    const readDefaultViaAItem = await invoke(ctx, assert, base, TOOL_READ, { candidateId: defaultFailId }, agentA);
    assert.equal(readDefaultViaAItem.isError, false, readDefaultViaAItem.error?.message || 'session read default candidate failed');
    assert.equal(readDefaultViaAItem.value.library.length, 0);
    assert.equal(readDefaultViaAItem.value.pendingFeedback.length, 0);

    const nextDefaultItem = await invoke(ctx, assert, base, TOOL_NEXT_INPUT, { candidateId: defaultFailId }, undefined);
    assert.equal(nextDefaultItem.isError, false, nextDefaultItem.error?.message || 'default-state next-input failed');
    assert.equal(nextDefaultItem.value.feedback.length, 1);
    assert.equal(nextDefaultItem.value.feedback[0].candidateId, defaultFailId);
    assert.deepEqual(nextDefaultItem.value.feedback[0].errorTraces, defaultTraces);

    const readDefaultAfterItem = await invoke(ctx, assert, base, TOOL_READ, { candidateId: defaultFailId }, undefined);
    assert.equal(readDefaultAfterItem.isError, false, readDefaultAfterItem.error?.message || 'default-state read after consume failed');
    assert.equal(readDefaultAfterItem.value.pendingFeedback.length, 0);

    const sessionB = base + '-session-b';
    const createdB = await ctx.agents.create({ sessionId: sessionB });
    createdAgents.push(createdB);
    assert.ok(createdB && createdB.agent, 'failed to create session agent B');
    const agentB = createdB.agent;

    const isoEval = await invoke(ctx, assert, base, TOOL_EVALUATE, { candidateId: boundaryId, accuracy: 0.90, errorTraces: traces }, agentA);
    assert.equal(isoEval.isError, false, isoEval.error?.message || 'session A isolation re-evaluate failed');
    assert.equal(isoEval.value.accepted, false);
    const isoReadA = await invoke(ctx, assert, base, TOOL_READ, { candidateId: boundaryId }, agentA);
    assert.equal(isoReadA.isError, false, isoReadA.error?.message || 'session A isolation read failed');
    assert.equal(isoReadA.value.pendingFeedback.length, 1);
    assert.equal(isoReadA.value.pendingFeedback[0].candidateId, boundaryId);
    assert.deepEqual(isoReadA.value.pendingFeedback[0].errorTraces, traces);
    const readBFromAItem = await invoke(ctx, assert, base, TOOL_READ, { candidateId: boundaryId }, agentB);
    assert.equal(readBFromAItem.isError, false, readBFromAItem.error?.message || 'read session B isolation failed');
    assert.equal(readBFromAItem.value.library.length, 0);
    assert.equal(readBFromAItem.value.pendingFeedback.length, 0);

    // 0.9001 is strictly above theta=0.90, so it must be accepted.
    const justAboveItem = await invoke(
      ctx,
      assert,
      base,
      TOOL_EVALUATE,
      { candidateId: justAboveId, accuracy: 0.9001, errorTraces: [] },
      agentB
    );
    assert.equal(justAboveItem.isError, false, justAboveItem.error?.message || 'just-above-threshold evaluate failed');
    assert.equal(justAboveItem.value.accepted, true);
    assert.equal(justAboveItem.value.action, 'accept');
    assert.equal(justAboveItem.value.libraryEntry.candidateId, justAboveId);
    assert.equal(justAboveItem.value.libraryEntry.accuracy, 0.9001);

    const bTraces1 = [{ questionId: base + '-bq1', trace: 'wrong b1' }];
    const bTraces2 = [{ questionId: base + '-bq2', trace: 'wrong b2' }];
    const bFail1Item = await invoke(
      ctx,
      assert,
      base,
      TOOL_EVALUATE,
      { candidateId: bFail1, accuracy: 0.80, errorTraces: bTraces1 },
      agentB
    );
    assert.equal(bFail1Item.isError, false, bFail1Item.error?.message || 'session B fail1 evaluate failed');
    assert.equal(bFail1Item.value.accepted, false);
    const bFail2Item = await invoke(
      ctx,
      assert,
      base,
      TOOL_EVALUATE,
      { candidateId: bFail2, accuracy: 0.89, errorTraces: bTraces2 },
      agentB
    );
    assert.equal(bFail2Item.isError, false, bFail2Item.error?.message || 'session B fail2 evaluate failed');
    assert.equal(bFail2Item.value.accepted, false);

    const nextBFilteredItem = await invoke(ctx, assert, base, TOOL_NEXT_INPUT, { candidateId: bFail2 }, agentB);
    assert.equal(nextBFilteredItem.isError, false, nextBFilteredItem.error?.message || 'filtered next-input failed');
    assert.equal(nextBFilteredItem.value.feedback.length, 1);
    assert.equal(nextBFilteredItem.value.feedback[0].candidateId, bFail2);
    assert.deepEqual(nextBFilteredItem.value.feedback[0].errorTraces, bTraces2);

    const readBFail2Item = await invoke(ctx, assert, base, TOOL_READ, { candidateId: bFail2 }, agentB);
    assert.equal(readBFail2Item.isError, false, readBFail2Item.error?.message || 'read session B fail2 failed');
    assert.equal(readBFail2Item.value.pendingFeedback.length, 0);
    assert.equal(readBFail2Item.value.library.length, 0);

    const readBFail1Item = await invoke(ctx, assert, base, TOOL_READ, { candidateId: bFail1 }, agentB);
    assert.equal(readBFail1Item.isError, false, readBFail1Item.error?.message || 'read session B fail1 failed');
    assert.equal(readBFail1Item.value.pendingFeedback.length, 1);
    assert.equal(readBFail1Item.value.pendingFeedback[0].candidateId, bFail1);
    assert.deepEqual(readBFail1Item.value.pendingFeedback[0].errorTraces, bTraces1);

    const nextBAllItem = await invoke(ctx, assert, base, TOOL_NEXT_INPUT, {}, agentB);
    assert.equal(nextBAllItem.isError, false, nextBAllItem.error?.message || 'unfiltered next-input failed');
    assert.equal(nextBAllItem.value.feedback.length, 1);
    assert.equal(nextBAllItem.value.feedback[0].candidateId, bFail1);
    assert.deepEqual(nextBAllItem.value.feedback[0].errorTraces, bTraces1);

    const readBAllItem = await invoke(ctx, assert, base, TOOL_READ, {}, agentB);
    assert.equal(readBAllItem.isError, false, readBAllItem.error?.message || 'read all session B failed');
    assert.equal(readBAllItem.value.library.length, 1);
    assert.equal(readBAllItem.value.library[0].candidateId, justAboveId);
    assert.equal(readBAllItem.value.library[0].accuracy, 0.9001);
    assert.equal(readBAllItem.value.pendingFeedback.length, 0);
  } finally {
    for (const created of createdAgents) {
      try {
        if (created && created.agent && typeof created.agent.dispose === 'function') {
          await created.agent.dispose();
        }
      } catch (error) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_PREFIX = 'verify-threshold-feedback-';
  const TOOL_EVALUATE = TOOL_PREFIX + 'evaluate';
  const TOOL_READ = TOOL_PREFIX + 'read';
  const TOOL_NEXT_INPUT = TOOL_PREFIX + 'next-input';
  const THRESHOLD = 0.90;
  const base = 'vtf-int-' + globalThis.crypto.randomUUID();
  const passId = base + '-pass';
  const failId = base + '-fail';
  const traces = [{ questionId: base + '-q1', groundTruth: 'true', verdict: 'false', trace: 'wrong answer ' + base }];

  const responses = [
    { tool: TOOL_EVALUATE, arguments: { candidateId: passId, accuracy: 0.93, errorTraces: [] } },
    { tool: TOOL_EVALUATE, arguments: { candidateId: failId, accuracy: 0.90, errorTraces: traces } },
    { tool: TOOL_READ, arguments: {} },
    { tool: TOOL_NEXT_INPUT, arguments: { candidateId: failId } },
    { tool: TOOL_READ, arguments: {} },
    'verification complete'
  ];

  const result = await runTask({
    prompt: 'Run the verification threshold feedback check for ' + base,
    responses: responses
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests, got ' + result.requests.length);

  function unwrap(raw) {
    if (Array.isArray(raw)) {
      if (typeof raw[0]?.text === 'string') {
        try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
      }
      if (typeof raw[0] === 'string') {
        try { return JSON.parse(raw[0]); } catch (error) { return raw; }
      }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch (error) { return raw; }
    }
    if (raw && typeof raw === 'object') {
      if (typeof raw.text === 'string') {
        try { return JSON.parse(raw.text); } catch (error) { return raw; }
      }
      if (typeof raw.content === 'string') {
        try { return JSON.parse(raw.content); } catch (error) { return raw; }
      }
      if (Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
        try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
      }
    }
    return raw;
  }

  function findToolPayload(taskResult, assertArg, toolName, fromIndex) {
    for (let i = fromIndex; i < taskResult.events.length; i += 1) {
      const event = taskResult.events[i];
      if (event && event.type === 'tool/call' && event.data && event.data.name === toolName) {
        const callId = event.data.callId;
        assertArg.ok(callId, 'missing callId for ' + toolName);
        let messageEvent = null;
        for (let j = 0; j < taskResult.events.length; j += 1) {
          const maybe = taskResult.events[j];
          if (
            maybe &&
            maybe.type === 'tool/result' &&
            maybe.data &&
            maybe.data.message &&
            maybe.data.message.toolCallId === callId
          ) {
            messageEvent = maybe;
            break;
          }
        }
        assertArg.ok(messageEvent, 'missing tool result event for ' + toolName);
        const message = messageEvent.data.message;
        assertArg.notEqual(message.isError, true, 'tool call returned protocol error for ' + toolName);
        return { index: i, callId: callId, payload: unwrap(message.content) };
      }
    }
    assertArg.fail('missing tool call event for ' + toolName);
    return null;
  }

  const first = findToolPayload(result, assert, TOOL_EVALUATE, 0);
  const second = findToolPayload(result, assert, TOOL_EVALUATE, first.index + 1);
  const third = findToolPayload(result, assert, TOOL_READ, second.index + 1);
  const fourth = findToolPayload(result, assert, TOOL_NEXT_INPUT, third.index + 1);
  const fifth = findToolPayload(result, assert, TOOL_READ, fourth.index + 1);

  const passPayload = first.payload;
  assert.ok(passPayload && typeof passPayload === 'object', 'evaluate result payload must be an object');
  // 0.93 > theta=0.90: accepted into the shared library.
  assert.equal(passPayload.accepted, true);
  assert.equal(passPayload.action, 'accept');
  assert.equal(passPayload.candidateId, passId);
  assert.equal(passPayload.accuracy, 0.93);
  assert.ok(passPayload.libraryEntry && typeof passPayload.libraryEntry === 'object', 'accepted candidate must return library entry');
  assert.equal(passPayload.libraryEntry.candidateId, passId);
  assert.equal(passPayload.libraryEntry.accuracy, 0.93);

  const failPayload = second.payload;
  assert.ok(failPayload && typeof failPayload === 'object', 'boundary evaluate result payload must be an object');
  // Exact 0.90 is not strictly greater than theta=0.90: feedback only, no library entry.
  assert.equal(failPayload.accepted, false);
  assert.equal(failPayload.action, 'feedback');
  assert.equal(failPayload.candidateId, failId);
  assert.equal(failPayload.accuracy, 0.90);
  assert.ok(failPayload.feedback && typeof failPayload.feedback === 'object', 'boundary candidate must return structured feedback');
  assert.equal(failPayload.feedback.candidateId, failId);
  assert.equal(failPayload.feedback.accuracy, 0.90);
  assert.equal(failPayload.feedback.threshold, THRESHOLD);
  assert.deepEqual(failPayload.feedback.errorTraces, traces);

  const afterFailPayload = third.payload;
  assert.ok(afterFailPayload && typeof afterFailPayload === 'object', 'read payload must be an object');
  assert.ok(Array.isArray(afterFailPayload.library), 'library must be an array');
  assert.ok(Array.isArray(afterFailPayload.pendingFeedback), 'pendingFeedback must be an array');
  assert.equal(afterFailPayload.library.length, 1);
  assert.equal(afterFailPayload.library[0].candidateId, passId);
  assert.equal(afterFailPayload.library[0].accuracy, 0.93);
  assert.equal(afterFailPayload.pendingFeedback.length, 1);
  assert.equal(afterFailPayload.pendingFeedback[0].candidateId, failId);
  assert.equal(afterFailPayload.pendingFeedback[0].accuracy, 0.90);
  assert.equal(afterFailPayload.pendingFeedback[0].threshold, THRESHOLD);
  assert.deepEqual(afterFailPayload.pendingFeedback[0].errorTraces, traces);

  const nextPayload = fourth.payload;
  assert.ok(nextPayload && typeof nextPayload === 'object', 'next-input payload must be an object');
  assert.ok(Array.isArray(nextPayload.feedback), 'next-input feedback must be an array');
  assert.equal(nextPayload.feedback.length, 1);
  assert.equal(nextPayload.feedback[0].candidateId, failId);
  assert.equal(nextPayload.feedback[0].accuracy, 0.90);
  assert.equal(nextPayload.feedback[0].threshold, THRESHOLD);
  assert.deepEqual(nextPayload.feedback[0].errorTraces, traces);

  const afterConsumePayload = fifth.payload;
  assert.ok(afterConsumePayload && typeof afterConsumePayload === 'object', 'final read payload must be an object');
  assert.ok(Array.isArray(afterConsumePayload.library), 'final library must be an array');
  assert.ok(Array.isArray(afterConsumePayload.pendingFeedback), 'final pendingFeedback must be an array');
  assert.equal(afterConsumePayload.library.length, 1);
  assert.equal(afterConsumePayload.library[0].candidateId, passId);
  assert.equal(afterConsumePayload.library[0].accuracy, 0.93);
  assert.equal(afterConsumePayload.pendingFeedback.length, 0);
}
