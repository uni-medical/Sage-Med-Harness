// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRequirements,
  evaluateMolecule,
  countFailureModes,
  buildOptimizationObjectives,
  selectOptimizationCandidates,
  decideNextAction,
  classifyBatch,
  applySynthesisVerdicts,
  createEvaluationService,
  apply,
  name,
  inject,
  DEFAULT_REQUIREMENTS,
} from './index.mjs';

const REQS = [
  { key: 'vina', direction: 'max', threshold: -6.53 },
  { key: 'qed', direction: 'min', threshold: 0.36 },
  { key: 'herg', direction: 'max', threshold: 0.96 },
  { key: 'lilly', kind: 'filter' },
];

test('plugin exports name and inject', () => {
  assert.equal(name, 'maddie-eval-feedback-gate');
  assert.deepEqual(inject, []);
});

test('normalizeRequirements rejects empty and duplicates', () => {
  assert.throws(() => normalizeRequirements([]), TypeError);
  assert.throws(() => normalizeRequirements([{ key: 'a', direction: 'max', threshold: 1 }, { key: 'a', direction: 'min', threshold: 2 }]), TypeError);
  assert.throws(() => normalizeRequirements([{ key: 'a', direction: 'sideways', threshold: 1 }]), TypeError);
  assert.throws(() => normalizeRequirements([{ key: 'a', direction: 'max', threshold: 'x' }]), TypeError);
});

