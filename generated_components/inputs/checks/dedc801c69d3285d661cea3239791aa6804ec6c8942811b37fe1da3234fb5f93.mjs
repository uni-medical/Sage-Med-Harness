export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(ctx && ctx.systemPrompt, 'systemPrompt service is required');
  const service = ctx.reflect.get('asyncStateRefresh');
  assert.ok(service, 'asyncStateRefresh service must be registered');
  assert.equal(typeof service.configure, 'function');
  assert.equal(typeof service.recordEvent, 'function');
  assert.equal(typeof service.read, 'function');
  assert.equal(typeof service.clear, 'function');
  assert.equal(typeof service.getStatus, 'function');

  const sessionId = 'runtime-check-' + globalThis.crypto.randomUUID();
  const observedReasonerInputs = [];
  const intervalMs = 20;
  const wait = function (ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  };

  // boundary/invalid path: non-empty string sessionId is required
  const invalidId = service.recordEvent('', { id: 'bad', type: 'synthetic/turn' });
  assert.equal(invalidId.ok, false, 'empty sessionId must be rejected');
  assert.equal(typeof invalidId.error, 'string');

  const invalidInterval = service.configure({ intervalMs: 0 });
  assert.equal(invalidInterval.ok, false, 'non-positive interval must be rejected');
  assert.ok(Array.isArray(invalidInterval.errors) && invalidInterval.errors.length > 0);

  try {
    // normal path: configure a host-supplied async reasoner and feed abstract events
    const configured = service.configure({
      active: true,
      intervalMs: intervalMs,
      reasoner: async function (input) {
        const last = input.events.length > 0 ? input.events[input.events.length - 1] : null;
        observedReasonerInputs.push(input.events.map(function (event) {
          return { id: event.id, type: event.type, sequence: event.sequence, keys: Object.keys(event).slice().sort() };
        }));
        return {
          sessionId: input.sessionId,
          eventCount: input.events.length,
          lastEventId: last ? last.id : null,
          previousVersion: input.version,
          marker: 'rev-v' + (input.version + 1)
        };
      }
    });
    assert.equal(configured.ok, true, JSON.stringify(configured));
    assert.deepEqual(configured.missing, []);

    const first = service.recordEvent(sessionId, {
      id: 'ev-a',
      type: 'synthetic/turn',
      text: 'must-not-be-retained',
      payload: { secret: 'x' }
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.scheduled, true, 'timer must be scheduled for active session');
    assert.deepEqual(
      { id: first.event.id, type: first.event.type, sequence: first.event.sequence },
      { id: 'ev-a', type: 'synthetic/turn', sequence: 1 }
    );
    assert.equal('text' in first.event, false, 'raw event content must be stripped');

    // wait for at least one periodic background refresh
    let afterOne = service.read(sessionId);
    const deadlineOne = Date.now() + 2000;
    while (Date.now() < deadlineOne && afterOne.version < 1) {
      await wait(intervalMs);
      afterOne = service.read(sessionId);
    }
    const freezeOne = service.configure({ active: false });
    assert.equal(freezeOne.ok, true, JSON.stringify(freezeOne));
    afterOne = service.read(sessionId);
    assert.equal(afterOne.ok, true, JSON.stringify(afterOne));
    assert.ok(afterOne.version >= 1, 'background refresh must revise state');
    assert.equal(afterOne.current.marker, 'rev-v' + afterOne.version);
    assert.equal(afterOne.current.eventCount, 1);
    assert.equal(afterOne.current.lastEventId, 'ev-a');
    assert.ok(observedReasonerInputs.length >= 1, 'background reasoner must receive abstract events');
    const observedFirst = observedReasonerInputs[observedReasonerInputs.length - 1];
    assert.deepEqual(
      observedFirst.map(function (event) { return event.keys; }),
      [['id', 'sequence', 'type']],
      'reasoner must receive only id, type and sequence'
    );
    assert.deepEqual(
      observedFirst.map(function (event) { return { id: event.id, type: event.type, sequence: event.sequence }; }),
      [{ id: 'ev-a', type: 'synthetic/turn', sequence: 1 }]
    );

    // second event in the same session must produce a newer version and keep the previous one
    const frozenSnap = afterOne.version;
    const beforeSecondText = await ctx.systemPrompt.assemble({ sessionId });
    const beforeSecond = JSON.stringify(beforeSecondText) ?? '';
    const second = service.recordEvent(sessionId, { id: 'ev-b', type: 'synthetic/turn' });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.scheduled, false, 'inactive plugin must not schedule refresh');
    const wakeTwo = service.configure({ active: true });
    assert.equal(wakeTwo.ok, true, JSON.stringify(wakeTwo));
    let afterTwo = service.read(sessionId);
    const deadlineTwo = Date.now() + 2000;
    while (Date.now() < deadlineTwo && afterTwo.version <= frozenSnap) {
      await wait(intervalMs);
      afterTwo = service.read(sessionId);
    }
    const freezeTwo = service.configure({ active: false });
    assert.equal(freezeTwo.ok, true, JSON.stringify(freezeTwo));
    afterTwo = service.read(sessionId);
    assert.ok(afterTwo.version > frozenSnap, 'subsequent events must trigger newer revision');
    assert.equal(afterTwo.current.eventCount, 2);
    assert.equal(afterTwo.current.lastEventId, 'ev-b');
    assert.equal(afterTwo.current.marker, 'rev-v' + afterTwo.version);
    assert.ok(afterTwo.previous && typeof afterTwo.previous === 'object', 'previous revision must be retained');
    assert.equal(afterTwo.previous.sessionId, sessionId);
    assert.equal(afterTwo.previous.marker, 'rev-v' + (afterTwo.version - 1));
    assert.equal(afterTwo.previous.previousVersion, afterTwo.version - 2);
    assert.ok(afterTwo.previous.eventCount === 1 || afterTwo.previous.eventCount === 2);
    assert.equal(afterTwo.previous.lastEventId, afterTwo.previous.eventCount === 1 ? 'ev-a' : 'ev-b');

    // subsequent read through the shared system-prompt path must show the new version
    const assembledTwo = await ctx.systemPrompt.assemble({ sessionId });
    const textTwo = JSON.stringify(assembledTwo) ?? '';
    assert.ok(textTwo.includes('[async-state-refresh]'), 'prompt must expose plugin section');
    assert.ok(textTwo.includes('version=' + afterTwo.version), 'prompt must contain the new version');
    assert.ok(beforeSecond.includes('version=' + afterOne.version), 'earlier prompt must have carried the older version');

    // per-session isolation: another session must not see this session's state
    const otherSession = service.read(sessionId + '-other');
    assert.equal(otherSession.ok, true);
    assert.equal(otherSession.exists, false);
    const assembledOther = await ctx.systemPrompt.assemble({ sessionId: sessionId + '-other' });
    assert.ok(!(JSON.stringify(assembledOther) ?? '').includes('rev-v' + afterTwo.version));

    // negative control: disable refresh, state must stay at previous version
    const stopped = service.configure({ active: false });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    const beforeStop = service.read(sessionId);
    const third = service.recordEvent(sessionId, { id: 'ev-c', type: 'synthetic/turn' });
    assert.equal(third.ok, true, JSON.stringify(third));
    assert.equal(third.scheduled, false, 'disabled plugin must not schedule refresh');
    await wait(intervalMs * 4);
    const afterStop = service.read(sessionId);
    assert.equal(afterStop.version, beforeStop.version, 'disabled plugin must keep previous version');
    assert.deepEqual(afterStop.current, beforeStop.current);
  } finally {
    service.clear(sessionId);
    service.clear(sessionId + '-other');
    service.configure({ active: false });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(ctx && ctx.systemPrompt, 'systemPrompt service is required');
  assert.ok(typeof runTask === 'function', 'runTask is required');
  const service = ctx.reflect.get('asyncStateRefresh');
  assert.ok(service, 'asyncStateRefresh service must be registered');
  assert.equal(typeof service.configure, 'function');

  const probeId = globalThis.crypto.randomUUID();
  const intervalMs = 20;
  const beforeStatus = service.getStatus();
  const usedTestReasoner = !beforeStatus.hasReasoner;
  const wait = function (ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  };

  try {
    if (usedTestReasoner) {
      const configured = service.configure({
        active: true,
        intervalMs: intervalMs,
        reasoner: async function (input) {
          const last = input.events.length > 0 ? input.events[input.events.length - 1] : null;
          return {
            probe: probeId,
            eventCount: input.events.length,
            lastEventId: last ? last.id : null,
            lastType: last ? last.type : null
          };
        }
      });
      assert.equal(configured.ok, true, JSON.stringify(configured));
    }
    service.configure({ active: true });

    let agentId = null;
    const result = await runTask({
      before: function (agent) {
        agentId = agent && typeof agent.id === 'string' ? agent.id : null;
      },
      prompt: 'Continue the conversation with a brief acknowledgement.',
      responses: ['Acknowledged.']
    });
    assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, 'at least one model request must occur');

    const turnStart = result.events.find(function (e) {
      return e.type === 'session/event' && e.data && e.data.event && e.data.event.type === 'turn/start';
    });
    const turnEnd = result.events.find(function (e) {
      return e.type === 'session/event' && e.data && e.data.event && e.data.event.type === 'turn/end';
    });
    assert.ok(turnStart || result.initialMessageId, 'conversation turn must be observable');

    const sessionId = agentId;
    assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'host session id must be observable');

    let current = service.read(sessionId);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && current.version < 1) {
      await wait(intervalMs);
      current = service.read(sessionId);
    }
    assert.equal(current.ok, true, JSON.stringify(current));
    assert.ok(current.version >= 1, 'conversation turn must lead to a background state revision');
    assert.ok(current.eventCount >= 1, 'host turn events must be recorded as abstract events');
    if (usedTestReasoner) {
      assert.equal(current.current.probe, probeId);
      assert.ok(current.current.lastType === 'turn/start' || current.current.lastType === 'turn/end' || typeof current.current.lastType === 'string');
    }
    const assembled = await ctx.systemPrompt.assemble({ sessionId: sessionId });
    const promptText = JSON.stringify(assembled) ?? '';
    assert.ok(promptText.includes('[async-state-refresh]'), 'assembled prompt must include shared state section');
    assert.ok(promptText.includes('version=' + current.version), 'assembled prompt must expose revised version');
  } finally {
    service.configure({ active: false });
    if (usedTestReasoner) {
      try {
        service.configure({
          active: beforeStatus.active,
          intervalMs: beforeStatus.intervalMs,
          reasoner: null
        });
      } catch (error) {
        void error;
      }
    } else {
      try {
        service.configure({ active: beforeStatus.active, intervalMs: beforeStatus.intervalMs });
      } catch (error) {
        void error;
      }
    }
  }
}
