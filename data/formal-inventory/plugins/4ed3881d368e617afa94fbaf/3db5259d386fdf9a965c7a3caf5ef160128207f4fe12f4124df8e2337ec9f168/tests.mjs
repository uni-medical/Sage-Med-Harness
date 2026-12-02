// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  summarizeEvents,
  evaluateSummary,
  buildDecision,
} from './index.mjs';

const LIMITS = Object.freeze({ maxFailedCompactions: 0, maxRepeatedToolCalls: 0 });

/** Real host envelope: payload fields live under data, time is epoch ms. */
function event(type, data, time) {
  const e = { type, seq: 0, time: typeof time === 'number' ? time : 1000, data };
  return e;
}

function toolCall(time, turn, step, callId, toolName, args) {
  return event('tool/call', {
    turn,
    step,
    callId,
    name: toolName,
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
  }, time);
}

function toolResult(time, callId, isError) {
  return event('tool/result', {
    turn: 0,
    step: 0,
    message: {
      id: 'result-' + callId,
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text: isError ? 'failed' : 'ok' }],
      isError,
    },
  }, time);
}

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('summarizeEvents counts turns, steps and tools from real event data', () => {
  const events = [
    event('turn/start', { turn: 0 }, 1000),
    event('step/start', { turn: 0, step: 0 }, 1010),
    toolCall(1020, 0, 0, 'call-1', 'read', { p: 1 }),
    event('step/end', { turn: 0, step: 0 }, 1030),
    event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 1040),
  ];
  const s = summarizeEvents(events, {});
  assert.equal(s.eventCount, 5);
  assert.equal(s.turnStarts, 1);
  assert.equal(s.turnEnds, 1);
  assert.equal(s.stepStarts, 1);
  assert.equal(s.stepEnds, 1);
  assert.equal(s.toolCalls, 1);
  assert.equal(s.repeatedToolCalls, 0);
  assert.equal(s.elapsedMs, 40);
});

test('summarizeEvents detects repeated identical tool calls from name and arguments', () => {
  const events = [
    toolCall(1000, 0, 0, 'call-1', 'bash', { command: 'printf A', description: 'A' }),
    toolCall(1010, 0, 1, 'call-2', 'bash', { command: 'printf A', description: 'A' }),
    toolCall(1020, 0, 2, 'call-3', 'bash', { command: 'printf B', description: 'B' }),
  ];
  const s = summarizeEvents(events, {});
  assert.equal(s.toolCalls, 3);
  assert.equal(s.repeatedToolCalls, 1);
});

test('summarizeEvents treats the same tool with different arguments as distinct', () => {
  const events = [
    toolCall(1000, 0, 0, 'call-1', 'bash', { command: 'printf A', description: 'A' }),
    toolCall(1010, 0, 1, 'call-2', 'bash', { command: 'printf B', description: 'B' }),
    toolCall(1020, 0, 2, 'call-3', 'read', { command: 'printf A', description: 'A' }),
  ];
  const s = summarizeEvents(events, {});
  assert.equal(s.toolCalls, 3);
  assert.equal(s.repeatedToolCalls, 0);
});

test('summarizeEvents bounds repetition detection by the repeat window', () => {
  const repeated = toolCall(1000, 0, 0, 'call-a', 'bash', { command: 'printf A', description: 'A' });
  const events = [
    repeated,
    toolCall(1010, 0, 1, 'call-b', 'bash', { command: 'printf B', description: 'B' }),
    toolCall(1020, 0, 2, 'call-c', 'bash', { command: 'printf C', description: 'C' }),
    toolCall(1030, 0, 3, 'call-d', 'bash', { command: 'printf D', description: 'D' }),
    toolCall(1040, 0, 4, 'call-e', 'bash', { command: 'printf A', description: 'A' }),
  ];
  assert.equal(summarizeEvents(events, { repeatWindow: 3 }).repeatedToolCalls, 0);
  assert.equal(summarizeEvents(events, { repeatWindow: 10 }).repeatedToolCalls, 1);
  assert.equal(summarizeEvents(events, { repeatWindow: 0 }).repeatedToolCalls, 0);
});

