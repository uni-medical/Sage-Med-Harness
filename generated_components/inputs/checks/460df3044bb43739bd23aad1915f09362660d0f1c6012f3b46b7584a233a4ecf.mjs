export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const control = ctx.reflect.get('medWkActivationControl');
  assert.ok(control, 'medWkActivationControl service must be registered');
  assert.equal(typeof control.getState, 'function');
  assert.equal(typeof control.handleVoiceInput, 'function');
  assert.equal(typeof control.clearSession, 'function');

  const posId = 'medWk-rt-pos-' + globalThis.crypto.randomUUID();
  const negId = 'medWk-rt-neg-' + globalThis.crypto.randomUUID();
  const wakeOnlyId = 'medWk-rt-only-' + globalThis.crypto.randomUUID();
  const endId = 'medWk-rt-end-' + globalThis.crypto.randomUUID();
  const ids = [posId, negId, wakeOnlyId, endId];
  const seen = [];

  const off = ctx.on('medWkActivation/object-query', (payload) => {
    if (payload && ids.includes(payload.sessionId)) {
      seen.push(payload);
    }
  }, { global: true });

  try {
    assert.equal(control.getState(posId), 'standby');
    assert.equal(control.getState(negId), 'standby');

    const positiveSource = 'checks-runtime-positive';
    const positive = control.handleVoiceInput(posId, 'Pal, where are my keys?', { source: positiveSource });
    // Paper: wakeword "Pal" activates the system, and the remaining query is routed.
    assert.equal(positive.sessionId, posId);
    assert.equal(positive.wakeword, true);
    assert.equal(positive.activated, true);
    assert.equal(positive.routed, true);
    assert.equal(positive.query, 'where are my keys');
    assert.equal(positive.state, 'active');
    assert.equal(positive.source, positiveSource);
    assert.equal(control.getState(posId), 'active');
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], {
      sessionId: posId,
      query: 'where are my keys',
      state: 'active',
      source: positiveSource
    });

    const activeNoWake = control.handleVoiceInput(posId, 'what did I do before I misplaced my glasses?', {
      source: positiveSource
    });
    assert.equal(activeNoWake.wakeword, false);
    assert.equal(activeNoWake.activated, false);
    assert.equal(activeNoWake.routed, false);
    assert.equal(activeNoWake.query, '');
    assert.equal(activeNoWake.state, 'active');
    assert.equal(control.getState(posId), 'active');
    assert.equal(seen.length, 1);

    const negative = control.handleVoiceInput(negId, 'where are my keys?', {
      source: 'checks-runtime-negative'
    });
    assert.equal(negative.wakeword, false);
    assert.equal(negative.activated, false);
    assert.equal(negative.routed, false);
    assert.equal(negative.query, '');
    assert.equal(negative.state, 'standby');
    assert.equal(control.getState(negId), 'standby');
    assert.equal(seen.length, 1);

    const partialWake = control.handleVoiceInput(negId, 'palace where are my keys', {
      source: 'checks-runtime-boundary'
    });
    assert.equal(partialWake.wakeword, false);
    assert.equal(partialWake.activated, false);
    assert.equal(partialWake.routed, false);
    assert.equal(partialWake.query, '');
    assert.equal(partialWake.state, 'standby');
    assert.equal(control.getState(negId), 'standby');
    assert.equal(seen.length, 1);

    const possessiveWake = control.handleVoiceInput(negId, "Pal's keys", {
      source: 'checks-runtime-boundary'
    });
    assert.equal(possessiveWake.wakeword, false);
    assert.equal(possessiveWake.activated, false);
    assert.equal(possessiveWake.routed, false);
    assert.equal(possessiveWake.query, '');
    assert.equal(possessiveWake.state, 'standby');
    assert.equal(control.getState(negId), 'standby');
    assert.equal(seen.length, 1);

    const wakeOnly = control.handleVoiceInput(wakeOnlyId, 'PAL!', {
      source: 'checks-runtime-wake-only'
    });
    assert.equal(wakeOnly.wakeword, true);
    assert.equal(wakeOnly.activated, true);
    assert.equal(wakeOnly.routed, false);
    assert.equal(wakeOnly.query, '');
    assert.equal(wakeOnly.state, 'active');
    assert.equal(control.getState(wakeOnlyId), 'active');
    assert.equal(seen.length, 1);

    const endSource = 'checks-runtime-end';
    const endWake = control.handleVoiceInput(endId, 'I can’t find my keys, Pal.', {
      source: endSource
    });
    assert.equal(endWake.wakeword, true);
    assert.equal(endWake.activated, true);
    assert.equal(endWake.routed, true);
    assert.equal(endWake.query, 'I can’t find my keys');
    assert.equal(endWake.state, 'active');
    assert.equal(control.getState(endId), 'active');
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[1], {
      sessionId: endId,
      query: 'I can’t find my keys',
      state: 'active',
      source: endSource
    });

    assert.throws(() => control.getState(''));
    assert.throws(() => control.handleVoiceInput('', 'Pal, where are my keys?'));
    assert.throws(() => control.handleVoiceInput(negId, null));
    assert.equal(control.getState(negId), 'standby');
    assert.equal(seen.length, 2);

    control.clearSession(posId);
    assert.equal(control.getState(posId), 'standby');
    control.clearSession(negId);
    control.clearSession(wakeOnlyId);
    control.clearSession(endId);
  } finally {
    if (typeof off === 'function') {
      off();
    } else if (off && typeof off.dispose === 'function') {
      off.dispose();
    }
    for (const id of ids) {
      control.clearSession(id);
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const turn = await runTask({
    prompt: 'Please acknowledge that the MemPal wakeword activation check has been exercised.',
    responses: ['MemPal wakeword activation check acknowledged.']
  });
  assert.ok(turn, 'runTask must return a result');
  assert.ok(Array.isArray(turn.requests), 'runTask.requests must be an array');
  assert.ok(turn.requests.length >= 1, 'runTask must issue at least one request');
  assert.ok(turn.requests[0], 'runTask must return the first request');

  const control = ctx.reflect.get('medWkActivationControl');
  assert.ok(control, 'medWkActivationControl service must be registered in integration');
  assert.equal(typeof control.getState, 'function');
  assert.equal(typeof control.handleVoiceInput, 'function');
  assert.equal(typeof control.clearSession, 'function');

  const posId = 'medWk-int-pos-' + globalThis.crypto.randomUUID();
  const negId = 'medWk-int-neg-' + globalThis.crypto.randomUUID();
  const ids = [posId, negId];
  const seen = [];

  const off = ctx.on('medWkActivation/object-query', (payload) => {
    if (payload && ids.includes(payload.sessionId)) {
      seen.push(payload);
    }
  }, { global: true });

  try {
    assert.equal(control.getState(posId), 'standby');
    const posSource = 'checks-integration-positive';
    const pos = control.handleVoiceInput(posId, 'Pal, where are my glasses?', { source: posSource });
    assert.equal(pos.wakeword, true);
    assert.equal(pos.activated, true);
    assert.equal(pos.routed, true);
    assert.equal(pos.query, 'where are my glasses');
    assert.equal(pos.state, 'active');
    assert.equal(control.getState(posId), 'active');
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], {
      sessionId: posId,
      query: 'where are my glasses',
      state: 'active',
      source: posSource
    });

    assert.equal(control.getState(negId), 'standby');
    const neg = control.handleVoiceInput(negId, 'where are my glasses?', {
      source: 'checks-integration-negative'
    });
    assert.equal(neg.wakeword, false);
    assert.equal(neg.activated, false);
    assert.equal(neg.routed, false);
    assert.equal(neg.query, '');
    assert.equal(neg.state, 'standby');
    assert.equal(control.getState(negId), 'standby');
    assert.equal(seen.length, 1);

    control.clearSession(posId);
    assert.equal(control.getState(posId), 'standby');
  } finally {
    if (typeof off === 'function') {
      off();
    } else if (off && typeof off.dispose === 'function') {
      off.dispose();
    }
    for (const id of ids) {
      control.clearSession(id);
    }
  }
}
