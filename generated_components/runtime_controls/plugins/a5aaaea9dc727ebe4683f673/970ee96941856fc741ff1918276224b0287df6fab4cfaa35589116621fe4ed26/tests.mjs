// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  configToolName,
  triggerToolName,
  createInitialGateState,
  gateConfigProblem,
  validateTrigger,
  evaluateAlertGate,
} from './index.mjs';

const enabledConfig = { enabled: true, quietPeriodMs: 60000 };
const baseTrigger = { timestamp: 1800000000000, episodeId: 'episode-1', episodeOnGoing: true, topicInvolved: false };

test('positive', () => {
  const state0 = createInitialGateState();
  const first = evaluateAlertGate(state0, baseTrigger, enabledConfig);
  assert.equal(first.disposition, 'release');
  assert.equal(first.reason, null);
  assert.equal(first.nextState.lastReleaseTime, baseTrigger.timestamp);
  assert.equal(first.nextState.lastReleaseEpisodeId, baseTrigger.episodeId);
  const during = evaluateAlertGate(first.nextState, { ...baseTrigger, timestamp: baseTrigger.timestamp + 1000 }, enabledConfig);
  assert.equal(during.disposition, 'suppressed');
  assert.equal(during.reason, 'medAlertGate:suppressed:quiet-period');
  assert.equal(during.nextState.lastReleaseTime, baseTrigger.timestamp);
  assert.equal(during.nextState.lastReleaseEpisodeId, baseTrigger.episodeId);
  const topiced = evaluateAlertGate(state0, { ...baseTrigger, topicInvolved: true }, enabledConfig);
  assert.equal(topiced.disposition, 'suppressed');
  assert.equal(topiced.reason, 'medAlertGate:suppressed:topic');
  assert.equal(topiced.nextState.lastReleaseTime, null);
  const expired = evaluateAlertGate(first.nextState, { ...baseTrigger, timestamp: baseTrigger.timestamp + 60000 }, enabledConfig);
  assert.equal(expired.disposition, 'release');
  assert.equal(expired.nextState.lastReleaseTime, baseTrigger.timestamp + 60000);
});

test('negative', () => {
  const state0 = createInitialGateState();
  const first = evaluateAlertGate(state0, baseTrigger, enabledConfig);
  assert.equal(first.disposition, 'release');
  const disabled = evaluateAlertGate(first.nextState, { ...baseTrigger, timestamp: baseTrigger.timestamp + 1000, topicInvolved: true }, { enabled: false, quietPeriodMs: 60000 });
  assert.equal(disabled.disposition, 'release');
  assert.equal(disabled.reason, null);
  assert.equal(disabled.nextState.lastReleaseTime, baseTrigger.timestamp + 1000);
  const otherEpisode = evaluateAlertGate(first.nextState, { ...baseTrigger, timestamp: baseTrigger.timestamp + 1000, episodeId: 'episode-2' }, enabledConfig);
  assert.equal(otherEpisode.disposition, 'release');
  assert.equal(otherEpisode.nextState.lastReleaseEpisodeId, 'episode-2');
  const endedEpisode = evaluateAlertGate(first.nextState, { ...baseTrigger, timestamp: baseTrigger.timestamp + 1000, episodeOnGoing: false }, enabledConfig);
  assert.equal(endedEpisode.disposition, 'release');
  const fresh = evaluateAlertGate(state0, baseTrigger, enabledConfig);
  assert.equal(fresh.disposition, 'release');
});

test('quiet window boundaries and no suppression extension', () => {
  const state0 = { lastReleaseTime: 1000, lastReleaseEpisodeId: 'ep' };
  const config = { enabled: true, quietPeriodMs: 5000 };
  const atStart = evaluateAlertGate(state0, { timestamp: 1000, episodeId: 'ep', episodeOnGoing: true, topicInvolved: false }, config);
  assert.equal(atStart.disposition, 'suppressed');
  const atLimit = evaluateAlertGate(state0, { timestamp: 6000, episodeId: 'ep', episodeOnGoing: true, topicInvolved: false }, config);
  assert.equal(atLimit.disposition, 'release');
  assert.equal(atLimit.nextState.lastReleaseTime, 6000);
  const nearEnd = evaluateAlertGate(state0, { timestamp: 5999, episodeId: 'ep', episodeOnGoing: true, topicInvolved: false }, config);
  assert.equal(nearEnd.disposition, 'suppressed');
  const suppressed = evaluateAlertGate(state0, { timestamp: 2000, episodeId: 'ep', episodeOnGoing: true, topicInvolved: false }, config);
  const after = evaluateAlertGate(suppressed.nextState, { timestamp: 6000, episodeId: 'ep', episodeOnGoing: true, topicInvolved: false }, config);
  assert.equal(after.disposition, 'release');
});

