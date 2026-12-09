// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateTokens,
  estimateMessagesTokens,
  utilization,
  shouldCompact,
  summarizeToolResult,
  compactMessages,
  buildStatusMessage,
  shouldEmitStatus,
  apply,
} from './index.mjs';

const SERVICE_NAME = 'ctx-memory-compaction';
const CONTEXT_PREFIX = 'ctx-memory-compaction';

test('estimateTokens rounds up chars/4', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens(null), 0);
});

test('estimateMessagesTokens adds per-message overhead', () => {
  const msgs = [{ role: 'user', content: 'abcd' }, { role: 'assistant', content: 'abcd' }];
  assert.equal(estimateMessagesTokens(msgs), 1 + 4 + 1 + 4);
  assert.equal(estimateMessagesTokens(null), 0);
});

test('utilization rejects invalid window', () => {
  assert.throws(() => utilization([], 0), TypeError);
  assert.equal(utilization([], 100), 0);
});

test('shouldCompact triggers at threshold', () => {
  const msgs = [{ role: 'user', content: 'x'.repeat(400) }];
  // 100 tokens + 4 overhead = 104; window 130 -> 0.8 exactly
  assert.equal(shouldCompact(msgs, { contextWindowTokens: 130, utilizationThreshold: 0.8 }), true);
  assert.equal(shouldCompact(msgs, { contextWindowTokens: 200, utilizationThreshold: 0.8 }), false);
});

test('summarizeToolResult flattens and truncates', () => {
  assert.equal(summarizeToolResult('a\n b\t c', 160), 'a b c');
  assert.equal(summarizeToolResult('', 160), '[tool result: empty]');
  const long = 'y'.repeat(200);
  const s = summarizeToolResult(long, 50);
  assert.ok(s.startsWith('y'.repeat(50)));
  assert.ok(s.includes('+150 chars'));
});

test('compactMessages keeps recent tool results and summarizes older', () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'first user' },
    { role: 'tool', content: 'old tool 1' },
    { role: 'assistant', content: 'a1' },
    { role: 'tool', content: 'old tool 2' },
    { role: 'tool', content: 'recent 1' },
    { role: 'tool', content: 'recent 2' },
  ];
  const r = compactMessages(msgs, {
    contextWindowTokens: 10,
    utilizationThreshold: 0.5,
    keepRecentToolResults: 2,
  });
  assert.equal(r.compacted, true);
  assert.equal(r.droppedToolResults, 2);
  assert.equal(r.messages[0].content, 'sys');
  assert.equal(r.messages[1].content, 'first user');
  assert.equal(r.messages[2].compacted, true);
  assert.equal(r.messages[4].compacted, true);
  assert.equal(r.messages[5].content, 'recent 1');
  assert.equal(r.messages[6].content, 'recent 2');
  // input not mutated
  assert.equal(msgs[2].content, 'old tool 1');
});

test('compactMessages no-op below threshold', () => {
  const msgs = [{ role: 'tool', content: 'x' }];
  const r = compactMessages(msgs, { contextWindowTokens: 100000 });
  assert.equal(r.compacted, false);
  assert.equal(r.droppedToolResults, 0);
});

test('compactMessages rejects non-array', () => {
  assert.throws(() => compactMessages('nope', {}), TypeError);
});

test('buildStatusMessage includes codes and budget', () => {
  const s = buildStatusMessage(
    { turn: 10, verifiedCodes: ['K35.80', 'K52.9'], maxTurns: 200, maxToolCalls: 200, usedToolCalls: 50 },
    {},
  );
  assert.ok(s.includes('turn 10/200'));
  assert.ok(s.includes('K35.80, K52.9'));
  assert.ok(s.includes('tool calls remaining: 150'));
});

