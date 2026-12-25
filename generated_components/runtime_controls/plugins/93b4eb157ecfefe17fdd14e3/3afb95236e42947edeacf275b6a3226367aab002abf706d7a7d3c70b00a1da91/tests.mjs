// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectResponder, resolveTurnDecision, serviceName } from './index.mjs';

test('positive', () => {
  const dominant = resolveTurnDecision({
    enabled: true,
    event: {
      type: 'turn/end',
      data: {
        gazeDurations: [
          { agentId: 'older-agent', seconds: 4.25 },
          { agentId: 'younger-agent', seconds: 2.0 },
        ],
        random: 0.99,
        utterance: 'synthetic utterance',
      },
    },
  });
  assert.equal(dominant.triggered, true, 'rule must trigger on a user turn end with gaze state');
  assert.equal(dominant.selectedAgentId, 'older-agent');
  assert.equal(dominant.mode, 'gaze-dominant');
  assert.equal(dominant.randomUsed, false);

  const nearTieFirst = resolveTurnDecision({
    enabled: true,
    event: {
      type: 'turn/end',
      data: {
        gazeDurations: [
          { agentId: 'older-agent', seconds: 2.2 },
          { agentId: 'younger-agent', seconds: 1.7 },
        ],
        random: 0.1,
      },
    },
  });
  assert.equal(nearTieFirst.triggered, true);
  assert.equal(nearTieFirst.mode, 'random');
  assert.equal(nearTieFirst.selectedAgentId, 'older-agent');
  assert.equal(nearTieFirst.randomUsed, true);

  const nearTieSecond = resolveTurnDecision({
    enabled: true,
    event: {
      type: 'turn/end',
      data: {
        gazeDurations: [
          { agentId: 'older-agent', seconds: 2.2 },
          { agentId: 'younger-agent', seconds: 1.7 },
        ],
        random: 0.9,
      },
    },
  });
  assert.equal(nearTieSecond.triggered, true);
  assert.equal(nearTieSecond.mode, 'random');
  assert.equal(nearTieSecond.selectedAgentId, 'younger-agent');
});

test('negative', () => {
  let gazeReads = 0;
  let randomReads = 0;
  const guardedData = {};
  Object.defineProperty(guardedData, 'gazeDurations', {
    enumerable: true,
    get() {
      gazeReads += 1;
      throw new Error('must not read gaze while disabled');
    },
  });
  Object.defineProperty(guardedData, 'random', {
    enumerable: true,
    get() {
      randomReads += 1;
      throw new Error('must not read random while disabled');
    },
  });

  const disabled = resolveTurnDecision({
    enabled: false,
    event: { type: 'turn/end', data: guardedData },
  });
  assert.equal(disabled.triggered, false);
  assert.equal(disabled.code, 'disabled');
  assert.equal(disabled.selectedAgentId, undefined, 'disabled rule must not choose a responder');
  assert.equal(gazeReads, 0, 'disabled rule must not read synthetic gaze durations');
  assert.equal(randomReads, 0, 'disabled rule must not touch host random source');

  const notTurnEnd = resolveTurnDecision({
    enabled: true,
    event: { type: 'turn/start', data: guardedData },
  });
  assert.equal(notTurnEnd.triggered, false);
  assert.equal(notTurnEnd.code, 'not-turn-end');
  assert.equal(gazeReads, 0, 'non turn/end event must not read gaze state');
  assert.equal(notTurnEnd.selectedAgentId, undefined);
});

test('threshold boundaries', () => {
  const atOneSecond = selectResponder({
    candidates: [
      { agentId: 'a', seconds: 5 },
      { agentId: 'b', seconds: 4 },
    ],
    random: 0.99,
  });
  assert.equal(atOneSecond.ok, true);
  assert.equal(atOneSecond.mode, 'gaze-dominant');
  assert.equal(atOneSecond.selectedAgentId, 'a');
  assert.equal(atOneSecond.randomUsed, false);

  const justUnderOne = selectResponder({
    candidates: [
      { agentId: 'a', seconds: 5 },
      { agentId: 'b', seconds: 4.0001 },
    ],
    random: 0.99,
  });
  assert.equal(justUnderOne.ok, true);
  assert.equal(justUnderOne.mode, 'random');
  assert.equal(justUnderOne.selectedAgentId, 'b', 'just under 1 second must use the random branch, not fixed bias');

  const exactlyTied = selectResponder({
    candidates: [
      { agentId: 'a', seconds: 2 },
      { agentId: 'b', seconds: 2 },
    ],
    random: 0.01,
  });
  assert.equal(exactlyTied.ok, true);
  assert.equal(exactlyTied.mode, 'random');
  assert.equal(exactlyTied.selectedAgentId, 'a');
  assert.equal(exactlyTied.gazeLeaderId, null);
});

test('random source rules', () => {
  let calls = 0;
  const dominant = selectResponder({
    candidates: [
      { agentId: 'a', seconds: 5 },
      { agentId: 'b', seconds: 1 },
    ],
    random: () => {
      calls += 1;
      throw new Error('random must not be drawn for a dominant gaze');
    },
  });
  assert.equal(dominant.ok, true);
  assert.equal(dominant.selectedAgentId, 'a');
  assert.equal(calls, 0, 'random source must stay untouched when gaze lead is at least 1 second');

  calls = 0;
  const halfDraw = selectResponder({
    candidates: [
      { agentId: 'a', seconds: 2.2 },
      { agentId: 'b', seconds: 1.7 },
    ],
    random: () => {
      calls += 1;
      return 0.5;
    },
  });
  assert.equal(halfDraw.ok, true);
  assert.equal(halfDraw.mode, 'random');
  assert.equal(halfDraw.selectedAgentId, 'b');
  assert.equal(halfDraw.randomValue, 0.5);
  assert.equal(calls, 1);

  const near = [
    { agentId: 'a', seconds: 2.2 },
    { agentId: 'b', seconds: 1.7 },
  ];
  const missing = selectResponder({ candidates: near });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'missing-random-source');

  const invalidDraws = [-0.01, 1, NaN, 1 / 0, '0.5', null];
  for (const random of invalidDraws) {
    const result = selectResponder({ candidates: near, random });
    assert.equal(result.ok, false, 'invalid random draw must stop selection: ' + String(random));
  }

  const thrown = selectResponder({
    candidates: near,
    random: () => {
      throw new Error('synthetic random failure');
    },
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.code, 'random-source-failed');
});

