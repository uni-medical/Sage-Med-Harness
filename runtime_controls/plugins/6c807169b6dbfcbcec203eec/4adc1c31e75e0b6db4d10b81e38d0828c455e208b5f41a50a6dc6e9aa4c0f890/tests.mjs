// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  detectError,
  classifyExecution,
  parseToolResultText,
  errorSignature,
  nextRepairState,
  buildRepairPrompt,
  apply,
} from './index.mjs';

test('exports plugin metadata', () => {
  assert.equal(name, 'autoba-acr-feedback');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('detectError finds command-not-found', () => {
  const r = detectError('bash: trimmomatic: command not found');
  assert.equal(r.hasError, true);
  assert.equal(r.code, 'command-not-found');
});

test('detectError finds permission denied', () => {
  const r = detectError('open /data/x.fq: Permission denied');
  assert.equal(r.hasError, true);
  assert.equal(r.code, 'permission-denied');
});

test('detectError finds dependency error', () => {
  const r = detectError('PackagesNotFoundError: The following packages are not available from current channels: dapar');
  assert.equal(r.hasError, true);
  assert.equal(r.code, 'dependency-error');
});

test('detectError returns none for clean output', () => {
  const r = detectError('All reads processed successfully.\n');
  assert.equal(r.hasError, false);
  assert.equal(r.code, 'none');
});

test('detectError handles empty and nullish input', () => {
  assert.equal(detectError('').hasError, false);
  assert.equal(detectError(null).hasError, false);
  assert.equal(detectError(undefined).hasError, false);
});

test('detectError rejects non-string input', () => {
  assert.throws(() => detectError(42), TypeError);
});

test('classifyExecution prefers stderr over stdout', () => {
  const r = classifyExecution({ stderr: 'command not found', stdout: 'syntax error', exitCode: 0 });
  assert.equal(r.failed, true);
  assert.equal(r.source, 'stderr');
  assert.equal(r.code, 'command-not-found');
});

test('classifyExecution falls back to stdout', () => {
  const r = classifyExecution({ stderr: '', stdout: 'syntax error near unexpected token', exitCode: 0 });
  assert.equal(r.failed, true);
  assert.equal(r.source, 'stdout');
  assert.equal(r.code, 'syntax-error');
});

test('classifyExecution treats nonzero exit as failure', () => {
  const r = classifyExecution({ stderr: '', stdout: 'done', exitCode: 2 });
  assert.equal(r.failed, true);
  assert.equal(r.code, 'nonzero-exit');
});

test('classifyExecution success path', () => {
  const r = classifyExecution({ stderr: '', stdout: 'ok', exitCode: 0 });
  assert.equal(r.failed, false);
  assert.equal(r.code, 'none');
});

test('classifyExecution treats a host tool error without known text as a failure', () => {
  const r = classifyExecution({ stderr: '', stdout: 'tool crashed while streaming', exitCode: undefined, isError: true });
  assert.equal(r.failed, true);
  assert.equal(r.code, 'unknown');
  assert.equal(r.source, 'isError');
  assert.match(r.matchedText, /tool crashed/);
});

test('classifyExecution rejects bad types', () => {
  assert.throws(() => classifyExecution({ stderr: 1 }), TypeError);
  assert.throws(() => classifyExecution({ stdout: {} }), TypeError);
  assert.throws(() => classifyExecution({ exitCode: '1' }), TypeError);
  assert.throws(() => classifyExecution({ isError: 'true' }), TypeError);
});

test('parseToolResultText separates stdout, stderr and trailing markers', () => {
  const parsed = parseToolResultText('[stderr]\nbash: line 1: trimmomatic: command not found\n[exit code: 127]');
  assert.equal(parsed.stdout, '');
  assert.equal(parsed.stderr, 'bash: line 1: trimmomatic: command not found');
  assert.equal(parsed.exitCode, 127);
  assert.equal(parsed.isError, false);
  assert.equal(parsed.hasProcessSignal, true);
});

test('parseToolResultText keeps stdout and strips the exit marker', () => {
  const parsed = parseToolResultText('processed 10 reads\nfastqc report written\n[exit code: 0]');
  assert.equal(parsed.stdout, 'processed 10 reads\nfastqc report written');
  assert.equal(parsed.stderr, '');
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.isError, false);
});

test('parseToolResultText marks infrastructure markers and tool errors as failures', () => {
  const denied = parseToolResultText('cat /root/x\n[sandbox: file access denied under workspace-write mode]');
  assert.equal(denied.isError, true);
  assert.match(denied.stderr, /access denied/);

  const hostError = parseToolResultText('spawn failed', true);
  assert.equal(hostError.isError, true);
  assert.equal(hostError.stderr, 'spawn failed');
  assert.equal(hostError.stdout, '');

  const empty = parseToolResultText('');
  assert.equal(empty.stdout, '');
  assert.equal(empty.stderr, '');
  assert.equal(empty.exitCode, undefined);
});

test('errorSignature is stable and empty for success', () => {
  const a = errorSignature({ failed: true, code: 'command-not-found', matchedText: 'command not found' });
  const b = errorSignature({ failed: true, code: 'command-not-found', matchedText: 'command not found' });
  assert.equal(a, b);
  assert.equal(a.length, 16);
  assert.equal(errorSignature({ failed: false }), '');
});

test('errorSignature rejects non-object', () => {
  assert.throws(() => errorSignature(null), TypeError);
});

test('nextRepairState retries on first failure', () => {
  const s = nextRepairState(undefined, { failed: true, code: 'command-not-found', matchedText: 'x' }, { maxAttempts: 3 });
  assert.equal(s.action, 'retry');
  assert.equal(s.attempts, 1);
  assert.equal(s.status, 'retrying');
});

test('nextRepairState stops on success', () => {
  const s = nextRepairState({ attempts: 1, consecutiveFailures: 1, signatureCounts: {}, lastCode: 'x', status: 'retrying' }, { failed: false });
  assert.equal(s.action, 'stop');
  assert.equal(s.status, 'succeeded');
  assert.equal(s.consecutiveFailures, 0);
});

test('nextRepairState escalates on repeated signature', () => {
  const cls = { failed: true, code: 'command-not-found', matchedText: 'command not found' };
  const first = nextRepairState(undefined, cls, { maxAttempts: 5, maxRepeatedSignatures: 2 });
  assert.equal(first.action, 'retry');
  const second = nextRepairState(first, cls, { maxAttempts: 5, maxRepeatedSignatures: 2 });
  assert.equal(second.action, 'stop');
  assert.equal(second.status, 'escalated');
  assert.equal(second.reason, 'repeated-error-signature');
});

test('nextRepairState exhausts max attempts', () => {
  const cls = { failed: true, code: 'missing-file', matchedText: 'no such file' };
  let s = nextRepairState(undefined, cls, { maxAttempts: 2, maxRepeatedSignatures: 99 });
  s = nextRepairState(s, { failed: true, code: 'syntax-error', matchedText: 'syntax error' }, { maxAttempts: 2, maxRepeatedSignatures: 99 });
  assert.equal(s.action, 'stop');
  assert.equal(s.status, 'exhausted');
  assert.equal(s.reason, 'max-attempts-reached');
});

test('nextRepairState rejects non-object classification', () => {
  assert.throws(() => nextRepairState(undefined, null), TypeError);
});

test('buildRepairPrompt includes task, code and error', () => {
  const p = buildRepairPrompt({
    task: 'align reads',
    code: 'hisat2 -x mm39 -U a.fq',
    classification: { failed: true, code: 'missing-file', matchedText: 'no such file or directory' },
    attempt: 2,
  });
  assert.match(p, /Repair attempt 2/);
  assert.match(p, /align reads/);
  assert.match(p, /hisat2 -x mm39/);
  assert.match(p, /missing-file/);
});

test('buildRepairPrompt rejects missing task or success classification', () => {
  assert.throws(() => buildRepairPrompt({ classification: { failed: true } }), TypeError);
  assert.throws(() => buildRepairPrompt({ task: 'x', classification: { failed: false } }), TypeError);
});

function makeFakeCtx() {
  const provided = new Map();
  const contexts = [];
  const listeners = [];
  return {
    provided,
    contexts,
    listeners,
    ctx: {
      provide(key, value) { provided.set(key, value); },
      systemPrompt: {
        context(spec) { contexts.push(spec); },
      },
      on(event, handler) { listeners.push({ event, handler }); },
    },
  };
}

test('apply registers service and records executions', () => {
  const { provided, contexts, listeners, ctx } = makeFakeCtx();
  apply(ctx, { maxAttempts: 2, maxRepeatedSignatures: 2 });
  assert.ok(provided.has('autobaAcrFeedback'));
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'autoba-acr-feedback-context');
  assert.equal(typeof contexts[0].text, 'function');
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].event, 'session/event');

  const svc = provided.get('autobaAcrFeedback');
  const r1 = svc.recordExecution('s1', { stderr: 'bash: foo: command not found', stdout: '', exitCode: 127 });
  assert.equal(r1.classification.failed, true);
  assert.equal(r1.action, 'retry');
  const r2 = svc.recordExecution('s1', { stderr: 'bash: foo: command not found', stdout: '', exitCode: 127 });
  assert.equal(r2.action, 'stop');
  assert.equal(r2.reason, 'repeated-error-signature');
  const summary = svc.getSummary('s1');
  assert.equal(summary.attempts, 2);
  assert.equal(summary.status, 'escalated');
  assert.match(contexts[0].text(), /autoba-acr-feedback/);
  assert.match(contexts[0].text(), /s1/);
});