test('summarizeEvents counts compaction/end failures and tool-result errors', () => {
  const events = [
    event('compaction/end', { compactionId: 'c-1', error: 'summarizer failed' }, 1000),
    toolResult(1010, 'call-error', true),
    toolResult(1020, 'call-ok', false),
    event('turn/end', { turn: 0, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } }, 1030),
  ];
  const s = summarizeEvents(events, {});
  assert.equal(s.failedCompactions, 1);
  assert.equal(s.errors, 2);
});

test('summarizeEvents accumulates reported tokens from real usage', () => {
  const events = [
    event('assistant/message', {
      turn: 0,
      step: 0,
      message: { role: 'assistant', content: [] },
      stream: [],
      usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 },
    }, 1000),
    event('assistant/message', {
      turn: 0,
      step: 1,
      message: { role: 'assistant', content: [] },
      stream: [],
      usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50 },
    }, 1010),
  ];
  const s = summarizeEvents(events, {});
  assert.equal(s.reportedTokens, 150);
  assert.equal(s.tokensReported, true);
});

test('summarizeEvents handles empty and invalid input', () => {
  assert.equal(summarizeEvents([], {}).eventCount, 0);
  assert.equal(summarizeEvents(null, {}).eventCount, 0);
  assert.equal(summarizeEvents([null, 1, 'x'], {}).eventCount, 0);
});

test('summarizeEvents respects maxEvents truncation', () => {
  const events = Array.from({ length: 10 }, (_, i) => event('turn/start', { turn: i }, 1000 + i));
  const s = summarizeEvents(events, { maxEvents: 3 });
  assert.equal(s.eventCount, 3);
  assert.equal(s.truncated, true);
});

test('evaluateSummary passes when within limits', () => {
  const s = summarizeEvents([
    event('turn/start', { turn: 0 }, 1000),
    event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 1010),
  ], {});
  const v = evaluateSummary(s, LIMITS);
  assert.equal(v.passed, true);
  assert.equal(v.decision, 'stop');
  assert.equal(v.stopReason, 'satisfied');
  assert.deepEqual(v.violations, []);
});

test('evaluateSummary flags repeated tool calls', () => {
  const s = summarizeEvents([
    toolCall(1000, 0, 0, 'call-1', 'bash', { command: 'printf A', description: 'A' }),
    toolCall(1010, 0, 1, 'call-2', 'bash', { command: 'printf A', description: 'A' }),
  ], {});
  const v = evaluateSummary(s, LIMITS);
  assert.equal(v.passed, false);
  assert.equal(v.decision, 'revise');
  assert.ok(v.violations.some((x) => x.code === 'repeated-tool-calls'));
  assert.ok(v.mechanisms.includes('orchestration'));
});

test('evaluateSummary flags failed compactions', () => {
  const s = summarizeEvents([
    event('compaction/end', { compactionId: 'c-1', error: 'summarizer failed' }, 1000),
  ], {});
  const v = evaluateSummary(s, LIMITS);
  assert.equal(v.passed, false);
  assert.ok(v.violations.some((x) => x.code === 'failed-compactions'));
  assert.ok(v.mechanisms.includes('contextMemory'));
});

test('evaluateSummary flags observed errors', () => {
  const s = summarizeEvents([toolResult(1000, 'call-error', true)], {});
  const v = evaluateSummary(s, LIMITS);
  assert.equal(v.passed, false);
  assert.ok(v.violations.some((x) => x.code === 'errors'));
});

test('evaluateSummary flags unbalanced turns and steps', () => {
  const v = evaluateSummary(summarizeEvents([
    event('turn/start', { turn: 0 }, 1000),
    event('step/start', { turn: 0, step: 0 }, 1010),
  ], {}), LIMITS);
  assert.equal(v.passed, false);
  assert.ok(v.violations.some((x) => x.code === 'unbalanced-turns'));
  assert.ok(v.violations.some((x) => x.code === 'unbalanced-steps'));
});

test('evaluateSummary enforces token and elapsed limits when set', () => {
  const s = summarizeEvents([
    event('assistant/message', {
      turn: 0,
      step: 0,
      message: { role: 'assistant', content: [] },
      stream: [],
      usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500 },
    }, 0),
    event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 1000),
  ], {});
  const v = evaluateSummary(s, {
    maxReportedTokens: 100,
    maxElapsedMs: 100,
    maxFailedCompactions: 0,
    maxRepeatedToolCalls: 0,
  });
  assert.equal(v.passed, false);
  assert.ok(v.violations.some((x) => x.code === 'reported-tokens'));
  assert.ok(v.violations.some((x) => x.code === 'elapsed-ms'));
});

