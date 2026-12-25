export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('reactIterationTermination');
  assert.ok(service, 'reactIterationTermination service must be provided');
  assert.equal(typeof service.evaluate, 'function', 'evaluate must be a function');
  assert.equal(typeof service.intervene, 'function', 'intervene must be a function');

  const below = service.evaluate({ round: 1, maxRounds: 3, finalAnswerProduced: false });
  assert.deepEqual(below, {
    terminate: false,
    reason: 'continue',
    round: 1,
    maxRounds: 3
  }, 'below-limit round must continue');

  const atLimit = service.evaluate({ round: 3, maxRounds: 3, finalAnswerProduced: false });
  assert.deepEqual(atLimit, {
    terminate: false,
    reason: 'continue',
    round: 3,
    maxRounds: 3
  }, 'round equal to maxRounds has not exceeded the limit');

  const overLimit = service.evaluate({ round: 4, maxRounds: 3, finalAnswerProduced: false });
  assert.deepEqual(overLimit, {
    terminate: true,
    reason: 'max-rounds-exceeded',
    round: 4,
    maxRounds: 3
  }, 'round strictly above maxRounds must terminate');

  const finalAnswer = service.evaluate({ round: 2, maxRounds: 5, finalAnswerProduced: true });
  assert.deepEqual(finalAnswer, {
    terminate: true,
    reason: 'final-answer'
  }, 'produced final answer must terminate');

  const missingMax = service.evaluate({ round: 2, finalAnswerProduced: false });
  assert.deepEqual(missingMax, {
    terminate: false,
    reason: 'max-rounds-missing',
    missing: ['maxRounds']
  }, 'missing maxRounds must be reported and must not use a default');

  const noFinalFact = service.evaluate({ round: 2, maxRounds: 3 });
  assert.equal(noFinalFact.terminate, false, 'below-limit round without final-answer fact must continue');
  assert.equal(noFinalFact.reason, 'continue');

  assert.throws(() => service.evaluate(null), TypeError);
  assert.throws(() => service.evaluate([]), TypeError);
  assert.throws(() => service.evaluate({ round: '2', maxRounds: 3, finalAnswerProduced: false }), TypeError);
  assert.throws(() => service.evaluate({ round: 2, maxRounds: -1, finalAnswerProduced: false }), TypeError);
  assert.throws(() => service.evaluate({ round: 2, maxRounds: 3, finalAnswerProduced: 'yes' }), TypeError);

  const idA = `react-iteration-termination-a-${globalThis.crypto.randomUUID()}`;
  const idB = `react-iteration-termination-b-${globalThis.crypto.randomUUID()}`;
  let handleA = null;
  let handleB = null;
  let originalCancelA = null;
  let originalCancelB = null;
  let wrappedA = false;
  let wrappedB = false;
  let cancelCallsA = 0;
  let cancelCallsB = 0;

  try {
    handleA = await ctx.agents.create({ sessionId: idA });
    handleB = await ctx.agents.create({ sessionId: idB });
    assert.ok(handleA && handleA.agent, 'ctx.agents.create must return agent A');
    assert.ok(handleB && handleB.agent, 'ctx.agents.create must return agent B');

    const agentA = handleA.agent;
    const agentB = handleB.agent;
    assert.equal(agentA.id, idA, 'agent A id must match its session id');
    assert.equal(agentB.id, idB, 'agent B id must match its session id');
    assert.ok(typeof agentA.cancel === 'function', 'agent A cancel must exist');
    assert.ok(typeof agentB.cancel === 'function', 'agent B cancel must exist');

    originalCancelA = agentA.cancel;
    agentA.cancel = function (...args) {
      cancelCallsA += 1;
      return originalCancelA.apply(this, args);
    };
    wrappedA = true;

    originalCancelB = agentB.cancel;
    agentB.cancel = function (...args) {
      cancelCallsB += 1;
      return originalCancelB.apply(this, args);
    };
    wrappedB = true;

    const allowedA = service.intervene(idA, { round: 3, maxRounds: 3, finalAnswerProduced: false });
    assert.deepEqual(allowedA.decision, {
      terminate: false,
      reason: 'continue',
      round: 3,
      maxRounds: 3
    }, 'equal-limit live state must continue');
    assert.equal(allowedA.intervented, false, 'equal-limit live state must not cancel agent A');
    assert.equal(cancelCallsA, 0, 'equal-limit live state must not invoke agent A cancel');

    const missingA = service.intervene(idA, { round: 4, finalAnswerProduced: false });
    assert.deepEqual(missingA.decision, {
      terminate: false,
      reason: 'max-rounds-missing',
      missing: ['maxRounds']
    }, 'missing maxRounds live state must be reported');
    assert.equal(missingA.intervented, false, 'missing maxRounds live state must not cancel agent A');
    assert.equal(cancelCallsA, 0, 'missing maxRounds live state must not invoke agent A cancel');

    const allowedB = service.intervene(idB, { round: 1, maxRounds: 4, finalAnswerProduced: false });
    assert.deepEqual(allowedB.decision, {
      terminate: false,
      reason: 'continue',
      round: 1,
      maxRounds: 4
    }, 'agent B below-limit state must continue');
    assert.equal(allowedB.intervented, false, 'agent B below-limit state must not cancel');
    assert.equal(cancelCallsB, 0, 'agent B below-limit state must not invoke cancel');

    const unknown = service.intervene(idA + '-unknown', { round: 4, maxRounds: 3, finalAnswerProduced: false });
    assert.deepEqual(unknown.decision, {
      terminate: true,
      reason: 'max-rounds-exceeded',
      round: 4,
      maxRounds: 3
    }, 'unknown session decision must still be computed');
    assert.equal(unknown.intervented, false, 'unknown session must not be cancelled');

    const stoppedA = service.intervene(idA, { round: 4, maxRounds: 3, finalAnswerProduced: false });
    assert.deepEqual(stoppedA.decision, {
      terminate: true,
      reason: 'max-rounds-exceeded',
      round: 4,
      maxRounds: 3
    }, 'over-limit live state must terminate');
    assert.equal(stoppedA.intervented, true, 'over-limit live state must cancel agent A');
    assert.equal(cancelCallsA, 1, 'over-limit live state must invoke agent A cancel once');
    assert.equal(cancelCallsB, 0, 'cancelling agent A must not cancel agent B');

    const afterAStopB = service.intervene(idB, { round: 2, maxRounds: 5, finalAnswerProduced: false });
    assert.deepEqual(afterAStopB.decision, {
      terminate: false,
      reason: 'continue',
      round: 2,
      maxRounds: 5
    }, 'session isolation must keep agent B continuing');
    assert.equal(afterAStopB.intervented, false, 'session isolation must not cancel agent B');
    assert.equal(cancelCallsB, 0, 'session isolation must not invoke agent B cancel');

    const stoppedB = service.intervene(idB, { round: 2, maxRounds: 5, finalAnswerProduced: true });
    assert.deepEqual(stoppedB.decision, {
      terminate: true,
      reason: 'final-answer'
    }, 'final answer live state must terminate');
    assert.equal(stoppedB.intervented, true, 'final answer live state must cancel agent B');
    assert.equal(cancelCallsB, 1, 'final answer live state must invoke agent B cancel once');
  } finally {
    if (wrappedA && handleA && handleA.agent) {
      try {
        handleA.agent.cancel = originalCancelA;
      } catch (error) {
      }
    }
    if (wrappedB && handleB && handleB.agent) {
      try {
        handleB.agent.cancel = originalCancelB;
      } catch (error) {
      }
    }
    if (handleA && typeof handleA.dispose === 'function') {
      try {
        await handleA.dispose();
      } catch (error) {
      }
    }
    if (handleB && typeof handleB.dispose === 'function') {
      try {
        await handleB.dispose();
      } catch (error) {
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('reactIterationTermination');
  assert.ok(service, 'reactIterationTermination service must be provided');
  assert.equal(typeof service.evaluate, 'function', 'evaluate must be a function');
  assert.equal(typeof service.intervene, 'function', 'intervene must be a function');

  const suffix = globalThis.crypto.randomUUID();
  let seenAgent = null;
  let originalCancel = null;
  let wrapped = false;
  let cancelCalls = 0;
  let beforeCalls = null;
  let allowedCalls = null;
  let missingCalls = null;
  let stoppedCalls = null;
  let allowResult = null;
  let missingResult = null;
  let stopResult = null;
  let hookError = null;

  try {
    const result = await runTask({
      prompt: 'Verify ReAct iteration termination during a hosted turn ' + suffix,
      responses: ['Done with the requested check.'],
      before(agent) {
        seenAgent = agent;
        if (agent && typeof agent.cancel === 'function') {
          originalCancel = agent.cancel;
          try {
            agent.cancel = function (...args) {
              cancelCalls += 1;
              return originalCancel.apply(this, args);
            };
            wrapped = true;
          } catch (error) {
            hookError = error;
          }
        }
      },
      after(agent) {
        const liveAgent = agent ?? seenAgent;
        if (!liveAgent) {
          hookError = new Error('after hook received no agent');
          return;
        }
        const sessionId = liveAgent.id ?? liveAgent.sessionId ?? liveAgent.session?.id;
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          hookError = new Error('agent session id unavailable');
          return;
        }
        try {
          beforeCalls = cancelCalls;
          allowResult = service.intervene(sessionId, { round: 1, maxRounds: 3, finalAnswerProduced: false });
          allowedCalls = cancelCalls;
          missingResult = service.intervene(sessionId, { round: 4, finalAnswerProduced: false });
          missingCalls = cancelCalls;
          stopResult = service.intervene(sessionId, { round: 4, maxRounds: 3, finalAnswerProduced: false });
          stoppedCalls = cancelCalls;
        } catch (error) {
          hookError = error;
        }
      }
    });

    assert.ok(result && typeof result === 'object', 'runTask must return an object');
    assert.ok(Array.isArray(result.requests), 'runTask result.requests must be an array');
    assert.ok(result.requests.length >= 1, 'the un-terminated turn must produce at least one request');
    assert.ok(Array.isArray(result.events), 'runTask result.events must be an array');

    assert.equal(hookError, null, 'hook setup and service invocation must not fail');
    assert.ok(seenAgent, 'runTask must invoke before(agent)');
    assert.ok(wrapped, 'agent cancel must be observable');
    assert.ok(
      beforeCalls !== null &&
      allowedCalls !== null &&
      missingCalls !== null &&
      stoppedCalls !== null,
      'after(agent) must execute the intervention checks'
    );

    assert.ok(allowResult, 'allowed intervention result must exist');
    assert.deepEqual(allowResult.decision, {
      terminate: false,
      reason: 'continue',
      round: 1,
      maxRounds: 3
    }, 'below-limit round must continue');
    assert.equal(allowResult.intervented, false, 'below-limit round must not cancel the agent');
    assert.equal(allowedCalls, beforeCalls, 'below-limit round must not invoke agent.cancel');

    assert.ok(missingResult, 'missing maxRounds result must exist');
    assert.deepEqual(missingResult.decision, {
      terminate: false,
      reason: 'max-rounds-missing',
      missing: ['maxRounds']
    }, 'missing maxRounds must be reported without termination');
    assert.equal(missingResult.intervented, false, 'missing maxRounds must not cancel the agent');
    assert.equal(missingCalls, beforeCalls, 'missing maxRounds must not invoke agent.cancel');

    assert.ok(stopResult, 'over-limit intervention result must exist');
    assert.deepEqual(stopResult.decision, {
      terminate: true,
      reason: 'max-rounds-exceeded',
      round: 4,
      maxRounds: 3
    }, 'round strictly above maxRounds must terminate');
    assert.equal(stopResult.intervented, true, 'over-limit round must intervene on the live agent');
    assert.equal(stoppedCalls, beforeCalls + 1, 'over-limit round must invoke agent.cancel exactly once');
  } finally {
    if (wrapped && seenAgent) {
      try {
        seenAgent.cancel = originalCancel;
      } catch (error) {
      }
    }
  }
}
