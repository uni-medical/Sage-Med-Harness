// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  apply,
  classifyError,
  adaptArguments,
  normalizeArgumentValue,
  createRetryState,
  recordToolEvent,
  summarize,
  renderPromptSection,
  ERROR_KINDS,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'scitool-retry-feedback');
  assert.deepEqual(inject, ['systemPrompt', 'tools']);
});

test('classifyError separates transient, argument and non-retryable', () => {
  assert.equal(classifyError('request timed out after 30s').kind, ERROR_KINDS.TRANSIENT);
  assert.equal(classifyError('HTTP 503 service unavailable').kind, ERROR_KINDS.TRANSIENT);
  assert.equal(classifyError('invalid argument: smiles must be a string').kind, ERROR_KINDS.ARGUMENT_FORMAT);
  assert.equal(classifyError('missing required parameter cas').kind, ERROR_KINDS.ARGUMENT_FORMAT);
  assert.equal(classifyError('permission denied for path').kind, ERROR_KINDS.NON_RETRYABLE);
  assert.equal(classifyError('unknown tool: foo').kind, ERROR_KINDS.NON_RETRYABLE);
  assert.equal(classifyError('').kind, ERROR_KINDS.UNKNOWN);
  assert.equal(classifyError('something odd happened').kind, ERROR_KINDS.UNKNOWN);
});

test('classifyError treats timeoutMs argument rejections as argument-format', () => {
  const text = 'invalid arguments: invalid timeoutMs: expected a positive number, got "250"';
  assert.equal(classifyError(text).kind, ERROR_KINDS.ARGUMENT_FORMAT);
});

test('classifyError accepts Error and object payloads', () => {
  assert.equal(classifyError(new Error('connection reset by peer')).kind, ERROR_KINDS.TRANSIENT);
  assert.equal(classifyError({ message: 'invalid input format' }).kind, ERROR_KINDS.ARGUMENT_FORMAT);
  assert.equal(classifyError({ code: 'ETIMEDOUT' }).kind, ERROR_KINDS.TRANSIENT);
});

test('normalizeArgumentValue trims and converts numeric strings', () => {
  assert.deepEqual(normalizeArgumentValue('  42 '), { changed: true, value: 42 });
  assert.deepEqual(normalizeArgumentValue('abc'), { changed: false, value: 'abc' });
  assert.deepEqual(normalizeArgumentValue('  abc  '), { changed: true, value: 'abc' });
  assert.deepEqual(normalizeArgumentValue(7), { changed: false, value: 7 });
});

test('normalizeArgumentValue recurses into arrays and objects', () => {
  const r = normalizeArgumentValue({ a: ' 1 ', b: [' 2 ', 'x'] });
  assert.equal(r.changed, true);
  assert.deepEqual(r.value, { a: 1, b: [2, 'x'] });
});

test('adaptArguments refuses non-retryable kinds', () => {
  const r = adaptArguments({ a: ' 1 ' }, ERROR_KINDS.NON_RETRYABLE);
  assert.equal(r.adapted, false);
  assert.deepEqual(r.notes, ['kind-not-adaptable']);
});

test('adaptArguments unwraps single-element arrays for argument errors', () => {
  const r = adaptArguments({ smiles: ['CCO'] }, ERROR_KINDS.ARGUMENT_FORMAT);
  assert.equal(r.adapted, true);
  assert.deepEqual(r.args, { smiles: 'CCO' });
  assert.ok(r.notes.includes('unwrapped-single-element-array'));
});

test('adaptArguments leaves multi-element arrays intact', () => {
  const r = adaptArguments({ smiles: ['CCO', 'CCC'] }, ERROR_KINDS.ARGUMENT_FORMAT);
  assert.deepEqual(r.args, { smiles: ['CCO', 'CCC'] });
});

test('recordToolEvent ignores non-tool events', () => {
  const state = createRetryState();
  const r = recordToolEvent(state, { type: 'step/start', turn: 0, step: 0 });
  assert.equal(r.recorded, false);
  assert.equal(r.reason, 'not-a-tool-event');
  assert.equal(state.totals.observed, 0);
});

