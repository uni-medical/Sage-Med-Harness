// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  __test__
} from './index.mjs';

const {
  REQUIRED_CATEGORIES,
  normalizeCategory,
  normalizeDeadlineHours,
  normalizeAction,
  normalizeConfidence,
  normalizePlan,
  coverageOf,
  summarizeSnapshot,
  buildPlannerContext,
  decideNextStep,
  createPipelineState,
  recordEpisode,
  drainBuffer,
  renderSection
} = __test__;

const SERVICE = 'plannerAuditorPipeline';
const SECTION = SERVICE + '.state';

/** Extract a line by prefix before normalising the line, never the whole text. */
function firstLine(text, prefix) {
  for (const line of String(text == null ? '' : text).split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith(prefix)) return trimmed;
  }
  return null;
}

function createHost() {
  const services = new Map();
  const sections = [];
  return {
    services,
    sections,
    ctx: {
      reflect: {
        get: (key) => services.get(key)
      },
      provide: (key, value) => {
        if (services.has(key)) throw new Error('service "' + key + '" has been registered');
        services.set(key, value);
        return () => services.delete(key);
      },
      systemPrompt: {
        section: (section) => {
          if (sections.some((s) => s.name === section.name)) throw new Error('section "' + section.name + '" has been registered');
          sections.push(section);
        }
      }
    }
  };
}

test('exports name and inject', () => {
  assert.equal(name, 'planner-auditor-pipeline');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeCategory maps aliases and rejects unknown', () => {
  assert.equal(normalizeCategory('Follow-Up'), 'follow_up');
  assert.equal(normalizeCategory('meds'), 'medication_reconciliation');
  assert.equal(normalizeCategory('Patient Education'), 'patient_education');
  assert.equal(normalizeCategory('monitoring'), 'symptom_monitoring');
  assert.equal(normalizeCategory('billing'), null);
  assert.equal(normalizeCategory(42), null);
});

test('normalizeDeadlineHours accepts non-negative finite numbers only', () => {
  assert.equal(normalizeDeadlineHours(0), 0);
  assert.equal(normalizeDeadlineHours('24'), 24);
  assert.equal(normalizeDeadlineHours(-1), null);
  assert.equal(normalizeDeadlineHours('abc'), null);
  assert.equal(normalizeDeadlineHours(undefined), null);
});

test('normalizeAction rejects malformed actions', () => {
  assert.equal(normalizeAction(null, 0).ok, false);
  assert.equal(normalizeAction({ type: 'unknown', details: 'x' }, 0).ok, false);
  assert.equal(normalizeAction({ type: 'follow_up', details: '   ' }, 0).ok, false);
  const ok = normalizeAction({ type: 'follow_up', details: 'clinic in 7 days', deadline_hours: 168 }, 0);
  assert.equal(ok.ok, true);
  assert.equal(ok.action.type, 'follow_up');
  assert.equal(ok.action.deadline_hours, 168);
});

test('normalizeConfidence bounds', () => {
  assert.equal(normalizeConfidence(0), 0);
  assert.equal(normalizeConfidence(1), 1);
  assert.equal(normalizeConfidence(1.2), null);
  assert.equal(normalizeConfidence(-0.1), null);
  assert.equal(normalizeConfidence('0.5'), 0.5);
});

test('normalizePlan collects errors and valid actions', () => {
  const r = normalizePlan({
    confidence: 0.9,
    actions: [
      { type: 'follow_up', details: 'a' },
      { type: 'bogus', details: 'b' },
      { type: 'meds', details: 'c', deadline_hours: 12 }
    ]
  });
  assert.equal(r.ok, false);
  assert.equal(r.actions.length, 2);
  assert.equal(r.confidence, 0.9);
  assert.equal(r.errors.length, 1);
});

test('coverageOf reports missing categories', () => {
  const cov = coverageOf([
    { type: 'follow_up' },
    { type: 'medication_reconciliation' }
  ]);
  assert.equal(cov.coverageAll, false);
  assert.deepEqual(cov.missing, ['patient_education', 'symptom_monitoring']);
  const full = coverageOf(REQUIRED_CATEGORIES.map((t) => ({ type: t })));
  assert.equal(full.coverageAll, true);
  assert.deepEqual(full.missing, []);
});

