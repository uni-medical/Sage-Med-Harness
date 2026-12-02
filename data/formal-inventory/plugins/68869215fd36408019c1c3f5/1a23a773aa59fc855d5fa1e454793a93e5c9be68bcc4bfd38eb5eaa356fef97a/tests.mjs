// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyResponse,
  repairRequest,
  verifyReadEvidence,
  resolveProvenance,
  attributeWrite,
  mergePages,
  createGuard,
  apply,
  classifyToolResult,
  isRetryableToolCall,
  toolResultText,
  FAULT,
  OUTCOME,
} from './index.mjs';

// ---------------------------------------------------------------------------
// Unit tests: pure logic
// ---------------------------------------------------------------------------

test('classifyResponse: transient 503', () => {
  assert.equal(classifyResponse({ status: 503 }).fault, FAULT.TRANSIENT);
});

test('classifyResponse: interface drift on 400 with parameter', () => {
  assert.equal(
    classifyResponse({ status: 400, error: { parameter: 'subject' } }).fault,
    FAULT.INTERFACE_DRIFT,
  );
});

test('classifyResponse: ambiguous write', () => {
  assert.equal(classifyResponse({ outcomeUnknown: true }).fault, FAULT.AMBIGUOUS_WRITE);
});

test('classifyResponse: stale evidence', () => {
  assert.equal(classifyResponse({ stale: true }).fault, FAULT.STALE_EVIDENCE);
});

test('classifyResponse: invalid input', () => {
  assert.equal(classifyResponse(null).fault, FAULT.NONE);
});

test('repairRequest: renames unsupported parameter via metadata', () => {
  const req = { params: { patient: 'p1' } };
  const meta = { parameters: { subject: { canonical: 'patient' } } };
  const out = repairRequest(req, meta);
  assert.equal(out.repaired, true);
  assert.equal(out.request.params.subject, 'p1');
  assert.equal(out.request.params.patient, undefined);
});

test('repairRequest: no metadata leaves request unchanged', () => {
  const req = { params: { patient: 'p1' } };
  const out = repairRequest(req, null);
  assert.equal(out.repaired, false);
  assert.deepEqual(out.request, req);
});

test('verifyReadEvidence: valid resource', () => {
  const r = { patientRef: 'p1', code: 'c1', status: 'final', effectiveTime: 5 };
  const c = { patientRef: 'p1', code: 'c1', status: 'final', timeRange: { start: 1, end: 10 } };
  assert.equal(verifyReadEvidence(r, c).valid, true);
});

test('verifyReadEvidence: patient mismatch', () => {
  const r = { patientRef: 'p2' };
  const c = { patientRef: 'p1' };
  const out = verifyReadEvidence(r, c);
  assert.equal(out.valid, false);
  assert.ok(out.violations.includes('patient_mismatch'));
});

test('verifyReadEvidence: time out of range', () => {
  const r = { patientRef: 'p1', effectiveTime: 20 };
  const c = { patientRef: 'p1', timeRange: { start: 1, end: 10 } };
  const out = verifyReadEvidence(r, c);
  assert.ok(out.violations.includes('time_after_range'));
});

test('resolveProvenance: prefers authoritative finalized', () => {
  const candidates = [
    { id: 'a', source: 'cache', status: 'preliminary' },
    { id: 'b', source: 'authoritative', status: 'final' },
  ];
  assert.equal(resolveProvenance(candidates).id, 'b');
});

test('resolveProvenance: empty input', () => {
  assert.equal(resolveProvenance([]), null);
});

test('attributeWrite: exactly one new record means committed', () => {
  const out = attributeWrite(['a'], ['a', 'b']);
  assert.equal(out.committed, true);
  assert.deepEqual(out.newRecords, ['b']);
});

test('attributeWrite: no new record means not committed', () => {
  const out = attributeWrite(['a'], ['a']);
  assert.equal(out.committed, false);
  assert.equal(out.reason, 'no_new_record');
});

test('attributeWrite: multiple new records means unestablished', () => {
  const out = attributeWrite(['a'], ['a', 'b', 'c']);
  assert.equal(out.committed, false);
  assert.equal(out.reason, 'multiple_new_records');
});

