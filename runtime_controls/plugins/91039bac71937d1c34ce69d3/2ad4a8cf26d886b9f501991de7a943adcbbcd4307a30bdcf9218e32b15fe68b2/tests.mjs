// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computePatchQuota,
  normalizeEvidence,
  filterUnchecked,
  parsePrediction,
  parseReflection,
  parseMissingInfo,
  decideAction,
  createSession,
  renderStateSection,
} from './index.mjs';

const SERVICE_NAMES = ['pathagentOrchestrator', 'pathagentOrchestratorService'];
const SELF_CHECK_QUESTION = 'self-check: what nuclear grade is present in the invasive ductal carcinoma?';

function resolveService(ctx) {
  for (const name of SERVICE_NAMES) {
    const service = ctx.get(name);
    if (service) return service;
  }
  return null;
}

async function pluginSections(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  return sections.filter((section) => /^pathagent/i.test(String(section?.name ?? '')));
}

function sectionText(sections) {
  return sections
    .map((section) => (typeof section.text === 'string' ? section.text : JSON.stringify(section.text ?? '')))
    .join('\n');
}

test('computePatchQuota uses ceil(0.1N) on first iteration', () => {
  assert.equal(computePatchQuota(100, 1), 10);
  assert.equal(computePatchQuota(95, 1), 10);
  assert.equal(computePatchQuota(137, 1), 14);
  assert.equal(computePatchQuota(41, 1), 5);
  assert.equal(computePatchQuota(1, 1), 1);
  assert.equal(computePatchQuota(0, 1), 0);
});

test('computePatchQuota uses ceil(0.05N) on later iterations', () => {
  assert.equal(computePatchQuota(100, 2), 5);
  assert.equal(computePatchQuota(101, 3), 6);
  assert.equal(computePatchQuota(137, 2), 7);
  assert.equal(computePatchQuota(41, 2), 3);
  assert.equal(computePatchQuota(1, 2), 1);
});

test('computePatchQuota rejects invalid input', () => {
  assert.throws(() => computePatchQuota(-1, 1), TypeError);
  assert.throws(() => computePatchQuota(10, 0), TypeError);
  assert.throws(() => computePatchQuota(10, 1, { initialRatio: 0 }), TypeError);
  assert.throws(() => computePatchQuota(10, 1, { initialRatio: 2 }), TypeError);
});

test('normalizeEvidence validates and freezes', () => {
  const e = normalizeEvidence({ magnification: 5, location: { x: 1, y: 2 }, description: 'tumor' });
  assert.equal(e.magnification, 5);
  assert.equal(e.location.x, 1);
  assert.ok(Object.isFrozen(e));
  assert.throws(() => normalizeEvidence({ magnification: 0, location: { x: 0, y: 0 }, description: 'x' }), TypeError);
  assert.throws(() => normalizeEvidence({ magnification: 5, location: { x: 'a', y: 0 }, description: 'x' }), TypeError);
  assert.throws(() => normalizeEvidence({ magnification: 5, location: { x: 0, y: 0 }, description: '' }), TypeError);
});

test('filterUnchecked removes already checked regions and dedupes', () => {
  const checked = [{ magnification: 5, location: { x: 1, y: 1 }, description: 'a' }];
  const candidates = [
    { magnification: 5, location: { x: 1, y: 1 }, description: 'a' },
    { magnification: 5, location: { x: 2, y: 2 }, description: 'b' },
    { magnification: 5, location: { x: 2, y: 2 }, description: 'b2' },
  ];
  const out = filterUnchecked(candidates, checked);
  assert.equal(out.length, 1);
  assert.equal(out[0].location.x, 2);
});

test('dedupe keeps same location at a new magnification', () => {
  const s = createSession({ question: 'q', totalPatches: 10 });
  const base = { magnification: 5, location: { x: 100, y: 200 }, description: 'dense nests' };
  assert.equal(s.recordEvidence([base, { ...base }]).length, 1);
  assert.equal(s.recordEvidence([base, { ...base, magnification: 20 }]).length, 1);
  assert.equal(s.snapshot().evidence.length, 2);
});

