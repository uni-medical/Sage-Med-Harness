// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeUncertainty,
  normalizeThresholds,
  normalizeToolCall,
  normalizeDecision,
  createTrace,
  appendToolCall,
  finalizeTrace,
  summarizeTraces,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'at-cxr-trace-recorder');
  assert.deepEqual(inject, []);
});

test('normalizeUncertainty accepts valid input', () => {
  assert.deepEqual(normalizeUncertainty({ confidence: 0.9, mahalanobis: 12.5 }), {
    confidence: 0.9,
    mahalanobis: 12.5,
  });
});

test('normalizeUncertainty rejects out-of-range confidence', () => {
  assert.throws(() => normalizeUncertainty({ confidence: 1.2, mahalanobis: 1 }), RangeError);
  assert.throws(() => normalizeUncertainty({ confidence: -0.1, mahalanobis: 1 }), RangeError);
});

test('normalizeUncertainty rejects negative mahalanobis', () => {
  assert.throws(() => normalizeUncertainty({ confidence: 0.5, mahalanobis: -1 }), RangeError);
});

test('normalizeUncertainty rejects non-object', () => {
  assert.throws(() => normalizeUncertainty(null), TypeError);
  assert.throws(() => normalizeUncertainty(42), TypeError);
});

test('normalizeThresholds copies finite numbers', () => {
  assert.deepEqual(normalizeThresholds({ tauConfidence: 0.6, tauOOD: 3.1 }), {
    tauConfidence: 0.6,
    tauOOD: 3.1,
  });
});

test('normalizeThresholds rejects non-finite values', () => {
  assert.throws(() => normalizeThresholds({ tauConfidence: NaN }), TypeError);
  assert.throws(() => normalizeThresholds({ tauConfidence: '0.6' }), TypeError);
});

test('normalizeToolCall accepts tool with null output', () => {
  assert.deepEqual(normalizeToolCall({ tool: 'tta' }), { tool: 'tta', output: null });
});

test('normalizeToolCall rejects empty tool name', () => {
  assert.throws(() => normalizeToolCall({ tool: '' }), TypeError);
});

test('normalizeDecision accepts accept and abstain', () => {
  assert.deepEqual(normalizeDecision({ decision: 'accept', decidedBy: 'rule-router', label: 'PE_yes' }), {
    decision: 'accept',
    decidedBy: 'rule-router',
    label: 'PE_yes',
  });
  assert.deepEqual(normalizeDecision({ decision: 'abstain', decidedBy: 'vlm' }), {
    decision: 'abstain',
    decidedBy: 'vlm',
    label: null,
  });
});

test('normalizeDecision rejects unknown decision', () => {
  assert.throws(() => normalizeDecision({ decision: 'escalate', decidedBy: 'x' }), RangeError);
});

test('createTrace builds skeleton with empty toolCalls', () => {
  const trace = createTrace({
    caseId: 'case-1',
    startedAt: '2025-01-01T00:00:00Z',
    modelVersions: { rexnet: '150' },
    toolVersions: { tta: '1.0' },
    thresholds: { tauConfidence: 0.6 },
    uncertainty: { confidence: 0.8, mahalanobis: 2.0 },
  });
  assert.equal(trace.caseId, 'case-1');
  assert.equal(trace.finishedAt, null);
  assert.deepEqual(trace.toolCalls, []);
  assert.equal(trace.decision, null);
});

test('appendToolCall does not mutate input trace', () => {
  const trace = createTrace({
    caseId: 'c',
    startedAt: 't',
    modelVersions: {},
    toolVersions: {},
    thresholds: {},
    uncertainty: { confidence: 0.5, mahalanobis: 1 },
  });
  const next = appendToolCall(trace, { tool: 'tta', output: { sigma: 0.02 } });
  assert.equal(trace.toolCalls.length, 0);
  assert.equal(next.toolCalls.length, 1);
  assert.equal(next.toolCalls[0].tool, 'tta');
});

test('finalizeTrace sets decision and finishedAt', () => {
  const trace = createTrace({
    caseId: 'c',
    startedAt: 't0',
    modelVersions: {},
    toolVersions: {},
    thresholds: {},
    uncertainty: { confidence: 0.5, mahalanobis: 1 },
  });
  const done = finalizeTrace(trace, { decision: 'accept', decidedBy: 'rule-router', label: 'PE_no' }, 't1');
  assert.equal(done.finishedAt, 't1');
  assert.equal(done.decision.decision, 'accept');
});

test('finalizeTrace rejects double finalize', () => {
  const trace = createTrace({
    caseId: 'c',
    startedAt: 't0',
    modelVersions: {},
    toolVersions: {},
    thresholds: {},
    uncertainty: { confidence: 0.5, mahalanobis: 1 },
  });
  const done = finalizeTrace(trace, { decision: 'accept', decidedBy: 'x' }, 't1');
  assert.throws(() => finalizeTrace(done, { decision: 'abstain', decidedBy: 'y' }, 't2'), Error);
});