test('evaluateSummary ignores token/elapsed limits when null', () => {
  const s = summarizeEvents([
    event('turn/start', { turn: 0 }, 0),
    event('assistant/message', {
      turn: 0,
      step: 0,
      message: { role: 'assistant', content: [] },
      stream: [],
      usage: { inputTokens: 900000, outputTokens: 99999, totalTokens: 999999 },
    }, 1),
    event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 999999),
  ], {});
  const v = evaluateSummary(s, {
    maxReportedTokens: null,
    maxElapsedMs: null,
    maxFailedCompactions: 0,
    maxRepeatedToolCalls: 0,
  });
  assert.equal(v.passed, true);
});

test('buildDecision produces revise with reason and expectedEffect on failure', () => {
  const v = evaluateSummary(summarizeEvents([
    event('turn/start', { turn: 0 }, 1000),
  ], {}), LIMITS);
  const d = buildDecision(v, 'unbalanced turns observed');
  assert.equal(d.action, 'revise');
  assert.equal(d.target, 'harness');
  assert.equal(d.reason, 'unbalanced turns observed');
  assert.ok(typeof d.expectedEffect === 'string' && d.expectedEffect.length > 0);
});

test('buildDecision carries a non-empty default reason on failure', () => {
  const v = evaluateSummary(summarizeEvents([
    toolCall(1000, 0, 0, 'call-1', 'bash', { command: 'printf A', description: 'A' }),
    toolCall(1010, 0, 1, 'call-2', 'bash', { command: 'printf A', description: 'A' }),
  ], {}), LIMITS);
  const d = buildDecision(v);
  assert.equal(d.action, 'revise');
  assert.ok(typeof d.reason === 'string' && d.reason.length > 0);
});

test('buildDecision produces stop with satisfied on pass', () => {
  const v = evaluateSummary(summarizeEvents([
    event('turn/start', { turn: 0 }, 1000),
    event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 1010),
  ], {}), LIMITS);
  const d = buildDecision(v);
  assert.equal(d.action, 'stop');
  assert.equal(d.stopReason, 'satisfied');
});

test('apply rejects missing ctx', () => {
  assert.throws(() => apply(null, {}), /ctx is required/);
});

test('apply rejects ctx without on/provide', () => {
  assert.throws(() => apply({}, {}), /ctx\.on is required/);
  assert.throws(() => apply({ on() {} }, {}), /ctx\.provide is required/);
});

test('apply registers the service and observes real-shaped session events', () => {
  const handlers = [];
  const provided = new Map();
  const ctx = {
    on(evt, fn) { handlers.push([evt, fn]); },
    provide(key, value) { provided.set(key, value); },
  };
  const svc = apply(ctx, { limits: LIMITS });
  assert.ok(provided.has('amieEvalFeedback'));
  assert.equal(provided.get('amieEvalFeedback'), svc);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0][0], 'session/event');

  const session = { id: 's1' };
  handlers[0][1](session, event('turn/start', { turn: 0 }, 1000));
  handlers[0][1](session, event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 1010));
  const v = svc.evaluate(session);
  assert.equal(v.passed, true);
  svc.reset(session);
  assert.equal(svc.summary(session).eventCount, 0);
});

/**
 * Host-installed behaviour check: uses the real registration and real Session
 * event transport supplied by the running DSH host; no fake ctx, no import of
 * the host internals.
 */