test('missing or invalid config fails closed', () => {
  const state0 = createInitialGateState();
  const missing = evaluateAlertGate(state0, baseTrigger, null);
  assert.equal(missing.disposition, 'reject');
  assert.ok(missing.reason.includes('enabled'));
  assert.ok(missing.reason.includes('quietPeriodMs'));
  assert.equal(missing.nextState.lastReleaseTime, null);
  const zero = evaluateAlertGate(state0, baseTrigger, { enabled: true, quietPeriodMs: 0 });
  assert.equal(zero.disposition, 'reject');
  assert.ok(zero.reason.includes('quietPeriodMs'));
  const noWindow = evaluateAlertGate(state0, baseTrigger, { enabled: true });
  assert.equal(noWindow.disposition, 'reject');
  assert.equal(gateConfigProblem({ enabled: false, quietPeriodMs: 60000 }), null);
});

test('invalid inputs are rejected by validation', () => {
  const state0 = createInitialGateState();
  assert.throws(() => validateTrigger({ ...baseTrigger, timestamp: -1 }));
  assert.throws(() => validateTrigger({ ...baseTrigger, episodeId: '' }));
  assert.throws(() => validateTrigger({ ...baseTrigger, episodeOnGoing: 'yes' }));
  assert.throws(() => validateTrigger({ ...baseTrigger, topicInvolved: 1 }));
  assert.throws(() => evaluateAlertGate({ lastReleaseTime: 10, lastReleaseEpisodeId: null }, baseTrigger, enabledConfig));
  assert.equal(validateTrigger(baseTrigger), baseTrigger);
});

export async function runtimeCheck(ctx, assert) {
  const token = String(globalThis.crypto.randomUUID());
  const signal = new AbortController().signal;
  const call = async (name, args, id) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
      signal,
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit, 'missing batch result for ' + name);
    return hit.result;
  };
  const base = 1800000000000;
  const episode = token + '-episode';
  const config = await call(configToolName, { enabled: true, quietPeriodMs: 60000 }, token + '-config');
  assert.equal(config.isError, false, config.error?.message);
  assert.equal(config.value.ok, true);
  const first = await call(triggerToolName, { timestamp: base, episodeId: episode, episodeOnGoing: true, topicInvolved: false }, token + '-first');
  assert.equal(first.isError, false, first.error?.message);
  assert.equal(first.value.accepted, true);
  assert.equal(first.value.disposition, 'release');
  const blocked = await call(triggerToolName, { timestamp: base + 1000, episodeId: episode, episodeOnGoing: true, topicInvolved: false }, token + '-blocked');
  assert.equal(blocked.isError, true, JSON.stringify(blocked));
  const blockedMessage = typeof blocked.error === 'string' ? blocked.error : String(blocked.error?.message ?? '');
  assert.ok(blockedMessage.includes('suppressed:quiet-period'), blockedMessage);
  const after = await call(triggerToolName, { timestamp: base + 60000, episodeId: episode, episodeOnGoing: true, topicInvolved: false }, token + '-after');
  assert.equal(after.isError, false, after.error?.message);
  assert.equal(after.value.accepted, true);
  const topic = await call(triggerToolName, { timestamp: base + 61000, episodeId: episode + '-other', episodeOnGoing: true, topicInvolved: true }, token + '-topic');
  assert.equal(topic.isError, true, JSON.stringify(topic));
  const topicMessage = typeof topic.error === 'string' ? topic.error : String(topic.error?.message ?? '');
  assert.ok(topicMessage.includes('suppressed:topic'), topicMessage);
  const offConfig = await call(configToolName, { enabled: false, quietPeriodMs: 60000 }, token + '-off');
  assert.equal(offConfig.isError, false, offConfig.error?.message);
  const disabled = await call(triggerToolName, { timestamp: base + 62000, episodeId: episode, episodeOnGoing: true, topicInvolved: true }, token + '-disabled');
  assert.equal(disabled.isError, false, disabled.error?.message);
  assert.equal(disabled.value.accepted, true);
  const finalConfig = await call(configToolName, { enabled: true, quietPeriodMs: 60000 }, token + '-final-config');
  assert.equal(finalConfig.isError, false, finalConfig.error?.message);
}
