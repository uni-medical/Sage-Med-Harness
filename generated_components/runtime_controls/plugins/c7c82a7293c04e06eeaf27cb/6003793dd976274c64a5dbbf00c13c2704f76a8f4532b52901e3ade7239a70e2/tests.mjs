// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  resolveFirstMessageRoute,
  renderFirstMessagePrompt,
  countUserMessages,
  countPriorUserMessages,
  createRoutingEngine
} from './index.mjs';

test('positive', async () => {
  const engine = createRoutingEngine({ readSession: async () => ({ events: [] }) });
  try {
    const first = await engine.routeTurn({
      sessionId: 'syn-positive',
      message: '合成首条消息',
      customFirstPromptTemplate: '首条|人格={{personality}}|病历={{vignette}}',
      personality: '合成人格',
      vignette: '合成病历',
      preprocessingEntry: 'entry.preprocessing',
      retrievalEntry: 'entry.retrieval'
    });
    assert.equal(first.ok, true);
    assert.equal(first.mode, 'custom-first-message');
    assert.equal(first.controlFlow.firstMessagePromptText, '首条|人格=合成人格|病历=合成病历');
    assert.deepEqual(first.controlFlow.selectedSteps, ['first-message-prompt']);
    assert.deepEqual(first.controlFlow.skipSteps, ['utterance-preprocessing', 'info-retrieval']);
    assert.ok(first.controlFlow.steps.some((item) => item.step === 'first-message-prompt' && item.action === 'select'));
    assert.ok(first.controlFlow.steps.some((item) => item.step === 'utterance-preprocessing' && item.action === 'skip'));
    assert.ok(first.controlFlow.steps.some((item) => item.step === 'info-retrieval' && item.action === 'skip'));
    assert.equal(engine.getSessionState('syn-positive').firstMessageHandled, true);
    const second = await engine.routeTurn({ sessionId: 'syn-positive', message: '合成第二条消息' });
    assert.equal(second.ok, true);
    assert.equal(second.mode, 'standard-multi-step');
    assert.equal(second.isFirstMessage, false);
    assert.deepEqual(second.controlFlow.skipSteps, []);
    assert.ok(second.controlFlow.steps.some((item) => item.step === 'utterance-preprocessing' && item.action === 'enter'));
    assert.ok(!second.controlFlow.steps.some((item) => item.step === 'first-message-prompt'));
    assert.equal(engine.getSessionState('syn-positive').firstMessageHandled, true);
  } finally {
    engine.dispose();
  }
});

test('negative', async () => {
  const engine = createRoutingEngine({
    readSession: async () => ({ events: [{ type: 'user/message', data: { text: '已有消息' } }] })
  });
  try {
    const result = await engine.routeTurn({ sessionId: 'syn-negative', message: '后续消息' });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'standard-multi-step');
    assert.equal(result.isFirstMessage, false);
    assert.deepEqual(result.controlFlow.selectedSteps, ['utterance-preprocessing']);
    assert.deepEqual(result.controlFlow.skipSteps, []);
    assert.equal(result.controlFlow.firstMessagePromptText, null);
    assert.ok(!result.controlFlow.steps.some((item) => item.step === 'first-message-prompt'));
    assert.equal(engine.getSessionState('syn-negative').firstMessageHandled, true);
  } finally {
    engine.dispose();
  }
});

test('plugin exports', () => {
  assert.equal(name, 'first-message-exception-routing');
  assert.deepEqual(inject, ['sessionQuery']);
  assert.equal(typeof apply, 'function');
});

test('exception disabled sends first message to standard preprocessing', async () => {
  const engine = createRoutingEngine({ exceptionEnabled: false, readSession: async () => ({ events: [] }) });
  try {
    const result = await engine.routeTurn({ sessionId: 'syn-off', message: '首条' });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'standard-multi-step');
    assert.equal(result.isFirstMessage, true);
    assert.ok(result.controlFlow.steps.some((item) => item.step === 'utterance-preprocessing' && item.action === 'enter'));
    assert.equal(engine.getSessionState('syn-off').firstMessageHandled, true);
    const toggled = engine.setEnabled(true);
    assert.equal(toggled.exceptionEnabled, true);
    assert.equal(toggled.previous, false);
  } finally {
    engine.dispose();
  }
});

