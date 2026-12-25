export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const toolName = 'med_verifier_retry_control';
  const mainSession = 'synthetic-runtime-main-' + suffix;
  const otherSession = 'synthetic-runtime-other-' + suffix;
  const enabledLoop = 'enabled-loop-' + suffix;
  const limitLoop = 'limit-loop-' + suffix;
  const passedLoop = 'passed-loop-' + suffix;
  const disabledLoop = 'disabled-loop-' + suffix;
  const blankLoop = 'blank-loop-' + suffix;
  const isolationLoop = 'isolation-loop-' + suffix;
  const isolationLoop2 = 'isolation-two-loop-' + suffix;
  const boundLoop = 'bound-loop-' + suffix;

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  const definition = definitions.find((entry) => entry && entry.name === toolName);
  assert.ok(definition, 'expected med_verifier_retry_control to be registered');

  const service = ctx.reflect.get('medVerifierRetryLoop');
  assert.ok(service, 'expected medVerifierRetryLoop service to be provided');
  assert.equal(typeof service.start, 'function');
  assert.equal(typeof service.verifierDiff, 'function');
  assert.equal(typeof service.verifierPass, 'function');
  assert.equal(typeof service.getState, 'function');
  assert.equal(typeof service.drop, 'function');
  assert.equal(typeof service.bindGenerator, 'function');

  try {
    const started = await executeToolValue(ctx, assert, toolName, {
      action: 'start',
      sessionId: mainSession,
      loopId: enabledLoop
    });
    assert.equal(started.ok, true);
    assert.equal(started.accepted, false);
    assert.equal(started.iteration, 0);
    assert.equal(started.enabled, true);
    assert.equal(started.state.accepted, false);
    assert.equal(started.state.iteration, 0);

    const stateBefore = await executeToolValue(ctx, assert, toolName, {
      action: 'state',
      sessionId: mainSession,
      loopId: enabledLoop
    });
    assert.equal(stateBefore.ok, true);
    assert.equal(stateBefore.iteration, 0);
    assert.equal(stateBefore.accepted, false);

    const firstFeedback = 'synthetic verifier error: hallucinated evidence';
    const firstDiff = await executeToolValue(ctx, assert, toolName, {
      action: 'verifier-diff',
      sessionId: mainSession,
      loopId: enabledLoop,
      feedback: firstFeedback
    });
    assert.equal(firstDiff.ok, true);
    assert.equal(firstDiff.regenerate, true);
    assert.equal(firstDiff.accepted, false);
    assert.equal(firstDiff.iteration, 1);
    assert.equal(firstDiff.state.iteration, 1);
    assert.equal(firstDiff.state.lastFeedback, firstFeedback);
    assert.ok(firstDiff.hostCall, 'expected hostCall for unbound generator');
    assert.equal(firstDiff.hostCall.pending, true);
    assert.equal(firstDiff.hostCall.attempted, false);
    assert.equal(firstDiff.hostCall.delivered, false);

    const limitStarted = await executeToolValue(ctx, assert, toolName, {
      action: 'start',
      sessionId: mainSession,
      loopId: limitLoop,
      enebled: true
    });
    assert.equal(limitStarted.ok, true);
    assert.equal(limitStarted.accepted, false);
    assert.equal(limitStarted.enabled, true);

    let limitAfter = limitStarted;
    for (let count = 1; count <= 3; count += 1) {
      limitAfter = await executeToolValue(ctx, assert, toolName, {
        action: 'verifier-diff',
        sessionId: mainSession,
        loopId: limitLoop,
        feedback: 'synthetic verifier error iteration ' + count
      });
      assert.equal(limitAfter.ok, true);
      assert.equal(limitAfter.iteration, count);
      assert.equal(limitAfter.regenerate, true);
      assert.equal(limitAfter.accepted, count === 3);
      assert.equal(limitAfter.state.iteration, count);
    }
    assert.equal(limitAfter.state.accepted, true);

    const afterLimit = await executeToolValue(ctx, assert, toolName, {
      action: 'verifier-diff',
      sessionId: mainSession,
      loopId: limitLoop,
      feedback: 'synthetic verifier error iteration 4'
    });
    assert.equal(afterLimit.ok, true);
    assert.equal(afterLimit.iteration, 3);
    assert.equal(afterLimit.regenerate, false);
    assert.equal(afterLimit.accepted, true);
    assert.ok(!afterLimit.hostCall, 'expected no regeneration hostCall after iteration limit');

    const passStarted = await executeToolValue(ctx, assert, toolName, {
      action: 'start',
      sessionId: mainSession,
      loopId: passedLoop,
      enebled: true
    });
    assert.equal(passStarted.ok, true);
    assert.equal(passStarted.accepted, false);

    const passed = await executeToolValue(ctx, assert, toolName, {
      action: 'verifier-pass',
      sessionId: mainSession,
      loopId: passedLoop
    });
    assert.equal(passed.ok, true);
    assert.equal(passed.regenerate, false);
    assert.equal(passed.accepted, true);
    assert.equal(passed.iteration, 0);
    assert.equal(passed.state.accepted, true);

    const afterPassDiff = await executeToolValue(ctx, assert, toolName, {
      action: 'verifier-diff',
      sessionId: mainSession,
      loopId: passedLoop,
      feedback: 'synthetic verifier error after pass'
    });
    assert.equal(afterPassDiff.ok, true);
    assert.equal(afterPassDiff.regenerate, false);
    assert.equal(afterPassDiff.accepted, true);
    assert.equal(afterPassDiff.iteration, 0);

    const disabledStarted = await executeToolValue(ctx, assert, toolName, {
      action: 'start',
      sessionId: mainSession,
      loopId: disabledLoop,
      enebled: false
    });
    assert.equal(disabledStarted.ok, true);
    assert.equal(disabledStarted.enabled, false);
    assert.equal(disabledStarted.accepted, true);
    assert.equal(disabledStarted.iteration, 0);

    const disabledDiff = await executeToolValue(ctx, assert, toolName, {
      action: 'verifier-diff',
      sessionId: mainSession,
      loopId: disabledLoop,
      feedback: 'synthetic verifier error with disabled loop'
    });
    assert.equal(disabledDiff.ok, true);
    assert.equal(disabledDiff.regenerate, false);
    assert.equal(disabledDiff.accepted, true);
    assert.equal(disabledDiff.iteration, 0);
    assert.ok(!disabledDiff.hostCall, 'disabled loop must not request regeneration');

    const blankStarted = await executeToolValue(ctx, assert, toolName, {
      action: 'start',
      sessionId: mainSession,
      loopId: blankLoop,
      enebled: true
    });
    assert.equal(blankStarted.ok, true);
    assert.equal(blankStarted.accepted, false);

    const blankFeedback = await executeToolValue(ctx, assert, toolName, {
      action: 'verifier-diff',
      sessionId: mainSession,
      loopId: blankLoop,
      feedback: '   '
    });
    assert.equal(blankFeedback.ok, false);
    assert.equal(blankFeedback.regenerate, false);
    assert.equal(blankFeedback.iteration, 0);
    assert.ok(!blankFeedback.hostCall, 'blank feedback must not request regeneration');

    const missingFeedback = await executeToolValue(ctx, assert, toolName, {
      action: 'verifier-diff',
      sessionId: mainSession,
      loopId: blankLoop
    });
    assert.equal(missingFeedback.ok, false);
    assert.equal(missingFeedback.regenerate, false);
    assert.equal(missingFeedback.iteration, 0);

    const blankState = await executeToolValue(ctx, assert, toolName, {
      action: 'state',
      sessionId: mainSession,
      loopId: blankLoop
    });
    assert.equal(blankState.iteration, 0);
    assert.equal(blankState.accepted, false);

    const isolationStartA = await executeToolValue(ctx, assert, toolName, {
      action: 'start',
      sessionId: mainSession,
      loopId: isolationLoop,
      enebled: true
    });
    assert.equal(isolationStartA.accepted, false);

    const isolationStartB = await executeToolValue(ctx, assert, toolName, {
      action: 'start',
      sessionId: mainSession,
      loopId: isolationLoop2,
      enebled: true
    });
    assert.equal(isolationStartB.accepted, false);

    const isolationStartOther = await executeToolValue(ctx, assert, toolName, {
      action: 'start',
      sessionId: otherSession,
      loopId: isolationLoop,
      enebled: true
    });
    assert.equal(isolationStartOther.accepted, false);

    const isolationDiff = await executeToolValue(ctx, assert, toolName, {
      action: 'verifier-diff',
      sessionId: mainSession,
      loopId: isolationLoop,
      feedback: 'synthetic verifier error for isolation'
    });
    assert.equal(isolationDiff.ok, true);
    assert.equal(isolationDiff.iteration, 1);
    assert.equal(isolationDiff.regenerate, true);

    const isolationStateA = await executeToolValue(ctx, assert, toolName, {
      action: 'state',
      sessionId: mainSession,
      loopId: isolationLoop
    });
    assert.equal(isolationStateA.iteration, 1);

    const isolationStateB = await executeToolValue(ctx, assert, toolName, {
      action: 'state',
      sessionId: mainSession,
      loopId: isolationLoop2
    });
    assert.equal(isolationStateB.iteration, 0);
    assert.equal(isolationStateB.accepted, false);

    const isolationStateOther = await executeToolValue(ctx, assert, toolName, {
      action: 'state',
      sessionId: otherSession,
      loopId: isolationLoop
    });
    assert.equal(isolationStateOther.iteration, 0);
    assert.equal(isolationStateOther.accepted, false);

    const boundStarted = await executeToolValue(ctx, assert, toolName, {
      action: 'start',
      sessionId: mainSession,
      loopId: boundLoop,
      enebled: true
    });
    assert.equal(boundStarted.ok, true);
    assert.equal(boundStarted.accepted, false);

    const followups = [];
    const generator = {
      id: mainSession,
      followup(message) {
        followups.push(message);
      }
    };
    const bound = service.bindGenerator({
      sessionId: mainSession,
      loopId: boundLoop,
      agent: generator
    });
    assert.equal(bound.ok, true);
    assert.equal(bound.bound, true);
    assert.equal(followups.length, 0);

    const boundFeedback = 'synthetic verifier error: parsed response mismatch';
    const boundDiff = await executeToolValue(ctx, assert, toolName, {
      action: 'verifier-diff',
      sessionId: mainSession,
      loopId: boundLoop,
      feedback: boundFeedback
    });
    assert.equal(boundDiff.ok, true);
    assert.equal(boundDiff.regenerate, true);
    assert.equal(boundDiff.iteration, 1);
    assert.equal(followups.length, 1);
    assert.ok(JSON.stringify(followups[0]).includes(boundFeedback), 'feedback must be delivered to bound generator');
    assert.ok(boundDiff.hostCall, 'expected hostCall for bound generator');
    assert.equal(boundDiff.hostCall.pending, false);
    assert.equal(boundDiff.hostCall.delivered, true);
    assert.equal(boundDiff.hostCall.attempted, true);

    const invalidItem = await executeTool(ctx, assert, toolName, {
      action: 'start',
      sessionId: mainSession
    });
    assert.equal(invalidItem.isError, true);
    assert.ok(invalidItem.error, 'expected schema error for missing loopId');
  } finally {
    const cleanup = [
      [mainSession, enabledLoop],
      [mainSession, limitLoop],
      [mainSession, passedLoop],
      [mainSession, disabledLoop],
      [mainSession, blankLoop],
      [mainSession, isolationLoop],
      [mainSession, isolationLoop2],
      [mainSession, boundLoop],
      [otherSession, isolationLoop]
    ];
    for (const [sessionId, loopId] of cleanup) {
      await safeDrop(ctx, toolName, sessionId, loopId);
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const toolName = 'med_verifier_retry_control';
  const sessionId = 'synthetic-integration-session-' + suffix;
  const loopId = 'integration-loop-' + suffix;
  const integrationFeedback = 'synthetic integration verifier discrepancy';

  try {
    const result = await runTask({
      prompt: 'Invoke the synthetic verification retry loop control tool with a start call and discrepancy feedback, then finish.',
      responses: [
        {
          tool: toolName,
          arguments: {
            action: 'start',
            sessionId,
            loopId
          }
        },
        {
          tool: toolName,
          arguments: {
            action: 'verifier-diff',
            sessionId,
            loopId,
            feedback: integrationFeedback
          }
        },
        'The synthetic loop control check is complete.'
      ]
    });

    assert.ok(result, 'expected result from runTask');
    assert.ok(Array.isArray(result.requests), 'expected requests array');
    assert.ok(result.requests.length >= 2, 'expected at least two model requests');
    assert.ok(Array.isArray(result.events), 'expected events array');

    const calls = result.events.filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === toolName);
    assert.equal(calls.length, 2, 'expected two tool/call events for the requested tool');

    const readResult = (call) => {
      assert.ok(call.data.callId, 'expected tool call id');
      const message = result.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId)?.data?.message;
      assert.ok(message, 'missing tool/result for call id ' + call.data.callId);
      assert.notEqual(message.isError, true, 'tool call returned protocol error');
      return decodeToolMessage(message.content);
    };

    const startPayload = readResult(calls[0]);
    assert.equal(startPayload.ok, true);
    assert.equal(startPayload.accepted, false);
    assert.equal(startPayload.iteration, 0);
    assert.equal(startPayload.enabled, true);

    const diffPayload = readResult(calls[1]);
    assert.equal(diffPayload.ok, true);
    assert.equal(diffPayload.regenerate, true);
    assert.equal(diffPayload.accepted, false);
    assert.equal(diffPayload.iteration, 1);
    assert.ok(diffPayload.hostCall, 'expected hostCall for unbound generator');
    assert.equal(diffPayload.hostCall.pending, true);
  } finally {
    await safeDrop(ctx, toolName, sessionId, loopId);
  }
}

async function executeTool(ctx, assert, toolName, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }
    ],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool execution must return results array');
  const hit = batch.results.find((item) => item && item.callId === callId);
  assert.ok(hit, 'missing matching tool result');
  const result = hit.result;
  assert.ok(result, 'missing tool result item');
  return result;
}

async function executeToolValue(ctx, assert, toolName, args) {
  const item = await executeTool(ctx, assert, toolName, args);
  assert.equal(item.isError, false, item.error?.message ?? 'unexpected tool protocol error');
  return item.value;
}

function decodeToolMessage(raw) {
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

async function safeDrop(ctx, toolName, sessionId, loopId) {
  try {
    const callId = globalThis.crypto.randomUUID();
    await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify({ action: 'drop', sessionId, loopId })
        }
      ],
      signal: new AbortController().signal
    });
  } catch (error) {
  }
}