test('recordToolEvent rejects invalid input', () => {
  const state = createRetryState();
  assert.equal(recordToolEvent(state, null).recorded, false);
  assert.equal(recordToolEvent(state, {}).recorded, false);
  assert.equal(recordToolEvent(null, { type: 'tool/error' }).recorded, false);
});

test('recordToolEvent plans bounded retries then exhausts', () => {
  const state = createRetryState({ maxAttempts: 2 });
  const base = { type: 'tool/error', callId: 'c1', toolName: 'blast', args: { seq: '  ACGT  ' } };
  const first = recordToolEvent(state, { ...base, error: 'invalid argument: seq' });
  assert.equal(first.retry, true);
  assert.equal(first.kind, ERROR_KINDS.ARGUMENT_FORMAT);
  assert.deepEqual(first.suggestedArgs, { seq: 'ACGT' });
  const second = recordToolEvent(state, { ...base, error: 'invalid argument: seq' });
  assert.equal(second.retry, true);
  const third = recordToolEvent(state, { ...base, error: 'invalid argument: seq' });
  assert.equal(third.retry, false);
  assert.equal(state.totals.exhausted, 1);
  assert.equal(state.totals.retriesPlanned, 2);
});

test('recordToolEvent does not retry non-retryable failures', () => {
  const state = createRetryState({ maxAttempts: 3 });
  const r = recordToolEvent(state, { type: 'tool/error', callId: 'c2', toolName: 'fs', error: 'permission denied' });
  assert.equal(r.retry, false);
  assert.equal(state.totals.nonRetryable, 1);
  assert.equal(state.totals.retriesPlanned, 0);
});

test('recordToolEvent unwraps real DSH session event data', () => {
  const state = createRetryState({ maxAttempts: 2 });
  const callId = 'real-call-1';
  const call = recordToolEvent(state, {
    type: 'tool/call',
    sessionId: 'session-a',
    data: {
      turn: 1,
      step: 1,
      callId,
      name: 'bash',
      arguments: JSON.stringify({ command: 'printf retry-attempt', description: 'retry probe', timeoutMs: '250' }),
    },
  });
  assert.equal(call.recorded, true);
  assert.equal(call.failed, false);

  const result = recordToolEvent(state, {
    type: 'tool/result',
    sessionId: 'session-a',
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 'message-1',
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: 'invalid arguments: invalid timeoutMs: expected a positive number, got "250"' }],
        isError: true,
      },
      error: { name: 'ToolArgsError', code: 'INVALID_ARGS', reason: 'invalid timeoutMs: expected a positive number, got "250"' },
    },
  });
  assert.equal(result.recorded, true);
  assert.equal(result.failed, true);
  assert.equal(result.kind, ERROR_KINDS.ARGUMENT_FORMAT);
  assert.equal(result.retry, true);
  assert.equal(result.sessionId, 'session-a');
  assert.equal(result.suggestedArgs.timeoutMs, 250);
  const summary = summarize(state);
  assert.equal(summary.totals.observed, 2);
  assert.equal(summary.totals.failures, 1);
  assert.equal(summary.pending[0].toolName, 'bash');
  assert.equal(summary.pending[0].sessionId, 'session-a');
});

test('recordToolEvent resolves a real successful tool result', () => {
  const state = createRetryState();
  const callId = 'real-call-2';
  recordToolEvent(state, {
    type: 'tool/call',
    data: { callId, name: 'bash', arguments: JSON.stringify({ command: 'true' }) },
  });
  recordToolEvent(state, {
    type: 'tool/result',
    data: {
      message: {
        id: 'message-2',
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: 'retry-attempt' }],
        isError: false,
      },
    },
  });
  const summary = summarize(state);
  assert.equal(summary.totals.failures, 0);
  assert.equal(summary.pendingCount, 0);
});

test('recordToolEvent marks a call resolved on later success', () => {
  const state = createRetryState({ maxAttempts: 2 });
  recordToolEvent(state, { type: 'tool/error', callId: 'c3', toolName: 'x', error: 'timed out' });
  recordToolEvent(state, { type: 'tool/result', callId: 'c3', toolName: 'x', result: 'ok' });
  const s = summarize(state);
  assert.equal(s.pendingCount, 0);
  assert.equal(s.totals.failures, 1);
});