test('apply observer consumes real tool/call and tool/result session events', () => {
  const { provided, contexts, listeners, ctx } = makeFakeCtx();
  apply(ctx, {});
  const svc = provided.get('autobaAcrFeedback');
  const handler = listeners[0].handler;
  const session = { id: 'sess-tool' };

  handler(session, {
    type: 'tool/call',
    data: {
      turn: 0,
      step: 0,
      callId: 'call-1',
      name: 'bash',
      arguments: JSON.stringify({ command: 'trimmomatic SE reads.fq out.fq', description: 'trim reads' }),
    },
  });
  handler(session, {
    type: 'tool/result',
    data: {
      turn: 0,
      step: 0,
      message: {
        id: 'msg-1',
        role: 'tool',
        toolCallId: 'call-1',
        isError: false,
        source: { kind: 'tool', callId: 'call-1' },
        content: [{ type: 'text', text: '[stderr]\nbash: line 1: trimmomatic: command not found\n[exit code: 127]' }],
      },
    },
  });

  const summary = svc.getSummary('sess-tool');
  assert.ok(summary, 'observer must record evidence from a real tool/result event');
  assert.equal(summary.attempts, 1);
  assert.equal(summary.lastCode, 'command-not-found');
  assert.equal(summary.status, 'retrying');
  assert.match(summary.repairPrompt, /trim reads/);
  assert.match(summary.repairPrompt, /trimmomatic SE reads\.fq/);
  assert.ok(!contexts[0].text().includes('no execution attempts recorded'));

  // A non-execution tool result with no process markers is not evidence.
  handler(session, { type: 'tool/call', data: { turn: 0, step: 1, callId: 'call-2', name: 'read', arguments: '{"filePath":"a.txt"}' } });
  handler(session, {
    type: 'tool/result',
    data: {
      turn: 0,
      step: 1,
      message: { id: 'msg-2', role: 'tool', toolCallId: 'call-2', content: [{ type: 'text', text: 'file body' }] },
    },
  });
  assert.equal(svc.getSummary('sess-tool').attempts, 1);

  // Repeated identical failure escalates through the observer path too.
  handler(session, { type: 'tool/call', data: { turn: 0, step: 2, callId: 'call-3', name: 'bash', arguments: '{"command":"trimmomatic SE reads.fq out.fq"}' } });
  handler(session, {
    type: 'tool/result',
    data: {
      turn: 0,
      step: 2,
      message: { id: 'msg-3', role: 'tool', toolCallId: 'call-3', content: [{ type: 'text', text: '[stderr]\nbash: line 1: trimmomatic: command not found\n[exit code: 127]' }] },
    },
  });
  assert.equal(svc.getSummary('sess-tool').status, 'escalated');
});