test('shouldEmitStatus every N turns', () => {
  assert.equal(shouldEmitStatus(10, { statusEveryTurns: 10 }), true);
  assert.equal(shouldEmitStatus(9, { statusEveryTurns: 10 }), false);
  assert.equal(shouldEmitStatus(0, {}), false);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

test('apply registers context and exposes service', () => {
  const registered = [];
  const provided = {};
  const ctx = {
    systemPrompt: {
      context(spec) { registered.push(spec); },
    },
    provide(n, s) { provided[n] = s; },
  };
  const svc = apply(ctx, { statusEveryTurns: 2 });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, 'ctx-memory-compaction:memory');
  assert.equal(typeof registered[0].text, 'function');
  assert.ok(provided['ctx-memory-compaction']);
  svc.noteVerifiedCode('K35.80');
  svc.advanceTurn();
  svc.advanceTurn();
  const text = registered[0].text();
  assert.ok(text.includes('K35.80'));
  assert.ok(text.includes('status'));
});

test('apply returns the installed service on re-entry without duplicate registration', () => {
  let registrations = 0;
  const provided = {};
  const ctx = {
    systemPrompt: { context() { registrations += 1; } },
    provide(n, s) { provided[n] = s; },
    on() {},
    reflect: { get(n) { return provided[n]; } },
  };
  const first = apply(ctx, {});
  const second = apply(ctx, {});
  assert.equal(first, second, 're-entry must reuse the installed service');
  assert.equal(registrations, 1, 'systemPrompt.context must be registered exactly once');
});

test('real session step/tool events drive the per-agent status', () => {
  const registered = [];
  const listeners = {};
  const ctx = {
    systemPrompt: { context(spec) { registered.push(spec); } },
    provide() {},
    on(name, fn) { listeners[name] = fn; },
  };
  const svc = apply(ctx, {});
  svc.noteVerifiedCode('K35.80');
  svc.noteVerifiedCode('K52.9');
  svc.setBudget({ maxTurns: 200, maxToolCalls: 50 });

  const session = { id: 'session-1' };
  const agent = { id: 'session-1' };
  const emit = (type, data) => listeners['session/event'](session, { type, data });

  for (let i = 0; i < 9; i += 1) {
    emit('step/start', { turn: 1, step: i + 1 });
    emit('tool/result', { toolCallId: 'call-' + i });
  }
  let text = registered[0].text({ agent, scope: agent });
  assert.ok(!/tool calls remaining/i.test(text), 'no boundary status before turn 10');

  emit('step/start', { turn: 1, step: 10 });
  text = registered[0].text({ agent, scope: agent });
  assert.match(text, /\bturn\s+10\b/i);
  assert.ok(text.includes('K35.80'));
  assert.ok(text.includes('K52.9'));
  assert.match(text, /tool calls remaining[^\n]*\b41\b/i);

  // The manual service counter stays untouched: the real session owns it.
  assert.equal(svc.state.turn, 0);
  assert.equal(svc.state.usedToolCalls, 0);
  assert.deepEqual(svc.sessionStatus('session-1'), { turn: 10, usedToolCalls: 9 });

  for (let i = 10; i < 20; i += 1) emit('step/start', { turn: 1, step: i + 1 });
  assert.match(registered[0].text({ agent, scope: agent }), /\bturn\s+20\b/i);

  // Isolated assembly still reads the manual service state.
  assert.ok(!/tool calls remaining/i.test(registered[0].text({})));
});

/**
 * Native-profile self-check. It must exercise the ALREADY INSTALLED plugin:
 * calling apply() again on a profile that already contains it would throw a
 * duplicate service/context registration error. No fake ctx is created.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt, 'systemPrompt service required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'reflect service required');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', 'installed service ' + SERVICE_NAME + ' must be readable');
  for (const method of ['compact', 'noteVerifiedCode', 'setBudget', 'advanceTurn', 'recordToolCall', 'statusMessage']) {
    assert.equal(typeof service[method], 'function', 'service.' + method + ' must be a real function');
  }

  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = (Array.isArray(assembled.contexts) ? assembled.contexts : [])
    .filter((c) => c && typeof c.name === 'string' && c.name.startsWith(CONTEXT_PREFIX));
  assert.equal(contexts.length, 1, 'exactly one plugin context must be registered');
  const text = contexts[0].text;
  assert.match(text, /0\.8/, 'policy text must state the default threshold');
  assert.match(text, /(?:last|keep|recent)[^\n]{0,40}\b5\b/i, 'policy text must state the last-5 retention');

  // Below threshold: byte-identical no-op.
  const small = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'first user' },
    { role: 'tool', content: 'short tool result' },
  ];
  const untouched = service.compact(small);
  assert.equal(untouched.compacted, false);
  assert.equal(untouched.droppedToolResults, 0);
  for (let i = 0; i < small.length; i += 1) {
    assert.equal(untouched.messages[i].content, small[i].content);
  }

  // Above the default 0.8 / 200k threshold: last 5 full, oldest summarised.
  const messages = [
    { role: 'system', content: 'You are an expert ICD-10-CM coder.' },
    { role: 'user', content: 'Assign all applicable ICD-10-CM codes.' },
  ];
  for (let i = 0; i < 6; i += 1) {
    messages.push({ role: 'assistant', content: 'call-' + i });
    messages.push({ role: 'tool', content: 'tool-result-' + i + ' ' + 'Z'.repeat(110000) });
  }
  const result = service.compact(messages);
  assert.equal(result.compacted, true);
  assert.equal(result.droppedToolResults, 1);
  assert.equal(result.messages.length, messages.length);
  assert.ok(result.messages[3].content.length < 400, 'summary must be truncated');
  assert.ok(!/[\r\n]/.test(result.messages[3].content), 'summary must be one line');
  assert.equal(messages[3].content.length, 'tool-result-0 '.length + 110000, 'input must not be mutated');
  assert.equal(service.compact(messages).messages[3].content, result.messages[3].content, 'summaries are deterministic');
}

export default runtimeCheck;