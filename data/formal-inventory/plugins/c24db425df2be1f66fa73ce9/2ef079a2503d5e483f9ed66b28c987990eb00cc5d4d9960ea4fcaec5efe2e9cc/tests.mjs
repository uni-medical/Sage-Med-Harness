// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  name,
  inject,
  normalizeConfig,
  evaluateExecution,
  evaluateOutput,
  evaluateAttempt,
  advanceGate,
  summarize,
  GATE_PASS,
  GATE_RETRY,
  GATE_EXHAUSTED,
  STAGE_EXECUTION,
  STAGE_OUTPUT,
  EXEC_CODES,
  OUTPUT_CODES,
  SERVICE_KEY,
} from './index.mjs';

test('plugin exports name, inject and apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('systemPrompt'));
  assert.equal(typeof apply, 'function');
});

test('normalizeConfig falls back on invalid input', () => {
  const a = normalizeConfig(undefined);
  assert.equal(a.maxRetries, 3);
  assert.equal(a.requireArtifact, true);
  assert.equal(a.stopOnExecutionFailure, false);

  const b = normalizeConfig({ maxRetries: -5, requireArtifact: false, stopOnExecutionFailure: true });
  assert.equal(b.maxRetries, 3);
  assert.equal(b.requireArtifact, false);
  assert.equal(b.stopOnExecutionFailure, true);

  const c = normalizeConfig({ maxRetries: 0 });
  assert.equal(c.maxRetries, 0);
});

test('evaluateExecution passes on clean observation', () => {
  const r = evaluateExecution({ exitCode: 0, stderr: '', stepStatus: 'completed', artifactPresent: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.codes, []);
});

test('evaluateExecution detects runtime error from stderr', () => {
  const r = evaluateExecution({ exitCode: 0, stderr: 'Error: object not found' });
  assert.equal(r.ok, false);
  assert.ok(r.codes.includes(EXEC_CODES.RUNTIME_ERROR));
});

test('evaluateExecution detects nonzero exit and step failure', () => {
  const r = evaluateExecution({ exitCode: 1, stepStatus: 'failed' });
  assert.equal(r.ok, false);
  assert.ok(r.codes.includes(EXEC_CODES.NONZERO_EXIT));
  assert.ok(r.codes.includes(EXEC_CODES.STEP_FAILED));
});

test('evaluateExecution respects requireArtifact=false', () => {
  const strict = evaluateExecution({ exitCode: 0, artifactPresent: false }, { requireArtifact: true });
  assert.equal(strict.ok, false);
  assert.ok(strict.codes.includes(EXEC_CODES.MISSING_ARTIFACT));

  const lax = evaluateExecution({ exitCode: 0, artifactPresent: false }, { requireArtifact: false });
  assert.equal(lax.ok, true);
});

test('evaluateOutput passes when all assertions match', () => {
  const r = evaluateOutput([
    { id: 'x', kind: 'axis_x', expected: 'log2FC', actual: 'log2FC' },
    { id: 'y', kind: 'axis_y', expected: '-log10(FDR)', actual: '-log10(FDR)' },
    { id: 'c', kind: 'color', expected: 'significance', actual: 'significance' },
    { id: 't', kind: 'title', expected: 'Volcano', actual: 'Volcano plot' },
    { id: 'l', kind: 'threshold_line', expected: true, actual: true },
  ]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.findings, []);
});

test('evaluateOutput detects axes swapped', () => {
  const r = evaluateOutput([{ id: 'x', kind: 'axis_x', expected: 'log2FC', actual: '-log10(FDR)' }]);
  assert.equal(r.ok, false);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].code, OUTPUT_CODES.AXES_SWAPPED);
  assert.equal(r.findings[0].assertionId, 'x');
});

test('evaluateOutput detects color variable mismatch', () => {
  const r = evaluateOutput([{ id: 'c', kind: 'color', expected: 'significance', actual: 'gene' }]);
  assert.equal(r.ok, false);
  assert.equal(r.findings[0].code, OUTPUT_CODES.COLOR_VARIABLE_MISMATCH);
});

test('evaluateOutput detects missing title', () => {
  const r = evaluateOutput([{ id: 't', kind: 'title', expected: 'Volcano', actual: '   ' }]);
  assert.equal(r.ok, false);
  assert.equal(r.findings[0].code, OUTPUT_CODES.MISSING_TITLE);
});

test('evaluateOutput detects missing threshold line', () => {
  const r = evaluateOutput([{ id: 'l', kind: 'threshold_line', expected: true, actual: false }]);
  assert.equal(r.ok, false);
  assert.equal(r.findings[0].code, OUTPUT_CODES.MISSING_THRESHOLD_LINE);
});

test('evaluateOutput flags malformed and unsupported assertions', () => {
  const r = evaluateOutput([null, { id: 'z', kind: 'unknown_kind' }]);
  assert.equal(r.ok, false);
  assert.equal(r.findings.length, 2);
  assert.ok(r.findings.every((f) => f.code === OUTPUT_CODES.MISSING_ASSERTION));
});

