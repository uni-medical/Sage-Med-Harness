// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  scoreCandidate,
  rankCandidates,
  decideNextAction,
  aggregateTasks,
} from './index.mjs';

// Hand-checked fixture: accuracy maximize 0..1 with weight 2, runtimeSeconds
// minimize 0..100 with weight 1. Total weight 3.
const BASE_CONFIG = {
  maxIterations: 3,
  scoreThreshold: 0.6,
  missingMetricPenalty: 0.5,
  minCandidatesBeforeDecision: 2,
  metrics: [
    { key: 'accuracy', weight: 2, direction: 'maximize', min: 0, max: 1 },
    { key: 'runtime', weight: 1, direction: 'minimize', min: 0, max: 100 },
  ],
};

test('plugin exports its name and only injects the prompt service it uses', () => {
  assert.equal(name, 'evaluation-feedback-loop');
  assert.deepEqual(inject, ['systemPrompt']);
  // The native Agent/AgentFactory is never replaced by this extension.
  assert.ok(!inject.includes('agents'));
});

test('scoreCandidate computes the hand-checked weighted score', () => {
  const r = scoreCandidate({ id: 'a', metrics: { accuracy: 0.8, runtime: 20 } }, BASE_CONFIG);
  // accuracy 0.8 * 2 = 1.6 ; runtime normalized 0.2, minimize -> 0.8, * 1 = 0.8
  // (1.6 + 0.8) / 3 = 0.8
  assert.ok(Math.abs(r.score - 0.8) < 1e-12);
  assert.equal(r.perMetric.accuracy.normalized, 0.8);
  assert.equal(r.perMetric.runtime.normalized, 0.2);
  assert.equal(r.perMetric.runtime.oriented, 0.8);
});

test('scoreCandidate applies the missing metric penalty instead of dropping the weight', () => {
  const r = scoreCandidate({ id: 'a', metrics: { accuracy: 1 } }, BASE_CONFIG);
  // accuracy 1*2 = 2 ; runtime missing -> 0.5*1 = 0.5 ; 2.5/3
  assert.ok(Math.abs(r.score - 2.5 / 3) < 1e-12);
  assert.equal(r.perMetric.runtime.missing, true);
});

test('scoreCandidate clamps out-of-range values to the oriented worst value', () => {
  const low = scoreCandidate({ id: 'low', metrics: { accuracy: -5, runtime: 500 } }, BASE_CONFIG);
  assert.equal(low.score, 0);
  const high = scoreCandidate({ id: 'high', metrics: { accuracy: 5, runtime: -500 } }, BASE_CONFIG);
  assert.equal(high.score, 1);
});

test('scoreCandidate rejects invalid input', () => {
  assert.throws(() => scoreCandidate(null, BASE_CONFIG), TypeError);
  assert.throws(() => scoreCandidate({ id: '', metrics: {} }, BASE_CONFIG), TypeError);
  assert.throws(() => scoreCandidate({ id: 'a', metrics: { accuracy: 'x' } }, BASE_CONFIG), TypeError);
  assert.throws(() => scoreCandidate({ id: 'a', metrics: {} }, { metrics: [] }), TypeError);
});

test('rankCandidates orders by score then id', () => {
  const ranked = rankCandidates([
    { id: 'b', metrics: { accuracy: 0.5, runtime: 10 } },
    { id: 'a', metrics: { accuracy: 0.9, runtime: 10 } },
    { id: 'c', metrics: { accuracy: 0.9, runtime: 10 } },
  ], BASE_CONFIG);
  assert.deepEqual(ranked.map((r) => r.id), ['a', 'c', 'b']);
});

test('decideNextAction collect requests optimization with a real Executor instruction', () => {
  const collect = decideNextAction(
    { taskId: 't-collect', iterations: 0, candidateCount: 0, bestScore: null },
    BASE_CONFIG,
  );
  assert.equal(collect.action, 'collect');
  assert.equal(collect.needsOptimization, true);
  assert.equal(typeof collect.instruction, 'string');
  assert.ok(collect.instruction.length > 0);
  assert.ok(collect.instruction.includes('t-collect'));
});

