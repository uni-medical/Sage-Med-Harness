// LOCKED: false
// LOCKED: false
// Deterministic unit tests for the pure trajectory-memory helpers, a wiring
// test of apply() against the documented context interfaces, and the real-host
// runtime check used by the harness admission contract. The wiring test uses a
// stub context only for the pure registration shape; runtimeCheck below runs
// against the live DSH context that already has this plugin loaded.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeTrajectory,
  computeStepDeltas,
  classifyStep,
  synthesizeExperience,
  buildAddendum,
  checkApplicability,
  synthesize,
  apply,
  name,
  inject,
  SERVICE_NAME,
  CONTEXT_NAME,
} from './index.mjs';

const HEADER = 'Learned planning experience';
const PRECEDENCE = 'current case report takes precedence';

const trajA = {
  caseId: 'case-A',
  geometry: { ptvVolumeCc: 120, site: 'lung' },
  steps: [
    { action: 'ReduceDvolume', rationale: 'spare lungs', metrics: { lungsV20: 40, esophagusDmax: 6600 }, met: false },
    { action: 'ReduceDvolume', rationale: 'spare lungs again', metrics: { lungsV20: 35, esophagusDmax: 6600 }, met: false },
    { action: 'ReducePTVDmax', rationale: 'hotspot', metrics: { lungsV20: 35, esophagusDmax: 6500 }, met: true },
  ],
};

const trajB = {
  caseId: 'case-B',
  geometry: { ptvVolumeCc: 300, site: 'lung' },
  steps: [
    { action: 'ReduceDvolume', rationale: 'spare lungs', metrics: { lungsV20: 45 }, met: false },
    { action: 'ReduceDvolume', rationale: 'spare lungs', metrics: { lungsV20: 38 }, met: false },
    { action: 'OptimizePlan', rationale: 'finalize', metrics: { lungsV20: 38 }, met: true },
  ],
};

// Two trajectories shaped like the paper's per-iteration records: a neutral
// baseline step, a step that spares the lung while raising heart dose
// (cautionary), a met step (effective), and a step that worsens everything
// (inefficient). With the default minSupport=2 this aggregates to exactly one
// entry per category, each supported by both cases.
const trajectoryA = {
  caseId: 'case-A',
  geometry: { ptvVolumeCc: 120, site: 'lung' },
  steps: [
    { action: 'ReduceDvolume', rationale: 'spare lungs first', metrics: { lungsV20: 40, heartD50: 3000 }, met: false },
    { action: 'ReduceDvolume', rationale: 'repeat volume reduction', metrics: { lungsV20: 35, heartD50: 3100 }, met: false },
    { action: 'ReducePTVDmax', rationale: 'control hotspot', metrics: { lungsV20: 35, heartD50: 3100 }, met: true },
    { action: 'EscalatePriority', rationale: 'force esophagus sparing', metrics: { lungsV20: 36, heartD50: 3300 }, met: false },
  ],
};

const trajectoryB = {
  caseId: 'case-B',
  geometry: { ptvVolumeCc: 300, site: 'lung' },
  steps: [
    { action: 'ReduceDvolume', rationale: 'spare lungs first', metrics: { lungsV20: 44, heartD50: 2800 }, met: false },
    { action: 'ReduceDvolume', rationale: 'repeat volume reduction', metrics: { lungsV20: 38, heartD50: 2900 }, met: false },
    { action: 'ReducePTVDmax', rationale: 'control hotspot', metrics: { lungsV20: 38, heartD50: 2900 }, met: true },
    { action: 'EscalatePriority', rationale: 'force esophagus sparing', metrics: { lungsV20: 39, heartD50: 3000 }, met: false },
  ],
};