test('parsePrediction accepts JSON string and object', () => {
  const a = parsePrediction('{"answer":"A","thinking_steps":"because"}');
  assert.equal(a.ok, true);
  assert.equal(a.value.answer, 'A');
  const b = parsePrediction({ answer: 'B', thinking_steps: 'why' });
  assert.equal(b.ok, true);
  assert.equal(b.value.answer, 'B');
});

test('parsePrediction rejects malformed output', () => {
  assert.equal(parsePrediction('not json').ok, false);
  assert.equal(parsePrediction('').ok, false);
  assert.equal(parsePrediction('{"answer":""}').ok, false);
  assert.equal(parsePrediction('{"thinking_steps":"x"}').ok, false);
  assert.equal(parsePrediction(null).ok, false);
});

test('parseReflection maps Yes/No case-insensitively', () => {
  assert.deepEqual(parseReflection('{"sufficient":"Yes"}'), { ok: true, value: true });
  assert.deepEqual(parseReflection('{"sufficient":"no"}'), { ok: true, value: false });
  assert.equal(parseReflection('{"sufficient":"maybe"}').ok, false);
  assert.equal(parseReflection('{}').ok, false);
});

test('parseMissingInfo handles single object and array', () => {
  const single = parseMissingInfo('{"missing_info":"carcinoma","zoom_recommendation":"No"}');
  assert.equal(single.ok, true);
  assert.equal(single.value.length, 1);
  assert.equal(single.value[0].zoom, false);
  const arr = parseMissingInfo([
    { missing_info: 'carcinoma', zoom_recommendation: 'Yes', zoom_to: '20x', location: [10, 20] },
  ]);
  assert.equal(arr.ok, true);
  assert.equal(arr.value[0].zoom, true);
  assert.equal(arr.value[0].zoomTo, '20x');
  assert.deepEqual(arr.value[0].location, { x: 10, y: 20 });
});

test('parseMissingInfo rejects invalid zoom payloads', () => {
  assert.equal(parseMissingInfo('[]').ok, false);
  assert.equal(parseMissingInfo('{"zoom_recommendation":"Yes"}').ok, false);
  assert.equal(parseMissingInfo('{"missing_info":"x","zoom_recommendation":"Yes"}').ok, false);
  assert.equal(
    parseMissingInfo('{"missing_info":"x","zoom_recommendation":"Yes","zoom_to":"20x","location":[1]}').ok,
    false,
  );
});

test('decideAction concludes when sufficient', () => {
  const d = decideAction({ sufficient: true, missingInfo: [], iteration: 1, maxIterations: 5 });
  assert.equal(d.action, 'conclude');
});

test('decideAction concludes when iteration budget exhausted', () => {
  const d = decideAction({ sufficient: false, missingInfo: [], iteration: 5, maxIterations: 5 });
  assert.equal(d.action, 'conclude');
  assert.equal(d.reason, 'iteration-budget-exhausted');
});

test('decideAction zooms when zoom recommended', () => {
  const d = decideAction({
    sufficient: false,
    missingInfo: [{ missingInfo: 'carcinoma', zoom: true, zoomTo: '20x', location: { x: 1, y: 2 } }],
    iteration: 1,
    maxIterations: 5,
  });
  assert.equal(d.action, 'zoom');
  assert.equal(d.zoomTo, '20x');
});

test('decideAction explores when no zoom recommended', () => {
  const d = decideAction({
    sufficient: false,
    missingInfo: [{ missingInfo: 'tumor', zoom: false }],
    iteration: 1,
    maxIterations: 5,
  });
  assert.equal(d.action, 'explore');
});

test('decideAction rejects invalid sufficient flag', () => {
  assert.throws(() => decideAction({ sufficient: 'yes', missingInfo: [], iteration: 1, maxIterations: 5 }), TypeError);
});