test('decideNextAction covers accept/optimize/exhausted branches', () => {
  const accept = decideNextAction({ taskId: 't', iterations: 0, candidateCount: 2, bestScore: 0.9 }, BASE_CONFIG);
  assert.equal(accept.action, 'accept');
  assert.equal(accept.needsOptimization, false);
  assert.equal(accept.instruction, undefined);

  const optimize = decideNextAction({ taskId: 't', iterations: 0, candidateCount: 2, bestScore: 0.3 }, BASE_CONFIG);
  assert.equal(optimize.action, 'optimize');
  assert.equal(optimize.needsOptimization, true);
  assert.equal(typeof optimize.instruction, 'string');
  assert.ok(optimize.instruction.includes('t'));

  const exhausted = decideNextAction({ taskId: 't', iterations: 3, candidateCount: 2, bestScore: 0.3 }, BASE_CONFIG);
  assert.equal(exhausted.action, 'accept-best-effort');
  assert.equal(exhausted.needsOptimization, false);
});

test('aggregateTasks computes mean accepted score over terminal tasks', () => {
  const report = aggregateTasks([
    { taskId: 't1', status: 'accepted', iterations: 1, candidateCount: 2, best: { id: 'x', score: 0.8 } },
    { taskId: 't2', status: 'accept-best-effort', iterations: 3, candidateCount: 3, best: { id: 'y', score: 0.4 } },
    { taskId: 't3', status: 'optimizing', iterations: 1, candidateCount: 1, best: { id: 'z', score: 0.2 } },
  ]);
  assert.equal(report.total, 3);
  assert.equal(report.accepted, 2);
  assert.equal(report.pending, 1);
  assert.ok(Math.abs(report.meanAcceptedScore - 0.6) < 1e-12);
});

test('runtime helper levels map to oriented scores 0/0.5/1', () => {
  assert.ok(Math.abs(scoreCandidate(candidateAt(BASE_CONFIG, 'low', 0), BASE_CONFIG).score - 0) < 1e-12);
  assert.ok(Math.abs(scoreCandidate(candidateAt(BASE_CONFIG, 'mid', 0.5), BASE_CONFIG).score - 0.5) < 1e-12);
  assert.ok(Math.abs(scoreCandidate(candidateAt(BASE_CONFIG, 'high', 1), BASE_CONFIG).score - 1) < 1e-12);
});

test('apply rejects invalid configuration and keeps the native Agent untouched', () => {
  const calls = [];
  const ctx = {
    provide: (...args) => calls.push(args),
    on: () => {},
    effect: (fn) => fn(),
  };
  assert.throws(() => apply(ctx, { ...BASE_CONFIG, scoreThreshold: 2 }), TypeError);
  assert.throws(() => apply(ctx, { ...BASE_CONFIG, maxIterations: -1 }), TypeError);
  const svc = apply(ctx, BASE_CONFIG);
  assert.equal(typeof svc.submitCandidate, 'function');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'evaluationFeedbackLoop');
  // No agents/tools override happens here: only the service is provided.
  assert.equal(typeof ctx.agents, 'undefined');
});

