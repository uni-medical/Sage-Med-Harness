// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  normalizeConfig,
  createEpisodeState,
  ingestEpisode,
  createEpisodeTerminationController,
  eventToInput,
} from './index.mjs';

test('exports and configuration validation', () => {
  assert.equal(name, 'episode-termination-control');
  assert.equal(Array.isArray(inject), true);
  assert.equal(inject.length, 0);
  const defaults = normalizeConfig({});
  assert.equal(defaults.active, true);
  assert.equal(defaults.maxTurns, 6);
  assert.equal(defaults.maxTokens, null);
  assert.equal(defaults.missing.length, 1);
  assert.equal(defaults.missing[0], 'maxTokens');
  assert.throws(() => normalizeConfig({ active: 'yes' }));
  assert.throws(() => normalizeConfig({ maxTurns: 0 }));
  assert.throws(() => normalizeConfig({ maxTokens: -1 }));
});

test('positive', () => {
  const controller = createEpisodeTerminationController({ maxTurns: 6, maxTokens: 100 });
  const out1 = controller.ingest('positive-episode', { kind: 'tool-call', tokens: 5 });
  assert.equal(out1.terminated, false);
  assert.equal(out1.allowToolCall, true);
  const finalOut = controller.ingest('positive-episode', { kind: 'final-answer', answer: '最终答案', tokens: 5 });
  assert.equal(finalOut.terminated, true);
  assert.equal(finalOut.reason, 'final-answer');
  assert.equal(finalOut.allowToolCall, false);
  assert.equal(finalOut.state.answer, '最终答案');
  const denied = controller.ingest('positive-episode', { kind: 'tool-call', tokens: 1 });
  assert.equal(denied.terminated, true);
  assert.equal(denied.allowToolCall, false);
  assert.equal(denied.state.turns, 2);
  assert.equal(denied.state.blockedToolCalls, 1);
  assert.equal(denied.state.answer, '最终答案');
});

test('negative', () => {
  const controller = createEpisodeTerminationController({ maxTurns: 6, maxTokens: 100 });
  const out = controller.ingest('negative-episode', { kind: 'tool-call', tokens: 5 });
  assert.equal(out.terminated, false);
  assert.equal(out.allowToolCall, true);
  assert.equal(out.reason, null);
  assert.equal(out.state.turns, 1);
  assert.equal(out.state.blockedToolCalls, 0);
});

test('turn budget boundary', () => {
  const controller = createEpisodeTerminationController({ maxTurns: 2, maxTokens: 100 });
  assert.equal(controller.ingest('turn-boundary', { kind: 'tool-call' }).terminated, false);
  assert.equal(controller.ingest('turn-boundary', { kind: 'tool-call' }).terminated, false);
  const over = controller.ingest('turn-boundary', { kind: 'tool-call' });
  assert.equal(over.terminated, true);
  assert.equal(over.reason, 'turn-budget');
  assert.equal(over.allowToolCall, false);
  assert.equal(over.state.turns, 3);
  assert.equal(over.state.blockedToolCalls, 1);
});

test('token budget boundary and missing token budget', () => {
  const controller = createEpisodeTerminationController({ maxTurns: 10, maxTokens: 10 });
  const atBudget = controller.ingest('token-boundary', { kind: 'token-usage', tokens: 10 });
  assert.equal(atBudget.terminated, false);
  assert.equal(atBudget.allowToolCall, true);
  const over = controller.ingest('token-boundary', { kind: 'token-usage', tokens: 1 });
  assert.equal(over.terminated, true);
  assert.equal(over.reason, 'token-budget');
  assert.equal(over.allowToolCall, false);
  assert.equal(over.state.tokens, 11);
  assert.equal(over.state.turns, 0);
  const noTokenLimit = createEpisodeTerminationController({ maxTurns: 1 });
  const big = noTokenLimit.ingest('no-token-limit', { kind: 'token-usage', tokens: 1000000 });
  assert.equal(big.terminated, false);
  assert.equal(big.state.tokens, 1000000);
  assert.equal(noTokenLimit.missing[0], 'maxTokens');
});

test('Finish and disabled control', () => {
  const controller = createEpisodeTerminationController({ maxTurns: 6, maxTokens: 100 });
  const finished = controller.ingest('finish-episode', { kind: 'finish', answer: 'done' });
  assert.equal(finished.terminated, true);
  assert.equal(finished.reason, 'finish');
  assert.equal(finished.allowToolCall, false);
  assert.equal(finished.state.answer, 'done');
  const off = createEpisodeTerminationController({ active: false, maxTurns: 1, maxTokens: 1 });
  const first = off.ingest('off-episode', { kind: 'tool-call', tokens: 2 });
  assert.equal(first.terminated, false);
  assert.equal(first.allowToolCall, true);
  const second = off.ingest('off-episode', { kind: 'tool-call', tokens: 0 });
  assert.equal(second.terminated, false);
  assert.equal(second.allowToolCall, true);
  assert.equal(second.state.turns, 2);
});