test('evaluateOutput handles non-array input', () => {
  const r = evaluateOutput(undefined);
  assert.equal(r.ok, true);
  assert.deepEqual(r.findings, []);
});

test('evaluateAttempt short-circuits on execution failure', () => {
  const r = evaluateAttempt({
    execution: { exitCode: 1, stderr: 'boom' },
    assertions: [{ id: 'x', kind: 'axis_x', expected: 'a', actual: 'b' }],
  });
  assert.equal(r.gate, GATE_RETRY);
  assert.equal(r.stage, STAGE_EXECUTION);
  assert.ok(r.feedback.length >= 1);
  assert.ok(r.feedback.every((f) => f.stage === STAGE_EXECUTION));
});

test('evaluateAttempt reports output stage when execution passes', () => {
  const r = evaluateAttempt({
    execution: { exitCode: 0, stderr: '', artifactPresent: true },
    assertions: [{ id: 't', kind: 'title', expected: 'Volcano', actual: '' }],
  });
  assert.equal(r.gate, GATE_RETRY);
  assert.equal(r.stage, STAGE_OUTPUT);
  assert.equal(r.feedback[0].code, OUTPUT_CODES.MISSING_TITLE);
});

test('evaluateAttempt passes when both layers pass', () => {
  const r = evaluateAttempt({
    execution: { exitCode: 0, stderr: '', artifactPresent: true },
    assertions: [{ id: 'x', kind: 'axis_x', expected: 'log2FC', actual: 'log2FC' }],
  });
  assert.equal(r.gate, GATE_PASS);
  assert.equal(r.stage, null);
  assert.deepEqual(r.feedback, []);
});

test('advanceGate reaches exhausted after maxRetries exceeded', () => {
  const opts = { maxRetries: 1 };
  const fail = { gate: GATE_RETRY, stage: STAGE_EXECUTION, feedback: [{ stage: STAGE_EXECUTION, code: 'runtime_error', detail: 'x' }] };

  let s = advanceGate(undefined, fail, opts);
  assert.equal(s.gate, GATE_RETRY);
  assert.equal(s.attempts, 1);

  s = advanceGate(s, fail, opts);
  assert.equal(s.gate, GATE_EXHAUSTED);
  assert.equal(s.attempts, 2);
});

test('advanceGate passes immediately on success', () => {
  const ok = { gate: GATE_PASS, stage: null, feedback: [] };
  const s = advanceGate(undefined, ok, { maxRetries: 3 });
  assert.equal(s.gate, GATE_PASS);
  assert.equal(s.attempts, 1);
});

test('summarize counts failures by stage and code', () => {
  const state = {
    attempts: 3,
    maxRetries: 3,
    gate: GATE_EXHAUSTED,
    history: [
      { attempt: 1, gate: GATE_RETRY, stage: STAGE_EXECUTION, feedback: [{ stage: STAGE_EXECUTION, code: 'runtime_error', detail: 'a' }] },
      { attempt: 2, gate: GATE_RETRY, stage: STAGE_OUTPUT, feedback: [{ stage: STAGE_OUTPUT, code: 'missing_title', detail: 'b' }] },
      { attempt: 3, gate: GATE_RETRY, stage: STAGE_OUTPUT, feedback: [{ stage: STAGE_OUTPUT, code: 'missing_title', detail: 'c' }] },
    ],
  };
  const s = summarize(state);
  assert.equal(s.attempts, 3);
  assert.equal(s.executionFailures, 1);
  assert.equal(s.outputFailures, 2);
  assert.equal(s.codeCounts.missing_title, 2);
  assert.equal(s.codeCounts.runtime_error, 1);
});

test('summarize tolerates empty state', () => {
  const s = summarize(undefined);
  assert.equal(s.attempts, 0);
  assert.equal(s.gate, GATE_RETRY);
  assert.deepEqual(s.history, []);
});

function makeFakeCtx() {
  const provided = new Map();
  const listeners = new Map();
  const contexts = [];
  return {
    provided,
    listeners,
    contexts,
    provide(key, value) {
      provided.set(key, value);
    },
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
    },
  };
}

test('apply registers service and prompt context', () => {
  const ctx = makeFakeCtx();
  apply(ctx, { maxRetries: 2 });
  assert.ok(ctx.provided.has(SERVICE_KEY));
  assert.equal(ctx.contexts.length, 1);
  assert.equal(typeof ctx.contexts[0].text, 'function');
  assert.equal(ctx.contexts[0].text(), 'dual-gate evaluation: no attempts recorded');
});

