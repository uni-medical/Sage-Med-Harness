function watchEmittedCalls(ctx) {
  const calls = [];
  const remember = (value, depth) => {
    if (depth > 3 || value === null || typeof value !== 'object') return;
    if (typeof value.sessionId === 'string' && typeof value.callId === 'string') {
      if (!calls.some((seen) => seen.callId === value.callId)) calls.push(value);
      return;
    }
    remember(value.data, depth + 1);
    remember(value.payload, depth + 1);
    remember(value.event, depth + 1);
    remember(value.call, depth + 1);
  };
  const registration = ctx.on('automlPeriodic/call', (...args) => {
    for (const arg of args) remember(arg, 0);
  }, { global: true });
  return {
    calls,
    stop() {
      if (typeof registration === 'function') registration();
      else if (registration && typeof registration.dispose === 'function') registration.dispose();
      else if (registration && typeof registration.off === 'function') registration.off();
    }
  };
}

export function assertSelected(assert, call, expected, message) {
  assert.ok(call && Array.isArray(call.functions), message + ': call.functions must be an array');
  if (!call || !Array.isArray(call.functions)) return;
  assert.equal(call.functions.length, 3, message + ': must select exactly the top-3 functions');
  for (let index = 0; index < 3; index += 1) {
    const actual = call.functions[index];
    const wanted = expected[index];
    assert.ok(actual !== null && typeof actual === 'object', message + ': selected function must be an object at ' + index);
    if (actual === null || typeof actual !== 'object') return;
    assert.equal(actual.id, wanted.id, message + ': function id order at ' + index);
    assert.equal(actual.score, wanted.score, message + ': function score order at ' + index);
    if (wanted.label !== undefined) {
      assert.equal(actual.label, wanted.label, message + ': original function record payload must be preserved at ' + index);
    }
  }
}

export function expectThrows(assert, action, message) {
  let threw = false;
  try {
    action();
  } catch (error) {
    threw = true;
    assert.ok(
      error instanceof TypeError || (error !== null && typeof error === 'object' && error.name === 'TypeError'),
      message + ': expected TypeErrors'
    );
  }
  assert.ok(threw, message + ': operation must throw');
}

