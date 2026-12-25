const TOOL_NAME = 'medAgenticLoopControl';
const OVERLAY_MARKER = '__med_agentic_mask__';

function uniqueId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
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

async function callControl(ctx, assert, args) {
  const callId = uniqueId('call');
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'batch results missing');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool result not found for ' + callId);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

async function disposeRun(ctx, runId) {
  const callId = uniqueId('cleanup');
  try {
    await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify({ op: 'dispose', runId }) }],
      signal: new AbortController().signal
    });
  } catch {
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'definitions must be an array');
    assert.ok(definitions.some((entry) => entry.name === TOOL_NAME), 'control tool must be registered');

    const runIds = [];
    try {
      const imageId = uniqueId('img');
      const image = { id: imageId, width: 2, height: 2, pixels: ['a', 'b', 'c', 'd'] };

      const runId = uniqueId('rt-feedback');
      runIds.push(runId);
      const began = await callControl(ctx, assert, {
        op: 'begin',
        runId,
        image,
        maxToolCalls: 3,
        initialRollout: ['seed']
      });
      assert.equal(began.ok, true, JSON.stringify(began));
      assert.equal(began.maxToolCalls, 3);
      assert.equal(began.state.status, 'active');
      assert.equal(began.state.toolCalls, 0);
      assert.equal(began.state.image.id, imageId);
      assert.deepEqual(began.state.image.pixels, ['a', 'b', 'c', 'd']);
      assert.deepEqual(began.state.rollout, ['seed']);
      assert.equal(began.state.previousObservation, null);
      assert.equal(began.state.visualPrompt, null);

      const step1 = await callControl(ctx, assert, {
        op: 'step',
        runId,
        action: { kind: 'tool', name: 'synthetic' },
        mask: [1, 0, 0, 0]
      });
      assert.equal(step1.ok, true, JSON.stringify(step1));
      assert.equal(step1.applied, true);
      assert.equal(step1.proceed, true);
      assert.equal(step1.terminated, false);
      assert.equal(step1.toolCallAllowed, true);
      assert.equal(step1.toolCalls, 1);
      assert.deepEqual(step1.state.rollout, ['seed', { type: 'observation', toolCall: 1, mask: [1, 0, 0, 0] }]);
      assert.deepEqual(step1.state.previousObservation, [1, 0, 0, 0]);
      assert.equal(step1.state.status, 'active');
      assert.equal(step1.visualPrompt.kind, 'med-agentic/visual-prompt');
      assert.equal(step1.visualPrompt.imageId, imageId);
      assert.equal(step1.visualPrompt.width, 2);
      assert.equal(step1.visualPrompt.height, 2);
      assert.deepEqual(step1.visualPrompt.encodedTokens, [OVERLAY_MARKER, 'b', 'c', 'd']);
      assert.deepEqual(step1.visualPrompt.mask, [1, 0, 0, 0]);

      const step2 = await callControl(ctx, assert, {
        op: 'step',
        runId,
        action: { kind: 'tool', name: 'synthetic' },
        mask: [0, 1, 0, 1]
      });
      assert.equal(step2.ok, true, JSON.stringify(step2));
      assert.equal(step2.applied, true);
      assert.equal(step2.proceed, true);
      assert.equal(step2.terminated, false);
      assert.equal(step2.toolCalls, 2);
      assert.equal(step2.state.rollout.length, 3);
      assert.deepEqual(step2.state.rollout[2], { type: 'observation', toolCall: 2, mask: [0, 1, 0, 1] });
      assert.deepEqual(step2.state.previousObservation, [0, 1, 0, 1]);
      assert.deepEqual(step2.visualPrompt.encodedTokens, ['a', OVERLAY_MARKER, 'c', OVERLAY_MARKER]);

      const step3 = await callControl(ctx, assert, {
        op: 'step',
        runId,
        action: { kind: 'tool', name: 'synthetic' },
        mask: [1, 1, 0, 0]
      });
      assert.equal(step3.ok, true, JSON.stringify(step3));
      assert.equal(step3.applied, true);
      assert.equal(step3.proceed, false);
      assert.equal(step3.terminated, true);
      assert.equal(step3.terminationReason, 'max_tool_calls');
      assert.equal(step3.toolCalls, 3);
      assert.equal(step3.state.status, 'terminated');
      assert.equal(step3.state.terminationReason, 'max_tool_calls');
      assert.equal(step3.state.finalMask, null);
      assert.equal(step3.state.rollout.length, 4);
      assert.deepEqual(step3.state.rollout[3], { type: 'observation', toolCall: 3, mask: [1, 1, 0, 0] });
      assert.deepEqual(step3.visualPrompt.encodedTokens, [OVERLAY_MARKER, OVERLAY_MARKER, 'c', 'd']);

      const blocked = await callControl(ctx, assert, {
        op: 'step',
        runId,
        action: { kind: 'tool', name: 'synthetic' },
        mask: [0, 0, 0, 0]
      });
      assert.equal(blocked.ok, false, JSON.stringify(blocked));
      assert.equal(blocked.reason, 'terminated');
      assert.equal(blocked.proceed, false);
      assert.equal(blocked.terminated, true);
      assert.equal(blocked.state.rollout.length, 4);

      const afterMax = await callControl(ctx, assert, { op: 'status', runId });
      assert.equal(afterMax.ok, true, JSON.stringify(afterMax));
      assert.equal(afterMax.run.status, 'terminated');
      assert.equal(afterMax.run.rollout.length, 4);
      assert.equal(afterMax.run.toolCalls, 3);

      const disposed = await callControl(ctx, assert, { op: 'dispose', runId });
      assert.equal(disposed.ok, true, JSON.stringify(disposed));
      assert.equal(disposed.disposed, true);
      const afterDispose = await callControl(ctx, assert, { op: 'status', runId });
      assert.equal(afterDispose.ok, false, JSON.stringify(afterDispose));
      assert.equal(afterDispose.reason, 'unknown_run');

      const stopRunId = uniqueId('rt-stop');
      runIds.push(stopRunId);
      const stopBegan = await callControl(ctx, assert, {
        op: 'begin',
        runId: stopRunId,
        image,
        maxToolCalls: 2,
        initialRollout: ['seed'],
        initialObservation: [0, 1, 0, 1]
      });
      assert.equal(stopBegan.ok, true, JSON.stringify(stopBegan));
      assert.equal(stopBegan.state.status, 'active');
      assert.deepEqual(stopBegan.state.previousObservation, [0, 1, 0, 1]);

      const stopped = await callControl(ctx, assert, {
        op: 'step',
        runId: stopRunId,
        action: { kind: 'stop' },
        mask: [1, 1, 1, 1]
      });
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
      assert.equal(stopped.applied, true);
      assert.equal(stopped.proceed, false);
      assert.equal(stopped.terminated, true);
      assert.equal(stopped.terminationReason, 'stop_action');
      assert.equal(stopped.toolCallAllowed, false);
      assert.equal(stopped.toolCalls, 0);
      assert.equal(stopped.observationInherited, true);
      assert.deepEqual(stopped.finalMask, [0, 1, 0, 1]);
      assert.equal(stopped.state.status, 'terminated');
      assert.equal(stopped.state.terminationReason, 'stop_action');
      assert.deepEqual(stopped.state.finalMask, [0, 1, 0, 1]);
      assert.deepEqual(stopped.state.previousObservation, [0, 1, 0, 1]);
      assert.deepEqual(stopped.state.rollout, ['seed']);
      assert.equal(stopped.state.visualPrompt, null);
      assert.equal(stopped.state.toolCalls, 0);

      const stopBlocked = await callControl(ctx, assert, {
        op: 'step',
        runId: stopRunId,
        action: { kind: 'tool', name: 'synthetic' },
        mask: [1, 0, 0, 0]
      });
      assert.equal(stopBlocked.ok, false, JSON.stringify(stopBlocked));
      assert.equal(stopBlocked.reason, 'terminated');
      assert.equal(stopBlocked.proceed, false);
      assert.equal(stopBlocked.terminated, true);
      assert.deepEqual(stopBlocked.state.rollout, ['seed']);

      const missingMaxRunId = uniqueId('rt-no-max');
      runIds.push(missingMaxRunId);
      const missingMax = await callControl(ctx, assert, {
        op: 'begin',
        runId: missingMaxRunId,
        image
      });
      assert.equal(missingMax.ok, false, JSON.stringify(missingMax));
      assert.equal(missingMax.reason, 'missing_config:maxToolCalls');

      const zeroMaxRunId = uniqueId('rt-zero-max');
      runIds.push(zeroMaxRunId);
      const zeroMax = await callControl(ctx, assert, {
        op: 'begin',
        runId: zeroMaxRunId,
        image,
        maxToolCalls: 0
      });
      assert.equal(zeroMax.ok, false, JSON.stringify(zeroMax));
      assert.equal(zeroMax.reason, 'invalid_argument:maxToolCalls');

      const badImageRunId = uniqueId('rt-bad-img');
      runIds.push(badImageRunId);
      const badImage = await callControl(ctx, assert, {
        op: 'begin',
        runId: badImageRunId,
        image: { id: uniqueId('bad-img'), width: 2, height: 2, pixels: ['a'] },
        maxToolCalls: 2
      });
      assert.equal(badImage.ok, false, JSON.stringify(badImage));
      assert.equal(badImage.reason, 'invalid_image_pixels');

      const noPrevRunId = uniqueId('rt-no-prev');
      runIds.push(noPrevRunId);
      const noPrevBegan = await callControl(ctx, assert, {
        op: 'begin',
        runId: noPrevRunId,
        image,
        maxToolCalls: 2,
        initialRollout: ['seed']
      });
      assert.equal(noPrevBegan.ok, true, JSON.stringify(noPrevBegan));
      const noPrevStop = await callControl(ctx, assert, {
        op: 'step',
        runId: noPrevRunId,
        action: { kind: 'stop' }
      });
      assert.equal(noPrevStop.ok, false, JSON.stringify(noPrevStop));
      assert.equal(noPrevStop.reason, 'missing_previous_observation');
      assert.equal(noPrevStop.proceed, false);
      assert.equal(noPrevStop.terminated, false);
      assert.equal(noPrevStop.state.status, 'active');
      assert.deepEqual(noPrevStop.state.rollout, ['seed']);
      assert.equal(noPrevStop.state.toolCalls, 0);

      const badMaskRunId = uniqueId('rt-bad-mask');
      runIds.push(badMaskRunId);
      const badMaskBegan = await callControl(ctx, assert, {
        op: 'begin',
        runId: badMaskRunId,
        image,
        maxToolCalls: 2,
        initialRollout: ['seed']
      });
      assert.equal(badMaskBegan.ok, true, JSON.stringify(badMaskBegan));
      const wrongSizeMask = await callControl(ctx, assert, {
        op: 'step',
        runId: badMaskRunId,
        action: { kind: 'tool', name: 'synthetic' },
        mask: [1, 0]
      });
      assert.equal(wrongSizeMask.ok, false, JSON.stringify(wrongSizeMask));
      assert.equal(wrongSizeMask.reason, 'invalid_tool_mask');
      assert.equal(wrongSizeMask.proceed, false);
      assert.deepEqual(wrongSizeMask.state.rollout, ['seed']);
      assert.equal(wrongSizeMask.state.toolCalls, 0);
      const nonBinaryMask = await callControl(ctx, assert, {
        op: 'step',
        runId: badMaskRunId,
        action: { kind: 'tool', name: 'synthetic' },
        mask: [0, 2, 0, 0]
      });
      assert.equal(nonBinaryMask.ok, false, JSON.stringify(nonBinaryMask));
      assert.equal(nonBinaryMask.reason, 'invalid_tool_mask');
      assert.equal(nonBinaryMask.state.toolCalls, 0);
      const noMask = await callControl(ctx, assert, {
        op: 'step',
        runId: badMaskRunId,
        action: { kind: 'tool', name: 'synthetic' }
      });
      assert.equal(noMask.ok, false, JSON.stringify(noMask));
      assert.equal(noMask.reason, 'invalid_tool_mask');
      assert.equal(noMask.state.toolCalls, 0);

      const unknownOp = await callControl(ctx, assert, { op: 'unknown' });
      assert.equal(unknownOp.ok, false, JSON.stringify(unknownOp));
      assert.equal(unknownOp.reason, 'unknown_op');
    } finally {
      for (const runId of runIds) {
        await disposeRun(ctx, runId);
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const imageId = uniqueId('int-img');
    const image = { id: imageId, width: 2, height: 2, pixels: ['a', 'b', 'c', 'd'] };
    const runIdA = uniqueId('int-run-a');
    const runIdB = uniqueId('int-run-b');
    const result = await runTask({
      prompt: 'Start a synthetic segmentation loop, complete three interleaved steps to hit the tool-call limit, then start a second loop and stop it.',
      responses: [
        { tool: TOOL_NAME, arguments: { op: 'begin', runId: runIdA, image, maxToolCalls: 2, initialRollout: ['seed-a'] } },
        { tool: TOOL_NAME, arguments: { op: 'step', runId: runIdA, action: { kind: 'tool', name: 'synthetic' }, mask: [1, 0, 0, 0] } },
        { tool: TOOL_NAME, arguments: { op: 'step', runId: runIdA, action: { kind: 'tool', name: 'synthetic' }, mask: [0, 1, 0, 1] } },
        { tool: TOOL_NAME, arguments: { op: 'begin', runId: runIdB, image, maxToolCalls: 1, initialRollout: ['seed-b'], initialObservation: [0, 0, 1, 1] } },
        { tool: TOOL_NAME, arguments: { op: 'step', runId: runIdB, action: { kind: 'stop' } } },
        'completed.'
      ]
    });
    assert.ok(result && Array.isArray(result.requests), 'requests missing');
    assert.ok(Array.isArray(result.events), 'events missing');
    assert.ok(result.requests.length >= 2, 'expected at least two model requests');

    const calls = result.events.filter((e) => e.type === 'tool/call' && e.data?.name === TOOL_NAME);
    assert.equal(calls.length, 5, 'expected five medAgenticLoopControl calls');
    const payloads = [];
    for (const call of calls) {
      assert.ok(call.data?.callId, 'tool call id missing');
      const message = result.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
      assert.ok(message, 'tool result message missing for ' + call.data.callId);
      assert.notEqual(message.isError, true, message.error?.message);
      payloads.push(unwrap(message.content));
    }

    const beganA = payloads[0];
    assert.ok(beganA && typeof beganA === 'object', 'begin A payload missing');
    assert.equal(beganA.ok, true, JSON.stringify(beganA));
    assert.equal(beganA.maxToolCalls, 2);
    assert.equal(beganA.state.status, 'active');
    assert.deepEqual(beganA.state.rollout, ['seed-a']);

    const steppedA1 = payloads[1];
    assert.ok(steppedA1 && typeof steppedA1 === 'object', 'step A1 payload missing');
    assert.equal(steppedA1.ok, true, JSON.stringify(steppedA1));
    assert.equal(steppedA1.applied, true);
    assert.equal(steppedA1.proceed, true);
    assert.equal(steppedA1.terminated, false);
    assert.equal(steppedA1.toolCalls, 1);
    assert.equal(steppedA1.state.rollout.length, 2);
    assert.deepEqual(steppedA1.state.rollout[1], { type: 'observation', toolCall: 1, mask: [1, 0, 0, 0] });
    assert.deepEqual(steppedA1.visualPrompt.encodedTokens, [OVERLAY_MARKER, 'b', 'c', 'd']);
    assert.deepEqual(steppedA1.visualPrompt.mask, [1, 0, 0, 0]);

    const steppedA2 = payloads[2];
    assert.ok(steppedA2 && typeof steppedA2 === 'object', 'step A2 payload missing');
    assert.equal(steppedA2.ok, true, JSON.stringify(steppedA2));
    assert.equal(steppedA2.applied, true);
    assert.equal(steppedA2.proceed, false);
    assert.equal(steppedA2.terminated, true);
    assert.equal(steppedA2.terminationReason, 'max_tool_calls');
    assert.equal(steppedA2.toolCalls, 2);
    assert.equal(steppedA2.state.status, 'terminated');
    assert.equal(steppedA2.state.rollout.length, 3);
    assert.deepEqual(steppedA2.visualPrompt.encodedTokens, ['a', OVERLAY_MARKER, 'c', OVERLAY_MARKER]);

    const beganB = payloads[3];
    assert.ok(beganB && typeof beganB === 'object', 'begin B payload missing');
    assert.equal(beganB.ok, true, JSON.stringify(beganB));
    assert.equal(beganB.state.status, 'active');
    assert.deepEqual(beganB.state.rollout, ['seed-b']);
    assert.deepEqual(beganB.state.previousObservation, [0, 0, 1, 1]);

    const stoppedB = payloads[4];
    assert.ok(stoppedB && typeof stoppedB === 'object', 'stop B payload missing');
    assert.equal(stoppedB.ok, true, JSON.stringify(stoppedB));
    assert.equal(stoppedB.applied, true);
    assert.equal(stoppedB.proceed, false);
    assert.equal(stoppedB.terminated, true);
    assert.equal(stoppedB.terminationReason, 'stop_action');
    assert.equal(stoppedB.toolCallAllowed, false);
    assert.equal(stoppedB.toolCalls, 0);
    assert.equal(stoppedB.observationInherited, true);
    assert.deepEqual(stoppedB.finalMask, [0, 0, 1, 1]);
    assert.equal(stoppedB.state.status, 'terminated');
    assert.equal(stoppedB.state.terminationReason, 'stop_action');
    assert.deepEqual(stoppedB.state.finalMask, [0, 0, 1, 1]);
    assert.deepEqual(stoppedB.state.rollout, ['seed-b']);
    assert.equal(stoppedB.state.visualPrompt, null);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
