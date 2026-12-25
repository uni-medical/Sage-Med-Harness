export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('gazeBasedResponderSelection');
  assert.ok(service, 'gazeBasedResponderSelection service must be registered');
  assert.equal(typeof service.applyGazeState, 'function', 'applyGazeState must be exposed');
  assert.equal(typeof service.setEnabled, 'function', 'setEnabled must be exposed');
  assert.equal(typeof service.isEnabled, 'function', 'isEnabled must be exposed');
  assert.equal(typeof service.getLastResult, 'function', 'getLastResult must be exposed');

  const previousEnabled = service.isEnabled();
  const suffix = globalThis.crypto.randomUUID();
  const olderId = 'gaze-runtime-older-' + suffix;
  const youngerId = 'gaze-runtime-younger-' + suffix;
  let olderHandle = null;
  let youngerHandle = null;

  async function releaseHandle(handle) {
    if (handle && typeof handle.dispose === 'function') {
      try {
        await handle.dispose();
      } catch (error) {
        void error;
      }
    }
  }

  try {
    service.setEnabled(true);
    assert.equal(service.isEnabled(), true, 'service must report enabled after enabling');

    olderHandle = await ctx.agents.create({ sessionId: olderId }); const received = []; const spyAgent = (id, handle) => { const agent = handle?.agent; assert.ok(agent && typeof agent.followup === 'function', 'created agent must expose followup'); const original = agent.followup.bind(agent); agent.followup = (message) => { received.push({ id, message }); return original(message); }; };
    youngerHandle = await ctx.agents.create({ sessionId: youngerId }); spyAgent(olderId, olderHandle); spyAgent(youngerId, youngerHandle);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const utterance = 'synthetic-runtime-utterance-' + suffix; const assertReceived = (agentId, text) => { assert.equal(received.length, 1, 'exactly one followup call must be received for this turn'); assert.equal(received[0].id, agentId, 'followup must be delivered to the selected agent'); assert.equal(received[0].message?.role, 'user', 'followup message role must be user'); assert.equal(received[0].message?.source?.kind, 'user', 'followup message source must be user'); const content = received[0].message?.content; const textParts = (Array.isArray(content) ? content : []).filter(part => part && part.type === 'text').map(part => part.text).join(''); assert.equal(textParts, text, 'followup must carry the user utterance'); };

    // Synthetic gaze: older 4.2s, younger 2.2s -> difference 2.0s >= 1s -> older responds.
    const dominantOlder = await service.applyGazeState({
      sessionId: 'gaze-runtime-dominant-older-' + suffix,
      eventData: {
        gazeDurations: [
          { agentId: olderId, seconds: 4.2 },
          { agentId: youngerId, seconds: 2.2 },
        ],
        utterance,
      },
    });
    assert.equal(dominantOlder.triggered, true, 'turn/end gaze state must trigger selection');
    assert.equal(dominantOlder.selectedAgentId, olderId, 'longer-gazed older agent must be selected');
    assert.equal(dominantOlder.mode, 'gaze-dominant');
    assert.equal(dominantOlder.randomUsed, false);
    assert.equal(dominantOlder.scheduled, true, dominantOlder.code ?? dominantOlder.message ?? 'followup must be scheduled');
    assert.equal(dominantOlder.action, 'followup'); assertReceived(olderId, utterance); received.length = 0;
    const storedOlder = service.getLastResult('gaze-runtime-dominant-older-' + suffix);
    assert.ok(storedOlder, 'last result must be recorded for the session');
    assert.equal(storedOlder.selectedAgentId, olderId);

    // Synthetic boundary: older 4s, younger 5s -> difference exactly 1s -> younger responds.
    const exactOne = await service.applyGazeState({
      sessionId: 'gaze-runtime-exact-one-' + suffix,
      eventData: {
        gazeDurations: [
          { agentId: olderId, seconds: 4 },
          { agentId: youngerId, seconds: 5 },
        ],
        utterance,
      },
    });
    assert.equal(exactOne.triggered, true);
    assert.equal(exactOne.mode, 'gaze-dominant', 'difference of exactly 1 second must use the dominant branch');
    assert.equal(exactOne.selectedAgentId, youngerId, 'exact 1s lead must select the leader, here younger');
    assert.equal(exactOne.randomUsed, false);
    assert.equal(exactOne.scheduled, true, exactOne.code ?? exactOne.message ?? 'followup must be scheduled');
    assert.equal(exactOne.action, 'followup'); assertReceived(youngerId, utterance); received.length = 0;

    // Object-map form of gazeDurations: older 1.2s, younger 3.0s -> difference 1.8s -> younger.
    const mapDominant = await service.applyGazeState({
      sessionId: 'gaze-runtime-map-dominant-' + suffix,
      eventData: {
        gazeDurations: {
          [olderId]: 1.2,
          [youngerId]: 3.0,
        },
        utterance,
      },
    });
    assert.equal(mapDominant.triggered, true);
    assert.equal(mapDominant.mode, 'gaze-dominant');
    assert.equal(mapDominant.selectedAgentId, youngerId);
    assert.equal(mapDominant.scheduled, true, mapDominant.code ?? mapDominant.message ?? 'followup must be scheduled');
    assert.equal(mapDominant.action, 'followup'); assertReceived(youngerId, utterance); received.length = 0;

    // Synthetic near tie: older 3.0s, younger 2.1s -> difference 0.9s < 1s.
    // Host random 0.9 must select the second candidate (younger), not the slight gaze leader.
    const nearRandomSecond = await service.applyGazeState({
      sessionId: 'gaze-runtime-near-random-' + suffix,
      eventData: {
        gazeDurations: [
          { agentId: olderId, seconds: 3.0 },
          { agentId: youngerId, seconds: 2.1 },
        ],
        random: 0.9,
        utterance,
      },
    });
    assert.equal(nearRandomSecond.triggered, true);
    assert.equal(nearRandomSecond.mode, 'random', 'difference under 1 second must use the random branch');
    assert.equal(nearRandomSecond.randomUsed, true);
    assert.equal(nearRandomSecond.selectedAgentId, youngerId, 'random draw 0.9 must select the second candidate');
    assert.equal(nearRandomSecond.scheduled, true, nearRandomSecond.code ?? nearRandomSecond.message ?? 'followup must be scheduled');
    assert.equal(nearRandomSecond.action, 'followup'); assertReceived(youngerId, utterance); received.length = 0;

    // Exact tie: 2.0s each. Random 0.1 selects the first candidate (older).
    const tieFirst = await service.applyGazeState({
      sessionId: 'gaze-runtime-tie-first-' + suffix,
      eventData: {
        gazeDurations: [
          { agentId: olderId, seconds: 2 },
          { agentId: youngerId, seconds: 2 },
        ],
        random: 0.1,
        utterance,
      },
    });
    assert.equal(tieFirst.triggered, true);
    assert.equal(tieFirst.mode, 'random');
    assert.equal(tieFirst.gazeLeaderId, null);
    assert.equal(tieFirst.selectedAgentId, olderId, 'random draw 0.1 must select the first candidate');
    assert.equal(tieFirst.scheduled, true, tieFirst.code ?? tieFirst.message ?? 'followup must be scheduled');
    assert.equal(tieFirst.action, 'followup'); assertReceived(olderId, utterance); received.length = 0;

    // Exact tie with the opposite random draw: 0.9 selects the second candidate (younger).
    const tieSecond = await service.applyGazeState({
      sessionId: 'gaze-runtime-tie-second-' + suffix,
      eventData: {
        gazeDurations: [
          { agentId: olderId, seconds: 2 },
          { agentId: youngerId, seconds: 2 },
        ],
        random: 0.9,
        utterance,
      },
    });
    assert.equal(tieSecond.triggered, true);
    assert.equal(tieSecond.mode, 'random');
    assert.equal(tieSecond.selectedAgentId, youngerId, 'random draw 0.9 must select the second candidate');
    assert.equal(tieSecond.scheduled, true, tieSecond.code ?? tieSecond.message ?? 'followup must be scheduled');
    assert.equal(tieSecond.action, 'followup'); assertReceived(youngerId, utterance); received.length = 0;

    // Reject path: near tie without a host random source must stop, not guess a default side.
    const missingRandom = await service.applyGazeState({
      sessionId: 'gaze-runtime-missing-random-' + suffix,
      eventData: {
        gazeDurations: [
          { agentId: olderId, seconds: 3.0 },
          { agentId: youngerId, seconds: 2.5 },
        ],
        utterance,
      },
    });
    assert.equal(missingRandom.triggered, false);
    assert.equal(missingRandom.code, 'missing-random-source');
    assert.equal(missingRandom.scheduled, false);
    assert.equal(missingRandom.selectedAgentId, undefined, 'missing random must not choose a responder'); assert.equal(received.length, 0, 'missing random must not deliver any followup');

    // Reject path: invalid duplicate gaze candidates must stop selection.
    const invalidCandidates = await service.applyGazeState({
      sessionId: 'gaze-runtime-invalid-' + suffix,
      eventData: {
        gazeDurations: [
          { agentId: olderId, seconds: 2 },
          { agentId: olderId, seconds: 1 },
        ],
        random: 0.2,
        utterance,
      },
    });
    assert.equal(invalidCandidates.triggered, false);
    assert.equal(invalidCandidates.code, 'duplicate-gaze-agent');
    assert.equal(invalidCandidates.scheduled, false);
    assert.equal(invalidCandidates.selectedAgentId, undefined); assert.equal(received.length, 0, 'invalid gaze candidates must not deliver any followup');

    // Reject path: gaze leader is known, but no utterance exists for followup.
    const missingUtterance = await service.applyGazeState({
      sessionId: 'gaze-runtime-missing-utterance-' + suffix,
      eventData: {
        gazeDurations: [
          { agentId: olderId, seconds: 4.2 },
          { agentId: youngerId, seconds: 2.2 },
        ],
      },
    });
    assert.equal(missingUtterance.triggered, true);
    assert.equal(missingUtterance.selectedAgentId, olderId);
    assert.equal(missingUtterance.scheduled, false, 'missing utterance must prevent followup');
    assert.equal(missingUtterance.code, 'missing-utterance');
    assert.equal(missingUtterance.action, undefined); assert.equal(received.length, 0, 'missing utterrance must not deliver any followup');

    // Negative control: disabled rule must not read gaze state or choose a responder.
    service.setEnabled(false);
    assert.equal(service.isEnabled(), false);
    let gazeAccessed = false;
    const blockedData = { utterance, random: 0.7 };
    Object.defineProperty(blockedData, 'gazeDurations', {
      enumerable: true,
      get() {
        gazeAccessed = true;
        throw new Error('gazeDurations must not be read while disabled');
      },
    });
    const disabledResult = await service.applyGazeState({
      sessionId: 'gaze-runtime-disabled-' + suffix,
      eventData: blockedData,
    });
    assert.equal(gazeAccessed, false, 'disabled rule must not read synthetic gaze state');
    assert.equal(disabledResult.triggered, false);
    assert.equal(disabledResult.code, 'disabled');
    assert.equal(disabledResult.scheduled, false);
    assert.equal(disabledResult.selectedAgentId, undefined, 'disabled rule must not choose a responder');
    assert.equal(disabledResult.action, undefined, 'disabled rule must not invoke followup'); assert.equal(received.length, 0, 'disabled rule must not deliver any followup');
  } finally {
    if (service && typeof service.setEnabled === 'function') {
      try {
        service.setEnabled(previousEnabled);
      } catch (error) {
        void error;
      }
    }
    await releaseHandle(olderHandle);
    await releaseHandle(youngerHandle);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('gazeBasedResponderSelection');
  assert.ok(service, 'gazeBasedResponderSelection service must be registered');
  assert.equal(typeof service.applyGazeState, 'function', 'applyGazeState must be exposed');

  const previousEnabled = service.isEnabled();
  const suffix = globalThis.crypto.randomUUID();
  const agentAId = 'gaze-integration-a-' + suffix;
  const agentBId = 'gaze-integration-b-' + suffix;
  let handleA = null;
  let handleB = null;

  async function releaseHandle(handle) {
    if (handle && typeof handle.dispose === 'function') {
      try {
        await handle.dispose();
      } catch (error) {
        void error;
      }
    }
  }

  try {
    service.setEnabled(true);
    const taskPrompt = 'Please reply with one concise confirmation for integration check ' + suffix;
    const result = await runTask({
      prompt: taskPrompt,
      responses: ['Integration check confirmed.'],
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
    assert.ok(result.requests.length >= 1, 'real Agent turn must produce at least one request');
    assert.ok(result.requests[0] && Array.isArray(result.requests[0].messages), 'first request must carry messages');
    assert.ok(result.requests[0].messages.length >= 1, 'first request must contain messages');

    handleA = await ctx.agents.create({ sessionId: agentAId });
    handleB = await ctx.agents.create({ sessionId: agentBId });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const utterance = 'integration-synthetic-utterance-' + suffix;
    const dominantSessionId = 'gaze-integration-dominant-' + suffix;
    // Synthetic gaze: A 3.0s, B 1.8s -> difference 1.2s >= 1s -> A responds.
    const dominant = await service.applyGazeState({
      sessionId: dominantSessionId,
      eventData: {
        gazeDurations: [
          { agentId: agentAId, seconds: 3.0 },
          { agentId: agentBId, seconds: 1.8 },
        ],
        utterance,
      },
    });
    assert.equal(dominant.triggered, true, 'real host integration must trigger gaze selection');
    assert.equal(dominant.mode, 'gaze-dominant');
    assert.equal(dominant.selectedAgentId, agentAId, 'longer-gazed agent A must be selected');
    assert.equal(dominant.scheduled, true, dominant.code ?? dominant.message ?? 'followup must be scheduled');
    assert.equal(dominant.action, 'followup');
    const stored = service.getLastResult(dominantSessionId);
    assert.ok(stored, 'last result must be recorded in integration context');
    assert.equal(stored.selectedAgentId, agentAId);

    // Near tie in integration context: A 2.2s, B 1.7s -> difference 0.5s < 1s.
    // Host random 0.8 must select the second candidate (B).
    const near = await service.applyGazeState({
      sessionId: 'gaze-integration-near-' + suffix,
      eventData: {
        gazeDurations: [
          { agentId: agentAId, seconds: 2.2 },
          { agentId: agentBId, seconds: 1.7 },
        ],
        random: 0.8,
        utterance,
      },
    });
    assert.equal(near.triggered, true);
    assert.equal(near.mode, 'random');
    assert.equal(near.selectedAgentId, agentBId, 'random draw 0.8 must select the second candidate');
    assert.equal(near.scheduled, true, near.code ?? near.message ?? 'followup must be scheduled');
    assert.equal(near.action, 'followup');
  } finally {
    if (service && typeof service.setEnabled === 'function') {
      try {
        service.setEnabled(previousEnabled);
      } catch (error) {
        void error;
      }
    }
    await releaseHandle(handleA);
    await releaseHandle(handleB);
  }
}