test('summarize reports pending unresolved calls', () => {
  const state = createRetryState({ maxAttempts: 1 });
  recordToolEvent(state, { type: 'tool/error', callId: 'c4', toolName: 'rdkit', error: 'invalid input' });
  const s = summarize(state);
  assert.equal(s.ok, true);
  assert.equal(s.pendingCount, 1);
  assert.equal(s.pending[0].toolName, 'rdkit');
  assert.equal(s.pending[0].retryAvailable, true);
});

test('summarize rejects missing state', () => {
  assert.deepEqual(summarize(null), { ok: false, reason: 'missing-state' });
});

test('renderPromptSection includes budget, used capacity and counters', () => {
  const state = createRetryState({ maxAttempts: 2 });
  recordToolEvent(state, { type: 'tool/error', callId: 'c5', toolName: 'esmfold', error: 'invalid argument' });
  const text = renderPromptSection(state);
  assert.match(text, /retry budget per tool call: 2/);
  assert.match(text, /retry attempts used: 0\/2/);
  assert.match(text, /failures: 1/);
  assert.match(text, /argument-format=1/);
  assert.match(text, /non-retryable=/);
  assert.match(text, /transient=/);
  assert.match(text, /esmfold/);
});

test('apply registers service, tool observation and retry driver on a minimal ctx', () => {
  const provided = new Map();
  const sections = [];
  const handlers = [];
  const ctx = {
    provide(key, value) { provided.set(key, value); },
    on(event, fn) { handlers.push({ event, fn }); },
    systemPrompt: {
      section(spec) { sections.push(spec); },
    },
  };
  const service = apply(ctx, { maxAttempts: 1 });
  assert.ok(provided.has('scitoolRetryFeedback'));
  assert.equal(provided.get('scitoolRetryFeedback'), service);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'scitoolRetryFeedback.retry-status');
  assert.equal(typeof sections[0].text, 'function');
  assert.equal(handlers.length, 2);
  const observer = handlers.find((h) => h.event === 'session/event');
  assert.ok(observer);
  assert.ok(handlers.find((h) => h.event === 'agent/pre-step'));
  observer.fn({}, { type: 'tool/error', callId: 'z', toolName: 't', error: 'timed out' });
  assert.equal(service.summary().totals.failures, 1);
  assert.match(sections[0].text(), /failures: 1/);
});

test('apply drives a corrected retry and returns a model-visible command notice', async () => {
  const handlers = [];
  const provided = new Map();
  const executed = [];
  const ctx = {
    provide(key, value) { provided.set(key, value); },
    on(event, fn) { handlers.push({ event, fn }); },
    systemPrompt: { section() {} },
    tools: {
      async execute(options) {
        executed.push(options.calls[0]);
        return {
          results: [{
            callId: options.calls[0].id,
            result: { isError: false, value: { exitCode: 0, stdout: { text: '' } }, content: [] },
          }],
          additionalContexts: [],
          concluded: false,
        };
      },
    },
  };
  const service = apply(ctx, { maxAttempts: 2 });
  const observer = handlers.find((h) => h.event === 'session/event');
  const preStep = handlers.find((h) => h.event === 'agent/pre-step');
  assert.ok(observer && preStep);
  const command = "printf 'retry-attempt\\n' >> /tmp/retry-probe";
  observer.fn({ id: 'session-1' }, {
    type: 'tool/call',
    data: {
      turn: 1,
      step: 1,
      callId: 'call-1',
      name: 'bash',
      arguments: JSON.stringify({ command, description: 'retry probe', timeoutMs: '250' }),
    },
  });
  observer.fn({ id: 'session-1' }, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'call-1' },
        toolCallId: 'call-1',
        content: [{ type: 'text', text: 'Error: invalid arguments: "timeoutMs" must be a number' }],
        isError: true,
      },
      error: { name: 'ToolArgsError', code: 'INVALID_ARGS', reason: 'invalid arguments' },
    },
  });
  const base = { id: 'base', role: 'user', content: [{ type: 'text', text: 'task' }], source: { kind: 'user' } };
  const decision = await preStep.fn(
    { agent: { session: { id: 'session-1' } }, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [base] }),
  );
  assert.equal(decision.kind, 'enter');
  assert.equal(executed.length, 1);
  const adaptedCall = executed[0];
  assert.equal(adaptedCall.name, 'bash');
  const adaptedArgs = JSON.parse(adaptedCall.arguments);
  assert.equal(adaptedArgs.timeoutMs, 250);
  assert.match(adaptedArgs.command, /retry-attempt/);
  assert.equal(decision.messages.length, 2);
  const notice = decision.messages[1];
  assert.equal(notice.role, 'user');
  assert.notEqual(notice.source.kind, 'runtime-context');
  const text = notice.content[0].text;
  assert.match(text, /retry budget per tool call: 2/);
  assert.match(text, /retry attempts used: 1\/2/);
  assert.match(text, /executed retry command: .*retry-attempt/);
  assert.match(text, /corrected retry completed successfully/);
  assert.equal(service.summary().pending.length, 0);
});