export function candidateSessionIds(value) {
  const found = [];
  const add = (candidate) => {
    if (typeof candidate !== 'string') return;
    if (candidate.trim().length === 0) return;
    if (found.indexOf(candidate) === -1) found.push(candidate);
  };
  const visit = (object, depth) => {
    if (object === null || typeof object !== 'object' || depth > 2) return;
    add(object.sessionId);
    add(object.session?.sessionId);
    add(object.session?.id);
    if (typeof object.session === 'string') add(object.session);
    if (object.session && typeof object.session === 'object') visit(object.session, depth + 1);
    add(object.context?.sessionId);
    add(object.context?.session?.id);
    add(object.id);
  };
  if (typeof value === 'string') {
    add(value);
  } else {
    visit(value, 0);
  }
  return found;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('automlPeriodic');
  assert.ok(service, 'automlPeriodic service must be registered by the orchestration plugin');
  if (!service) return;

  const suffix = globalThis.crypto.randomUUID();
  const posId = 'automl-runtime-pos-' + suffix;
  const disabledId = 'automl-runtime-disabled-' + suffix;
  const shortId = 'automl-runtime-short-' + suffix;
  const tieId = 'automl-runtime-tie-' + suffix;
  const invalidId = 'automl-runtime-invalid-' + suffix;
  const sessionIds = [posId, disabledId, shortId, tieId, invalidId];

  const callWatcher = watchEmittedCalls(ctx);

  const bankPositive = [
    { id: 'fn-a-' + suffix, score: 0.41, label: 'A' },
    { id: 'fn-b-' + suffix, score: 0.93, label: 'B' },
    { id: 'fn-c-' + suffix, score: 0.66, label: 'C' },
    { id: 'fn-d-' + suffix, score: 0.8, label: 'D' },
    { id: 'fn-e-' + suffix, score: 0.15, label: 'E' }
  ];

  try {
    service.setFunctionBank(posId, bankPositive);
    service.setEnabled(posId, true);

    for (let iteration = 1; iteration <= 4; iteration += 1) {
      assert.equal(
        service.recordIteration(posId),
        null,
        'no AutoML call is allowed before the fifth iteration boundary (iteration ' + iteration + ')'
      );
      const snapshot = service.getSnapshot(posId);
      assert.equal(snapshot.iteration, iteration, 'iteration counter must advance at boundary ' + iteration);
      assert.equal(snapshot.enabled, true, 'explicit enable flag must remain set at iteration ' + iteration);
      assert.equal(snapshot.lastCall, null, 'there must be no last call before the first periodic trigger');
    }

    const call5 = service.recordIteration(posId);
    assert.ok(call5, 'enabled AutoML must issue a call at iteration 5 when at least 3 scored functions exist');
    if (call5) {
      assert.equal(typeof call5.callId, 'string', 'callId must be a string');
      assert.ok(call5.callId.length > 0, 'callId must be non-empty');
      assert.equal(call5.sessionId, posId, 'call must identify its session');
      assert.equal(call5.iteration, 5, 'first periodic call must be for iteration 5');
      assert.equal(call5.trialsPerFunction, 24, 'paper requires 24 trials per selected function');
      assert.equal(typeof call5.task, 'string', 'call task must be a string');
      assert.ok(call5.task.trim().length > 0, 'call task must be non-empty');
      assertSelected(
        assert,
        call5,
        [
          bankPositive[1],
          bankPositive[3],
          bankPositive[2]
        ],
        'iteration 5 selection'
      );
    }

    const observed5 = call5 ? callWatcher.calls.find((entry) => entry.sessionId === posId && entry.callId === call5.callId) : null;
    assert.ok(observed5, 'the host must receive the automlPeriodic/call event for iteration 5');
    if (observed5 && call5) {
      assert.equal(observed5.iteration, 5, 'received call event must report iteration 5');
      assert.equal(observed5.trialsPerFunction, 24, 'received call event must require 24 trials per function');
      assertSelected(assert, observed5, [bankPositive[1], bankPositive[3], bankPositive[2]], 'iteration 5 event payload');
    }

    const snapshot5 = service.getSnapshot(posId);
    assert.equal(snapshot5.iteration, 5, 'snapshot iteration must be 5 after the first trigger');
    assert.ok(snapshot5.lastCall, 'snapshot must retain the most recent AutoML call');
    if (snapshot5.lastCall && call5) {
      assert.equal(snapshot5.lastCall.callId, call5.callId, 'snapshot lastCall must match the generated call');
    }

    const lateHigh = { id: 'fn-f-' + suffix, score: 0.98, label: 'F' };
    service.addFunction(posId, lateHigh);

    for (let iteration = 6; iteration <= 9; iteration += 1) {
      assert.equal(service.recordIteration(posId), null, 'off-period iteration must not issue a call: ' + iteration);
      const snapshot = service.getSnapshot(posId);
      assert.equal(snapshot.iteration, iteration, 'iteration counter must continue at ' + iteration);
      assert.ok(snapshot.lastCall, 'previous call should remain recorded off-period');
      if (snapshot.lastCall && call5) {
        assert.equal(snapshot.lastCall.callId, call5.callId, 'lastCall must remain unchanged off-period at ' + iteration);
      }
    }

    const call10 = service.recordIteration(posId);
    assert.ok(call10, 'enabled AutoML must issue another call at iteration 10');
    if (call10) {
      assert.equal(call10.iteration, 10, 'second periodic call must be for iteration 10');
      assert.equal(call10.sessionId, posId, 'second call must identify its session');
      assert.equal(call10.trialsPerFunction, 24, 'second call must still require 24 trials per function');
      if (call5) {
        assert.ok(call10.callId !== call5.callId, 'each AutoML call must have a unique callId');
      }
      assertSelected(
        assert,
        call10,
        [
          lateHigh,
          bankPositive[1],
          bankPositive[3]
        ],
        'iteration 10 selection after addFunction'
      );
    }

    const snapshot10 = service.getSnapshot(posId);
    assert.equal(snapshot10.iteration, 10, 'snapshot iteration must be 10');
    assert.ok(snapshot10.lastCall, 'snapshot must retain the iteration 10 call');
    if (snapshot10.lastCall && call10) {
      assert.equal(snapshot10.lastCall.callId, call10.callId, 'snapshot lastCall must update at iteration 10');
    }

    service.setEnabled(posId, false);
    for (let iteration = 11; iteration <= 15; iteration += 1) {
      assert.equal(service.recordIteration(posId), null, 'disabled AutoML must not call at iteration ' + iteration);
      assert.equal(service.getSnapshot(posId).iteration, iteration, 'iteration counter must still advance while disabled');
    }
    assert.equal(callWatcher.calls.filter((entry) => entry.sessionId === posId).length, 2, 'only iterations 5 and 10 may emit call events for this session');

    const snapshot15 = service.getSnapshot(posId);
    assert.equal(snapshot15.iteration, 15, 'disabled session must reach iteration 15');
    assert.equal(snapshot15.enabled, false, 'disabled flag must be retained');
    assert.ok(snapshot15.lastCall, 'lastCall from an earlier enabled period should remain visible');
    if (snapshot15.lastCall && call10) {
      assert.equal(snapshot15.lastCall.callId, call10.callId, 'disabled periodic boundary must not replace lastCall');
    }

    service.clearSession(posId);
    const cleared = service.getSnapshot(posId);
    assert.equal(cleared.iteration, 0, 'cleared session must reset iteration to 0');
    assert.equal(cleared.enabled, false, 'cleared session must reset enable state');
    assert.equal(cleared.lastCall, null, 'cleared session must reset lastCall');
    assert.equal(cleared.functions.length, 0, 'cleared session must reset the function bank');

    service.setFunctionBank(disabledId, bankPositive);
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      assert.equal(
        service.recordIteration(disabledId),
        null,
        'session without explicit enable must not call at iteration ' + iteration
      );
      assert.equal(service.getSnapshot(disabledId).iteration, iteration, 'un-enabled iteration counter must advance');
    }
    assert.equal(callWatcher.calls.filter((entry) => entry.sessionId === disabledId).length, 0, 'un-enabled session must not emit call events');

    const disabledSnapshot = service.getSnapshot(disabledId);
    assert.equal(disabledSnapshot.enabled, false, 'session must remain disabled without explicit enable');
    assert.equal(disabledSnapshot.lastCall, null, 'un-enabled session must not create a lastCall');

    const shortBank = [
      { id: 'short-a-' + suffix, score: 1.0 },
      { id: 'short-b-' + suffix, score: 0.5 }
    ];
    service.setFunctionBank(shortId, shortBank);
    service.setEnabled(shortId, true);
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      assert.equal(
        service.recordIteration(shortId),
        null,
        'fewer than 3 valid functions must suppress the call at iteration ' + iteration
      );
    }
    assert.equal(callWatcher.calls.filter((entry) => entry.sessionId === shortId).length, 0, 'insufficient functions must not emit call events');

    const shortSnapshot5 = service.getSnapshot(shortId);
    assert.equal(shortSnapshot5.iteration, 5, 'short-bank session must count to iteration 5');
    assert.equal(shortSnapshot5.lastCall, null, 'insufficient functions must leave lastCall empty');

    const third = { id: 'short-c-' + suffix, score: 0.75 };
    service.addFunction(shortId, third);
    for (let iteration = 6; iteration <= 9; iteration += 1) {
      assert.equal(service.recordIteration(shortId), null, 'still off-period after adding third function: ' + iteration);
    }
    const recoveredCall = service.recordIteration(shortId);
    assert.ok(recoveredCall, 'once 3 scored functions exist, the next periodic point must issue a call');
    if (recoveredCall) {
      assert.equal(recoveredCall.iteration, 10, 'recovered call must be for iteration 10');
      assertSelected(
        assert,
        recoveredCall,
        [
          shortBank[0],
          third,
          shortBank[1]
        ],
        'recovered three-function selection'
      );
    }

    const tieBank = [
      { id: 'tie-1-' + suffix, score: 1.0 },
      { id: 'tie-2-' + suffix, score: 0.5 },
      { id: 'tie-3-' + suffix, score: 1.0 },
      { id: 'tie-4-' + suffix, score: 0.5 },
      { id: 'tie-5-' + suffix, score: 0.1 }
    ];
    service.setFunctionBank(tieId, tieBank);
    service.setEnabled(tieId, true);
    for (let iteration = 1; iteration <= 4; iteration += 1) {
      assert.equal(service.recordIteration(tieId), null, 'tie session must not call before iteration 5');
    }
    const tieCall = service.recordIteration(tieId);
    assert.ok(tieCall, 'tie session must call at iteration 5');
    if (tieCall) {
      assert.equal(tieCall.sessionId, tieId, 'session isolation: call must belong to the tie session');
      assertSelected(
        assert,
        tieCall,
        [
          tieBank[0],
          tieBank[2],
          tieBank[1]
        ],
        'equal scores must preserve registration order'
      );
    }

    expectThrows(assert, () => service.setEnabled(invalidId, 'true'), 'setEnabled must reject non-boolean values');
    expectThrows(assert, () => service.setEnabled('', true), 'setEnabled must reject an empty sessionId');
    expectThrows(assert, () => service.setFunctionBank(invalidId, null), 'setFunctionBank must reject non-array input');
    expectThrows(
      assert,
      () => service.setFunctionBank(invalidId, [{ id: '', score: 1 }]),
      'setFunctionBank must reject an empty function id'
    );
    expectThrows(
      assert,
      () => service.setFunctionBank(invalidId, [{ id: 'ok-' + suffix, score: 0 / 0 }]),
      'setFunctionBank must reject a non-finite score'
    );
    expectThrows(
      assert,
      () => service.addFunction(invalidId, { id: 'ok-' + suffix, score: 1 / 0 }),
      'addFunction must reject a non-finite score'
    );
    expectThrows(
      assert,
      () => service.addFunction(invalidId, { id: '   ', score: 1 }),
      'addFunction must reject a whitespace-only id'
    );
    const circular = { id: 'circ-' + suffix, score: 1 };
    circular.self = circular;
    expectThrows(
      assert,
      () => service.addFunction(invalidId, circular),
      'addFunction must reject a non-JSON-serializable record'
    );

    const invalidSnapshot = service.getSnapshot(invalidId);
    assert.equal(invalidSnapshot.iteration, 0, 'invalid operations must not advance iteration');
    assert.equal(invalidSnapshot.lastCall, null, 'invalid operations must not create a call');
  } finally {
    for (const sessionId of sessionIds) {
      service.clearSession(sessionId);
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('automlPeriodic');
  assert.ok(service, 'automlPeriodic service must be registered by the orchestration plugin');
  if (!service) return;

  const suffix = globalThis.crypto.randomUUID();
  const registeredIds = [];
  const callWatcher = watchEmittedCalls(ctx);
  const bank = [
    { id: 'int-a-' + suffix, score: 0.22, label: 'A' },
    { id: 'int-b-' + suffix, score: 0.91, label: 'B' },
    { id: 'int-c-' + suffix, score: 0.58, label: 'C' },
    { id: 'int-d-' + suffix, score: 0.74, label: 'D' }
  ];

  let seeded = false;
  try {
    const result = await runTask({
      prompt: 'Execute one real turn so the registered AutoML periodic controller observes a turn boundary.',
      responses: ['Done.'],
      before: (agent, sessionLike) => {
        const ids = candidateSessionIds(agent);
        for (const extra of candidateSessionIds(sessionLike)) {
          if (ids.indexOf(extra) === -1) ids.push(extra);
        }
        for (const id of ids) {
          if (registeredIds.indexOf(id) !== -1) continue;
          registeredIds.push(id);
          service.setFunctionBank(id, bank);
          service.setEnabled(id, true);
          for (let step = 0; step < 4; step += 1) {
            assert.equal(
              service.recordIteration(id),
              null,
              'no AutoML call is allowed while pre-seeding iterations 1 through 4'
            );
          }
        }
        seeded = registeredIds.length > 0;
      }
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
    if (!result || !Array.isArray(result.requests)) return;
    assert.ok(result.requests.length >= 1, 'runTask must issue at least one model request');
    assert.ok(seeded, 'before(agent) must expose a session id so AutoML state can be registered before the real turn');

    const advanced = registeredIds.filter((id) => service.getSnapshot(id).iteration >= 5);
    assert.ok(advanced.length >= 1, 'a real session turn/end must advance the registered pre-seeded iteration to 5');
    if (advanced.length === 0) return;

    const trackedId = advanced[0];
    const snapshot = service.getSnapshot(trackedId);
    assert.ok(snapshot.iteration >= 5, 'real turn/end must advance the registered iteration past 4');
    assert.ok(snapshot.lastCall, 'the real turn/end must trigger the periodic AutoML call at iteration 5');
    const observedCall = snapshot.lastCall ? callWatcher.calls.find((entry) => entry.sessionId === trackedId && entry.callId === snapshot.lastCall.callId) : null;
    assert.ok(observedCall, 'the host event bus must receive the automlPeriodic/call event during the real turn');
    if (observedCall && snapshot.lastCall) {
      assert.equal(observedCall.iteration, 5, 'received real-turn call must report iteration 5');
      assert.equal(observedCall.trialsPerFunction, 24, 'received real-turn call must require 24 trials per function');
      assertSelected(assert, observedCall, [bank[1], bank[3], bank[2]], 'real-turn event payload');
    }
    if (snapshot.lastCall) {
      assert.equal(snapshot.lastCall.iteration, 5, 'periodic call from the real turn must be for iteration 5');
      assert.equal(snapshot.lastCall.sessionId, trackedId, 'periodic call must target the real task session');
      assert.equal(snapshot.lastCall.trialsPerFunction, 24, 'periodic call must require 24 trials per function');
      assert.ok(
        typeof snapshot.lastCall.callId === 'string' && snapshot.lastCall.callId.length > 0,
        'periodic call must have a non-empty callId'
      );
      assertSelected(
        assert,
        snapshot.lastCall,
        [
          bank[1],
          bank[3],
          bank[2]
        ],
        'real-turn integration selection'
      );
    }
  } finally {
    for (const id of registeredIds) {
      service.clearSession(id);
    }
    callWatcher.stop();
  }
}