test('normalizeRequirements accepts filter kind without threshold', () => {
  const out = normalizeRequirements([{ key: 'lilly', kind: 'filter' }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'filter');
  assert.equal(out[0].threshold, true);
});

test('evaluateMolecule passes when all requirements met', () => {
  const reqs = normalizeRequirements(REQS);
  const ev = evaluateMolecule({ id: 'm1', values: { vina: -7.9, qed: 0.65, herg: 0.53, lilly: true } }, reqs);
  assert.equal(ev.passes, true);
  assert.deepEqual(ev.failures, []);
});

test('evaluateMolecule reports each failing requirement', () => {
  const reqs = normalizeRequirements(REQS);
  const ev = evaluateMolecule({ id: 'm2', values: { vina: -7.9, qed: 0.2, herg: 0.99, lilly: false } }, reqs);
  assert.equal(ev.passes, false);
  const keys = ev.failures.map((f) => f.key).sort();
  assert.deepEqual(keys, ['herg', 'lilly', 'qed']);
});

test('evaluateMolecule treats missing numeric value as failure', () => {
  const reqs = normalizeRequirements(REQS);
  const ev = evaluateMolecule({ id: 'm3', values: { vina: -7.9, qed: 0.65, lilly: true } }, reqs);
  assert.equal(ev.passes, false);
  assert.equal(ev.failures.length, 1);
  assert.equal(ev.failures[0].key, 'herg');
  assert.equal(ev.failures[0].missing, true);
});

test('evaluateMolecule rejects non-object input', () => {
  const reqs = normalizeRequirements(REQS);
  assert.throws(() => evaluateMolecule(null, reqs), TypeError);
  assert.throws(() => evaluateMolecule({ values: {} }, reqs), TypeError);
});

test('countFailureModes sorts by count desc then key asc', () => {
  const reqs = normalizeRequirements(REQS);
  const evs = [
    evaluateMolecule({ id: 'a', values: { vina: -7.9, qed: 0.2, herg: 0.99, lilly: true } }, reqs),
    evaluateMolecule({ id: 'b', values: { vina: -7.9, qed: 0.2, herg: 0.5, lilly: true } }, reqs),
    evaluateMolecule({ id: 'c', values: { vina: -7.9, qed: 0.5, herg: 0.99, lilly: true } }, reqs),
  ];
  const modes = countFailureModes(evs);
  assert.deepEqual(modes, [{ key: 'herg', count: 2 }, { key: 'qed', count: 2 }]);
});

test('buildOptimizationObjectives emits directional verbs and skips filters', () => {
  const reqs = normalizeRequirements(REQS);
  const modes = [{ key: 'herg', count: 5 }, { key: 'qed', count: 4 }, { key: 'lilly', count: 3 }];
  const objs = buildOptimizationObjectives(modes, reqs, 3);
  assert.deepEqual(objs.map((o) => `${o.verb} ${o.key}`), ['decrease herg', 'increase qed']);
});

test('selectOptimizationCandidates keeps anchor-passing near misses', () => {
  const reqs = normalizeRequirements(REQS);
  const evs = [
    evaluateMolecule({ id: 'good', values: { vina: -7.9, qed: 0.65, herg: 0.53, lilly: true } }, reqs),
    evaluateMolecule({ id: 'near', values: { vina: -7.9, qed: 0.2, herg: 0.53, lilly: true } }, reqs),
    evaluateMolecule({ id: 'anchorfail', values: { vina: -5.0, qed: 0.2, herg: 0.53, lilly: true } }, reqs),
  ];
  const picked = selectOptimizationCandidates(evs, 'vina', 10);
  assert.deepEqual(picked, ['near']);
});

test('selectOptimizationCandidates supports a campaign with no anchor', () => {
  const reqs = normalizeRequirements(REQS);
  const evs = [
    evaluateMolecule({ id: 'good', values: { vina: -7.9, qed: 0.65, herg: 0.53, lilly: true } }, reqs),
    evaluateMolecule({ id: 'near', values: { vina: -5.0, qed: 0.2, herg: 0.53, lilly: true } }, reqs),
    evaluateMolecule({ id: 'many', values: { vina: -5.0, qed: 0.2, herg: 0.99, lilly: false } }, reqs),
    evaluateMolecule({ id: 'filter-only', values: { vina: -7.9, qed: 0.65, herg: 0.53, lilly: false } }, reqs),
  ];
  const picked = selectOptimizationCandidates(evs, null, 10, 3);
  assert.deepEqual(picked, ['near']);
  const buckets = classifyBatch(evs, { anchorKey: null, manyFailureThreshold: 3 });
  assert.deepEqual(buckets.nearMiss, ['near', 'filter-only']);
  assert.ok(picked.every((id) => buckets.nearMiss.includes(id)), 'optimizer candidates must be near misses');
});

test('selectOptimizationCandidates never returns many-failure or filter-only molecules', () => {
  const reqs = normalizeRequirements(REQS);
  const evs = [
    evaluateMolecule({ id: 'near', values: { vina: -7.9, qed: 0.2, herg: 0.53, lilly: true } }, reqs),
    evaluateMolecule({ id: 'many', values: { vina: -5.0, qed: 0.2, herg: 0.99, lilly: false } }, reqs),
    evaluateMolecule({ id: 'filter-only', values: { vina: -7.9, qed: 0.65, herg: 0.53, lilly: false } }, reqs),
  ];
  assert.deepEqual(selectOptimizationCandidates(evs, 'vina', 10, 3), ['near']);
  assert.deepEqual(selectOptimizationCandidates(evs, 'vina', 10, 1), []);
});

test('decideNextAction finishes when S reaches target', () => {
  const d = decideNextAction({ targetCount: 2, actionsRemaining: 10, poolP: ['a', 'b'], poolS: ['a', 'b'] });
  assert.equal(d.action, 'finish');
  assert.equal(d.reason, 'satisfied-pool-reached-target');
});

test('decideNextAction finishes when budget exhausted', () => {
  const d = decideNextAction({ targetCount: 5, actionsRemaining: 0, poolP: [], poolS: [] });
  assert.equal(d.action, 'finish');
  assert.equal(d.reason, 'budget-exhausted');
});

test('decideNextAction triggers synthesis when P covers the gap', () => {
  const d = decideNextAction({ targetCount: 3, actionsRemaining: 20, poolP: ['a', 'b', 'c'], poolS: [] });
  assert.equal(d.action, 'synthesize');
  assert.deepEqual(d.candidates, ['a', 'b', 'c']);
});

test('decideNextAction triggers synthesis when budget nearly exhausted', () => {
  const d = decideNextAction({ targetCount: 100, actionsRemaining: 3, poolP: ['a'], poolS: [], synthTriggerRemaining: 8 });
  assert.equal(d.action, 'synthesize');
});

test('decideNextAction prefers optimize over generate for near misses', () => {
  const d = decideNextAction({ targetCount: 100, actionsRemaining: 50, poolP: [], poolS: [], optimizationCandidates: ['x'] });
  assert.equal(d.action, 'optimize');
  assert.deepEqual(d.candidates, ['x']);
});

test('decideNextAction falls back to generate', () => {
  const d = decideNextAction({ targetCount: 100, actionsRemaining: 50, poolP: [], poolS: [] });
  assert.equal(d.action, 'generate');
});

test('classifyBatch separates passed, near miss and many failures', () => {
  const reqs = normalizeRequirements(REQS);
  const evs = [
    evaluateMolecule({ id: 'p', values: { vina: -7.9, qed: 0.65, herg: 0.53, lilly: true } }, reqs),
    evaluateMolecule({ id: 'n', values: { vina: -7.9, qed: 0.2, herg: 0.53, lilly: true } }, reqs),
    evaluateMolecule({ id: 'f', values: { vina: -5.0, qed: 0.2, herg: 0.99, lilly: false } }, reqs),
  ];
  const b = classifyBatch(evs, { anchorKey: 'vina', manyFailureThreshold: 3 });
  assert.deepEqual(b.passed, ['p']);
  assert.deepEqual(b.nearMiss, ['n']);
  assert.deepEqual(b.manyFailures, ['f']);
});

test('applySynthesisVerdicts admits yes and collects analogs for no', () => {
  const out = applySynthesisVerdicts(
    [
      { id: 'a', decision: 'yes' },
      { id: 'b', decision: 'no', analogs: ['x1', 'x2', 'x3', 'x4', 'x5', 'x6'] },
      { id: 'z', decision: 'yes' },
    ],
    ['a', 'b'],
    [],
    5,
  );
  assert.deepEqual(out.admitted, ['a']);
  assert.deepEqual(out.analogsToEvaluate, ['x1', 'x2', 'x3', 'x4', 'x5']);
  assert.deepEqual(out.rejected, ['z']);
});

test('applySynthesisVerdicts rejects invalid decision', () => {
  assert.throws(() => applySynthesisVerdicts([{ id: 'a', decision: 'maybe' }], ['a'], []), TypeError);
});

test('service gates unpassed molecules out of P and S', () => {
  const svc = createEvaluationService({ requirements: REQS, targetCount: 2, maxActions: 10, anchorKey: 'vina' });
  const r1 = svc.submitBatch([
    { id: 'm1', values: { vina: -7.9, qed: 0.65, herg: 0.53, lilly: true } },
    { id: 'm2', values: { vina: -7.9, qed: 0.2, herg: 0.53, lilly: true } },
  ]);
  assert.deepEqual(r1.poolP, ['m1']);
  assert.deepEqual(r1.poolS, []);
  assert.deepEqual(r1.buckets.nearMiss, ['m2']);
  assert.deepEqual(r1.optimizationCandidates, ['m2']);
  assert.equal(r1.decision.action, 'optimize');
  const r2 = svc.submitSynthesisVerdicts([{ id: 'm1', decision: 'yes' }]);
  assert.deepEqual(r2.poolS, ['m1']);
  assert.equal(r2.decision.action, 'generate');
  const r3 = svc.submitBatch([{ id: 'm3', values: { vina: -8.0, qed: 0.7, herg: 0.4, lilly: true } }]);
  assert.deepEqual(r3.poolP, ['m1', 'm3']);
  const r4 = svc.submitSynthesisVerdicts([{ id: 'm3', decision: 'yes' }]);
  assert.deepEqual(r4.poolS, ['m1', 'm3']);
  assert.equal(r4.decision.action, 'finish');
  assert.equal(svc.finished, true);
  assert.throws(() => svc.submitBatch([{ id: 'm4', values: {} }]), Error);
});

test('service rejects empty batch and enforces budget', () => {
  const svc = createEvaluationService({ requirements: REQS, targetCount: 5, maxActions: 1 });
  assert.throws(() => svc.submitBatch([]), TypeError);
  svc.submitBatch([{ id: 'm1', values: { vina: -7.9, qed: 0.65, herg: 0.53, lilly: true } }]);
  assert.equal(svc.actionsRemaining, 0);
  assert.throws(() => svc.submitBatch([{ id: 'm2', values: { vina: -7.9, qed: 0.65, herg: 0.53, lilly: true } }]), Error);
});

test('service deduplicates molecules already in P', () => {
  const svc = createEvaluationService({ requirements: REQS, targetCount: 5, maxActions: 10 });
  const mol = { id: 'dup', values: { vina: -7.9, qed: 0.65, herg: 0.53, lilly: true } };
  svc.submitBatch([mol]);
  svc.submitBatch([mol]);
  assert.deepEqual(svc.poolP, ['dup']);
});

test('createEvaluationService defaults to the declared MADDIE requirement set', () => {
  const svc = createEvaluationService();
  assert.equal(DEFAULT_REQUIREMENTS.length, 7);
  assert.deepEqual(svc.requirements.map((r) => r.key), ['vina', 'qed', 'sas', 'mut', 'ctx', 'herg', 'lilly']);
  assert.equal(svc.requirements.filter((r) => r.kind === 'filter').length, 1);
  assert.equal(svc.targetCount, 100);
  assert.equal(svc.maxActions, 100);
  assert.equal(svc.anchorKey, 'vina');
  const boundary = evaluateMolecule(
    { id: 'boundary', values: { vina: -6.53, qed: 0.36, sas: 5.35, mut: 0.51, ctx: 0.71, herg: 0.96, lilly: true } },
    svc.requirements,
  );
  assert.equal(boundary.passes, true);
  const failing = evaluateMolecule(
    { id: 'failing', values: { vina: -5.0, qed: 0.2, sas: 6, mut: 0.9, ctx: 0.9, herg: 1, lilly: false } },
    svc.requirements,
  );
  assert.equal(failing.failures.length, 7);
});

test('apply activates without install-time configuration', () => {
  const provided = new Map();
  const ctx = { provide(k, v) { provided.set(k, v); }, on() {} };
  const svc = apply(ctx, {});
  assert.equal(provided.get('maddieEvalFeedbackService'), svc);
  assert.equal(svc.requirements.length, 7);
  assert.equal(svc.maxActions, 100);
});

test('rejected batch or verdict payloads do not consume campaign budget', () => {
  const svc = createEvaluationService({ requirements: REQS, targetCount: 5, maxActions: 10 });
  const before = svc.actionsRemaining;
  assert.throws(() => svc.submitBatch([]), TypeError);
  assert.equal(svc.actionsRemaining, before);
  assert.throws(() => svc.submitBatch([{ values: {} }]), TypeError);
  assert.equal(svc.actionsRemaining, before);
  assert.deepEqual(svc.poolP, []);
  assert.throws(() => svc.submitSynthesisVerdicts('not-a-list'), TypeError);
  assert.equal(svc.actionsRemaining, before);
  assert.throws(() => svc.submitSynthesisVerdicts([{ id: 'x', decision: 'maybe' }]), TypeError);
  assert.equal(svc.actionsRemaining, before);
  assert.equal(svc.finalReport().history.length, 0);
});

test('apply registers service and observes real session events', async () => {
  const provided = new Map();
  const handlers = [];
  const ctx = {
    provide(k, v) { provided.set(k, v); },
    on(evt, fn) { handlers.push({ evt, fn }); },
  };
  const svc = apply(ctx, { requirements: REQS, targetCount: 1, maxActions: 5 });
  assert.ok(provided.has('maddieEvalFeedbackService'));
  assert.equal(provided.get('maddieEvalFeedbackService'), svc);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].evt, 'session/event');
  handlers[0].fn({ id: 's1' }, { type: 'step/end', seq: 3 });
  assert.deepEqual(svc.__lastEvent, { type: 'step/end', sessionId: 's1', seq: 3 });
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('maddieEvalFeedbackService')
    : ctx.maddieEvalFeedbackService;
  assert.ok(service, 'evaluation service must be provided on ctx');
  assert.equal(typeof service.submitBatch, 'function');
  assert.equal(typeof service.submitSynthesisVerdicts, 'function');
  assert.ok(Array.isArray(service.requirements) && service.requirements.length >= 3, 'the service must expose the declared requirement set');
  assert.equal(service.finished, false);
  assert.equal(service.actionsRemaining, service.maxActions);

  const reqs = [
    { key: 'vina', direction: 'max', threshold: -6.53 },
    { key: 'qed', direction: 'min', threshold: 0.36 },
  ];
  const local = createEvaluationService({ requirements: reqs, targetCount: 1, maxActions: 4, anchorKey: 'vina' });
  const beforeBadInput = local.actionsRemaining;
  assert.throws(() => local.submitSynthesisVerdicts('not-a-list'), /array/i);
  assert.equal(local.actionsRemaining, beforeBadInput, 'a rejected verdict payload must not consume budget');
  assert.throws(() => local.submitSynthesisVerdicts([{ id: 'pass-1', decision: 'bogus' }]), TypeError);
  assert.equal(local.actionsRemaining, beforeBadInput, 'an invalid verdict must not consume budget');

  const batch = local.submitBatch([
    { id: 'pass-1', values: { vina: -7.5, qed: 0.5 } },
    { id: 'fail-1', values: { vina: -7.5, qed: 0.1 } },
  ]);
  assert.deepEqual(batch.poolP, ['pass-1']);
  assert.deepEqual(batch.poolS, []);
  assert.equal(batch.decision.action, 'synthesize');

  const synth = local.submitSynthesisVerdicts([{ id: 'pass-1', decision: 'yes' }]);
  assert.deepEqual(synth.poolS, ['pass-1']);
  assert.equal(synth.decision.action, 'finish');

  assert.throws(() => local.submitBatch([{ id: 'late', values: { vina: -7.5, qed: 0.5 } }]), /finished/i);
  assert.throws(() => local.submitSynthesisVerdicts([{ id: 'pass-1', decision: 'bogus' }]), /finished/i);

  const report = local.finalReport();
  assert.equal(report.finished, true);
  assert.equal(report.finishReason, 'satisfied-pool-reached-target');
  assert.deepEqual(report.poolS, ['pass-1']);
  assert.equal(report.history.length, report.actionsUsed);
}