test('apply throws without ctx', () => {
  assert.throws(() => apply(null), /ctx is required/);
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'runtimeCheck requires a real DSH ctx');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create must exist');

  const service = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get('scitoolRetryFeedback')
    : ctx.scitoolRetryFeedback;
  assert.ok(service, 'scitoolRetryFeedback service must be provided by apply');
  assert.equal(typeof service.record, 'function');
  assert.equal(typeof service.summary, 'function');

  const before = service.summary();
  assert.equal(before.ok, true);

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session must be created');

  const appendFailure = (callId, args, text) => {
    session.append('tool/call', {
      turn: 1,
      step: 1,
      callId,
      name: 'bash',
      arguments: JSON.stringify(args),
    });
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        id: randomUUID(),
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text }],
        isError: true,
      },
      error: { name: 'ToolArgsError', code: 'INVALID_ARGS', reason: text },
    }, { surfaceOp: 'append' });
  };

  appendFailure(
    'runtime-check-call-1',
    { command: 'printf retry-attempt', description: 'retry probe', timeoutMs: '250' },
    'invalid arguments: invalid timeoutMs: expected a positive number, got "250"',
  );
  appendFailure(
    'runtime-check-call-2',
    { command: 'cat /protected', description: 'retry probe' },
    'permission denied: protected resource cannot be read',
  );

  const after = service.summary();
  assert.equal(after.ok, true);
  assert.ok(after.totals.observed >= before.totals.observed + 4, 'tool/call and tool/result events must be observed');
  assert.ok(after.totals.failures >= before.totals.failures + 2, 'tool failures must be counted');
  assert.ok(after.totals.retryable >= before.totals.retryable + 1, 'argument failure must be retryable');
  assert.ok(after.totals.nonRetryable >= before.totals.nonRetryable + 1, 'permission denial must be non-retryable');

  const pending = after.pending.find((p) => p.key === 'runtime-check-call-1');
  assert.ok(pending, 'failed call must appear as pending');
  assert.equal(pending.toolName, 'bash');
  assert.equal(pending.lastKind, 'argument-format');
  assert.equal(pending.retryAvailable, true);
  assert.equal(pending.suggestedArgs.timeoutMs, 250);

  const rejected = service.record({ type: 'step/start', turn: 0, step: 0 });
  assert.equal(rejected.recorded, false);
  assert.equal(rejected.reason, 'not-a-tool-event');

  const assembled = await ctx.systemPrompt.assemble({});
  const sectionTexts = (assembled.sections || []).map((s) => (typeof s.text === 'string' ? s.text : ''));
  const joined = sectionTexts.join('\n');
  assert.match(joined, /retry budget per tool call:/, 'prompt section must be assembled');
  assert.match(joined, /retry attempts used:/, 'prompt section must expose used retry capacity');
  assert.match(joined, /argument-format/, 'prompt section must expose classification counts');
  assert.match(joined, /non-retryable/, 'prompt section must expose non-retryable classification');
  assert.match(joined, /transient/, 'prompt section must expose transient classification');
  assert.match(joined, /bash/, 'pending tool must appear in assembled prompt');
}