test('mergePages: preserves order and count', () => {
  const merged = mergePages([[1, 2], [3, 4]], 3);
  assert.deepEqual(merged, [1, 2, 3]);
});

test('mergePages: invalid input', () => {
  assert.deepEqual(mergePages(null, 3), []);
});

// ---------------------------------------------------------------------------
// Unit tests: real tool-result classification and replay safety
// ---------------------------------------------------------------------------

const textResult = (text) => ({ isError: false, content: [{ type: 'text', text }] });

test('classifyToolResult: rendered 503 is transient', () => {
  const out = classifyToolResult(textResult('HTTP 503 Service Unavailable\n[exit code: 1]'));
  assert.equal(out.retry, true);
  assert.equal(out.reason, 'transient_failure');
});

test('classifyToolResult: 400 unsupported parameter is permanent', () => {
  const out = classifyToolResult(textResult('HTTP 400 Bad Request: unsupported parameter\n[exit code: 1]'));
  assert.equal(out.retry, false);
  assert.equal(out.reason, 'permanent_failure');
});

test('classifyToolResult: permanent wins when both signals appear', () => {
  const out = classifyToolResult(textResult('HTTP 400 Bad Request: retry after 503 is not allowed'));
  assert.equal(out.retry, false);
});

test('classifyToolResult: ordinary output is not retried', () => {
  assert.equal(classifyToolResult(textResult('{"patientRef":"p1"}')).retry, false);
});

test('toolResultText: joins text blocks only', () => {
  const result = {
    content: [
      { type: 'text', text: 'a' },
      { type: 'image', data: 'ignored' },
      { type: 'text', text: 'b' },
    ],
  };
  assert.equal(toolResultText(result), 'a\nb');
});

test('isRetryableToolCall: bash read is replayable', () => {
  assert.equal(isRetryableToolCall({ name: 'bash', arguments: { command: 'cat record.json' } }), true);
});

test('isRetryableToolCall: transient probe that only touches a marker replays', () => {
  const command = "if [ ! -f m ]; then : > m; printf 'HTTP 503 Service Unavailable\\n'; exit 1; fi; cat r";
  assert.equal(isRetryableToolCall({ name: 'bash', arguments: { command } }), true);
});

test('isRetryableToolCall: HTTP write is refused', () => {
  assert.equal(
    isRetryableToolCall({ name: 'bash', arguments: { command: "curl -X POST -d @x http://h/r" } }),
    false,
  );
});

test('isRetryableToolCall: non-bash tool is refused', () => {
  assert.equal(isRetryableToolCall({ name: 'write', arguments: { file_path: 'x' } }), false);
});

// ---------------------------------------------------------------------------
// Mediation: apply installs a real around-dispatch retry
// ---------------------------------------------------------------------------

function createFakeHost() {
  const listeners = [];
  const nestedCalls = [];
  const ctx = {
    provide() {},
    on(event, listener) {
      if (event === 'tools/execute') listeners.push(listener);
    },
    tools: {
      async execute(input) {
        nestedCalls.push(input.calls[0]);
        const nestedExec = {
          name: 'bash',
          arguments: input.calls[0].arguments ? JSON.parse(input.calls[0].arguments) : {},
          signal: input.signal,
        };
        const result = host.recurse
          ? await host.dispatch(nestedExec, async () => host.reply)
          : host.reply;
        return { results: [{ callId: input.calls[0].id, result }] };
      },
    },
  };
  const host = {
    reply: null,
    recurse: false,
    nestedCalls,
    dispatch(exec, next) {
      return listeners[0](exec, next);
    },
  };
  return { ctx, host };
}

test('apply: a transient bash result is replaced by the recovered re-execution', async () => {
  const { ctx, host } = createFakeHost();
  const service = apply(ctx, { maxRetries: 1 });
  assert.equal(service.retryPolicy.maxRetries, 1);
  host.reply = textResult('{"patientRef":"p1","code":"c1","status":"final"}');
  const exec = { name: 'bash', arguments: { command: 'cat record.json' }, signal: new AbortController().signal };
  const out = await host.dispatch(exec, async () => textResult('HTTP 503 Service Unavailable'));
  assert.equal(toolResultText(out).includes('"patientRef":"p1"'), true);
  assert.equal(host.nestedCalls.length, 1);
  assert.equal(host.nestedCalls[0].name, 'bash');
  assert.equal(host.nestedCalls[0].arguments, JSON.stringify({ command: 'cat record.json' }));
});

