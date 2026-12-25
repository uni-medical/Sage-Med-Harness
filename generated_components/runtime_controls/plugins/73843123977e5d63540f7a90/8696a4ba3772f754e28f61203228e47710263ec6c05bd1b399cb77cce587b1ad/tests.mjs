// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  toolName,
  initialFallbackState,
  isProviderOverflowEvent,
  trimForOverflow,
  processProviderOverflow,
  formatFallbackContext
} from './index.mjs';

const history4 = () => [
  { role: 'system', content: 'rules' },
  { role: 'user', content: 'old task' },
  { role: 'model', content: 'older answer' },
  { role: 'user', content: 'current task' }
];

test('positive', () => {
  const input = { event: { kind: 'provider-overflow', message: 'window exceeded' }, history: history4() };
  const out = processProviderOverflow(initialFallbackState(), input, { fallbackEnabled: true });
  assert.equal(out.decision, 'continue');
  assert.equal(out.fallback, true);
  assert.equal(out.removed, 1);
  assert.equal(out.history.length, 3);
  assert.equal(out.history[0].content, 'rules');
  assert.equal(out.history[1].content, 'older answer');
  assert.equal(out.history[2].content, 'current task');
  assert.equal(out.state.active, true);
  assert.equal(out.state.terminated, false);
  assert.equal(out.state.fallbackCount, 1);
  assert.equal(out.state.retained.length, 3);
  assert.equal(input.history.length, 4);
});

test('negative', () => {
  const input = { event: { kind: 'provider-overflow', message: 'window exceeded' }, history: history4() };
  const out = processProviderOverflow(initialFallbackState(), input, { fallbackEnabled: false });
  assert.equal(out.decision, 'terminate');
  assert.equal(out.fallback, false);
  assert.equal(out.reason, 'fallback-disabled');
  assert.equal(out.history, undefined);
  assert.equal(out.state.active, false);
  assert.equal(out.state.retained.length, 0);
});

test('non-overflow-is-passed-through', () => {
  const state = initialFallbackState();
  const out = processProviderOverflow(state, { event: { kind: 'provider-timeout' }, history: history4() }, { fallbackEnabled: true });
  assert.equal(out.decision, 'pass');
  assert.equal(out.fallback, false);
  assert.equal(out.reason, 'not-provider-overflow');
  assert.equal(out.state, state);
  assert.equal(out.history, undefined);
});

test('no-retreatable-history-ends', () => {
  const out = processProviderOverflow(initialFallbackState(), {
    event: { kind: 'provider-overflow' },
    history: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'current task' }]
  }, { fallbackEnabled: true });
  assert.equal(out.decision, 'terminate');
  assert.equal(out.fallback, false);
  assert.equal(out.reason, 'no-retreatable-history');
  assert.equal(out.state.active, false);
  assert.equal(out.state.terminated, true);
  assert.equal(out.state.retained.length, 0);
});

test('incremental-retreat', () => {
  const first = processProviderOverflow(initialFallbackState(), {
    event: { kind: 'provider-overflow' },
    history: history4()
  }, { fallbackEnabled: true });
  const second = processProviderOverflow(first.state, {
    event: { kind: 'provider-overflow' },
    history: first.history
  }, { fallbackEnabled: true });
  assert.equal(second.decision, 'continue');
  assert.equal(second.history.length, 2);
  assert.equal(second.history[0].content, 'rules');
  assert.equal(second.history[1].content, 'current task');
  assert.equal(second.state.fallbackCount, 2);
  const third = processProviderOverflow(second.state, {
    event: { kind: 'provider-overflow' },
    history: second.history
  }, { fallbackEnabled: true });
  assert.equal(third.decision, 'terminate');
  assert.equal(third.reason, 'no-retreatable-history');
});

test('system-and-developer-preserved', () => {
  const out = processProviderOverflow(initialFallbackState(), {
    event: { kind: 'provider-overflow' },
    history: [
      { role: 'system', content: 'rules' },
      { role: 'developer', content: 'dev' },
      { role: 'user', content: 'old' },
      { role: 'model', content: 'mid' },
      { role: 'user', content: 'now' }
    ]
  }, { fallbackEnabled: true });
  assert.equal(out.history.length, 4);
  assert.equal(out.history[0].role, 'system');
  assert.equal(out.history[1].role, 'developer');
  assert.equal(out.history[2].content, 'mid');
  assert.equal(out.history[3].content, 'now');
});

test('format-fallback-context', () => {
  const text = formatFallbackContext([{ role: 'system', content: 'rules' }, { role: 'model', content: { ok: true } }]);
  assert.equal(text, 'system: rules\nmodel: {"ok":true}');
});

test('illegal-history-inputs', () => {
  assert.equal(trimForOverflow(null), null);
  assert.equal(trimForOverflow('x'), null);
  assert.equal(trimForOverflow([{ role: 'system' }, { role: 'user' }]), null);
  assert.equal(isProviderOverflowEvent(null), false);
  assert.equal(isProviderOverflowEvent({ kind: 'other' }), false);
});

test('metadata', () => {
  assert.equal(name, 'context-overflow-fallback');
  assert.ok(inject.includes('systemPrompt'));
  assert.ok(inject.includes('tools'));
  assert.equal(toolName, 'ctxoverflow-report');
});

function textOf(value) {
  if (typeof value === 'string') return value;
  if (!value) return '';
  if (Array.isArray(value)) return value.map(textOf).join('\n');
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    return Object.values(value).map(textOf).join('\n');
  }
  return '';
}

function assembledText(assembled) {
  return textOf(assembled?.sections) + '\n' + textOf(assembled?.contexts);
}

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const oldToken = 'OLD-' + unique;
  const currentToken = 'CURRENT-' + unique;
  const before = await ctx.systemPrompt.assemble({});
  assert.equal(assembledText(before).includes(currentToken), false, 'fallback text must be absent before overflow');
  const callId = 'ctxoverflow-call-' + unique;
  const history = [
    { role: 'system', content: 'rules-' + unique },
    { role: 'user', content: oldToken },
    { role: 'model', content: 'answer-' + unique },
    { role: 'user', content: currentToken }
  ];
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify({ event: { kind: 'provider-overflow', message: 'window exceeded' }, history }) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((result) => result.callId === callId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.decision, 'continue');
  assert.equal(item.value.fallback, true);
  assert.equal(item.value.removed, 1);
  assert.equal(item.value.retainedCount, 3);
  const after = await ctx.systemPrompt.assemble({});
  const afterText = assembledText(after);
  assert.ok(afterText.includes('[ctxoverflow fallback context]'), 'fallback section must be assembled');
  assert.ok(afterText.includes(currentToken), 'latest user turn must be retained');
  assert.equal(afterText.includes(oldToken), false, 'oldest droppable turn must be removed');
  const callId2 = 'ctxoverflow-call-' + globalThis.crypto.randomUUID();
  const batch2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId2, name: toolName, arguments: JSON.stringify({ event: { kind: 'provider-overflow', message: 'window exceeded again' }, history: [{ role: 'system', content: 'system-' + unique }, { role: 'user', content: 'only-' + unique }] }) }],
    signal: new AbortController().signal
  });
  const hit2 = batch2.results.find((result) => result.callId === callId2);
  assert.ok(hit2);
  const item2 = hit2.result;
  assert.equal(item2.isError, false, item2.error?.message);
  assert.equal(item2.value.decision, 'terminate');
  assert.equal(item2.value.fallback, false);
  const afterTerminate = await ctx.systemPrompt.assemble({});
  assert.equal(assembledText(afterTerminate).includes(currentToken), false, 'fallback text must disappear when no retreatment is possible');
}