test('service loop collects, optimizes, accepts, and rejects late candidates', () => {
  const provided = {};
  let listener = null;
  const ctx = {
    provide: (key, value) => { provided[key] = value; },
    on: (type, fn) => { if (type === 'session/event') listener = fn; },
    effect: (fn) => fn(),
  };
  const svc = apply(ctx, BASE_CONFIG);
  assert.equal(provided.evaluationFeedbackLoop, svc);

  // Low candidate: insufficient candidates first (needsOptimization=true).
  const low = { id: 'low', metrics: { accuracy: 0, runtime: 100 } };
  const r1 = svc.submitCandidate('svc-task', low);
  assert.equal(r1.decision.action, 'collect');
  assert.equal(r1.decision.needsOptimization, true);
  assert.ok(r1.decision.instruction.length > 0);
  const directive = r1.decision.instruction;

  // Still below threshold after the count gate: optimize with an instruction.
  const r2 = svc.submitCandidate('svc-task', { id: 'low-2', metrics: { accuracy: 0.1, runtime: 90 } });
  assert.equal(r2.decision.action, 'optimize');
  assert.equal(r2.decision.needsOptimization, true);
  assert.ok(r2.decision.instruction.length > 0);

  // The live prompt text carries the instruction while the task is optimizing.
  assert.ok(svc.executorDirective().includes(r2.decision.instruction));

  // A threshold-satisfying candidate accepts and locks the step.
  const high = svc.submitCandidate('svc-task', { id: 'high', metrics: { accuracy: 1, runtime: 0 } });
  assert.equal(high.best.id, 'high');
  assert.equal(high.decision.action, 'accept');
  assert.equal(svc.getTaskState('svc-task').status, 'accepted');
  // Accepted tasks must no longer contribute a stale instruction.
  assert.ok(!svc.executorDirective().includes(directive));

  const fin = svc.finalize('svc-task');
  assert.equal(fin.finalized, true);
  assert.equal(fin.status, 'accepted');
  assert.throws(() => svc.submitCandidate('svc-task', { id: 'late', metrics: { accuracy: 1, runtime: 0 } }), /finalized/);
  assert.throws(() => svc.submitCandidate('', { id: 'x', metrics: {} }), TypeError);
  assert.throws(() => svc.submitCandidate('dup-task', { id: '', metrics: {} }), TypeError);
  assert.throws(() => svc.submitCandidate('dup-task', { id: 'no-metrics' }), /metrics/);
  svc.submitCandidate('dup-task', { id: 'dup', metrics: { accuracy: 0.5, runtime: 50 } });
  assert.throws(() => svc.submitCandidate('dup-task', { id: 'dup', metrics: { accuracy: 0.5, runtime: 50 } }), /duplicate/);

  // Real session tool/result events drive the failure statistic.
  assert.equal(typeof svc.snapshot().counters.failures, 'number');
  assert.equal(svc.snapshot().counters.failures, 0);
  assert.equal(typeof listener, 'function', 'apply must observe session/event');
  listener({}, { type: 'tool/result', data: { message: { isError: false } } });
  assert.equal(svc.snapshot().counters.failures, 0);
  listener({ id: 'session-1' }, { type: 'tool/result', data: { message: { isError: true }, error: { name: 'BashError', code: 'INVALID_ARGS' } } });
  assert.equal(svc.snapshot().counters.failures, 1);
});

test('iteration budget bounds beginIteration and locks best effort', () => {
  const ctx = { provide: () => {}, on: () => {}, effect: (fn) => fn() };
  const svc = apply(ctx, BASE_CONFIG);
  svc.submitCandidate('budget', { id: 'low', metrics: { accuracy: 0, runtime: 100 } });
  for (let i = 1; i <= BASE_CONFIG.maxIterations; i += 1) {
    assert.equal(svc.beginIteration('budget').iteration, i);
  }
  assert.throws(() => svc.beginIteration('budget'), /maxIterations|exhaust/);
  const r = svc.submitCandidate('budget', { id: 'low-2', metrics: { accuracy: 0, runtime: 100 } });
  assert.equal(r.decision.action, 'accept-best-effort');
  assert.equal(r.decision.needsOptimization, false);
  const fin = svc.finalize('budget');
  assert.equal(fin.finalized, true);
  assert.equal(fin.status, 'accept-best-effort');
});

// ---------------------------------------------------------------------------
// Native runtime contract: exercises the installed plugin through the real DSH
// host passed in by the harness. No fake ctx is created here.
// ---------------------------------------------------------------------------

function levelValue(spec, level) {
  if (typeof spec.min !== 'number' || typeof spec.max !== 'number') {
    return spec.direction === 'maximize' ? level : 1 - level;
  }
  const span = spec.max - spec.min;
  return spec.direction === 'maximize' ? spec.min + span * level : spec.max - span * level;
}