test('invalid gaze inputs', () => {
  const invalidCases = [
    [],
    [{ agentId: 'a', seconds: 1 }],
    [{ agentId: 'a', seconds: 1 }, { agentId: 'a', seconds: 2 }],
    [{ agentId: 'a', seconds: -1 }, { agentId: 'b', seconds: 2 }],
    [{ agentId: 'a', seconds: NaN }, { agentId: 'b', seconds: 2 }],
    [{ agentId: 'a', seconds: 1 / 0 }, { agentId: 'b', seconds: 2 }],
    [{ agentId: '', seconds: 1 }, { agentId: 'b', seconds: 2 }],
    [{ agentId: 'a', seconds: 1 }, { agentId: 'b', seconds: 2 }, { agentId: 'c', seconds: 3 }],
  ];
  for (const candidates of invalidCases) {
    const result = selectResponder({ candidates, random: 0.2 });
    assert.equal(result.ok, false, 'invalid candidates must be rejected');
  }
  const fromMap = selectResponder({
    candidates: { older: 3.2, young: 1.0 },
    random: 0.99,
  });
  assert.equal(fromMap.ok, true);
  assert.equal(fromMap.mode, 'gaze-dominant');
  assert.equal(fromMap.selectedAgentId, 'older');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(serviceName);
  assert.ok(service && typeof service.applyGazeState === 'function', 'gaze selection service must be registered');
  assert.ok(typeof service.setEnabled === 'function' && typeof service.isEnabled === 'function', 'enable control must exist');
  const previousEnabled = service.isEnabled();
  const suffix = globalThis.crypto.randomUUID();
  const agentIdA = 'gazeCheckA-' + suffix;
  const agentIdB = 'gazeCheckB-' + suffix;
  const sessionId = 'gazeCheckSession-' + suffix;
  const nearSessionId = sessionId + '-near';
  const blockedSessionId = sessionId + '-blocked';
  let createdA = null;
  let createdB = null;

  const releaseHandle = async (handle) => {
    if (handle && typeof handle.dispose === 'function') {
      try {
        await handle.dispose();
      } catch (error) {
        void error;
      }
    }
  };

  try {
    service.setEnabled(true);
    createdA = await ctx.agents.create({ sessionId: agentIdA });
    createdB = await ctx.agents.create({ sessionId: agentIdB });
    await Promise.resolve();
    await Promise.resolve();

    const utterance = 'synthetic-utterance-' + suffix;
    const positive = await service.applyGazeState({
      sessionId,
      eventData: {
        gazeDurations: [
          { agentId: agentIdA, seconds: 3.75 },
          { agentId: agentIdB, seconds: 1.25 },
        ],
        random: 0.95,
        utterance,
      },
    });
    assert.equal(positive.triggered, true, 'gaze state must trigger responder selection');
    assert.equal(positive.selectedAgentId, agentIdA, 'agent with longer gaze must be selected');
    assert.equal(positive.mode, 'gaze-dominant');
    assert.equal(positive.scheduled, true, positive.code ?? positive.message ?? 'real Agent.followup was not scheduled');
    assert.equal(positive.action, 'followup');
    const stored = service.getLastResult(sessionId);
    assert.ok(stored, 'decision must be recorded for the session');
    assert.equal(stored.selectedAgentId, agentIdA);

    const near = await service.applyGazeState({
      sessionId: nearSessionId,
      eventData: {
        gazeDurations: [
          { agentId: agentIdA, seconds: 2.3 },
          { agentId: agentIdB, seconds: 1.9 },
        ],
        random: 0.9,
        utterance,
      },
    });
    assert.equal(near.triggered, true);
    assert.equal(near.mode, 'random');
    assert.equal(near.selectedAgentId, agentIdB, 'host-provided random draw 0.9 must select the second candidate');
    assert.equal(near.scheduled, true, near.code ?? near.message ?? 'randomly selected agent must be scheduled');
    assert.equal(near.action, 'followup');

    service.setEnabled(false);
    assert.equal(service.isEnabled(), false);
    let gazeAccessed = false;
    const blockedData = { utterance, random: 0.7 };
    Object.defineProperty(blockedData, 'gazeDurations', {
      enumerable: true,
      get() {
        gazeAccessed = true;
        throw new Error('gaze must not be read while disabled');
      },
    });
    const blocked = await service.applyGazeState({ sessionId: blockedSessionId, eventData: blockedData });
    assert.equal(gazeAccessed, false, 'disabled rule must not read synthetic gaze state');
    assert.equal(blocked.triggered, false);
    assert.equal(blocked.code, 'disabled');
    assert.equal(blocked.action, undefined, 'disabled rule must not invoke Agent.followup');
  } finally {
    if (service && typeof service.setEnabled === 'function') {
      try {
        service.setEnabled(previousEnabled);
      } catch (error) {
        void error;
      }
    }
    await releaseHandle(createdA);
    await releaseHandle(createdB);
  }
}
