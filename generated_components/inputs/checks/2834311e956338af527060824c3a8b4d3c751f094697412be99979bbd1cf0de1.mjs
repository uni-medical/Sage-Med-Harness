export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const service = await ctx.reflect.get('literatureSearchStopControl');
  assert.ok(service, 'literatureSearchStopControl service must be available');
  for (const method of ['startSearch', 'nextAction', 'recordToolCall', 'getState', 'setEnabled', 'clear']) {
    assert.equal(typeof service[method], 'function', 'service.' + method + ' must be a function');
  }

  const created = [];
  const suffix = globalThis.crypto.randomUUID();
  const freshId = (tag) => {
    const id = 'lssc-' + tag + '-' + suffix;
    created.push(id);
    return id;
  };

  let originalEnabled = true;
  try {
    originalEnabled = service.setEnabled(true);
    assert.equal(originalEnabled, true);

    // ---- Normal path: cumulative tool calls below kMin keep the search phase ----
    const kMin = 3;
    const posId = freshId('pos');
    const started = service.startSearch(posId, kMin);
    assert.equal(started.sessionId, posId);
    assert.equal(started.kMin, kMin);
    assert.equal(started.toolCalls, 0);
    assert.equal(started.phase, 'literature-search');

    const before = service.nextAction(posId);
    assert.equal(before.action, 'continue'); // 0 < 3
    assert.equal(before.allowedNextCall, true);
    assert.equal(before.phase, 'literature-search');
    assert.equal(before.toolCalls, 0);
    assert.equal(before.kMin, kMin);
    assert.equal(before.stopReason, null);

    const first = service.recordToolCall(posId);
    assert.equal(first.recorded, true);
    assert.equal(first.toolCalls, 1); // 0 + 1
    assert.equal(first.action, 'continue'); // 1 < 3
    assert.equal(first.allowedNextCall, true);
    assert.equal(first.phase, 'literature-search');

    const midState = service.getState(posId);
    assert.equal(midState.toolCalls, 1);
    assert.equal(midState.phase, 'literature-search');

    const nextAfterOne = service.nextAction(posId);
    assert.equal(nextAfterOne.action, 'continue');
    assert.equal(nextAfterOne.allowedNextCall, true);

    const second = service.recordToolCall(posId);
    assert.equal(second.recorded, true);
    assert.equal(second.toolCalls, 2); // 1 + 1
    assert.equal(second.action, 'continue'); // 2 < 3
    assert.equal(second.allowedNextCall, true);
    assert.equal(second.phase, 'literature-search');

    // ---- Reaching kMin stops search and switches to report writing ----
    const third = service.recordToolCall(posId);
    assert.equal(third.recorded, true);
    assert.equal(third.toolCalls, 3); // 2 + 1 == kMin
    assert.equal(third.action, 'stop');
    assert.equal(third.allowedNextCall, false);
    assert.equal(third.phase, 'report-writing');
    assert.equal(third.stopReason, 'tool-call-threshold');

    const afterStop = service.getState(posId);
    assert.equal(afterStop.toolCalls, 3);
    assert.equal(afterStop.phase, 'report-writing');

    const blocked = service.recordToolCall(posId);
    assert.equal(blocked.recorded, false);
    assert.equal(blocked.toolCalls, 3);
    assert.equal(blocked.action, 'stop');
    assert.equal(blocked.allowedNextCall, false);
    assert.equal(blocked.phase, 'report-writing');
    assert.equal(blocked.stopReason, 'tool-call-threshold');

    const nextAfterStop = service.nextAction(posId);
    assert.equal(nextAfterStop.action, 'stop');
    assert.equal(nextAfterStop.allowedNextCall, false);
    assert.equal(nextAfterStop.phase, 'report-writing');
    assert.equal(nextAfterStop.toolCalls, 3);

    // ---- Boundary: kMin = 1 stops on the very first call ----
    const oneId = freshId('one');
    service.startSearch(oneId, 1);
    const beforeOne = service.nextAction(oneId);
    assert.equal(beforeOne.action, 'continue'); // 0 < 1
    const firstOne = service.recordToolCall(oneId);
    assert.equal(firstOne.recorded, true);
    assert.equal(firstOne.toolCalls, 1); // 1 >= 1
    assert.equal(firstOne.action, 'stop');
    assert.equal(firstOne.phase, 'report-writing');
    assert.equal(firstOne.allowedNextCall, false);

    // ---- Negative control: disabled control never stops at/over threshold ----
    assert.equal(service.setEnabled(false), false);

    const negId = freshId('neg');
    service.startSearch(negId, 2);
    const negFirst = service.recordToolCall(negId);
    assert.equal(negFirst.recorded, true);
    assert.equal(negFirst.toolCalls, 1); // 1 < 2
    assert.equal(negFirst.action, 'continue');
    assert.equal(negFirst.phase, 'literature-search');

    const negSecond = service.recordToolCall(negId);
    assert.equal(negSecond.recorded, true);
    assert.equal(negSecond.toolCalls, 2); // 2 >= 2 but control disabled
    assert.equal(negSecond.action, 'continue');
    assert.equal(negSecond.allowedNextCall, true);
    assert.equal(negSecond.phase, 'literature-search');
    assert.equal(negSecond.stopReason, null);

    const negNext = service.nextAction(negId);
    assert.equal(negNext.action, 'continue');
    assert.equal(negNext.allowedNextCall, true);
    assert.equal(negNext.phase, 'literature-search');

    const negState = service.getState(negId);
    assert.equal(negState.toolCalls, 2);
    assert.equal(negState.phase, 'literature-search');

    // Re-enabling immediately stops an in-progress search already at threshold
    assert.equal(service.setEnabled(true), true);
    const reenabled = service.getState(negId);
    assert.equal(reenabled.phase, 'report-writing');
    assert.equal(reenabled.toolCalls, 2);
    const reNext = service.nextAction(negId);
    assert.equal(reNext.action, 'stop');
    assert.equal(reNext.allowedNextCall, false);
    assert.equal(reNext.phase, 'report-writing');

    // ---- Session isolation: same kMin count in another session is independent ----
    const isoId = freshId('iso');
    service.startSearch(isoId, 2);
    service.recordToolCall(isoId);
    const isoState = service.getState(isoId);
    assert.equal(isoState.toolCalls, 1); // isolated from other sessions
    assert.equal(isoState.phase, 'literature-search');

    // ---- Illegal / rejected inputs ----
    const badId = freshId('bad');
    for (const badK of [undefined, null, 0, -1, 1.5, '3', true, {}]) {
      assert.throws(() => service.startSearch(badId, badK), /kMin/, 'kMin must be validated for ' + String(badK));
    }
    assert.throws(() => service.startSearch('', 2), /sessionId/);
    assert.throws(() => service.startSearch('   ', 2), /sessionId/);

    assert.throws(() => service.nextAction(freshId('missing')), /session|No search budget/i);
    assert.throws(() => service.recordToolCall(freshId('missing2')), /session|No search budget/i);
    assert.throws(() => service.setEnabled('yes'), /boolean/);

    // Cleanup of one session must not affect another
    assert.equal(service.clear(isoId), true);
    assert.throws(() => service.getState(isoId), /session|No search budget/i);
    assert.equal(service.getState(posId).phase, 'report-writing');
  } finally {
    try {
      service.setEnabled(true);
    } catch (_error) {}
    for (const id of created) {
      try {
        service.clear(id);
      } catch (_error) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const service = await ctx.reflect.get('literatureSearchStopControl');
  assert.ok(service, 'literatureSearchStopControl service must be available');

  const created = [];
  const suffix = globalThis.crypto.randomUUID();
  const freshId = (tag) => {
    const id = 'lssc-int-' + tag + '-' + suffix;
    created.push(id);
    return id;
  };

  try {
    service.setEnabled(true);

    const kMin = 2;

    // Positive task: real agent turn with two abstract probe tool calls.
    // With kMin = 2, the real session/event events tool/call (or tool/start)
    // reach the plugin's global listener and drive the search session state.
    const posId = freshId('pos');
    service.startSearch(posId, kMin);

    const posResult = await runTask({
      prompt: 'Use the probe tool twice with the given abstract values.',
      responses: [
        { tool: '__med_probe__', arguments: { value: 'observation-alpha' } },
        { tool: '__med_probe__', arguments: { value: 'observation-beta' } },
        'Done.',
      ],
    });
    assert.ok(Array.isArray(posResult.events));
    assert.ok(posResult.requests.length >= 2);

    const toolCalls = posResult.events.filter(
      (event) => event.type === 'tool/call' && event.data && event.data.name === (posResult.probeTool || '__med_probe__')
    );
    assert.equal(toolCalls.length >= 2, true, 'real probe tool calls must have occurred');

    const posState = service.getState(posId);
    assert.equal(posState.toolCalls, 2, 'plugin must count real abstract tool-call events');
    assert.equal(posState.phase, 'report-writing');

    const posNext = service.nextAction(posId);
    assert.equal(posNext.action, 'stop');
    assert.equal(posNext.allowedNextCall, false);
    assert.equal(posNext.phase, 'report-writing');
    assert.equal(posNext.stopReason, 'tool-call-threshold');

    // Negative control: same real turn, control disabled -> threshold does not fire.
    assert.equal(service.setEnabled(false), false);
    const negId = freshId('neg');
    service.startSearch(negId, kMin);

    const negResult = await runTask({
      prompt: 'Use the probe tool twice with the given abstract values.',
      responses: [
        { tool: '__med_probe__', arguments: { value: 'observation-alpha' } },
        { tool: '__med_probe__', arguments: { value: 'observation-beta' } },
        'Done.',
      ],
    });
    assert.ok(negResult.requests.length >= 2);

    const negState = service.getState(negId);
    assert.equal(negState.toolCalls, 2);
    assert.equal(negState.phase, 'literature-search');

    const negNext = service.nextAction(negId);
    assert.equal(negNext.action, 'continue');
    assert.equal(negNext.allowedNextCall, true);
    assert.equal(negNext.phase, 'literature-search');

    // Re-enable: already-at-threshold in-progress search stops immediately.
    assert.equal(service.setEnabled(true), true);
    const reState = service.getState(negId);
    assert.equal(reState.phase, 'report-writing');
    assert.equal(reState.toolCalls, 2);

    // Below threshold: a single real probe call keeps the search phase active.
    const lowId = freshId('low');
    service.startSearch(lowId, 3);
    const lowResult = await runTask({
      prompt: 'Use the probe tool once with the given abstract value.',
      responses: [
        { tool: '__med_probe__', arguments: { value: 'observation-gamma' } },
        'Done.',
      ],
    });
    assert.ok(lowResult.requests.length >= 2);
    const lowState = service.getState(lowId);
    assert.equal(lowState.toolCalls, 1); // 1 < 3
    assert.equal(lowState.phase, 'literature-search');
    const lowNext = service.nextAction(lowId);
    assert.equal(lowNext.action, 'continue');
    assert.equal(lowNext.allowedNextCall, true);
  } finally {
    try {
      service.setEnabled(true);
    } catch (_error) {}
    for (const id of created) {
      try {
        service.clear(id);
      } catch (_error) {}
    }
  }
}