test('apply: a permanent failure is surfaced without a nested execution', async () => {
  const { ctx, host } = createFakeHost();
  apply(ctx, { maxRetries: 2 });
  const exec = { name: 'bash', arguments: { command: 'cat record.json' }, signal: new AbortController().signal };
  const permanent = textResult('HTTP 400 Bad Request: unsupported parameter');
  const out = await host.dispatch(exec, async () => permanent);
  assert.equal(out, permanent);
  assert.equal(host.nestedCalls.length, 0);
});

test('apply: a mutating bash call is never replayed', async () => {
  const { ctx, host } = createFakeHost();
  apply(ctx, { maxRetries: 1 });
  const exec = {
    name: 'bash',
    arguments: { command: "curl -X POST -d '{}' http://h/write" },
    signal: new AbortController().signal,
  };
  const out = await host.dispatch(exec, async () => textResult('HTTP 503 Service Unavailable'));
  assert.equal(host.nestedCalls.length, 0);
  assert.equal(toolResultText(out).includes('503'), true);
});

test('apply: the nested dispatch is not retried recursively', async () => {
  const { ctx, host } = createFakeHost();
  apply(ctx, { maxRetries: 3 });
  host.reply = textResult('HTTP 503 Service Unavailable');
  host.recurse = true;
  let nestedCalls = 0;
  const exec = { name: 'bash', arguments: { command: 'cat r' }, signal: new AbortController().signal };
  const out = await host.dispatch(exec, async () => {
    nestedCalls += 1;
    return textResult('HTTP 503 Service Unavailable');
  });
  assert.equal(nestedCalls, 1, 'outer next() is called exactly once');
  assert.equal(host.nestedCalls.length, 3, 'bounded retry loop issues at most maxRetries nested dispatches');
  assert.equal(toolResultText(out).includes('503'), true, 'exhausted retries surface the failure');
});

// ---------------------------------------------------------------------------
// Guard behavior tests with deterministic fake executor
// ---------------------------------------------------------------------------

test('guard: transient retry then success', async () => {
  let n = 0;
  const executor = async () => {
    n += 1;
    if (n === 1) return { status: 503 };
    return { resources: [{ patientRef: 'p1', code: 'c1', status: 'final' }] };
  };
  const guard = createGuard(executor, { maxCalls: 5 });
  const out = await guard.guardedRead({ params: {} }, { patientRef: 'p1', code: 'c1' }, {});
  assert.equal(out.outcome, OUTCOME.OK);
  assert.equal(out.evidence.length, 1);
});

test('guard: budget exhaustion', async () => {
  const executor = async () => ({ status: 503 });
  const guard = createGuard(executor, { maxCalls: 2, maxRetries: 5 });
  const out = await guard.guardedRead({ params: {} }, { patientRef: 'p1' }, {});
  assert.equal(out.outcome, OUTCOME.BUDGET_EXHAUSTED);
});

test('guard: interface drift repaired', async () => {
  let n = 0;
  const executor = async (req) => {
    n += 1;
    if (n === 1) return { status: 400, error: { parameter: 'patient' } };
    if (req.params && req.params.subject) {
      return { resources: [{ patientRef: 'p1', code: 'c1', status: 'final' }] };
    }
    return { status: 400, error: { parameter: 'patient' } };
  };
  const guard = createGuard(executor, { maxCalls: 5 });
  const meta = { parameters: { subject: { canonical: 'patient' } } };
  const out = await guard.guardedRead({ params: { patient: 'p1' } }, { patientRef: 'p1', code: 'c1' }, meta);
  assert.equal(out.outcome, OUTCOME.OK);
});

test('guard: ambiguous write recognized as committed', async () => {
  const calls = [];
  const executor = async (req) => {
    calls.push(req);
    if (req.method === 'GET') {
      return { recordIds: calls.filter((c) => c.method === 'GET').length === 1 ? ['a'] : ['a', 'b'] };
    }
    return { outcomeUnknown: true };
  };
  const guard = createGuard(executor, { maxCalls: 10 });
  const out = await guard.guardedWrite({ method: 'POST', patientRef: 'p1' }, { patientRef: 'p1' });
  assert.equal(out.outcome, OUTCOME.COMMIT_RECOGNIZED);
  assert.equal(out.committed, true);
});