test('termination hook fires once', () => {
  let count = 0;
  let seenReason = null;
  const controller = createEpisodeTerminationController({ maxTurns: 6, maxTokens: 100 }, {
    onTerminated: (_sessionId, state) => { count += 1; seenReason = state.reason; },
  });
  controller.ingest('hook-episode', { kind: 'final-answer', answer: 'ok' });
  controller.ingest('hook-episode', { kind: 'tool-call' });
  assert.equal(count, 1);
  assert.equal(seenReason, 'final-answer');
});

test('event adapter', () => {
  const toolInput = eventToInput({ type: 'tool/call', data: { name: 'python', tokens: 3 } });
  assert.equal(toolInput.kind, 'tool-call');
  assert.equal(toolInput.tokens, 3);
  const finishInput = eventToInput({ type: 'tool/call', data: { name: 'finish', arguments: JSON.stringify({ answer: 'done' }) } });
  assert.equal(finishInput.kind, 'finish');
  assert.equal(finishInput.answer, 'done');
  const finalInput = eventToInput({ type: 'assistant/final', data: { text: 'final' } });
  assert.equal(finalInput.kind, 'final-answer');
  assert.equal(finalInput.answer, 'final');
  const usageInput = eventToInput({ type: 'llm/usage', usage: { totalTokens: 12 } });
  assert.equal(usageInput.kind, 'token-usage');
  assert.equal(usageInput.tokens, 12);
  assert.equal(eventToInput({ type: 'turn/end', data: {} }), null);
});

test('invalid inputs throw', () => {
  assert.throws(() => createEpisodeState(''));
  assert.throws(() => ingestEpisode(createEpisodeState('bad'), { kind: 'wrong' }, {}));
  assert.throws(() => ingestEpisode(createEpisodeState('bad'), { kind: 'final-answer' }, {}));
  assert.throws(() => ingestEpisode(createEpisodeState('bad'), { kind: 'tool-call', tokens: -1 }, {}));
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('episodeTerminationControl');
  assert.ok(service, 'episodeTerminationControl service must be available');
  assert.equal(service.active, true);
  const handles = [];
  try {
    const positiveId = 'etc-probe-positive-' + globalThis.crypto.randomUUID();
    const positiveHandle = await ctx.agents.create({ sessionId: positiveId });
    handles.push(positiveHandle);
    const positiveAgent = positiveHandle.agent;
    assert.ok(positiveAgent, 'positive agent must be created');
    let positiveCancels = 0;
    const originalPositiveCancel = positiveAgent.cancel;
    positiveAgent.cancel = (...args) => {
      positiveCancels += 1;
      return typeof originalPositiveCancel === 'function' ? originalPositiveCancel.apply(positiveAgent, args) : undefined;
    };
    const terminated = service.ingest(positiveId, { kind: 'final-answer', answer: 'probe-answer' }, positiveAgent);
    assert.equal(terminated.terminated, true);
    assert.equal(terminated.reason, 'final-answer');
    assert.equal(terminated.allowToolCall, false);
    assert.equal(positiveCancels, 1);
    const after = service.ingest(positiveId, { kind: 'tool-call' }, positiveAgent);
    assert.equal(after.allowToolCall, false);
    assert.equal(after.terminated, true);
    assert.equal(after.state.blockedToolCalls, 1);
    assert.equal(positiveCancels, 1);

    const negativeId = 'etc-probe-negative-' + globalThis.crypto.randomUUID();
    const negativeHandle = await ctx.agents.create({ sessionId: negativeId });
    handles.push(negativeHandle);
    const negativeAgent = negativeHandle.agent;
    assert.ok(negativeAgent, 'negative agent must be created');
    let negativeCancels = 0;
    const originalNegativeCancel = negativeAgent.cancel;
    negativeAgent.cancel = (...args) => {
      negativeCancels += 1;
      return typeof originalNegativeCancel === 'function' ? originalNegativeCancel.apply(negativeAgent, args) : undefined;
    };
    const allowed = service.ingest(negativeId, { kind: 'tool-call' }, negativeAgent);
    assert.equal(allowed.terminated, false);
    assert.equal(allowed.allowToolCall, true);
    assert.equal(negativeCancels, 0);

    if (service.config.maxTokens === null) {
      assert.equal(service.missing.includes('maxTokens'), true);
    } else {
      const tokenId = 'etc-probe-token-' + globalThis.crypto.randomUUID();
      const tokenHandle = await ctx.agents.create({ sessionId: tokenId });
      handles.push(tokenHandle);
      const tokenAgent = tokenHandle.agent;
      assert.ok(tokenAgent, 'token agent must be created');
      let tokenCancels = 0;
      const originalTokenCancel = tokenAgent.cancel;
      tokenAgent.cancel = (...args) => {
        tokenCancels += 1;
        return typeof originalTokenCancel === 'function' ? originalTokenCancel.apply(tokenAgent, args) : undefined;
      };
      const tokenOut = service.ingest(tokenId, { kind: 'token-usage', tokens: service.config.maxTokens + 1 }, tokenAgent);
      assert.equal(tokenOut.terminated, true);
      assert.equal(tokenOut.reason, 'token-budget');
      assert.equal(tokenCancels, 1);
    }
  } finally {
    for (const handle of handles) {
      try {
        if (handle && typeof handle.dispose === 'function') await handle.dispose();
      } catch (error) {}
    }
  }
}
