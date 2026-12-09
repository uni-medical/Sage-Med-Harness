// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import {
  apply,
  buildExplanation,
  classifyError,
  createFeedbackStore,
  feedbackContext,
  messageText,
  parseTrace,
  summarize,
} from './index.mjs';

const CASES = [
  {
    key: 'case',
    name: 'ValueError',
    reason: 'There is no RDW value in the column. Five example values in the column are rbc, cd7, i, cd8, rdw.',
    token: 'RDW',
    family: 'case',
  },
  {
    key: 'column',
    name: 'KeyError',
    reason: 'There is no column named ICD9_CODE in the cost database.',
    token: 'ICD9_CODE',
    family: 'column',
  },
  {
    key: 'null',
    name: 'TypeError',
    reason: 'strptime() argument 1 must be str, not None',
    token: 'strptime',
    family: 'null',
  },
  {
    key: 'timeout',
    name: 'TimeoutError',
    reason: 'Tool execution timed out after 30000 ms',
    token: 'timed out',
    family: 'timeout',
  },
  {
    key: 'syntax',
    name: 'SyntaxError',
    reason: 'invalid syntax (solution.py, line 4)',
    token: 'invalid syntax',
    family: 'syntax',
  },
  {
    key: 'type',
    name: 'TypeError',
    reason: "unsupported operand type(s) for -: 'str' and 'int'",
    token: 'unsupported operand',
    family: 'type',
  },
];

function appendToolResult(session, { turn, step, token, name, reason, isError }) {
  const callId = `call_${token}`;
  session.append('tool/call', {
    turn,
    step,
    callId,
    name: 'bash',
    arguments: JSON.stringify({ command: `false # ${token}` }),
  });
  session.append(
    'tool/result',
    {
      turn,
      step,
      message: {
        id: `msg_${token}`,
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: reason ? [{ type: 'text', text: reason }] : [],
        ...(isError ? { isError: true } : {}),
      },
      ...(isError
        ? { error: { name: name ?? 'ToolError', code: 'E_TOOL_FAILURE', ...(reason ? { reason } : {}) } }
        : {}),
    },
    { surfaceOp: 'append' },
  );
}

function traceList(service) {
  if (typeof service.list === 'function') return service.list();
  if (typeof service.traces === 'function') return service.traces();
  if (Array.isArray(service.traces)) return service.traces;
  if (Array.isArray(service.entries)) return service.entries;
  throw new Error('service does not expose a trace array');
}

function metricsOf(service) {
  for (const key of ['summary', 'metrics', 'stats']) {
    if (typeof service[key] === 'function') return service[key]();
  }
  throw new Error('service does not expose metrics');
}

function familyOf(category) {
  const patterns = {
    case: /case|大小写|capital/i,
    column: /column|schema|列/i,
    null: /null|none|empty|空值/i,
    timeout: /timeout|timed.?out|超时/i,
    syntax: /syntax|语法/i,
    type: /type|类型/i,
    unknown: /unknown|unclassified|未知/i,
  };
  for (const [family, pattern] of Object.entries(patterns)) {
    if (pattern.test(category)) return family;
  }
  return null;
}

test('parseTrace normalizes a plain error object and extracts a stack location', () => {
  const trace = parseTrace({
    error: { name: 'TypeError', message: 'x is not a function', stack: 'at foo (a.mjs:3:5)' },
  });
  assert.deepEqual(trace, {
    errorType: 'TypeError',
    message: 'x is not a function',
    location: 'a.mjs:3:5',
    code: null,
  });
});

test('parseTrace is total: missing input yields an empty Unknown trace', () => {
  const trace = parseTrace(undefined);
  assert.deepEqual(trace, { errorType: 'Unknown', message: '', location: null, code: null });
});

test('messageText reads only real text blocks from tool-result content', () => {
  assert.equal(
    messageText({
      content: [
        { type: 'text', text: 'line one' },
        { type: 'tool-call', name: 'bash' },
        { type: 'text', text: 'line two' },
      ],
    }),
    'line one\nline two',
  );
  assert.equal(messageText({ content: [] }), '');
  assert.equal(messageText(undefined), '');
});

test('failure payload keeps the model-facing error text and the error identity', () => {
  const trace = parseTrace({
    message: { role: 'tool', content: [{ type: 'text', text: 'cat: no such file' }], isError: true },
    error: { name: 'ToolError', code: 'E_TOOL_FAILURE', reason: 'exit status 1' },
  });
  assert.equal(trace.errorType, 'ToolError');
  assert.equal(trace.code, 'E_TOOL_FAILURE');
  assert.match(trace.message, /exit status 1/);
  assert.match(trace.message, /no such file/);
});