test('apply observer ignores malformed events instead of throwing', () => {
  const { listeners, ctx } = makeFakeCtx();
  apply(ctx, {});
  const handler = listeners[0].handler;
  assert.doesNotThrow(() => handler({ id: 's' }, { type: 'tool/result', data: { message: null } }));
  assert.doesNotThrow(() => handler({ id: 's' }, { type: 'tool/call', data: {} }));
  assert.doesNotThrow(() => handler(null, { type: 'tool/result', data: {} }));
  assert.doesNotThrow(() => handler({ id: 's' }, null));
});

test('apply rejects missing ctx', () => {
  assert.throws(() => apply(null), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'runtimeCheck requires a real DSH context');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create must exist');

  const reflect = ctx.reflect;
  let service;
  if (reflect && typeof reflect.get === 'function') {
    service = reflect.get('autobaAcrFeedback');
    if (service && typeof service.then === 'function') service = await service;
  }
  if (!service) service = ctx.autobaAcrFeedback;
  assert.ok(service, 'autobaAcrFeedback service must be provided by the plugin');
  assert.equal(typeof service.recordExecution, 'function');
  assert.equal(typeof service.getSummary, 'function');

  let session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  if (session && typeof session.then === 'function') session = await session;
  assert.ok(session, 'session must be created');
  const sessionId = session.id || (session.header && session.header.id);
  assert.ok(sessionId, 'session must expose an id');

  // Drive a real native session event sequence so the plugin observes it.
  session.append('step/start', { turn: 0, step: 0 });
  session.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'call-acr-probe',
    name: 'bash',
    arguments: JSON.stringify({ command: 'trimmomatic SE reads.fq out.fq', description: 'trim reads' }),
  });
  session.append(
    'tool/result',
    {
      turn: 0,
      step: 0,
      message: {
        id: 'msg-acr-probe',
        role: 'tool',
        toolCallId: 'call-acr-probe',
        isError: false,
        source: { kind: 'tool', callId: 'call-acr-probe' },
        content: [{ type: 'text', text: '[stderr]\nbash: line 1: trimmomatic: command not found\n[exit code: 127]' }],
      },
    },
    { surfaceOp: 'append' },
  );

  const summary = service.getSummary(sessionId);
  assert.ok(summary, 'plugin must have observed the native tool/result event');
  assert.equal(summary.attempts, 1);
  assert.equal(summary.lastCode, 'command-not-found');
  assert.equal(summary.status, 'retrying');

  // The dynamic context section must be discoverable by its own section name.
  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : [];
  const section = contexts.find((entry) => entry && entry.name === 'autoba-acr-feedback-context');
  assert.ok(section, 'the autoba-acr-feedback-context must be assembled');
  const sectionText = typeof section.text === 'function' ? await section.text() : section.text;
  assert.equal(typeof sectionText, 'string');
  assert.match(sectionText, /autoba-acr-feedback/);
  assert.ok(sectionText.includes(sessionId), 'context must reference the observed session');
  assert.match(sectionText, /command-not-found/);
  assert.match(sectionText, /retrying/);

  // Missing-input rejection path.
  assert.throws(() => service.recordExecution('', { stderr: 'x' }), TypeError);
  assert.equal(service.getSummary(''), null);

  // Deterministic classification differs from default (no-error) behaviour.
  const clean = service.classifyExecution({ stderr: '', stdout: 'ok', exitCode: 0 });
  assert.equal(clean.failed, false);
  const failed = service.classifyExecution({ stderr: 'Permission denied', stdout: '', exitCode: 1 });
  assert.equal(failed.failed, true);
  assert.equal(failed.code, 'permission-denied');
}