// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createState,
  applyPatch,
  missingFields,
  renderState,
  selectDocuments,
  renderDocuments,
  collectCitations,
  unresolvedCitations,
  apply,
  name,
  inject,
} from './index.mjs';

test('exports plugin metadata', () => {
  assert.equal(name, 'amie-mx-state-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('createState starts empty at visit 1', () => {
  const s = createState();
  assert.equal(s.visit, 1);
  assert.equal(s.revision, 0);
  assert.equal(s.patientSummary, '');
  assert.deepEqual(s.differentialDiagnosis, []);
  assert.deepEqual(s.managementPlan, []);
  assert.deepEqual(missingFields(s), ['patientSummary', 'differentialDiagnosis', 'managementPlan']);
});

test('createState rejects invalid visit', () => {
  assert.throws(() => createState(0), TypeError);
  assert.throws(() => createState(1.5), TypeError);
  assert.throws(() => createState('2'), TypeError);
});

test('applyPatch replaces fields and bumps revision once', () => {
  const s0 = createState(1);
  const s1 = applyPatch(s0, {
    patientSummary: '58-year-old with exertional dyspnea',
    differentialDiagnosis: ['Heart failure', 'COPD'],
    managementPlan: [{ action: 'Order BNP', citations: ['ng106'] }],
  });
  assert.equal(s1.revision, 1);
  assert.equal(s1.patientSummary, '58-year-old with exertional dyspnea');
  assert.deepEqual(s1.differentialDiagnosis, ['Heart failure', 'COPD']);
  assert.deepEqual(s1.managementPlan, [{ action: 'Order BNP', citations: ['ng106'] }]);
  assert.equal(s0.revision, 0, 'input state must not be mutated');
  assert.deepEqual(s0.differentialDiagnosis, []);
});

test('applyPatch with no effective change keeps revision', () => {
  const s0 = applyPatch(createState(1), { patientSummary: 'A' });
  const s1 = applyPatch(s0, { patientSummary: 'A' });
  assert.equal(s1.revision, s0.revision);
});

test('applyPatch merge deduplicates case-insensitively', () => {
  const s0 = applyPatch(createState(1), { differentialDiagnosis: ['Heart failure', 'COPD'] });
  const s1 = applyPatch(s0, { differentialDiagnosis: ['copd', 'Pneumonia'] }, { mode: 'merge' });
  assert.deepEqual(s1.differentialDiagnosis, ['Heart failure', 'COPD', 'Pneumonia']);
});

test('applyPatch merge unions citations per action', () => {
  const s0 = applyPatch(createState(1), { managementPlan: [{ action: 'Start ACE inhibitor', citations: ['ng106'] }] });
  const s1 = applyPatch(
    s0,
    { managementPlan: [{ action: 'start ace inhibitor', citations: ['bmj123'] }, { action: 'Echocardiogram', citations: [] }] },
    { mode: 'merge' },
  );
  assert.deepEqual(s1.managementPlan, [
    { action: 'Start ACE inhibitor', citations: ['ng106', 'bmj123'] },
    { action: 'Echocardiogram', citations: [] },
  ]);
});

test('applyPatch rejects backwards visit', () => {
  const s0 = applyPatch(createState(1), { visit: 3 });
  assert.throws(() => applyPatch(s0, { visit: 2 }), RangeError);
});

test('applyPatch rejects invalid inputs', () => {
  assert.throws(() => applyPatch(null, {}), TypeError);
  assert.throws(() => applyPatch(createState(1), null), TypeError);
  assert.throws(() => applyPatch(createState(1), {}, { mode: 'append' }), TypeError);
  assert.throws(() => applyPatch(createState(1), { patientSummary: '   ' }), TypeError);
  assert.throws(() => applyPatch(createState(1), { differentialDiagnosis: 'x' }), TypeError);
  assert.throws(() => applyPatch(createState(1), { managementPlan: [{ citations: [] }] }), TypeError);
  assert.throws(() => applyPatch(createState(1), { patientSummary: 'x'.repeat(20001) }), RangeError);
});

test('renderState is deterministic and marks empty fields', () => {
  const s = applyPatch(createState(2), {
    patientSummary: 'Summary',
    differentialDiagnosis: ['A'],
    managementPlan: [{ action: 'Do X', citations: ['g1', 'g2'] }],
  });
  const out = renderState(s);
  assert.equal(
    out,
    ['visit: 2', 'revision: 1', 'patientSummary: Summary', 'differentialDiagnosis:', '  - A', 'managementPlan:', '  - Do X [g1; g2]'].join('\n'),
  );
  assert.match(renderState(createState(1)), /\(empty\)/);
});

test('selectDocuments respects budget and order', () => {
  const docs = [
    { id: 'a', text: 'x'.repeat(10) },
    { id: 'b', text: 'y'.repeat(10) },
    { id: 'c', text: 'z'.repeat(10) },
  ];
  const r = selectDocuments(docs, 25);
  assert.deepEqual(r.selected.map((d) => d.id), ['a', 'b']);
  assert.equal(r.usedChars, 20);
  assert.equal(r.dropped, 1);
  assert.deepEqual(selectDocuments(docs, 0), { selected: [], usedChars: 0, dropped: 3 });
  assert.throws(() => selectDocuments(docs, -1), TypeError);
  assert.throws(() => selectDocuments([{ id: '', text: 'x' }], 10), TypeError);
});

test('renderDocuments wraps each doc with stable markers', () => {
  const out = renderDocuments([{ id: 'ng106', text: 'body' }]);
  assert.equal(out, '<<<doc id="ng106">>>\nbody\n<<<end doc id="ng106">>>');
});

test('citation helpers report unresolved ids', () => {
  const s = applyPatch(createState(1), {
    managementPlan: [
      { action: 'A', citations: ['g1', 'g2'] },
      { action: 'B', citations: ['g2', 'g3'] },
    ],
  });
  assert.deepEqual(collectCitations(s), ['g1', 'g2', 'g3']);
  assert.deepEqual(unresolvedCitations(s, ['g1', 'g3']), ['g2']);
  assert.deepEqual(unresolvedCitations(s, ['g1', 'g2', 'g3']), []);
});

function makeFakeCtx() {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  return {
    sections,
    contexts,
    provided,
    systemPrompt: {
      section(def) {
        sections.push(def);
      },
      context(def) {
        contexts.push(def);
      },
      assemble() {
        return {
          sections: sections.map((s) => ({ name: s.name, order: s.order, text: typeof s.text === 'function' ? s.text() : s.text })),
          contexts: contexts.map((c) => ({ name: c.name, order: c.order, text: typeof c.text === 'function' ? c.text() : c.text })),
          variables: {},
          tools: [],
        };
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
  };
}

test('apply registers prefixed section, context and service', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, { documentBudgetChars: 20 });
  assert.equal(ctx.sections.length, 1);
  assert.equal(ctx.sections[0].name, 'amieMxState.state');
  assert.equal(ctx.contexts.length, 1);
  assert.equal(ctx.contexts[0].name, 'amieMxState.documents');
  assert.ok(ctx.provided.has('amieMxStateState'));
  assert.equal(ctx.provided.get('amieMxStateState'), svc);
});

test('apply rejects invalid config', () => {
  assert.throws(() => apply(null), TypeError);
  assert.throws(() => apply(makeFakeCtx(), { documentBudgetChars: -5 }), TypeError);
  assert.throws(() => apply(makeFakeCtx(), { order: 'high' }), TypeError);
});

test('service updates are reflected in assembled prompt text', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, { documentBudgetChars: 100 });
  const before = ctx.systemPrompt.assemble();
  assert.match(before.sections[0].text, /patientSummary: \(empty\)/);
  assert.match(before.sections[0].text, /gaps: patientSummary, differentialDiagnosis, managementPlan/);

  svc.update({ patientSummary: 'Asthma follow-up', differentialDiagnosis: ['Asthma'] });
  svc.setDocuments([{ id: 'ng80', text: 'Asthma guidance body' }]);

  const after = ctx.systemPrompt.assemble();
  assert.match(after.sections[0].text, /patientSummary: Asthma follow-up/);
  assert.match(after.sections[0].text, /gaps: managementPlan/);
  assert.match(after.contexts[0].text, /<<<doc id="ng80">>>/);
  assert.match(after.contexts[0].text, /1 selected, 0 dropped/);
});