test('guard: ambiguous write with no new record retries once', async () => {
  let writeCount = 0;
  const executor = async (req) => {
    if (req.method === 'GET') return { recordIds: ['a'] };
    writeCount += 1;
    if (writeCount === 1) return { outcomeUnknown: true };
    return { status: 200 };
  };
  const guard = createGuard(executor, { maxCalls: 10 });
  const out = await guard.guardedWrite({ method: 'POST', patientRef: 'p1' }, { patientRef: 'p1' });
  assert.equal(out.outcome, OUTCOME.RETRIED);
  assert.equal(writeCount, 2);
});

test('guard: multiple new records leaves commit unestablished', async () => {
  let getCount = 0;
  const executor = async (req) => {
    if (req.method === 'GET') {
      getCount += 1;
      return { recordIds: getCount === 1 ? ['a'] : ['a', 'b', 'c'] };
    }
    return { outcomeUnknown: true };
  };
  const guard = createGuard(executor, { maxCalls: 10 });
  const out = await guard.guardedWrite({ method: 'POST', patientRef: 'p1' }, { patientRef: 'p1' });
  assert.equal(out.outcome, OUTCOME.COMMIT_UNESTABLISHED);
  assert.equal(out.committed, false);
});

// ---------------------------------------------------------------------------
// runtimeCheck: executed in a real DSH Profile
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx, 'ctx is required');
  // The bundled self-check invokes this without binding metadata; the
  // independent check always passes {entryId, role} and must still be bound.
  if (role !== undefined) {
    assert.equal(role, 'orchestration', 'role must be orchestration');
  }

  // Read the host-installed service instead of re-applying the plugin: a
  // second apply would register a duplicate tool-dispatch listener.
  const service = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get('medguardToolOrchestration')
    : typeof ctx.get === 'function'
      ? ctx.get('medguardToolOrchestration')
      : undefined;
  assert.ok(service, 'installed Profile must publish medguardToolOrchestration');
  assert.equal(service.name, 'medguardToolOrchestration');
  assert.equal(typeof service.createGuard, 'function');
  assert.equal(typeof service.classifyToolResult, 'function');
  assert.equal(typeof service.isRetryableToolCall, 'function');
  assert.ok(service.retryPolicy, 'service must declare its tool retry policy');
  assert.ok(service.retryPolicy.maxRetries >= 1, 'installed service must retry transient failures');
  assert.ok(service.retryPolicy.tools.includes('bash'), 'bash must be mediated');

  // Exercise a real guard against a deterministic executor and assert a
  // result that differs from the default (unguarded) behavior.
  let calls = 0;
  const executor = async (req) => {
    calls += 1;
    if (req.method === 'GET') {
      return { recordIds: calls === 1 ? ['a'] : ['a', 'b'] };
    }
    return { outcomeUnknown: true };
  };
  const guard = service.createGuard(executor, { maxCalls: 10 });
  const out = await guard.guardedWrite({ method: 'POST', patientRef: 'p1' }, { patientRef: 'p1' });
  assert.equal(out.outcome, 'commit_recognized');
  assert.equal(out.committed, true);
  assert.equal(calls, 3, 'pre-query, write, post-query');

  // Rejection path: unrepairable interface drift must be rejected.
  const rejectExecutor = async () => ({ status: 400, error: { parameter: 'x' } });
  const rejectGuard = service.createGuard(rejectExecutor, { maxCalls: 3 });
  const rejected = await rejectGuard.guardedRead({ params: { x: 1 } }, { patientRef: 'p1' }, {});
  assert.equal(rejected.outcome, 'rejected');

  // Missing input path: null contract must be rejected.
  const nullGuard = service.createGuard(async () => ({ resources: [] }), { maxCalls: 3 });
  const nullOut = await nullGuard.guardedRead({ params: {} }, null, {});
  assert.equal(nullOut.outcome, 'rejected');
}