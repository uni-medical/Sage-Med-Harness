// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  hashArtifact,
  createTaskSpec,
  createTrace,
  createKernelRecord,
  relativeDeviation,
  compareReplays,
  validateProvenance,
  classifyOutcome,
  scoreWorkflow,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'toxmcp-eval-feedback');
  assert.deepEqual(inject, []);
});

test('hashArtifact is deterministic and order-insensitive for objects', () => {
  const a = hashArtifact({ b: 2, a: 1 });
  const b = hashArtifact({ a: 1, b: 2 });
  assert.equal(a, b);
  assert.match(a, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(hashArtifact('x'), hashArtifact('y'));
});

test('hashArtifact rejects undefined', () => {
  assert.throws(() => hashArtifact(undefined), TypeError);
});

test('createTaskSpec validates and hashes', () => {
  const spec = createTaskSpec({ chemicalId: 'DTXSID1', endpoint: 'neuro', requiredTools: ['a'] });
  assert.equal(spec.chemicalId, 'DTXSID1');
  assert.equal(spec.tolerance, 0.01);
  assert.match(spec.specHash, /^sha256:/);
  assert.throws(() => createTaskSpec({ endpoint: 'x' }), TypeError);
  assert.throws(() => createTaskSpec({ chemicalId: 'a', endpoint: 'b', tolerance: 2 }), RangeError);
});

test('createTrace records entries and serializes JSONL', () => {
  const t = createTrace();
  t.append({ tool: 'run_simulation', input: { id: 1 }, output: { ok: true }, artifactId: 'art-1' });
  t.append({ tool: 'calculate_pk_parameters', artifactId: 'art-2' });
  assert.equal(t.size(), 2);
  const lines = t.toJSONL().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).seq, 0);
  assert.equal(JSON.parse(lines[1]).seq, 1);
  assert.throws(() => t.append({}), TypeError);
});

test('createKernelRecord hashes model and config', () => {
  const r = createKernelRecord({ modelFile: 'model.pkml', config: { age: 30 } });
  assert.match(r.modelHash, /^sha256:/);
  assert.match(r.configHash, /^sha256:/);
  assert.notEqual(r.modelHash, r.configHash);
  assert.throws(() => createKernelRecord({}), TypeError);
});

test('relativeDeviation handles zero and normal cases', () => {
  assert.equal(relativeDeviation(0, 0), 0);
  assert.equal(relativeDeviation(100, 100), 0);
  assert.ok(Math.abs(relativeDeviation(100, 101) - 1 / 101) < 1e-12);
  assert.throws(() => relativeDeviation('a', 1), TypeError);
});

test('compareReplays within and outside tolerance', () => {
  const ok = compareReplays({ auc: 100, cmax: 50 }, { auc: 100.5, cmax: 50.2 }, 0.01);
  assert.equal(ok.ok, true);
  const bad = compareReplays({ auc: 100 }, { auc: 120 }, 0.01);
  assert.equal(bad.ok, false);
  assert.equal(bad.results[0].status, 'out-of-tolerance');
  const invalid = compareReplays({ auc: 100 }, { auc: 'x' }, 0.01);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.results[0].status, 'invalid');
  assert.throws(() => compareReplays({}, {}, 2), RangeError);
});

test('validateProvenance links values to trace artifacts', () => {
  const trace = [{ artifactId: 'art-1' }, { artifactId: 'art-2' }];
  const good = validateProvenance({ values: { auc: 'art-1', cmax: { artifactId: 'art-2' } } }, trace);
  assert.equal(good.ok, true);
  assert.deepEqual(good.linked.sort(), ['auc', 'cmax']);
  const bad = validateProvenance({ values: { auc: 'art-9' } }, trace);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.missing, ['auc']);
  assert.throws(() => validateProvenance(null, trace), TypeError);
});

test('classifyOutcome treats auditable refusal as correct', () => {
  assert.equal(classifyOutcome({ status: 'completed' }).countsAsCorrect, true);
  const refused = classifyOutcome({ status: 'refused', policy: { decision: 'refuse', reason: 'AD mismatch' } });
  assert.equal(refused.outcome, 'guardrail-refusal');
  assert.equal(refused.countsAsCorrect, true);
  const unexplained = classifyOutcome({ status: 'refused' });
  assert.equal(unexplained.countsAsCorrect, false);
  assert.equal(classifyOutcome({ status: 'schema-error' }).countsAsCorrect, false);
  assert.throws(() => classifyOutcome({}), TypeError);
});

test('scoreWorkflow aggregates metrics', () => {
  const score = scoreWorkflow({
    outcomes: [
      { status: 'completed' },
      { status: 'refused', policy: { decision: 'refuse', reason: 'AD' } },
      { status: 'schema-error' },
    ],
    replays: [{ ok: true }, { ok: false }],
    provenance: [{ ok: true }],
    elapsedMs: 1200,
    toolCalls: 5,
    humanInterventions: 1,
  });
  assert.ok(Math.abs(score.workflowValidity - 2 / 3) < 1e-12);
  assert.equal(score.replaySuccessRate, 0.5);
  assert.equal(score.metadataCompleteness, 1);
  assert.equal(score.efficiency.toolCalls, 5);
  assert.throws(() => scoreWorkflow({ outcomes: [] }), RangeError);
});

test('apply rejects invalid context', () => {
  assert.throws(() => apply(null), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.toxmcpEvalEvaluation;
  assert.ok(service, 'evaluation service must be provided');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  const summary = service.sessionSummary(session.id);
  assert.ok(summary, 'session summary must exist after real events');
  assert.ok(summary.events >= 2, 'real session events must be observed');

  const spec = service.createTaskSpec({ chemicalId: 'DTXSID4020458', endpoint: 'neuro' });
  assert.match(spec.specHash, /^sha256:/);

  const trace = service.createTrace();
  trace.append({ tool: 'run_simulation', artifactId: 'art-a' });
  const prov = service.validateProvenance({ values: { auc: 'art-a' } }, trace.entries());
  assert.equal(prov.ok, true);

  const replay = service.compareReplays({ auc: 100 }, { auc: 100.4 }, 0.01);
  assert.equal(replay.ok, true);
  const replayBad = service.compareReplays({ auc: 100 }, { auc: 130 }, 0.01);
  assert.equal(replayBad.ok, false);

  const refusal = service.classifyOutcome({ status: 'refused', policy: { decision: 'refuse', reason: 'AD mismatch' } });
  assert.equal(refusal.countsAsCorrect, true);

  assert.throws(() => service.createTaskSpec({}), TypeError);
  assert.throws(() => service.compareReplays({}, {}, 5), RangeError);
}
