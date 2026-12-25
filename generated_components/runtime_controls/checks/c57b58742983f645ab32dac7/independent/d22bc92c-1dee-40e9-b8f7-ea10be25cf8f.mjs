const pacingToolName = 'instruction-pacing-control';

function decodePayload(raw) {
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

function errorMessageOf(item) {
  if (item && item.error) {
    if (typeof item.error === 'string') {
      return item.error;
    }
    if (typeof item.error.message === 'string') {
      return item.error.message;
    }
  }
  return '';
}

function requireToolValue(item, assert, label) {
  assert.ok(item !== null && item !== undefined, label + ': tool result is missing');
  assert.equal(item.isError, false, label + ': ' + errorMessageOf(item));
  return item.value;
}

async function executeToolItem(ctx, assert, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: pacingToolName,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch !== null && batch !== undefined && Array.isArray(batch.results), 'tools.execute must return a results array');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit !== null && hit !== undefined, 'tool result for submitted call id must exist');
  return hit.result;
}

function collectToolPayloads(result, assert, expectedCount) {
  assert.ok(result !== null && result !== undefined && Array.isArray(result.events), 'runTask must return an events array');
  const calls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === pacingToolName);
  assert.equal(calls.length, expectedCount, 'expected ' + expectedCount + ' tool call events for ' + pacingToolName);
  const payloads = [];
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index];
    assert.ok(call?.data?.callId, 'tool/call event must carry a callId');
    const message = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message !== null && message !== undefined, 'matching tool/result message must exist');
    assert.notEqual(message.isError, true, 'tool call must not report an error: ' + errorMessageOf(message));
    payloads.push(decodePayload(message.content));
  }
  return payloads;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const runId = globalThis.crypto.randomUUID();
    const idA = 'pace-' + runId + '-a';
    const idB = 'pace-' + runId + '-b';
    const limitA = 4101;
    const limitB = 4202;

    // Enabled gate: no completion event has arrived, so the first instruction must be held.
    const initialItem = await executeToolItem(ctx, assert, {
      instructionState: {
        instructions: [
          { id: idA, timeLimit: limitA },
          { id: idB, timeLimit: limitB }
        ],
        currentIndex: 0
      },
      controlSwitch: { active: true }
    });
    const initial = requireToolValue(initialItem, assert, 'initial enabled state');
    assert.equal(initial.control, 'hold');
    assert.equal(initial.intervened, true);
    assert.equal(initial.progressed, false);
    assert.equal(initial.mayHostProgress, false);
    assert.equal(initial.currentIndex, 0);
    assert.equal(initial.currentInstructionId, idA);
    assert.equal(initial.timeLimit, limitA);

    // A completion event for a non-current instruction id must not advance.
    const unrelatedItem = await executeToolItem(ctx, assert, {
      abstractEvent: { type: 'completion-time-expired', instructionId: idB }
    });
    const unrelated = requireToolValue(unrelatedItem, assert, 'event for non-current instruction');
    assert.equal(unrelated.control, 'hold');
    assert.equal(unrelated.progressed, false);
    assert.equal(unrelated.mayHostProgress, false);
    assert.equal(unrelated.currentIndex, 0);
    assert.equal(unrelated.currentInstructionId, idA);

    // Missing host timeLimit must be rejected rather than replaced by an invented default.
    const invalidItem = await executeToolItem(ctx, assert, {
      instructionState: {
        instructions: [{ id: 'pace-' + runId + '-missing-limit' }],
        currentIndex: 0
      },
      controlSwitch: { active: true }
    });
    assert.ok(invalidItem !== null && invalidItem !== undefined, 'missing timeLimit must produce a tool result');
    assert.equal(invalidItem.isError, true, 'missing host timeLimit must be rejected');
    assert.match(errorMessageOf(invalidItem), /timeLimit/);

    // The matching completion event advances exactly one instruction; the prior invalid input did not move state.
    const confirmItem = await executeToolItem(ctx, assert, {
      abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: idA }
    });
    const confirmed = requireToolValue(confirmItem, assert, 'monitoring-confirmed-completion for current instruction');
    assert.equal(confirmed.control, 'progress');
    assert.equal(confirmed.intervened, true);
    assert.equal(confirmed.progressed, true);
    assert.equal(confirmed.mayHostProgress, false);
    assert.equal(confirmed.currentIndex, 1);
    assert.equal(confirmed.currentInstructionId, idB);
    assert.equal(confirmed.timeLimit, limitB);

    // A stale event for the previous instruction must not advance the newly current instruction.
    const staleItem = await executeToolItem(ctx, assert, {
      abstractEvent: { type: 'completion-time-expired', instructionId: idA }
    });
    const stale = requireToolValue(staleItem, assert, 'stale completion event for previous instruction');
    assert.equal(stale.control, 'hold');
    assert.equal(stale.progressed, false);
    assert.equal(stale.mayHostProgress, false);
    assert.equal(stale.currentIndex, 1);
    assert.equal(stale.currentInstructionId, idB);

    // Completion-time-expired is the second accepted release event.
    const completeItem = await executeToolItem(ctx, assert, {
      abstractEvent: { type: 'completion-time-expired', instructionId: idB }
    });
    const completed = requireToolValue(completeItem, assert, 'completion-time-expired for last instruction');
    assert.equal(completed.control, 'complete');
    assert.equal(completed.intervened, true);
    assert.equal(completed.progressed, true);
    assert.equal(completed.mayHostProgress, false);
    assert.equal(completed.currentIndex, 2);
    assert.equal(completed.currentInstructionId, null);
    assert.equal(completed.timeLimit, null);

    // No further instruction may be invented after completion.
    const afterCompleteItem = await executeToolItem(ctx, assert, {
      abstractEvent: { type: 'completion-time-expired', instructionId: idB }
    });
    const afterComplete = requireToolValue(afterCompleteItem, assert, 'event after completion');
    assert.equal(afterComplete.control, 'hold');
    assert.equal(afterComplete.progressed, false);
    assert.equal(afterComplete.currentInstructionId, null);
    assert.equal(afterComplete.currentIndex, 2);

    // Disabled control path: use serialized JSON inputs and distinct instruction ids.
    const idC = 'pace-' + runId + '-c';
    const idD = 'pace-' + runId + '-d';
    const limitC = 'host-limit-' + runId + '-c';
    const limitD = 'host-limit-' + runId + '-d';
    const disabledItem = await executeToolItem(ctx, assert, {
      instructionState: JSON.stringify({
        instructions: [
          { id: idC, timeLimit: limitC },
          { id: idD, timeLimit: limitD }
        ],
        currentIndex: 0
      }),
      controlSwitch: JSON.stringify({ active: false })
    });
    const disabled = requireToolValue(disabledItem, assert, 'disabled initial state');
    assert.equal(disabled.control, 'disabled');
    assert.equal(disabled.intervened, false);
    assert.equal(disabled.progressed, false);
    assert.equal(disabled.mayHostProgress, true);
    assert.equal(disabled.currentIndex, 0);
    assert.equal(disabled.currentInstructionId, idC);
    assert.equal(disabled.timeLimit, limitC);

    // A matching release event must have no effect while the control is disabled.
    const disabledEventItem = await executeToolItem(ctx, assert, {
      abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: idC }
    });
    const disabledEvent = requireToolValue(disabledEventItem, assert, 'disabled event');
    assert.equal(disabledEvent.control, 'disabled');
    assert.equal(disabledEvent.intervened, false);
    assert.equal(disabledEvent.progressed, false);
    assert.equal(disabledEvent.mayHostProgress, true);
    assert.equal(disabledEvent.currentIndex, 0);
    assert.equal(disabledEvent.currentInstructionId, idC);

    // Enabling on the same state returns to hold without advancing.
    const enabledAgainItem = await executeToolItem(ctx, assert, {
      controlSwitch: { active: true }
    });
    const enabledAgain = requireToolValue(enabledAgainItem, assert, 'enabled on existing state');
    assert.equal(enabledAgain.control, 'hold');
    assert.equal(enabledAgain.intervened, true);
    assert.equal(enabledAgain.progressed, false);
    assert.equal(enabledAgain.mayHostProgress, false);
    assert.equal(enabledAgain.currentInstructionId, idC);

    const releaseAgainItem = await executeToolItem(ctx, assert, {
      abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: idC }
    });
    const releaseAgain = requireToolValue(releaseAgainItem, assert, 'enabled release');
    assert.equal(releaseAgain.control, 'progress');
    assert.equal(releaseAgain.progressed, true);
    assert.equal(releaseAgain.currentIndex, 1);
    assert.equal(releaseAgain.currentInstructionId, idD);
    assert.equal(releaseAgain.timeLimit, limitD);

    const disabledAgainItem = await executeToolItem(ctx, assert, {
      controlSwitch: { active: false }
    });
    const disabledAgain = requireToolValue(disabledAgainItem, assert, 'disabled on existing state');
    assert.equal(disabledAgain.control, 'disabled');
    assert.equal(disabledAgain.intervened, false);
    assert.equal(disabledAgain.progressed, false);
    assert.equal(disabledAgain.mayHostProgress, true);
    assert.equal(disabledAgain.currentInstructionId, idD);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const runId = globalThis.crypto.randomUUID();
    const idA = 'int-' + runId + '-a';
    const idB = 'int-' + runId + '-b';
    const limitA = 'int-limit-' + runId + '-a';
    const limitB = 'int-limit-' + runId + '-b';

    const result = await runTask({
      prompt: 'Use the instruction-pacing-control tool with the provided synthetic instruction ids, then finish.',
      responses: [
        {
          tool: 'instruction-pacing-control',
          arguments: {
            instructionState: {
              instructions: [
                { id: idA, timeLimit: limitA },
                { id: idB, timeLimit: limitB }
              ],
              currentIndex: 0
            },
            controlSwitch: { active: true }
          }
        },
        {
          tool: 'instruction-pacing-control',
          arguments: {
            abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: idA }
          }
        },
        'Synthetic enabled pacing run finished.'
      ]
    });
    assert.ok(result !== null && result !== undefined, 'runTask must return a result');
    assert.ok(Array.isArray(result.requests) && result.requests.length >= 2, 'enabled runTask must produce at least two requests');
    const enabledPayloads = collectToolPayloads(result, assert, 2);
    const first = enabledPayloads[0];
    assert.equal(first.control, 'hold');
    assert.equal(first.intervened, true);
    assert.equal(first.progressed, false);
    assert.equal(first.mayHostProgress, false);
    assert.equal(first.currentIndex, 0);
    assert.equal(first.currentInstructionId, idA);
    assert.equal(first.timeLimit, limitA);
    const second = enabledPayloads[1];
    assert.equal(second.control, 'progress');
    assert.equal(second.intervened, true);
    assert.equal(second.progressed, true);
    assert.equal(second.mayHostProgress, false);
    assert.equal(second.currentIndex, 1);
    assert.equal(second.currentInstructionId, idB);
    assert.equal(second.timeLimit, limitB);

    const idC = 'int-' + runId + '-c';
    const idD = 'int-' + runId + '-d';
    const limitC = 'int-limit-' + runId + '-c';
    const limitD = 'int-limit-' + runId + '-d';

    const disabledResult = await runTask({
      prompt: 'Use the instruction-pacing-control tool with the control switch off and the provided synthetic ids, then finish.',
      responses: [
        {
          tool: 'instruction-pacing-control',
          arguments: {
            instructionState: {
              instructions: [
                { id: idC, timeLimit: limitC },
                { id: idD, timeLimit: limitD }
              ],
              currentIndex: 0
            },
            controlSwitch: { active: false }
          }
        },
        {
          tool: 'instruction-pacing-control',
          arguments: {
            abstractEvent: { type: 'completion-time-expired', instructionId: idC }
          }
        },
        'Synthetic disabled pacing run finished.'
      ]
    });
    assert.ok(disabledResult !== null && disabledResult !== undefined, 'runTask must return a result');
    assert.ok(Array.isArray(disabledResult.requests) && disabledResult.requests.length >= 2, 'disabled runTask must produce at least two requests');
    const disabledPayloads = collectToolPayloads(disabledResult, assert, 2);
    const offFirst = disabledPayloads[0];
    assert.equal(offFirst.control, 'disabled');
    assert.equal(offFirst.intervened, false);
    assert.equal(offFirst.progressed, false);
    assert.equal(offFirst.mayHostProgress, true);
    assert.equal(offFirst.currentIndex, 0);
    assert.equal(offFirst.currentInstructionId, idC);
    assert.equal(offFirst.timeLimit, limitC);
    const offSecond = disabledPayloads[1];
    assert.equal(offSecond.control, 'disabled');
    assert.equal(offSecond.intervened, false);
    assert.equal(offSecond.progressed, false);
    assert.equal(offSecond.mayHostProgress, true);
    assert.equal(offSecond.currentIndex, 0);
    assert.equal(offSecond.currentInstructionId, idC);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
