// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateConfig,
  makeSessionState,
  reduceTurnEnd,
  setConclusiveStatus
} from './index.mjs';

test('positive', () => {
  const cfg = validateConfig({
    maxInteractionRounds: 2,
    conclusionPrompt: 'Generate the best possible diagnosis with the available information.'
  });
  assert.equal(cfg.ok, true);
  const first = reduceTurnEnd(makeSessionState(), cfg.maxInteractionRounds);
  assert.equal(first.action, 'none');
  assert.deepEqual(first.state, { round: 1, conclusive: false, phase: 'running' });
  const forced = reduceTurnEnd(first.state, cfg.maxInteractionRounds);
  assert.equal(forced.action, 'force');
  assert.deepEqual(forced.state, { round: 2, conclusive: false, phase: 'forcing' });
  const ended = reduceTurnEnd(forced.state, cfg.maxInteractionRounds);
  assert.equal(ended.action, 'end');
  assert.deepEqual(ended.state, { round: 2, conclusive: false, phase: 'ended' });
});

test('negative', () => {
  const below = reduceTurnEnd(makeSessionState(), 3);
  assert.equal(below.action, 'none');
  assert.deepEqual(below.state, { round: 1, conclusive: false, phase: 'running' });
  const conclusive = setConclusiveStatus({ round: 2, conclusive: false, phase: 'running' }, true);
  const atMax = reduceTurnEnd(conclusive, 3);
  assert.equal(atMax.action, 'none');
  assert.deepEqual(atMax.state, { round: 3, conclusive: true, phase: 'running' });
  const ended = reduceTurnEnd({ round: 3, conclusive: false, phase: 'ended' }, 3);
  assert.equal(ended.action, 'none');
  assert.equal(ended.state.phase, 'ended');
});

test('config-validation', () => {
  const ok = validateConfig({ maxInteractionRounds: 2, conclusionPrompt: '  Diagnose with existing data.  ' });
  assert.equal(ok.ok, true);
  assert.equal(ok.maxInteractionRounds, 2);
  assert.equal(ok.conclusionPrompt, '  Diagnose with existing data.  ');
  const missing = validateConfig({});
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.errors, ['missing:maxInteractionRounds', 'missing:conclusionPrompt']);
  const badMax = validateConfig({ maxInteractionRounds: 0, conclusionPrompt: 'x' });
  assert.equal(badMax.ok, false);
  assert.deepEqual(badMax.errors, ['invalid:maxInteractionRounds']);
  const badPrompt = validateConfig({ maxInteractionRounds: 1, conclusionPrompt: '   ' });
  assert.equal(badPrompt.ok, false);
  assert.deepEqual(badPrompt.errors, ['invalid:conclusionPrompt']);
});

test('boundary-max-one', () => {
  const forced = reduceTurnEnd(makeSessionState(), 1);
  assert.equal(forced.action, 'force');
  assert.equal(forced.state.round, 1);
  assert.equal(forced.state.phase, 'forcing');
});

test('invalid-state-and-arguments', () => {
  assert.throws(() => reduceTurnEnd(makeSessionState(), 0), TypeError);
  assert.throws(() => reduceTurnEnd({ round: -1, conclusive: false, phase: 'running' }, 2), TypeError);
  assert.throws(() => reduceTurnEnd({ round: 0, conclusive: false, phase: 'other' }, 2), TypeError);
  assert.throws(() => setConclusiveStatus(makeSessionState(), 'yes'), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  const api = ctx.reflect.get('maxRoundForcedConclusion');
  assert.ok(api, 'maxRoundForcedConclusion service is not registered');
  let status = api.getStatus();
  assert.equal(status.plugin, 'max-round-forced-conclusion');
  if (!status.ready) {
    const configured = api.configure({
      maxInteractionRounds: 3,
      conclusionPrompt: 'Using only the available information, generate the best possible diagnosis.'
    });
    assert.equal(configured.ok, true);
    status = api.getStatus();
  }
  assert.equal(status.ready, true);
  const max = status.maxInteractionRounds;
  assert.ok(Number.isInteger(max) && max >= 1);

  const tag = globalThis.crypto.randomUUID();
  const created = [];
  const makeAgent = async (label) => {
    const sessionId = 'max-round-forced-conclusion-' + label + '-' + tag;
    const handle = await ctx.agents.create({ sessionId });
    assert.ok(handle && handle.agent, 'agent creation failed');
    created.push({ handle, sessionId });
    await Promise.resolve();
    return { sessionId, agent: handle.agent };
  };

  try {
    const below = await makeAgent('below');
    const belowInit = api.getState(below.sessionId);
    assert.equal(belowInit.found, true);
    assert.equal(belowInit.round, 0);
    if (max > 1) {
      const belowRound = api.reportInteractionRound(below.sessionId);
      assert.equal(belowRound.action, 'none');
      assert.equal(belowRound.round, 1);
      const belowState = api.getState(below.sessionId);
      assert.equal(belowState.round, 1);
      assert.equal(belowState.phase, 'running');
    }

    const conclusive = await makeAgent('conclusive');
    const marked = api.markConclusive(conclusive.sessionId, true);
    assert.equal(marked.conclusive, true);
    assert.equal(marked.tracked, false);
    for (let i = 0; i < max; i = i + 1) {
      const ignored = api.reportInteractionRound(conclusive.sessionId);
      assert.equal(ignored.action, 'none');
    }

    const positive = await makeAgent('positive');
    const positiveInit = api.getState(positive.sessionId);
    assert.equal(positiveInit.found, true);
    for (let i = 1; i < max; i = i + 1) {
      const beforeLimit = api.reportInteractionRound(positive.sessionId);
      assert.equal(beforeLimit.action, 'none');
    }
    const forced = api.reportInteractionRound(positive.sessionId);
    assert.equal(forced.action, 'force');
    assert.equal(forced.phase, 'forcing');
    const during = api.getState(positive.sessionId);
    assert.equal(during.found, true);
    assert.equal(during.phase, 'forcing');
    const ended = api.reportInteractionRound(positive.sessionId);
    assert.equal(ended.action, 'end');
    assert.equal(ended.ended, true);
    assert.equal(api.getState(positive.sessionId).found, false);
  } finally {
    for (const item of created) {
      try {
        api.clearSession(item.sessionId);
      } catch (err) {}
      try {
        const cancel = item.handle.agent && item.handle.agent.cancel;
        if (typeof cancel === 'function') {
          const result = item.handle.agent.cancel();
          if (result && typeof result.then === 'function') {
            await Promise.resolve(result);
          }
        }
      } catch (err) {}
      try {
        if (typeof item.handle.dispose === 'function') {
          await item.handle.dispose();
        }
      } catch (err) {}
    }
  }
}