export async function runtimeCheck(ctx, check, options = {}) {
  check.ok(ctx && typeof ctx === 'object', 'ctx required');
  check.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create required');
  if (options && options.role !== undefined) {
    check.equal(options.role, 'evaluationFeedback', 'entry role must be evaluationFeedback');
  }

  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('amieEvalFeedback')
    : ctx.amieEvalFeedback;
  check.ok(service && typeof service === 'object', 'amieEvalFeedback service must be registered');
  for (const method of ['record', 'summary', 'evaluate', 'decision', 'reset']) {
    check.equal(typeof service[method], 'function', 'amieEvalFeedback.' + method + ' must be a function');
  }

  const cwd = (typeof ctx.cwd === 'string' && ctx.cwd) || process.cwd();
  const newSession = () => {
    const session = ctx.sessions.create(undefined, { meta: { cwd } });
    check.ok(session && typeof session.append === 'function', 'session.append required');
    return session;
  };

  const args = JSON.stringify({ command: 'printf A', description: '标记 A' });
  const s1 = newSession();
  s1.append('turn/start', { turn: 0 });
  s1.append('step/start', { turn: 0, step: 0 });
  s1.append('tool/call', { turn: 0, step: 0, callId: 'rt-call-1', name: 'bash', arguments: args });
  s1.append('step/end', { turn: 0, step: 0 });
  await new Promise((resolve) => setTimeout(resolve, 15));
  s1.append('step/start', { turn: 0, step: 1 });
  s1.append('tool/call', { turn: 0, step: 1, callId: 'rt-call-2', name: 'bash', arguments: args });
  s1.append('step/end', { turn: 0, step: 1 });
  s1.append('turn/end', { turn: 0, reason: { kind: 'completed' } });

  const summary = service.summary(s1);
  check.ok(summary.eventCount >= 8, 'expected at least 8 observed events, got ' + summary.eventCount);
  check.equal(summary.turnStarts, 1, 'turn/start evidence must be counted');
  check.equal(summary.turnEnds, 1, 'turn/end evidence must be counted');
  check.equal(summary.stepStarts, 2, 'step/start evidence must be counted');
  check.equal(summary.stepEnds, 2, 'step/end evidence must be counted');
  check.equal(summary.toolCalls, 2, 'real tool/call events must be counted');
  check.ok(
    summary.repeatedToolCalls >= 1,
    'identical real tool/call arguments must be counted as repetition, got ' + summary.repeatedToolCalls,
  );
  check.ok(
    typeof summary.elapsedMs === 'number' && summary.elapsedMs >= 1,
    'elapsed time must come from real event times, got ' + summary.elapsedMs,
  );

  const verdict = service.evaluate(s1);
  check.equal(verdict.passed, false, 'repetition must violate the default limits');
  check.ok(
    Array.isArray(verdict.violations) && verdict.violations.some((v) => v.code === 'repeated-tool-calls'),
    'repetition must surface as repeated-tool-calls',
  );
  check.equal(verdict.decision, 'revise', 'violations must advise revise');
  const decision = service.decision(s1);
  check.equal(decision.action, 'revise', 'decision must follow the verdict');
  check.ok(typeof decision.reason === 'string' && decision.reason.length > 0, 'revise needs a reason');

  const s2 = newSession();
  s2.append('turn/start', { turn: 0 });
  s2.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  const clean = service.summary(s2);
  check.equal(clean.turnStarts, 1, 'clean session turn/start must be counted');
  check.equal(clean.toolCalls, 0, 'sessions must keep independent evidence');
  check.equal(service.evaluate(s2).passed, true, 'clean session must pass');
  check.equal(service.decision(s2).action, 'stop', 'clean session must advise stop');

  const s3 = newSession();
  s3.append('turn/start', { turn: 0 });
  s3.append('step/start', { turn: 0, step: 0 });
  s3.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  const unbalanced = service.evaluate(s3);
  check.equal(unbalanced.passed, false, 'unbalanced steps must fail');
  check.ok(unbalanced.violations.some((v) => v.code === 'unbalanced-steps'), 'unbalanced-steps expected');

  const s4 = newSession();
  s4.append('compaction/end', { compactionId: 'rt-compaction-1', error: 'summarizer failed' });
  check.ok(service.summary(s4).failedCompactions >= 1, 'failed compaction must be counted');
  check.ok(
    service.evaluate(s4).violations.some((v) => v.code === 'failed-compactions'),
    'failed-compactions expected',
  );

  const s5 = newSession();
  s5.append('tool/result', {
    turn: 0,
    step: 0,
    message: {
      id: 'rt-result-1',
      role: 'tool',
      source: { kind: 'tool', callId: 'rt-call-error' },
      toolCallId: 'rt-call-error',
      content: [{ type: 'text', text: 'failed' }],
      isError: true,
    },
  }, { surfaceOp: 'append' });
  check.ok(service.summary(s5).errors >= 1, 'tool/result isError must be counted as an error');
  check.ok(
    service.evaluate(s5).violations.some((v) => v.code === 'errors'),
    'errors violation expected',
  );

  service.reset(s2);
  check.equal(service.summary(s2).eventCount, 0, 'reset must clear session evidence');

  check.throws(() => apply(null, {}), /ctx is required/);
}