test('first message without required config stops without marking', async () => {
  const engine = createRoutingEngine({ readSession: async () => ({ events: [] }) });
  try {
    const blocked = await engine.routeTurn({ sessionId: 'syn-missing', message: '首条' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, 'missing-first-message-config');
    assert.ok(blocked.missing.includes('customFirstPromptTemplate'));
    assert.ok(blocked.missing.includes('personality'));
    assert.ok(blocked.missing.includes('vignette'));
    assert.equal(engine.getSessionState('syn-missing').firstMessageHandled, false);
    const retry = await engine.routeTurn({
      sessionId: 'syn-missing',
      message: '首条',
      customFirstPromptTemplate: '{{personality}}/{{vignette}}',
      personality: 'P',
      vignette: 'V'
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.mode, 'custom-first-message');
    assert.equal(engine.getSessionState('syn-missing').firstMessageHandled, true);
  } finally {
    engine.dispose();
  }
});

test('template rendering, validation and invalid route input', async () => {
  assert.equal(renderFirstMessagePrompt('{{personality}}|{{vignette}}|{{personality}}', 'P', 'V'), 'P|V|P');
  assert.throws(() => renderFirstMessagePrompt('no tokens', 'P', 'V'), Error);
  const pure = resolveFirstMessageRoute({ exceptionEnabled: true, firstMessageHandled: false, priorUserMessages: 0 });
  assert.deepEqual(pure.selectedSteps, ['first-message-prompt']);
  assert.deepEqual(pure.skipSteps, ['utterance-preprocessing', 'info-retrieval']);
  const standard = resolveFirstMessageRoute({ exceptionEnabled: true, firstMessageHandled: true, priorUserMessages: 0 });
  assert.equal(standard.mode, 'standard-multi-step');
  assert.throws(() => resolveFirstMessageRoute({ exceptionEnabled: 'yes', firstMessageHandled: false, priorUserMessages: 0 }), TypeError);
  assert.throws(() => resolveFirstMessageRoute({ exceptionEnabled: true, firstMessageHandled: false, priorUserMessages: -1 }), TypeError);
  const engine = createRoutingEngine({ readSession: async () => ({ events: [] }) });
  try {
    const invalid = await engine.routeTurn({ sessionId: '', message: 'x' });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error, 'invalid-input');
    assert.ok(invalid.issues.includes('sessionId'));
  } finally {
    engine.dispose();
  }
});

test('history counts prior user messages and excludes pending match', () => {
  const record = {
    events: [
      { type: 'user/message', data: { text: 'a' } },
      { type: 'assistant/message', data: { text: 'b' } },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'c' }] } }
    ]
  };
  assert.equal(countUserMessages(record), 2);
  assert.equal(countPriorUserMessages(record, 'c'), 1);
  assert.equal(countPriorUserMessages(record, 'd'), 2);
  assert.equal(countPriorUserMessages({ events: [] }, 'x'), 0);
});

export async function runtimeCheck(ctx, assert) {
  const routing = ctx.reflect.get('firstMessageExceptionRouting');
  assert.ok(routing && typeof routing.routeTurn === 'function', 'firstMessageExceptionRouting service not registered');
  assert.ok(typeof routing.getSessionState === 'function', 'getSessionState missing');
  assert.ok(typeof routing.setEnabled === 'function', 'setEnabled missing');
  const firstId = 'syn-fmer-first-' + globalThis.crypto.randomUUID();
  const disabledId = 'syn-fmer-disabled-' + globalThis.crypto.randomUUID();
  const before = routing.setEnabled(true).previous;
  let firstAgent = null;
  let disabledAgent = null;
  try {
    if (ctx.agents && typeof ctx.agents.create === 'function') {
      firstAgent = await ctx.agents.create({ sessionId: firstId, meta: { synthetic: true } });
      disabledAgent = await ctx.agents.create({ sessionId: disabledId, meta: { synthetic: true } });
    }
    const template = 'SYNTH-FMER|人格={{personality}}|合成病历={{vignette}}';
    const first = await routing.routeTurn({
      sessionId: firstId,
      message: '合成首条消息',
      customFirstPromptTemplate: template,
      personality: '合成人格甲',
      vignette: '合成病历甲',
      preprocessingEntry: 'synth-preprocessing',
      retrievalEntry: 'synth-retrieval'
    });
    assert.equal(first.ok, true, first.error || 'first route failed');
    assert.equal(first.mode, 'custom-first-message');
    assert.equal(first.controlFlow.firstMessagePromptText, 'SYNTH-FMER|人格=合成人格甲|合成病历=合成病历甲');
    assert.equal(first.controlFlow.skipSteps.length, 2);
    assert.equal(first.controlFlow.skipSteps[0], 'utterance-preprocessing');
    assert.equal(first.controlFlow.skipSteps[1], 'info-retrieval');
    assert.ok(first.controlFlow.steps.some((item) => item.step === 'first-message-prompt' && item.action === 'select'));
    assert.ok(first.controlFlow.steps.some((item) => item.step === 'utterance-preprocessing' && item.action === 'skip'));
    assert.equal(routing.getSessionState(firstId).firstMessageHandled, true);
    const second = await routing.routeTurn({ sessionId: firstId, message: '合成第二条消息' });
    assert.equal(second.ok, true, second.error || 'second route failed');
    assert.equal(second.mode, 'standard-multi-step');
    assert.equal(second.controlFlow.skipSteps.length, 0);
    assert.ok(second.controlFlow.steps.some((item) => item.step === 'utterance-preprocessing' && item.action === 'enter'));
    assert.ok(!second.controlFlow.steps.some((item) => item.step === 'first-message-prompt'));
    assert.equal(routing.getSessionState(firstId).firstMessageHandled, true);
    const off = routing.setEnabled(false);
    assert.equal(off.exceptionEnabled, false);
    const disabled = await routing.routeTurn({ sessionId: disabledId, message: '合成停用首条消息' });
    assert.equal(disabled.ok, true, disabled.error || 'disabled route failed');
    assert.equal(disabled.mode, 'standard-multi-step');
    assert.equal(disabled.controlFlow.skipSteps.length, 0);
    assert.ok(disabled.controlFlow.steps.some((item) => item.step === 'utterance-preprocessing' && item.action === 'enter'));
    assert.equal(routing.getSessionState(disabledId).firstMessageHandled, true);
  } finally {
    try {
      if (disabledAgent && typeof disabledAgent.dispose === 'function') await disabledAgent.dispose();
    } finally {
      if (firstAgent && typeof firstAgent.dispose === 'function') await firstAgent.dispose();
    }
    routing.setEnabled(before);
  }
}