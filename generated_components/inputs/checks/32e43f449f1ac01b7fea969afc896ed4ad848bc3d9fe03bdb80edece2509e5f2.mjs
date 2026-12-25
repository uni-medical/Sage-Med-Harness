export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const gate = ctx.reflect.get('hcRecommendationConfirmGate');
  assert.ok(gate, 'gate service is provided');
  assert.equal(typeof gate.evaluate, 'function');
  assert.equal(typeof gate.record, 'function');
  assert.equal(typeof gate.inspect, 'function');
  assert.equal(typeof gate.reset, 'function');

  const id = 'rc-' + globalThis.crypto.randomUUID();
  const otherId = 'rc-' + globalThis.crypto.randomUUID();

  try {
    gate.reset(id);
    gate.reset(otherId);

    // Initial state must be context-gathering with confirmation not yet requested or granted.
    assert.deepEqual(gate.inspect(id), { stage: 'context-gathering', confirmed: false, confirmRequested: false });

    // At the decision point without explicit confirmation, the gate must request confirmation and block transition.
    const blocked = gate.evaluate(id);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.action, 'confirm-request');
    assert.equal(blocked.stage, 'context-gathering');
    assert.ok(
      blocked.confirmRequest !== null &&
        typeof blocked.confirmRequest === 'object' &&
        typeof blocked.confirmRequest.question === 'string' &&
        blocked.confirmRequest.question.length > 0,
      'confirmation question is provided'
    );
    assert.ok(blocked.confirmRequest.question.toLowerCase().includes('context'), 'confirmation asks about context sufficiency');
    assert.deepEqual(gate.inspect(id), { stage: 'context-gathering', confirmed: false, confirmRequested: true });

    // Another session must remain isolated.
    const otherBlocked = gate.evaluate(otherId);
    assert.equal(otherBlocked.allowed, false);
    assert.equal(otherBlocked.action, 'confirm-request');
    assert.deepEqual(gate.inspect(otherId), { stage: 'context-gathering', confirmed: false, confirmRequested: true });
    assert.deepEqual(gate.inspect(id), { stage: 'context-gathering', confirmed: false, confirmRequested: true });

    // Explicitly negative confirmation must keep the gate closed.
    gate.record(id, { kind: 'user-confirm', confirmed: false });
    assert.equal(gate.inspect(id).confirmed, false);
    const stillBlocked = gate.evaluate(id);
    assert.equal(stillBlocked.allowed, false);
    assert.equal(stillBlocked.action, 'confirm-request');
    assert.equal(stillBlocked.stage, 'context-gathering');

    // Explicit confirmation is recorded without transitioning by itself.
    gate.record(id, { kind: 'user-confirm', confirmed: true });
    assert.equal(gate.inspect(id).confirmed, true);
    assert.equal(gate.inspect(id).stage, 'context-gathering');

    // The next decision point releases the transition.
    const released = gate.evaluate(id);
    assert.equal(released.allowed, true);
    assert.equal(released.action, 'transition');
    assert.equal(released.confirmRequest, null);
    assert.equal(gate.inspect(id).stage, 'recommendation');
    assert.equal(gate.inspect(id).confirmed, true);

    // Once in recommendation stage, another decision point remains allowed there.
    const alreadyInRecommendation = gate.evaluate(id);
    assert.equal(alreadyInRecommendation.allowed, true);
    assert.equal(alreadyInRecommendation.stage, 'recommendation');

    // Invalid session and malformed confirmation inputs are rejected.
    assert.throws(() => gate.evaluate(''), TypeError);
    assert.throws(() => gate.record(id, { kind: 'user-confirm', confirmed: 'yes' }), TypeError);
    assert.throws(() => gate.record(id, { kind: 'unknown' }), TypeError);
  } finally {
    gate.reset(id);
    gate.reset(otherId);
  }

  assert.deepEqual(gate.inspect(id), { stage: 'context-gathering', confirmed: false, confirmRequested: false });
  assert.deepEqual(gate.inspect(otherId), { stage: 'context-gathering', confirmed: false, confirmRequested: false });
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const gate = ctx.reflect.get('hcRecommendationConfirmGate');
  assert.ok(gate, 'gate service is provided');

  const id = 'ic-' + globalThis.crypto.randomUUID();
  let activeId = id;
  let beforeDecision = null;
  let afterState = null;
  let afterDecision = null;

  try {
    gate.reset(id);

    // Set up an active decision point before the real agent turn.
    const initial = gate.evaluate(id);
    assert.equal(initial.allowed, false);
    assert.equal(initial.action, 'confirm-request');
    assert.equal(initial.stage, 'context-gathering');

    const result = await runTask({
      prompt: 'Continue gathering context; wait for explicit confirmation before moving to a recommendation.',
      responses: ['上下文已经足够，可以给建议了。'],
      before(agent) {
        const candidate = agent && agent.sessionId;
        if (typeof candidate === 'string' && candidate.length > 0) {
          activeId = candidate;
          gate.reset(activeId);
        }
        beforeDecision = gate.evaluate(activeId);
      },
      after() {
        afterState = gate.inspect(activeId);
        afterDecision = gate.evaluate(activeId);
      }
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask returns a requests array');
    assert.ok(result.requests.length >= 1, 'real agent turn made at least one request');
    assert.ok(result.requests[0], 'first request exists');

    // Natural-language confirmation in the turn must not replace the explicit structured confirmation signal.
    assert.ok(beforeDecision, 'gate was evaluated before the real agent request');
    assert.equal(beforeDecision.allowed, false);
    assert.equal(beforeDecision.action, 'confirm-request');
    assert.ok(afterState, 'gate state was observed after the real agent turn');
    assert.equal(afterState.stage, 'context-gathering');
    assert.equal(afterState.confirmed, false);
    assert.equal(afterState.confirmRequested, true);
    assert.ok(afterDecision, 'gate was evaluated after the real agent turn');
    assert.equal(afterDecision.allowed, false);
    assert.equal(afterDecision.action, 'confirm-request');

    // An explicit structured confirmation signal then permits the transition.
    gate.record(activeId, { kind: 'user-confirm', confirmed: true });
    assert.equal(gate.inspect(activeId).confirmed, true);
    assert.equal(gate.inspect(activeId).stage, 'context-gathering');
    const released = gate.evaluate(activeId);
    assert.equal(released.allowed, true);
    assert.equal(released.action, 'transition');
    assert.equal(released.stage, 'recommendation');
    assert.equal(gate.inspect(activeId).stage, 'recommendation');
  } finally {
    gate.reset(id);
    if (activeId !== id) {
      gate.reset(activeId);
    }
  }

  assert.deepEqual(gate.inspect(id), { stage: 'context-gathering', confirmed: false, confirmRequested: false });
  if (activeId !== id) {
    assert.deepEqual(gate.inspect(activeId), { stage: 'context-gathering', confirmed: false, confirmRequested: false });
  }
}