test('apply service records attempts and updates prompt text', () => {
  const ctx = makeFakeCtx();
  apply(ctx, { maxRetries: 1 });
  const svc = ctx.provided.get(SERVICE_KEY);

  const s1 = svc.recordAttempt('sess-1', {
    execution: { exitCode: 1, stderr: 'boom' },
    assertions: [],
  });
  assert.equal(s1.gate, GATE_RETRY);
  assert.equal(s1.attempts, 1);

  const text = ctx.contexts[0].text();
  assert.ok(text.includes('sess-1'));
  assert.ok(text.includes('gate=retry'));

  const s2 = svc.recordAttempt('sess-1', {
    execution: { exitCode: 1, stderr: 'boom' },
    assertions: [],
  });
  assert.equal(s2.gate, GATE_EXHAUSTED);
});

test('apply session/event listener advances gate on step/end', () => {
  const ctx = makeFakeCtx();
  apply(ctx, { maxRetries: 3 });
  const handlers = ctx.listeners.get('session/event');
  assert.ok(Array.isArray(handlers) && handlers.length === 1);

  const session = { id: 'sess-ev' };
  handlers[0](session, {
    type: 'step/end',
    data: { exitCode: 0, stderr: '', artifactPresent: true, assertions: [{ id: 'x', kind: 'axis_x', expected: 'a', actual: 'a' }] },
  });

  const svc = ctx.provided.get(SERVICE_KEY);
  const s = svc.summary('sess-ev');
  assert.equal(s.gate, GATE_PASS);
  assert.equal(s.attempts, 1);
});

test('apply session/event listener ignores unrelated events', () => {
  const ctx = makeFakeCtx();
  apply(ctx, {});
  const handlers = ctx.listeners.get('session/event');
  handlers[0]({ id: 'sess-x' }, { type: 'turn/start', data: {} });
  const svc = ctx.provided.get(SERVICE_KEY);
  const s = svc.summary('sess-x');
  assert.equal(s.attempts, 0);
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx[SERVICE_KEY] || (ctx.services && ctx.services[SERVICE_KEY]);
  assert.ok(svc, 'dual-gate evaluation service must be provided by the plugin');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'native session must expose append');

  const sessionId = session.id;

  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', {
    turn: 0,
    step: 0,
    exitCode: 1,
    stderr: 'Error in library(ggrepel): there is no package called ggrepel',
    artifactPresent: false,
  });

  const afterFailure = svc.summary(sessionId);
  assert.equal(afterFailure.attempts, 1, 'one attempt must be recorded from the native step/end event');
  assert.equal(afterFailure.gate, GATE_RETRY, 'execution failure must keep the gate in retry');
  assert.equal(afterFailure.executionFailures, 1, 'execution failure must be classified at the execution stage');
  assert.ok(afterFailure.codeCounts.runtime_error >= 1, 'runtime_error must be counted');

  session.append('step/start', { turn: 0, step: 1 });
  session.append('step/end', {
    turn: 0,
    step: 1,
    exitCode: 0,
    stderr: '',
    artifactPresent: true,
    assertions: [{ id: 'title', kind: 'title', expected: 'Volcano', actual: '' }],
  });

  const afterOutputFailure = svc.summary(sessionId);
  assert.equal(afterOutputFailure.attempts, 2, 'second attempt must be recorded');
  assert.equal(afterOutputFailure.gate, GATE_RETRY, 'output failure must keep the gate in retry');
  assert.equal(afterOutputFailure.outputFailures, 1, 'output failure must be classified at the output stage');
  assert.ok(afterOutputFailure.codeCounts.missing_title >= 1, 'missing_title must be counted');

  session.append('step/start', { turn: 0, step: 2 });
  session.append('step/end', {
    turn: 0,
    step: 2,
    exitCode: 0,
    stderr: '',
    artifactPresent: true,
    assertions: [
      { id: 'x', kind: 'axis_x', expected: 'log2FC', actual: 'log2FC' },
      { id: 'title', kind: 'title', expected: 'Volcano', actual: 'Volcano plot' },
    ],
  });

  const afterPass = svc.summary(sessionId);
  assert.equal(afterPass.attempts, 3, 'third attempt must be recorded');
  assert.equal(afterPass.gate, GATE_PASS, 'both layers passing must open the gate');

  const rejected = svc.evaluateAttempt({
    execution: { exitCode: 0, stderr: '', artifactPresent: true },
    assertions: [{ id: 'c', kind: 'color', expected: 'significance', actual: 'gene' }],
  });
  assert.equal(rejected.gate, GATE_RETRY, 'mismatched color mapping must be rejected');
  assert.equal(rejected.stage, STAGE_OUTPUT);
  assert.equal(rejected.feedback[0].code, OUTPUT_CODES.COLOR_VARIABLE_MISMATCH);

  const missing = svc.evaluateAttempt({ execution: { exitCode: 0, stderr: '', artifactPresent: false } });
  assert.equal(missing.gate, GATE_RETRY, 'missing artifact must be rejected');
  assert.ok(missing.execution.codes.includes(EXEC_CODES.MISSING_ARTIFACT));
}