test('summarizeSnapshot flattens deterministically and detects empty', () => {
  const s = summarizeSnapshot({
    patientId: 'p1',
    conditions: ['CHF'],
    medications: ['furosemide'],
    observations: [],
    procedures: [],
    encounters: ['admission']
  });
  assert.equal(s.ok, true);
  assert.equal(s.empty, false);
  assert.equal(s.counts.conditions, 1);
  assert.match(s.text, /Patient: p1/);
  assert.match(s.text, /Active conditions: CHF/);
  assert.equal(
    summarizeSnapshot({
      patientId: 'p1',
      conditions: ['CHF'],
      medications: ['furosemide'],
      observations: [],
      procedures: [],
      encounters: ['admission']
    }).text,
    s.text
  );
  const empty = summarizeSnapshot({});
  assert.equal(empty.empty, true);
  assert.equal(empty.text, '');
  assert.equal(summarizeSnapshot(null).ok, false);
});

test('buildPlannerContext includes snapshot, guidelines, prior draft', () => {
  const ctxText = buildPlannerContext({
    snapshotText: 'Patient: p1',
    guidelines: ['g1', 'g2'],
    priorPlan: { confidence: 0.5, actions: [{ type: 'follow_up', details: 'x' }] }
  });
  assert.match(ctxText, /PATIENT SNAPSHOT/);
  assert.match(ctxText, /\[1\] g1/);
  assert.match(ctxText, /PRIOR DRAFT/);
  assert.match(ctxText, /REQUIRED CATEGORIES/);
});

test('decideNextStep: accept when full coverage', () => {
  const d = decideNextStep({
    plan: { confidence: 0.5, actions: REQUIRED_CATEGORIES.map((t) => ({ type: t, details: 'd' })) },
    enableSelfImprove: true,
    regenerationsUsed: 0,
    maxRegenerations: 1
  });
  assert.equal(d.decision, 'accept');
  assert.equal(d.coverageAll, true);
  assert.equal(d.bufferFlag, false);
});

test('decideNextStep: regenerate when self-improve enabled and budget remains', () => {
  const d = decideNextStep({
    plan: { confidence: 0.9, actions: [{ type: 'follow_up', details: 'd' }] },
    enableSelfImprove: true,
    regenerationsUsed: 0,
    maxRegenerations: 1
  });
  assert.equal(d.decision, 'regenerate');
  assert.equal(d.bufferFlag, true);
  assert.equal(d.highConfidence, true);
});

test('decideNextStep: flag when budget exhausted', () => {
  const d = decideNextStep({
    plan: { confidence: 0.9, actions: [{ type: 'follow_up', details: 'd' }] },
    enableSelfImprove: true,
    regenerationsUsed: 1,
    maxRegenerations: 1
  });
  assert.equal(d.decision, 'flag');
  assert.equal(d.bufferFlag, true);
});

test('decideNextStep: no buffer when confidence below threshold', () => {
  const d = decideNextStep({
    plan: { confidence: 0.5, actions: [{ type: 'follow_up', details: 'd' }] },
    enableSelfImprove: false,
    regenerationsUsed: 0,
    maxRegenerations: 1,
    confidenceThreshold: 0.8
  });
  assert.equal(d.decision, 'flag');
  assert.equal(d.bufferFlag, false);
});

test('recordEpisode buffers high-confidence misses and drainBuffer clears', () => {
  const state = createPipelineState({ enableSelfImprove: false, maxRegenerations: 0 });
  const r = recordEpisode(state, {
    plan: { confidence: 0.95, actions: [{ type: 'follow_up', details: 'd' }] },
    snapshot: { conditions: ['CHF'] }
  });
  assert.equal(r.decision.decision, 'flag');
  assert.equal(r.bufferSize, 1);
  assert.equal(state.episodes, 1);
  const drained = drainBuffer(state);
  assert.equal(drained.length, 1);
  assert.equal(state.buffer.length, 0);
});

test('renderSection reflects state', () => {
  const state = createPipelineState({ enableSelfImprove: true, maxRegenerations: 2 });
  const text = renderSection(state);
  assert.match(text, /episodes=0/);
  assert.match(text, /selfImprove=true/);
  assert.match(text, /maxRegenerations=2/);
});

test('apply registers prefixed service and prompt section', () => {
  const host = createHost();
  const svc = apply(host.ctx, { enableSelfImprove: true, maxRegenerations: 1 });
  assert.ok(host.services.get(SERVICE));
  assert.equal(host.sections.length, 1);
  assert.equal(host.sections[0].name, SECTION);
  assert.equal(typeof host.sections[0].text, 'function');
  assert.match(host.sections[0].text(), /selfImprove=true/);
  assert.equal(svc.state.enableSelfImprove, true);
});