test('createSession runs a full conclude path', () => {
  const s = createSession({ question: 'grade?', totalPatches: 100 });
  const begin = s.beginIteration();
  assert.equal(begin.iteration, 1);
  assert.equal(begin.quota, 10);
  const r = s.step({
    prediction: { answer: 'III', thinking_steps: 'dense cells' },
    reflection: { sufficient: 'Yes' },
  });
  assert.equal(r.ok, true);
  assert.equal(r.decision.action, 'conclude');
  const snap = s.snapshot();
  assert.equal(snap.finished, true);
  assert.equal(snap.finalAnswer, 'III');
  assert.equal(snap.finalReasoning, 'dense cells');
  assert.throws(() => s.beginIteration(), /finished/);
});

test('createSession explores and keeps the session open', () => {
  const s = createSession({ question: 'type?', totalPatches: 40 });
  s.beginIteration();
  const r1 = s.step({
    prediction: { answer: 'unknown', thinking_steps: 'unclear' },
    reflection: { sufficient: 'No' },
    missingInfo: { missing_info: 'tumor', zoom_recommendation: 'No' },
  });
  assert.equal(r1.decision.action, 'explore');
  assert.equal(s.snapshot().finished, false);
  const next = s.beginIteration();
  assert.equal(next.iteration, 2);
});