test('summarizeTraces counts decisions and tool calls', () => {
  const base = {
    startedAt: 't',
    finishedAt: null,
    modelVersions: {},
    toolVersions: {},
    thresholds: {},
    uncertainty: { confidence: 0.5, mahalanobis: 1 },
    toolCalls: [],
    decision: null,
  };
  const traces = [
    { ...base, caseId: 'a', decision: { decision: 'accept', decidedBy: 'r', label: 'PE_yes' }, toolCalls: [{ tool: 'tta', output: null }] },
    { ...base, caseId: 'b', decision: { decision: 'abstain', decidedBy: 'vlm', label: null }, toolCalls: [{ tool: 'tta', output: null }, { tool: 'vlm', output: null }] },
    { ...base, caseId: 'c' },
  ];
  const summary = summarizeTraces(traces);
  assert.equal(summary.total, 3);
  assert.equal(summary.accepted, 1);
  assert.equal(summary.abstained, 1);
  assert.equal(summary.pending, 1);
  assert.equal(summary.toolCallCounts.tta, 2);
  assert.equal(summary.toolCallCounts.vlm, 1);
});

test('apply registers service and records via session events', () => {
  const handlers = [];
  const provided = {};
  const fakeCtx = {
    on(type, fn) { handlers.push({ type, fn }); },
    provide(key, value) { provided[key] = value; },
  };
  const service = apply(fakeCtx, {});
  assert.ok(provided.atCxrTraceService);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].type, 'session/event');

  const session = { id: 'sess-1' };
  handlers[0].fn(session, {
    type: 'atCxrTrace/record',
    data: {
      caseId: 'case-1',
      startedAt: '2025-01-01T00:00:00Z',
      modelVersions: { rexnet: '150' },
      toolVersions: { tta: '1.0' },
      thresholds: { tauConfidence: 0.6 },
      uncertainty: { confidence: 0.8, mahalanobis: 2.0 },
    },
  });
  handlers[0].fn(session, {
    type: 'atCxrTrace/record',
    data: { toolCall: { tool: 'tta', output: { sigma: 0.02 } } },
  });
  handlers[0].fn(session, {
    type: 'atCxrTrace/final',
    data: { decision: { decision: 'accept', decidedBy: 'rule-router', label: 'PE_yes' }, finishedAt: '2025-01-01T00:00:05Z' },
  });

  const trace = service.getTrace(session);
  assert.equal(trace.caseId, 'case-1');
  assert.equal(trace.toolCalls.length, 1);
  assert.equal(trace.decision.decision, 'accept');
  assert.equal(trace.finishedAt, '2025-01-01T00:00:05Z');
  assert.equal(service.summarize().accepted, 1);
});

test('apply ignores malformed final events and keeps trace pending', () => {
  const handlers = [];
  const fakeCtx = {
    on(type, fn) { handlers.push({ type, fn }); },
    provide() {},
  };
  const service = apply(fakeCtx, {});
  const session = { id: 'sess-2' };
  handlers[0].fn(session, {
    type: 'atCxrTrace/record',
    data: {
      caseId: 'case-2',
      startedAt: 't0',
      modelVersions: {},
      toolVersions: {},
      thresholds: {},
      uncertainty: { confidence: 0.5, mahalanobis: 1 },
    },
  });
  handlers[0].fn(session, {
    type: 'atCxrTrace/final',
    data: { decision: { decision: 'bogus', decidedBy: 'x' } },
  });
  const trace = service.getTrace(session);
  assert.equal(trace.decision, null);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(typeof ctx.sessions?.create === 'function', 'ctx.sessions.create is required');

  const service = ctx.atCxrTraceService;
  assert.ok(service, 'atCxrTraceService must be provided by the plugin');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session must be created');

  session.append('atCxrTrace/record', {
    caseId: 'runtime-case-1',
    startedAt: '2025-01-01T00:00:00Z',
    modelVersions: { rexnet: '150' },
    toolVersions: { tta: '1.0' },
    thresholds: { tauConfidence: 0.6, tauOOD: 3.1 },
    uncertainty: { confidence: 0.82, mahalanobis: 2.4 },
  });
  session.append('atCxrTrace/record', {
    toolCall: { tool: 'tta', output: { sigma: 0.02, mean: 0.81 } },
  });
  session.append('atCxrTrace/final', {
    decision: { decision: 'accept', decidedBy: 'rule-router', label: 'PE_yes' },
    finishedAt: '2025-01-01T00:00:05Z',
  });

  const trace = service.getTrace(session);
  assert.ok(trace, 'trace must be recorded for the session');
  assert.equal(trace.caseId, 'runtime-case-1');
  assert.equal(trace.toolCalls.length, 1);
  assert.equal(trace.toolCalls[0].tool, 'tta');
  assert.equal(trace.decision.decision, 'accept');
  assert.equal(trace.decision.decidedBy, 'rule-router');

  const summary = service.summarize();
  assert.ok(summary.total >= 1);
  assert.ok(summary.accepted >= 1);

  assert.throws(() => service.finalize(session, { decision: 'accept', decidedBy: 'x' }), Error);
  assert.equal(service.getTrace({ id: 'missing-session' }), null);
}