test('feedback context exposes the latest failure and its tool call', () => {
  const probe = 'ehragent-feedback-probe-test.txt';
  const trace = {
    category: 'unknown',
    explanation: 'Most probable cause (unknown): inspect the raw output.',
    message: `invalid arguments\nTool call: bash {"command":"cat ${probe}"}`,
  };
  const text = feedbackContext(trace);
  assert.match(text, /EHRAgent debug feedback/);
  assert.match(text, /unknown/);
  assert.match(text, new RegExp(probe));
  assert.equal(feedbackContext(undefined), '');
  assert.equal(feedbackContext({ category: 'unknown', explanation: '', message: '' }).trim(), 'EHRAgent debug feedback (unknown).');
});

test('six failure families are classified deterministically and distinctly', () => {
  const categories = new Set();
  for (const item of CASES) {
    const trace = parseTrace({ error: { name: item.name, reason: item.reason } });
    assert.equal(trace.errorType, item.name);
    assert.match(trace.message, new RegExp(item.reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const classification = classifyError(trace);
    assert.equal(familyOf(classification.category), item.family, `${item.key} -> ${classification.category}`);
    assert.ok(classification.category.trim().length > 0);
    categories.add(classification.category);
  }
  assert.equal(categories.size, 6);
});

test('case-only mismatch is attributed to case even though the text mentions a column', () => {
  const trace = parseTrace({ error: { name: 'ValueError', reason: CASES[0].reason } });
  assert.equal(familyOf(classifyError(trace).category), 'case');
});

test('explanations are readable, deterministic and causal', () => {
  const column = parseTrace({ error: { name: 'KeyError', reason: CASES[1].reason } });
  const type = parseTrace({ error: { name: 'TypeError', reason: CASES[5].reason } });
  const columnExplanation = buildExplanation(column, classifyError(column));
  const typeExplanation = buildExplanation(type, classifyError(type));
  assert.ok(columnExplanation.length >= 12);
  assert.ok(typeExplanation.length >= 12);
  assert.match(columnExplanation, /missing-column/);
  assert.match(columnExplanation, /KeyError/);
  assert.notEqual(columnExplanation, typeExplanation);
  const again = buildExplanation(column, classifyError(column));
  assert.equal(again, columnExplanation);
});

test('unknown and empty failures still receive a readable category and explanation', () => {
  const odd = parseTrace({ error: { name: 'WeirdError', reason: 'something odd happened' } });
  assert.equal(familyOf(classifyError(odd).category), 'unknown');
  const empty = parseTrace({ error: { name: 'Error' }, message: { role: 'tool', content: [], isError: true } });
  assert.equal(empty.message, '');
  const classification = classifyError(empty);
  assert.ok(classification.category.trim().length > 0);
  assert.ok(buildExplanation(empty, classification).trim().length > 0);
});

test('feedback store records successes and failures and summarizes them', () => {
  const store = createFeedbackStore();
  const failed = store.record({
    ok: false,
    trace: { error: { name: 'KeyError', reason: CASES[1].reason } },
  });
  store.record({ ok: true });
  const metrics = summarize(store.list());
  assert.equal(failed.category, 'missing-column');
  assert.equal(metrics.total, 2);
  assert.equal(metrics.successes, 1);
  assert.equal(metrics.failures, 1);
  assert.equal(metrics.executableRate, 0.5);
});

/**
 * Real-host behavior check used by the catalog workflow. It must use the real
 * ctx (no fake host), drive real session.append events, and assert on the
 * service that the plugin actually provided.
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  if (meta.role !== undefined) assert.equal(meta.role, 'evaluationFeedback');

  const service = ctx.get('ehragentDebugFeedback');
  assert.ok(service, 'plugin must provide ehragentDebugFeedback on the real ctx');

  const baselineTraces = traceList(service);
  const baselineMetrics = metricsOf(service);
  const baseFailures = Number(baselineMetrics.failures ?? 0);
  const baseSuccesses = Number(baselineMetrics.successes ?? 0);
  const baseTotal = Number(baselineMetrics.total ?? 0);

  const cwd = process.cwd();
  const session = ctx.sessions.create(undefined, { meta: { cwd } });
  assert.equal(session.header.cwd, cwd);
  session.append('turn/start', { turn: 0 });

  let step = 0;
  for (const item of CASES) {
    session.append('step/start', { turn: 0, step });
    appendToolResult(session, { turn: 0, step, token: item.token, name: item.name, reason: item.reason, isError: true });
    session.append('step/end', { turn: 0, step });
    step += 1;
  }
  session.append('step/start', { turn: 0, step });
  appendToolResult(session, {
    turn: 0,
    step,
    token: 'RDW-again',
    name: CASES[0].name,
    reason: CASES[0].reason,
    isError: true,
  });
  session.append('step/end', { turn: 0, step });
  step += 1;
  session.append('step/start', { turn: 0, step });
  appendToolResult(session, { turn: 0, step, token: 'ODD', name: 'WeirdError', reason: 'something odd happened', isError: true });
  session.append('step/end', { turn: 0, step });
  step += 1;
  session.append('step/start', { turn: 0, step });
  appendToolResult(session, { turn: 0, step, token: 'EMPTY', name: 'Error', reason: '', isError: true });
  session.append('step/end', { turn: 0, step });
  step += 1;
  session.append('step/start', { turn: 0, step });
  appendToolResult(session, { turn: 0, step, token: 'OK', reason: 'ok', isError: false });
  session.append('step/end', { turn: 0, step });
  session.append('turn/end', { turn: 0, reason: 'completed' });

  await new Promise((resolve) => setTimeout(resolve, 50));

  const traces = traceList(service);
  const metrics = metricsOf(service);
  const newTraces = traces.slice(baselineTraces.length);

  assert.equal(Number(metrics.failures) - baseFailures, 9);
  assert.equal(Number(metrics.successes) - baseSuccesses, 1);
  assert.equal(Number(metrics.total) - baseTotal, 10);
  assert.equal(Number(metrics.total), Number(metrics.successes) + Number(metrics.failures));
  const rate = Number(metrics.executableRate);
  assert.ok(Number.isFinite(rate) && rate > 0 && rate < 1);
  assert.ok(newTraces.length >= 9);

  const assigned = new Map();
  for (const item of CASES) {
    const lowered = item.token.toLowerCase();
    const matches = newTraces.filter(
      (trace) =>
        String(trace?.message ?? '').toLowerCase().includes(lowered) ||
        String(trace?.rawMessage ?? '').toLowerCase().includes(lowered),
    );
    assert.ok(matches.length >= 1, `trace should retain "${item.token}"`);
    const trace = matches[0];
    assert.equal(String(trace.errorType), item.name);
    assert.equal(familyOf(String(trace.category ?? '')), item.family);
    assert.ok(String(trace.explanation ?? '').length >= 12);
    assigned.set(item.key, String(trace.category));
  }
  assert.equal(new Set(assigned.values()).size, 6);

  const firstRdw = newTraces.find((trace) => String(trace?.message ?? '').toLowerCase().includes('rdw'));
  const lastRdw = [...newTraces].reverse().find((trace) => String(trace?.message ?? '').toLowerCase().includes('rdw'));
  assert.ok(firstRdw && lastRdw && firstRdw !== lastRdw);
  assert.equal(String(lastRdw.category), String(firstRdw.category));
  assert.equal(String(lastRdw.explanation), String(firstRdw.explanation));

  const odd = newTraces.find((trace) => String(trace?.message ?? '').toLowerCase().includes('something odd'));
  assert.ok(odd);
  assert.equal(familyOf(String(odd.category)), 'unknown');

  const emptyTrace = newTraces.find(
    (trace) => String(trace?.message ?? '') === '' && String(trace?.category ?? '').trim().length > 0,
  );
  assert.ok(emptyTrace);
  assert.ok(String(emptyTrace.explanation ?? '').trim().length > 0);

  const columnTrace = newTraces.find((trace) => String(trace?.message ?? '').toLowerCase().includes('icd9_code'));
  const typeTrace = newTraces.find((trace) => String(trace?.message ?? '').toLowerCase().includes('unsupported operand'));
  assert.ok(columnTrace && typeTrace);
  assert.notEqual(String(columnTrace.explanation), String(typeTrace.explanation));

  // A failure raised before the tool runs (for example invalid arguments) must
  // still be traceable to the real requested command. This is what lets the
  // feedback point at the actual invocation rather than only at validation text.
  const probe = `feedback-selfcheck-${Date.now()}.txt`;
  const invocationSession = ctx.sessions.create(undefined, { meta: { cwd } });
  const callId = `selfcheck_${randomUUID()}`;
  invocationSession.append('tool/call', {
    turn: 0,
    step: 0,
    callId,
    name: 'bash',
    arguments: JSON.stringify({ command: `cat ${probe}` }),
  });
  invocationSession.append(
    'tool/result',
    {
      turn: 0,
      step: 0,
      message: {
        id: 'msg_selfcheck_invocation',
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: 'invalid arguments: missing required property "description"' }],
        isError: true,
      },
      error: { name: 'Error', code: 'E_INVALID_ARGUMENTS' },
    },
    { surfaceOp: 'append' },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  const invocationTrace = traceList(service).at(-1);
  assert.ok(invocationTrace, 'invocation failure should leave a trace');
  assert.match(String(invocationTrace.message), new RegExp(probe));
  assert.equal(invocationTrace.toolName, 'bash');
  assert.match(String(invocationTrace.toolArguments), /cat /);

  const agents = ctx.get('agents') ?? ctx.agents;
  assert.ok(agents);
  assert.equal(typeof agents.create, 'function');
  assert.equal(typeof agents.resume, 'function');
  const handle = await agents.create({ sessionId: `feedback-selfcheck-${randomUUID()}`, meta: { cwd } });
  try {
    assert.equal(typeof handle.agent.cancel, 'function');
    assert.equal(typeof handle.agent.whenIdle, 'function');
    assert.equal(typeof handle.agent.runMaintenance, 'function');
  } finally {
    await handle.dispose();
  }

  // `apply` is exported for parity with the host loader contract.
  assert.equal(typeof apply, 'function');
}