test('exports name and inject', () => {
  assert.equal(name, 'planningcopilot-learner-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(SERVICE_NAME, 'planningcopilotLearnerMemoryService');
  assert.equal(CONTEXT_NAME, 'planningcopilotLearnerMemoryAddendum');
});

test('normalizeTrajectory rejects invalid input', () => {
  assert.throws(() => normalizeTrajectory(null), TypeError);
  assert.throws(() => normalizeTrajectory({}), TypeError);
  assert.throws(() => normalizeTrajectory({ caseId: 'x', steps: [] }), TypeError);
  assert.throws(() => normalizeTrajectory({ caseId: 'x', steps: [{ action: '' }] }), TypeError);
  assert.throws(() => normalizeTrajectory({ caseId: 'x', steps: [{ action: 'a', metrics: { m: 'bad' } }] }), TypeError);
});

test('normalizeTrajectory accepts valid input', () => {
  const t = normalizeTrajectory(trajA);
  assert.equal(t.caseId, 'case-A');
  assert.equal(t.steps.length, 3);
  assert.equal(t.geometry.ptvVolumeCc, 120);
  assert.equal(t.geometry.site, 'lung');
});

test('computeStepDeltas computes differences', () => {
  const d = computeStepDeltas(trajA);
  assert.equal(d.length, 3);
  assert.deepEqual(d[0].deltas, {});
  assert.equal(d[1].deltas.lungsv20, -5);
  assert.equal(d[2].deltas.esophagusdmax, -100);
});

test('classifyStep categories', () => {
  assert.equal(classifyStep({ met: true, deltas: {} }), 'effective');
  assert.equal(classifyStep({ met: false, deltas: { a: -1 } }), 'effective');
  assert.equal(classifyStep({ met: false, deltas: { a: 1 } }), 'inefficient');
  assert.equal(classifyStep({ met: false, deltas: { a: -1, b: 1 } }), 'cautionary');
  assert.equal(classifyStep({ met: false, deltas: {} }), 'neutral');
  assert.throws(() => classifyStep(null), TypeError);
});

test('synthesizeExperience aggregates with minSupport', () => {
  const exp = synthesizeExperience([trajA, trajB], { minSupport: 2 });
  assert.ok(exp.entries.length >= 1);
  const reduce = exp.entries.find((e) => e.action === 'ReduceDvolume' && e.category === 'effective');
  assert.ok(reduce);
  assert.equal(reduce.support, 2);
  assert.deepEqual(reduce.cases, ['case-A', 'case-B']);
  assert.equal(exp.stats.trajectories, 2);
});

test('synthesizeExperience three-category aggregation and rationale retention', () => {
  const exp = synthesizeExperience([trajectoryA, trajectoryB]);
  assert.equal(exp.entries.length, 3, 'default support threshold keeps one entry per category');
  assert.equal(exp.stats.totalSteps, 8);
  const effective = exp.entries.find((e) => e.category === 'effective' && e.action === 'ReducePTVDmax');
  const cautionary = exp.entries.find((e) => e.category === 'cautionary' && e.action === 'ReduceDvolume');
  const inefficient = exp.entries.find((e) => e.category === 'inefficient' && e.action === 'EscalatePriority');
  assert.ok(effective && cautionary && inefficient);
  for (const entry of [effective, cautionary, inefficient]) {
    assert.equal(entry.support, 2);
    assert.deepEqual(entry.cases, ['case-A', 'case-B']);
    assert.ok(entry.note.length > 0, 'decision rationale must be retained on the entry');
  }
  assert.equal(effective.note, 'control hotspot');
  assert.deepEqual(exp.sites, ['lung']);
});

test('synthesizeExperience rejects bad input', () => {
  assert.throws(() => synthesizeExperience('nope'), TypeError);
  assert.throws(() => synthesizeExperience([], { minSupport: 0 }), RangeError);
});

test('synthesizeExperience is order independent', () => {
  const first = synthesizeExperience([trajectoryA, trajectoryB]);
  const second = synthesizeExperience([trajectoryB, trajectoryA]);
  assert.deepEqual(first.entries, second.entries);
  assert.deepEqual(first.sites, second.sites);
});

test('buildAddendum produces grouped text', () => {
  const exp = synthesizeExperience([trajA, trajB], { minSupport: 1 });
  const text = buildAddendum(exp);
  assert.ok(text.includes('Effective action patterns'));
  assert.ok(text.includes('ReduceDvolume'));
  assert.ok(text.includes(PRECEDENCE));
  assert.ok(text.length <= 4000);
  assert.throws(() => buildAddendum(null), TypeError);
});

test('buildAddendum carries the retained rationale', () => {
  const exp = synthesizeExperience([trajectoryA, trajectoryB]);
  const text = buildAddendum(exp);
  assert.ok(text.includes('control hotspot'), 'the planner rationale must reach the addendum');
  assert.ok(text.includes('Inefficient strategies to avoid'));
  assert.ok(text.includes(PRECEDENCE));
});

test('buildAddendum respects maxChars', () => {
  const exp = synthesizeExperience([trajA, trajB], { minSupport: 1 });
  const text = buildAddendum(exp, { maxChars: 20 });
  assert.ok(text.length <= 20);
});

test('checkApplicability handles insufficient entries', () => {
  const empty = { entries: [] };
  const r = checkApplicability(empty, null, { minEntries: 1 });
  assert.equal(r.applicable, false);
  assert.ok(r.reason.includes('insufficient'));
});

test('checkApplicability rejects invalid target ptv', () => {
  const exp = synthesizeExperience([trajA], { minSupport: 1 });
  const r = checkApplicability(exp, { ptvVolumeCc: -5 });
  assert.equal(r.applicable, false);
  assert.ok(r.reason.includes('invalid'));
});

test('checkApplicability falls back on unrepresented site geometry', () => {
  const exp = synthesizeExperience([trajectoryA, trajectoryB]);
  const ok = checkApplicability(exp, { ptvVolumeCc: 200, site: 'lung' });
  assert.equal(ok.applicable, true);
  const mismatch = checkApplicability(exp, { ptvVolumeCc: 200, site: 'prostate' });
  assert.equal(mismatch.applicable, false);
  assert.ok(mismatch.reason.includes('geometry mismatch'));
  const unknownRecordedSite = checkApplicability({ entries: exp.entries }, { ptvVolumeCc: 200, site: 'prostate' });
  assert.equal(unknownRecordedSite.applicable, true, 'without recorded sites the check cannot reject');
});

test('synthesize end-to-end', () => {
  const r = synthesize([trajA, trajB], { ptvVolumeCc: 200 }, { minSupport: 1 });
  assert.equal(r.applicable, true);
  assert.ok(r.addendum.length > 0);
  assert.ok(r.experience.entries.length > 0);
});

test('apply registers service and dynamic context', () => {
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
      section() {
        throw new Error('should not use section');
      },
    },
    provide(k, v) {
      provided[k] = v;
    },
  };
  const svc = apply(fakeCtx, { minSupport: 1 });
  assert.ok(provided[SERVICE_NAME]);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, CONTEXT_NAME);
  assert.equal(contexts[0].text(), '');
  svc.recordTrajectory(trajA);
  svc.recordTrajectory(trajB);
  const status = svc.getStatus();
  assert.equal(status.trajectories, 2);
  assert.equal(status.applicable, true);
  assert.ok(contexts[0].text().length > 0);
  svc.reset();
  assert.equal(contexts[0].text(), '');
});