test('createSession zooms, keeps merged evidence, and terminates', () => {
  const s = createSession({ question: 'type?', totalPatches: 137, maxIterations: 5 });
  s.beginIteration();
  const magnified = { magnification: 20, location: { x: 16016, y: 7240 }, description: 'atypical nuclei' };
  s.recordEvidence([magnified]);
  const r = s.step({
    prediction: { answer: 'A. invasive ductal carcinoma', thinking_steps: 'nuclei vary in size' },
    reflection: { sufficient: 'No' },
    missingInfo: {
      missing_info: 'carcinoma',
      zoom_recommendation: 'Yes',
      zoom_to: '20x',
      location: [16016, 7240],
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.decision.action, 'zoom');
  assert.equal(r.decision.zoomTo, '20x');
  assert.deepEqual(r.decision.location, { x: 16016, y: 7240 });
  const snap = s.snapshot();
  assert.equal(snap.finished, true);
  assert.equal(snap.finalAction, 'zoom');
  assert.equal(snap.finalAnswer, 'A. invasive ductal carcinoma');
  assert.equal(snap.finalReasoning, 'nuclei vary in size');
  assert.equal(snap.evidence.length, 1);
  assert.throws(() => s.beginIteration(), /finished/);
});

test('createSession stops at maxIterations', () => {
  const s = createSession({ question: 'q', totalPatches: 10, maxIterations: 2 });
  s.beginIteration();
  s.step({
    prediction: { answer: 'a', thinking_steps: 't' },
    reflection: { sufficient: 'No' },
    missingInfo: { missing_info: 'x', zoom_recommendation: 'No' },
  });
  s.beginIteration();
  const r = s.step({
    prediction: { answer: 'a', thinking_steps: 't' },
    reflection: { sufficient: 'No' },
    missingInfo: { missing_info: 'x', zoom_recommendation: 'No' },
  });
  assert.equal(r.decision.action, 'conclude');
  assert.equal(r.decision.reason, 'iteration-budget-exhausted');
  assert.equal(s.snapshot().finished, true);
});

test('createSession reports parse failures without finishing or advancing', () => {
  const s = createSession({ question: 'q', totalPatches: 10 });
  s.beginIteration();
  const before = s.snapshot();
  const bad = s.step({ prediction: 'garbage', reflection: { sufficient: 'Yes' } });
  assert.equal(bad.ok, false);
  assert.equal(bad.stage, 'prediction');
  assert.deepEqual(s.step({ prediction: 'garbage', reflection: { sufficient: 'Yes' } }), bad);
  const after = s.snapshot();
  assert.equal(after.finished, false);
  assert.equal(after.iteration, before.iteration);
  assert.equal(after.trace.length, before.trace.length);
});

test('createSession rejects invalid reflection and missing-info payloads at their stage', () => {
  const s = createSession({ question: 'q', totalPatches: 10 });
  s.beginIteration();
  const badRefl = s.step({ prediction: { answer: 'x', thinking_steps: 't' }, reflection: { sufficient: 'maybe' } });
  assert.equal(badRefl.stage, 'reflection');
  const badMissing = s.step({
    prediction: { answer: 'x', thinking_steps: 't' },
    reflection: { sufficient: 'No' },
    missingInfo: { missing_info: 'carcinoma', zoom_recommendation: 'Yes' },
  });
  assert.equal(badMissing.stage, 'missing-info');
  assert.equal(s.snapshot().finished, false);
  assert.equal(s.snapshot().trace.length, 0);
});

test('createSession dedupes evidence', () => {
  const s = createSession({ question: 'q', totalPatches: 10 });
  s.beginIteration();
  const added1 = s.recordEvidence([{ magnification: 5, location: { x: 1, y: 1 }, description: 'a' }]);
  const added2 = s.recordEvidence([{ magnification: 5, location: { x: 1, y: 1 }, description: 'a' }]);
  assert.equal(added1.length, 1);
  assert.equal(added2.length, 0);
  assert.equal(s.snapshot().evidence.length, 1);
});

test('renderStateSection includes question and status', () => {
  const s = createSession({ question: 'grade?', totalPatches: 10 });
  s.beginIteration();
  const text = renderStateSection(s.snapshot());
  assert.match(text, /grade\?/);
  assert.match(text, /Iteration: 1\/5/);
  assert.match(text, /in-progress/);
});

/**
 * Behavior check against the real host context. The plugin is already applied by
 * the profile loader, so this function must never call apply() again: it verifies
 * the registered service and prompt section through ctx.get / systemPrompt.assemble.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt service is required');

  const service = resolveService(ctx);
  assert.ok(service, 'the profile must expose the PathAgent orchestration service (was the plugin applied?)');
  for (const method of ['createSession', 'getSession', 'computePatchQuota']) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`);
  }

  // The section is registered exactly once by the profile loader, and is silent before any session.
  const idleSections = await pluginSections(ctx);
  assert.equal(idleSections.length, 1, 'exactly one pathagent prompt section must be registered');
  assert.ok(typeof idleSections[0].text === 'string' && idleSections[0].text.trim().length > 0);
  const idleText = sectionText(idleSections);
  assert.ok(!idleText.includes(SELF_CHECK_QUESTION), 'the idle section must not leak a task question');

  // Quota math from the paper: k1=ceil(0.1N), kt=ceil(0.05N).
  assert.equal(service.computePatchQuota(137, 1), 14);
  assert.equal(service.computePatchQuota(137, 2), 7);
  assert.equal(service.computePatchQuota(41, 1), 5);
  assert.equal(service.computePatchQuota(41, 2), 3);
  assert.equal(service.computePatchQuota(0, 1), 0);
  assert.throws(() => service.computePatchQuota(-1, 1), TypeError);

  // Conclude path, with the live state visible in the host prompt.
  const concluded = service.createSession({ question: SELF_CHECK_QUESTION, totalPatches: 100, maxIterations: 3 });
  const begin = concluded.beginIteration();
  assert.equal(begin.iteration, 1);
  assert.equal(begin.quota, 10);
  concluded.recordEvidence([{ magnification: 5, location: { x: 9360, y: 21152 }, description: 'dense tumor' }]);

  const activeText = sectionText(await pluginSections(ctx));
  assert.ok(activeText.includes(SELF_CHECK_QUESTION), 'an active session must appear in the host prompt section');
  assert.notEqual(activeText, idleText);
  assert.match(activeText, /Iteration: 1\/3/);
  assert.match(activeText, /Evidence entries: 1/);
  assert.match(activeText, /in-progress/);

  const first = concluded.step({
    prediction: { answer: 'Nottingham Grade III', thinking_steps: 'atypical nuclei' },
    reflection: { sufficient: 'Yes' },
  });
  assert.equal(first.ok, true);
  assert.equal(first.decision.action, 'conclude');
  const cSnap = concluded.snapshot();
  assert.equal(cSnap.finished, true);
  assert.equal(cSnap.finalAnswer, 'Nottingham Grade III');
  assert.throws(() => concluded.beginIteration(), /finish|budget/i);
  assert.equal(service.getSession(cSnap.id), concluded);
  assert.equal(service.getSession('missing-session-id'), null);

  // Malformed Executor output is rejected deterministically at the responsible stage.
  const degrade = service.createSession({ question: 'degradation probe', totalPatches: 41, maxIterations: 2 });
  assert.equal(degrade.beginIteration().quota, 5);
  const before = degrade.snapshot();
  const bad = degrade.step({ prediction: 'not-json', reflection: { sufficient: 'Yes' } });
  assert.equal(bad.ok, false);
  assert.equal(bad.stage, 'prediction');
  assert.deepEqual(degrade.step({ prediction: 'not-json', reflection: { sufficient: 'Yes' } }), bad);
  assert.equal(degrade.snapshot().trace.length, before.trace.length);
  assert.equal(degrade.snapshot().iteration, before.iteration);

  // Zoom merges the magnified evidence (recorded by the host) and terminates the loop.
  const zoom = service.createSession({ question: 'zoom probe', totalPatches: 137, maxIterations: 5 });
  zoom.beginIteration();
  const magnified = { magnification: 20, location: { x: 16016, y: 7240 }, description: 'hyperchromatic nuclei' };
  zoom.recordEvidence([magnified]);
  const zoomStep = zoom.step({
    prediction: { answer: 'A. invasive ductal carcinoma', thinking_steps: 'nuclei vary in size' },
    reflection: { sufficient: 'No' },
    missingInfo: '{"missing_info":"carcinoma","zoom_recommendation":"Yes","zoom_to":"20x","location":[16016,7240]}',
  });
  assert.equal(zoomStep.ok, true);
  assert.equal(zoomStep.decision.action, 'zoom');
  assert.equal(zoomStep.decision.zoomTo, '20x');
  assert.deepEqual(zoomStep.decision.location, { x: 16016, y: 7240 });
  const zSnap = zoom.snapshot();
  assert.equal(zSnap.finished, true, 'zooming must terminate the iteration loop');
  assert.equal(zSnap.finalAnswer, 'A. invasive ductal carcinoma');
  assert.ok(zSnap.evidence.some((entry) => entry.magnification === 20 && entry.location.x === 16016));
  assert.throws(() => zoom.beginIteration(), /finish|budget/i);
  assert.throws(() => zoom.step({ prediction: { answer: 'B', thinking_steps: 'x' }, reflection: { sufficient: 'Yes' } }));

  // Budget exhaustion concludes with the final prediction at t = T.
  const budget = service.createSession({ question: 'budget probe', totalPatches: 10, maxIterations: 1 });
  budget.beginIteration();
  const budgetStep = budget.step({
    prediction: { answer: 'final prediction', thinking_steps: 'evidence limited' },
    reflection: { sufficient: 'No' },
    missingInfo: { missing_info: 'more tissue', zoom_recommendation: 'No' },
  });
  assert.equal(budgetStep.decision.action, 'conclude');
  assert.equal(budgetStep.decision.reason, 'iteration-budget-exhausted');
  assert.equal(budget.snapshot().finalAnswer, 'final prediction');

  // All probe sessions are finished, so the section no longer reports an active analysis.
  const settledText = sectionText(await pluginSections(ctx));
  assert.notEqual(settledText, activeText);
  assert.ok(!settledText.includes(SELF_CHECK_QUESTION), 'the section must not report concluded probe sessions');

  // The native agents service (and therefore the native AgentFactory) must be untouched.
  const agents = ctx.get('agents');
  assert.ok(agents, 'the native agents service must stay available');
  assert.equal(typeof agents.create, 'function');
  assert.equal(typeof agents.resume, 'function');
}