function candidateAt(config, id, level) {
  const metrics = {};
  for (const spec of config.metrics) metrics[spec.key] = levelValue(spec, level);
  return { id, label: id, metrics };
}

function expectedScore(config, level) {
  // candidateAt maps the oriented level onto the raw value (minimize metrics
  // descend), so every metric contributes exactly `level` after orientation.
  const total = config.metrics.reduce((sum, spec) => sum + spec.weight, 0);
  let weighted = 0;
  for (const spec of config.metrics) weighted += spec.weight * level;
  return weighted / total;
}

export async function runtimeCheck(ctx, assert, info = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');
  if (info.role !== undefined) {
    assert.equal(info.role, 'evaluationFeedback', 'this Entry declares the evaluationFeedback harness role');
  }

  // The host registers the service; runtimeCheck must not apply the plugin again.
  let service = null;
  if (typeof ctx.reflect?.get === 'function') {
    service = ctx.reflect.get('evaluationFeedbackLoop');
  }
  if (!service && typeof ctx.evaluationFeedbackLoop === 'object') {
    service = ctx.evaluationFeedbackLoop;
  }
  assert.ok(service && typeof service === 'object', 'installed host must expose the evaluationFeedbackLoop service');
  for (const method of ['submitCandidate', 'beginIteration', 'finalize', 'getTaskState', 'snapshot', 'getReport']) {
    assert.equal(typeof service[method], 'function', 'service.' + method + ' must be callable');
  }

  const config = service.config();
  assert.ok(Array.isArray(config.metrics) && config.metrics.length >= 1,
    'installed evaluation config must contain at least one usable metric');
  const total = config.metrics.reduce((sum, spec) => sum + spec.weight, 0);
  for (const spec of config.metrics) {
    assert.ok(spec.weight > 0 && Number.isFinite(spec.weight), 'metric ' + spec.key + ' needs a positive finite weight');
    assert.ok(spec.direction === 'maximize' || spec.direction === 'minimize', 'metric ' + spec.key + ' needs a direction');
    assert.equal(typeof spec.min === 'number', typeof spec.max === 'number', 'metric ' + spec.key + ' must define both or neither bound');
  }
  assert.ok(config.metrics.some((spec) => spec.direction === 'maximize'), 'installed config needs a maximize metric');
  assert.ok(config.metrics.some((spec) => spec.direction === 'minimize'), 'installed config needs a minimize metric');
  assert.ok(config.scoreThreshold > 0 && config.scoreThreshold <= 1, 'scoreThreshold must be in (0,1]');
  assert.ok(config.maxIterations >= 1, 'maxIterations must allow at least one optimization round');

  const tag = globalThis.crypto.randomUUID().slice(0, 8);
  const taskId = 'native-runtime-' + tag;

  const first = service.submitCandidate(taskId, candidateAt(config, taskId + '-low', 0));
  assert.ok(Math.abs(first.candidate.score - expectedScore(config, 0)) < 1e-9,
    'worst candidate must score the oriented worst value');
  assert.equal(first.decision.needsOptimization, true, 'a below-threshold candidate must request optimization');
  assert.equal(typeof first.decision.instruction, 'string', 'the decision must carry an Executor instruction');
  assert.ok(first.decision.instruction.length > 0);

  let last = first;
  let count = service.getTaskState(taskId).candidateCount;
  while (count < config.minCandidatesBeforeDecision) {
    last = service.submitCandidate(taskId, candidateAt(config, taskId + '-low-' + (count + 1), 0));
    count = service.getTaskState(taskId).candidateCount;
    assert.equal(last.decision.needsOptimization, true, 'insufficient candidate count must request optimization');
    assert.ok(last.decision.instruction.length > 0);
  }

  // The instruction reaches the real model-visible system prompt while the
  // subtask is optimizing, and disappears once it is accepted.
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'the real host must expose systemPrompt.assemble');
  const optimizing = await ctx.systemPrompt.assemble({});
  const optimizingText = (optimizing.sections || []).map((section) => section.text).join('\n');
  assert.ok(optimizingText.includes(last.decision.instruction),
    'the optimization instruction must appear in the assembled model-visible system prompt');
  assert.ok(!optimizingText.includes(first.decision.instruction),
    'a superseded instruction must not linger statically in the prompt');

  const high = service.submitCandidate(taskId, candidateAt(config, taskId + '-high', 1));
  assert.ok(Math.abs(high.candidate.score - expectedScore(config, 1)) < 1e-9, 'best candidate must score 1');
  assert.equal(high.best.id, taskId + '-high', 'a better candidate must replace the previous best');
  assert.equal(high.decision.action, 'accept', 'a threshold-satisfying candidate must be accepted');
  const finalized = service.finalize(taskId);
  assert.equal(finalized.finalized, true);
  assert.equal(service.getTaskState(taskId).status, 'accepted');

  const acceptedAssembly = await ctx.systemPrompt.assemble({});
  const acceptedText = (acceptedAssembly.sections || []).map((section) => section.text).join('\n');
  assert.ok(!acceptedText.includes(high.decision.instruction || last.decision.instruction),
    'accepted/terminal tasks must not leave an optimization instruction in the prompt');

  // Aggregates stay readable.
  const snap = service.snapshot();
  assert.ok(snap.counters.submitted >= 3);
  assert.ok(snap.counters.evaluated >= 3);
  assert.ok(Array.isArray(snap.recentEvents) && snap.recentEvents.length > 0);
  const report = service.getReport();
  assert.ok(report.total >= 1);
  assert.ok(report.accepted >= 1);

  // Real session events are the failure-statistics source.
  assert.ok(typeof snap.counters.failures === 'number', 'snapshot.counters must expose a numeric failure counter');
  assert.equal(typeof ctx.sessions?.create, 'function', 'real host sessions service is required');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const before = service.snapshot().counters.failures;
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: {
      id: 'msg-native-' + tag,
      role: 'tool',
      toolCallId: 'call-native-' + tag,
      isError: true,
      source: { kind: 'tool', callId: 'call-native-' + tag },
      content: [{ type: 'text', text: 'bash failed: invalid arguments' }],
    },
    error: { name: 'BashError', code: 'INVALID_ARGUMENTS' },
  }, { surfaceOp: 'append' });
  assert.ok(service.snapshot().counters.failures > before,
    'a real failed tool/result session event must increase the failure counter');

  // A command that ran and exited non-zero is a real executor failure even
  // though the host reports it inside the result body and leaves isError unset.
  const afterToolError = service.snapshot().counters.failures;
  session.append('tool/result', {
    turn: 1,
    step: 2,
    message: {
      id: 'msg-exit-' + tag,
      role: 'tool',
      toolCallId: 'call-exit-' + tag,
      source: { kind: 'tool', callId: 'call-exit-' + tag },
      content: [{ type: 'text', text: 'Analysis step failed while writing output.\n[exit code: 7]' }],
    },
  }, { surfaceOp: 'append' });
  assert.equal(service.snapshot().counters.failures, afterToolError + 1,
    'a tool result body reporting a non-zero command exit must increase the failure counter');

  // Successful commands and zero exit codes are not failures.
  const afterCommandExit = service.snapshot().counters.failures;
  session.append('tool/result', {
    turn: 1,
    step: 3,
    message: {
      id: 'msg-ok-' + tag,
      role: 'tool',
      toolCallId: 'call-ok-' + tag,
      source: { kind: 'tool', callId: 'call-ok-' + tag },
      content: [{ type: 'text', text: '(no output)' }],
    },
  }, { surfaceOp: 'append' });
  session.append('tool/result', {
    turn: 1,
    step: 4,
    message: {
      id: 'msg-exit0-' + tag,
      role: 'tool',
      toolCallId: 'call-exit0-' + tag,
      source: { kind: 'tool', callId: 'call-exit0-' + tag },
      content: [{ type: 'text', text: 'done\n[exit code: 0]' }],
    },
  }, { surfaceOp: 'append' });
  assert.equal(service.snapshot().counters.failures, afterCommandExit,
    'successful tool results and zero exit codes must not be counted as failures');
}