test('apply reuses an already registered service instead of registering twice', () => {
  const contexts = [];
  const existing = { recordTrajectory() {}, setTarget() {}, getStatus() {}, reset() {} };
  const fakeCtx = {
    reflect: { get: (key) => (key === SERVICE_NAME ? existing : undefined) },
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
    },
    provide() {
      throw new Error('must not provide twice');
    },
  };
  assert.equal(apply(fakeCtx), existing);
  assert.equal(contexts.length, 0, 'must not register the named context twice');
});

test('apply rejects invalid configuration', () => {
  const fakeCtx = {
    systemPrompt: { context() {} },
    provide() {},
  };
  assert.throws(() => apply(fakeCtx, { minSupport: 0 }), RangeError);
});

function contextTextOf(assembly, contextName) {
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
  const found = contexts.find((entry) => entry && entry.name === contextName);
  return found === undefined ? null : String(found.text ?? '');
}

/**
 * Real-host behaviour check. The plugin is already loaded in `ctx`; this must
 * observe the live service and the live systemPrompt assembly instead of
 * applying the plugin a second time on the live context.
 */
export async function runtimeCheck(ctx, assertion, info = {}) {
  assertion.ok(ctx, 'real DSH context is required');
  assertion.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt.assemble is required');
  if (info && info.role !== undefined) {
    assertion.equal(info.role, 'contextMemory', `unexpected harness role for ${info.entryId}`);
  }

  const svc = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
  assertion.ok(svc && typeof svc.recordTrajectory === 'function', `${SERVICE_NAME} must be provided by the active plugin`);
  for (const method of ['recordTrajectory', 'setTarget', 'getExperience', 'getAddendum', 'getStatus', 'reset']) {
    assertion.equal(typeof svc[method], 'function', `${SERVICE_NAME}.${method} must be callable`);
  }

  // Regression: re-applying on the live context used to throw a duplicate
  // service registration error; it must now return the registered service.
  assertion.equal(apply(ctx), svc, 'apply must be idempotent on a live context');

  const contextText = async () => contextTextOf(await ctx.systemPrompt.assemble({}), CONTEXT_NAME);

  // 1) No history -> no injection, with an explicit insufficient-support reason.
  svc.reset();
  const initial = await contextText();
  assertion.ok(initial !== null, 'the plugin must register a dynamic prompt context');
  assertion.equal(initial, '', 'no addendum may be injected without history');
  const emptyStatus = svc.getStatus();
  assertion.equal(emptyStatus.applicable, false);
  assertion.ok(emptyStatus.reason.includes('insufficient'), 'insufficient support must be reported as the fallback reason');

  // 2) Invalid records and targets are rejected without partial state.
  assertion.throws(() => svc.recordTrajectory(null), TypeError);
  assertion.throws(() => svc.recordTrajectory({ caseId: 'case-X', steps: [] }), TypeError);
  assertion.throws(
    () => svc.recordTrajectory({ caseId: 'case-X', steps: [{ action: 'ReduceDvolume', metrics: { lungsV20: 'bad' } }] }),
    TypeError,
  );
  assertion.throws(() => svc.setTarget('bad'), TypeError);
  assertion.equal(svc.getStatus().trajectories, 0, 'rejected records must not enter the state');
  assertion.equal(await contextText(), '', 'rejected input must not enable injection');

  // 3) Aggregation over two historical trajectories -> three categories.
  svc.recordTrajectory(trajectoryA);
  svc.recordTrajectory(trajectoryB);
  const experience = svc.getExperience();
  assertion.equal(experience.stats.trajectories, 2);
  assertion.equal(experience.stats.totalSteps, 8);
  const effective = experience.entries.find((e) => e.category === 'effective' && e.action === 'ReducePTVDmax');
  const cautionary = experience.entries.find((e) => e.category === 'cautionary' && e.action === 'ReduceDvolume');
  const inefficient = experience.entries.find((e) => e.category === 'inefficient' && e.action === 'EscalatePriority');
  assertion.ok(effective, 'met/improving steps must aggregate as effective patterns');
  assertion.ok(cautionary, 'mixed-delta steps must aggregate as cautionary tradeoffs');
  assertion.ok(inefficient, 'all-worsening steps must aggregate as inefficient strategies');
  assertion.equal(effective.support, 2);
  assertion.equal(cautionary.support, 2);
  assertion.equal(inefficient.support, 2);
  assertion.deepEqual(effective.cases, ['case-A', 'case-B']);
  assertion.equal(effective.note, 'control hotspot', 'the planner rationale must survive aggregation');

  // 4) The addendum reaches the live assembly.
  svc.setTarget({ ptvVolumeCc: 200, site: 'lung' });
  const injected = await contextText();
  assertion.ok(injected !== null && injected.includes(HEADER), 'history must produce an injected addendum');
  const lines = injected.split('\n');
  assertion.ok(lines.some((line) => line.includes(PRECEDENCE)), 'the addendum must state that the current case report takes precedence');
  assertion.ok(lines.some((line) => line.includes('Effective action patterns')));
  assertion.ok(lines.some((line) => line.includes('Cautionary tradeoffs')));
  assertion.ok(lines.some((line) => line.includes('Inefficient strategies to avoid')));
  assertion.ok(lines.some((line) => line.includes('ReducePTVDmax')));
  assertion.ok(lines.some((line) => line.includes('EscalatePriority')));
  assertion.ok(lines.some((line) => line.includes('control hotspot')), 'the rationale must reach the planner prompt');
  assertion.ok(injected.length <= 4000, 'the addendum must stay bounded');

  // 5) Applicability fallback and recovery: invalid geometry, then a legal one.
  for (const badPtv of [-5, 0]) {
    svc.setTarget({ ptvVolumeCc: badPtv });
    assertion.equal(svc.getStatus().applicable, false, `ptvVolumeCc=${badPtv} must be inapplicable`);
    assertion.ok(svc.getStatus().reason.includes('invalid'));
    assertion.equal(await contextText(), '', `ptvVolumeCc=${badPtv} must fall back to no injection`);
  }
  svc.setTarget({ ptvVolumeCc: 200, site: 'lung' });
  assertion.ok((await contextText()).includes(HEADER), 'a legal geometry must restore injection');
  svc.setTarget({ ptvVolumeCc: 200, site: 'prostate' });
  assertion.equal(svc.getStatus().applicable, false, 'unrepresented site geometry must fall back');
  assertion.equal(await contextText(), '', 'unrepresented site geometry must not inject');
  svc.setTarget({ ptvVolumeCc: 200, site: 'lung' });

  // 6) Determinism: the same trajectory set in the opposite order is byte-identical.
  const firstText = await contextText();
  const firstDigest = svc.getStatus().digest;
  svc.reset();
  svc.recordTrajectory(trajectoryB);
  svc.recordTrajectory(trajectoryA);
  const secondText = await contextText();
  assertion.equal(secondText, firstText, 'recording order must not change the addendum');
  assertion.equal(svc.getStatus().digest, firstDigest, 'the addendum digest must be stable');

  // 7) Reset returns to the non-injecting state.
  svc.reset();
  assertion.equal(await contextText(), '', 'reset must clear the injection');
  assertion.equal(svc.getStatus().applicable, false);
  assertion.equal(svc.getStatus().entries, 0);
  void info;
}