test('apply is idempotent on the already loaded ctx and reuses the live service', () => {
  const host = createHost();
  const first = apply(host.ctx, { enableSelfImprove: true, maxRegenerations: 2 });
  first.state.episodes = 5;
  const second = apply(host.ctx, { enableSelfImprove: false, maxRegenerations: 0 });
  assert.equal(second, first, 'a second apply must reuse the registered service instead of re-providing it');
  assert.equal(host.services.size, 1);
  assert.equal(host.sections.length, 1, 'the prompt section must not be registered twice');
  assert.equal(second.state.episodes, 5, 'the live pipeline state must be preserved');
  assert.equal(second.state.enableSelfImprove, true);
  assert.equal(second.state.maxRegenerations, 2);
});

test('apply refuses to overwrite a foreign service with the same name', () => {
  const host = createHost();
  host.services.set(SERVICE, { foreign: true });
  assert.throws(() => apply(host.ctx), /already registered by another plugin/);
});

/**
 * Native-profile contract: the host loader has already applied this plugin, so
 * this function must reuse `ctx.reflect.get(SERVICE)` and never call apply again
 * (cordis rejects duplicate service and prompt-section registration). All state
 * assertions use deltas because the same live instance may have earlier episodes.
 */
export async function runtimeCheck(ctx, assert, helpers = {}) {
  assert.ok(ctx, 'ctx required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get required to read the host-installed service');
  let svc = null;
  try {
    svc = ctx.reflect.get(SERVICE);
  } catch {
    svc = null;
  }
  assert.ok(
    svc && typeof svc === 'object',
    'plannerAuditorPipeline must already be registered by the host loader; runtimeCheck must reuse it instead of calling apply'
  );
  assert.equal(svc.requiredCategories.join(','), REQUIRED_CATEGORIES.join(','));

  // Missing / rejected input paths.
  const missingPlan = svc.normalizePlan(null);
  assert.equal(missingPlan.ok, false);
  assert.ok(missingPlan.errors.length >= 1);
  const badPlan = svc.normalizePlan({ confidence: 2, actions: [{ type: 'billing', details: '' }] });
  assert.equal(badPlan.ok, false);
  assert.equal(badPlan.confidence, null);
  assert.ok(badPlan.errors.length >= 2, 'malformed plan must report both type and confidence errors');

  // Alias normalisation keeps the four-category gate meaningful.
  const aliasPlan = svc.normalizePlan({
    confidence: '0.5',
    actions: [
      { type: 'Follow-Up', details: 'a' },
      { type: 'meds', details: 'b' },
      { type: 'Patient Education', details: 'c' },
      { type: 'monitoring', details: 'd', deadline_hours: '48' }
    ]
  });
  assert.equal(aliasPlan.ok, true);
  assert.equal(aliasPlan.actions[3].deadline_hours, 48);
  assert.equal(svc.coverageOf(aliasPlan.actions).coverageAll, true);

  const partial = { confidence: 0.9, actions: [{ type: 'follow_up', details: 'clinic in 7 days' }] };
  const fullPlan = { confidence: 0.6, actions: REQUIRED_CATEGORIES.map((t) => ({ type: t, details: 'plan for ' + t })) };

  // Decision branches differ from the plugin default (self-improve is off by default).
  const regenerate = svc.decideNextStep({ plan: partial, enableSelfImprove: true, regenerationsUsed: 0, maxRegenerations: 1 });
  assert.equal(regenerate.decision, 'regenerate');
  assert.equal(regenerate.bufferFlag, true);
  assert.deepEqual(regenerate.missing, ['medication_reconciliation', 'patient_education', 'symptom_monitoring']);
  const exhausted = svc.decideNextStep({ plan: partial, enableSelfImprove: true, regenerationsUsed: 1, maxRegenerations: 1 });
  assert.equal(exhausted.decision, 'flag');
  const accepted = svc.decideNextStep({ plan: fullPlan, enableSelfImprove: true, regenerationsUsed: 0, maxRegenerations: 1 });
  assert.equal(accepted.decision, 'accept');
  assert.equal(accepted.bufferFlag, false);
  const atThreshold = svc.decideNextStep({ plan: { confidence: 0.8, actions: partial.actions }, enableSelfImprove: false, regenerationsUsed: 0, maxRegenerations: 0, confidenceThreshold: 0.8 });
  assert.equal(atThreshold.bufferFlag, true);
  const belowThreshold = svc.decideNextStep({ plan: { confidence: 0.79, actions: partial.actions }, enableSelfImprove: false, regenerationsUsed: 0, maxRegenerations: 0, confidenceThreshold: 0.8 });
  assert.equal(belowThreshold.bufferFlag, false);

  // Deterministic snapshot flattening, empty snapshot, optional guideline merge.
  const snapshot = { patientId: 'p-1', conditions: ['CHF'], medications: ['furosemide'], observations: ['BP 110/70'], procedures: [], encounters: [] };
  const summary = svc.summarizeSnapshot(snapshot);
  const summaryAgain = svc.summarizeSnapshot(snapshot);
  assert.equal(summary.ok, true);
  assert.equal(summary.empty, false);
  assert.equal(summary.text, summaryAgain.text);
  assert.equal(summary.counts.conditions, 1);
  assert.match(summary.text, /Active conditions: CHF/);
  const emptySummary = svc.summarizeSnapshot({});
  assert.equal(emptySummary.empty, true);
  assert.equal(emptySummary.text, '');
  const noGuide = svc.buildPlannerContext({ snapshotText: summary.text });
  assert.equal(noGuide.includes('GUIDELINE SNIPPETS'), false);
  const withGuide = svc.buildPlannerContext({ snapshotText: summary.text, guidelines: ['GD-1: early follow-up'], priorPlan: partial });
  assert.match(withGuide, /\[1\] GD-1: early follow-up/);
  assert.match(withGuide, /PRIOR DRAFT/);
  assert.match(withGuide, /REQUIRED CATEGORIES: follow_up, medication_reconciliation, patient_education, symptom_monitoring/);
  assert.notEqual(noGuide, withGuide);

  // Live state and the model-visible section must move together.
  const episodes0 = svc.state.episodes;
  const buffered0 = svc.state.buffer.length;
  const record1 = svc.recordEpisode({ plan: partial, guidelines: ['GD-1'], snapshot: { conditions: ['CHF'], medications: ['furosemide'] } });
  assert.equal(record1.decision.coverageAll, false);
  assert.equal(record1.decision.bufferFlag, true);
  assert.equal(record1.bufferSize, buffered0 + 1);
  assert.equal(svc.state.episodes, episodes0 + 1);
  assert.equal(svc.state.buffer.length, buffered0 + 1);
  assert.equal(firstLine(svc.render(), 'episodes='), 'episodes=' + (episodes0 + 1));

  const assembled1 = await ctx.systemPrompt.assemble({});
  const section1 = (Array.isArray(assembled1.sections) ? assembled1.sections : []).find((s) => s && s.name === SECTION);
  assert.ok(section1, 'prefixed prompt section must appear in the real assembled prompt');
  assert.equal(typeof section1.text, 'string');
  assert.equal(firstLine(section1.text, 'episodes='), 'episodes=' + (episodes0 + 1));
  assert.equal(firstLine(section1.text, 'buffered='), 'buffered=' + (buffered0 + 1));
  assert.equal(firstLine(section1.text, 'lastCoverageAll='), 'lastCoverageAll=false');
  assert.equal(firstLine(section1.text, 'lastMissing='), 'lastMissing=medication_reconciliation,patient_education,symptom_monitoring');
  assert.match(firstLine(section1.text, 'lastDecision='), /^lastDecision=(regenerate|flag)$/);
  const visibleBefore = section1.text;

  // A low-confidence miss is audited but must not enter the buffer.
  const record2 = svc.recordEpisode({ plan: { confidence: 0.4, actions: partial.actions }, snapshot: { conditions: ['CHF'] } });
  assert.equal(record2.decision.coverageAll, false);
  assert.equal(record2.decision.bufferFlag, false);
  assert.equal(svc.state.buffer.length, buffered0 + 1);
  assert.equal(svc.state.episodes, episodes0 + 2);

  // Drain returns the marked replay batch and the visible state follows.
  const drained = svc.drainBuffer();
  assert.ok(Array.isArray(drained));
  assert.equal(drained.length, buffered0 + 1);
  assert.equal(svc.state.buffer.length, 0);
  const assembled2 = await ctx.systemPrompt.assemble({});
  const section2 = (Array.isArray(assembled2.sections) ? assembled2.sections : []).find((s) => s && s.name === SECTION);
  assert.ok(section2, 'pipeline section must remain after draining');
  assert.equal(firstLine(section2.text, 'buffered='), 'buffered=0');
  assert.equal(firstLine(section2.text, 'episodes='), 'episodes=' + (episodes0 + 2));
  assert.notEqual(section2.text, visibleBefore, 'draining must change the model-visible pipeline state');

  const record3 = svc.recordEpisode({ plan: fullPlan, snapshot: { conditions: ['CHF'] } });
  assert.equal(record3.decision.decision, 'accept');
  assert.equal(svc.state.episodes, episodes0 + 3);
  assert.equal(svc.state.buffer.length, 0);
}