test('service reports unresolved citations against loaded documents', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  svc.setDocuments([{ id: 'ng80', text: 'body' }]);
  svc.update({ managementPlan: [{ action: 'Step up therapy', citations: ['ng80', 'missing'] }] });
  assert.deepEqual(svc.citations(), ['ng80', 'missing']);
  assert.deepEqual(svc.unresolved(), ['missing']);
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt service required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'DSH reflect registry required');

  // The host has already applied this plugin in the profile: use that live
  // instance instead of applying again (which would register the service twice).
  const svc = ctx.reflect.get('amieMxStateState');
  assert.ok(svc && typeof svc === 'object', 'loaded plugin must publish amieMxStateState');
  for (const method of ['getState', 'update', 'setDocuments', 'getDocuments', 'selection', 'missing', 'citations', 'unresolved', 'render']) {
    assert.equal(typeof svc[method], 'function', 'amieMxStateState.' + method + ' must be callable');
  }

  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(baseline.sections) && Array.isArray(baseline.contexts), 'assemble must return resolved prompt parts');
  const baselineSection = baseline.sections.find((s) => s.name === 'amieMxState.state');
  assert.ok(baselineSection, 'state section must be registered in real prompt');
  assert.equal(typeof baselineSection.text, 'string', 'section text must be a string after assemble');
  assert.ok(baselineSection.text.includes('[amieMxState]'), 'state section must carry the plugin prefix');

  const beforeRevision = svc.getState().revision;
  const nextVisit = Math.max(svc.getState().visit, 2);
  svc.update({
    visit: nextVisit,
    patientSummary: 'runtime-check patient summary',
    differentialDiagnosis: ['runtime-check diagnosis'],
    managementPlan: [{ action: 'runtime-check action', citations: ['runtime-doc'] }],
  });
  assert.equal(svc.getState().revision, beforeRevision + 1, 'one effective patch must bump revision once');
  assert.equal(svc.setDocuments([{ id: 'runtime-doc', text: 'runtime-check document body' }]), 1);

  const updated = await ctx.systemPrompt.assemble({});
  const updatedSection = updated.sections.find((s) => s.name === 'amieMxState.state');
  assert.ok(updatedSection, 'state section must persist across assembles');
  assert.notEqual(updatedSection.text, baselineSection.text, 'assembled prompt must change after state update');
  assert.match(updatedSection.text, new RegExp('^visit: ' + nextVisit + '$', 'm'));
  assert.match(updatedSection.text, /runtime-check patient summary/);
  assert.match(updatedSection.text, /gaps: none/);
  assert.ok(updatedSection.text.includes(svc.render()), 'assembled text must render the live service state');

  const docContext = updated.contexts.find((c) => c.name === 'amieMxState.documents');
  assert.ok(docContext, 'documents context must be registered');
  assert.equal(typeof docContext.text, 'string');
  assert.match(docContext.text, /<<<doc id="runtime-doc">>>/);
  assert.match(docContext.text, /1 selected, 0 dropped/);

  assert.deepEqual(svc.unresolved(), []);
  svc.update({ managementPlan: [{ action: 'runtime-check action', citations: ['runtime-doc', 'absent-doc'] }] });
  assert.deepEqual(svc.unresolved(), ['absent-doc'], 'unresolved citation must be reported');

  assert.throws(() => svc.update({ visit: 1 }), RangeError, 'backwards visit must be rejected');
  assert.throws(() => svc.update({ patientSummary: '' }), TypeError, 'empty summary must be rejected');
  assert.throws(() => svc.setDocuments([{ id: 'x' }]), TypeError, 'document without text must be rejected');
  assert.equal(svc.getDocuments().length, 1, 'rejected document write must not clear loaded documents');
}
