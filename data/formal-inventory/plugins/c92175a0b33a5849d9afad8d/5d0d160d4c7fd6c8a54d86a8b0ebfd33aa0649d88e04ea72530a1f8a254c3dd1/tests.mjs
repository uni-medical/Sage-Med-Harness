// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  STAGES,
  normalizeSmiles,
  buildMolecularPropertyReport,
  formatPocketParagraph,
  formatLiteratureSnippets,
  composeStageContext,
  summarizeLedger,
  apply,
} from './index.mjs';

const SERVICE_NAME = 'drugmcts-layered-context:ledger';
const SECTION_NAME = 'drugmcts-layered-context:protocol';

test('exports name and inject contract', () => {
  assert.equal(name, 'drugmcts-layered-context');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(STAGES.length, 6);
  assert.deepEqual(STAGES, ['A1_retrieval', 'A2_molecule_analysis', 'A3_molecule_selection', 'A4_interaction_analysis', 'A5_protein_selection', 'A6_end']);
});

test('normalizeSmiles accepts valid and rejects invalid input', () => {
  assert.equal(normalizeSmiles('  CCO  '), 'CCO');
  assert.equal(normalizeSmiles('c1ccccc1'), 'c1ccccc1');
  assert.throws(() => normalizeSmiles(''), /empty/);
  assert.throws(() => normalizeSmiles('   '), /empty/);
  assert.throws(() => normalizeSmiles(42), /string/);
  assert.throws(() => normalizeSmiles('C C O'), /alphabet/);
  assert.throws(() => normalizeSmiles('C'.repeat(5000)), /4096/);
});

test('buildMolecularPropertyReport renders known and unknown fields deterministically', () => {
  const report = buildMolecularPropertyReport({
    smiles: 'CCO',
    properties: {
      chiralCenters: 0,
      murckoScaffold: '',
      functionalGroups: ['hydroxyl', 'alkyl'],
      molecularWeight: 46.06844,
      logP: -0.31,
      polarSurfaceArea: 20.23,
      hBondDonors: 1,
      hBondAcceptors: 1,
      rotatableBonds: 0,
      heavyAtomCount: 3,
    },
  });
  assert.equal(report.smiles, 'CCO');
  assert.equal(report.knownFields, 9);
  assert.equal(report.missingFields, 1);
  assert.match(report.text, /Molecule: CCO/);
  assert.match(report.text, /Murcko scaffold: unknown/);
  assert.match(report.text, /functional groups: hydroxyl, alkyl/);
  assert.match(report.text, /molecular weight \(Da\): 46.068/);
  assert.match(report.text, /Coverage: 9\/10 properties resolved, 1 unknown\./);
  assert.throws(() => buildMolecularPropertyReport(null), /object/);
  assert.throws(() => buildMolecularPropertyReport({ smiles: 'CCO' }), /properties/);
});

test('formatPocketParagraph builds a descriptive paragraph and validates contacts', () => {
  const pocket = formatPocketParagraph({
    proteinId: 'CXCR3',
    pdbId: '8K2W',
    volume: 512.345,
    contacts: [
      { residue: 'TYR-60', interactionType: 'hydrogen bond', distance: 2.876 },
      { residue: 'PHE-112', interactionType: 'hydrophobic' },
    ],
  });
  assert.equal(pocket.contactCount, 2);
  assert.match(pocket.text, /Binding pocket of CXCR3 \(PDB 8K2W\)\./);
  assert.match(pocket.text, /TYR-60 via hydrogen bond at 2.88 A/);
  assert.match(pocket.text, /PHE-112 via hydrophobic/);
  assert.match(pocket.text, /Pocket volume: 512.35 A\^3/);
  const empty = formatPocketParagraph({ proteinId: 'X' });
  assert.match(empty.text, /No residue-level contacts/);
  assert.throws(() => formatPocketParagraph({}), /proteinId/);
  assert.throws(() => formatPocketParagraph({ proteinId: 'X', contacts: [{ interactionType: 'hb' }] }), /residue/);
});

test('formatLiteratureSnippets deduplicates and validates', () => {
  const lit = formatLiteratureSnippets([
    { pmid: '123', title: 'A', abstract: 'first' },
    { pmid: '123', title: 'A duplicate', abstract: 'second' },
    { title: 'No PMID', abstract: 'third' },
  ]);
  assert.equal(lit.count, 2);
  assert.match(lit.text, /PMID 123 - A: first/);
  assert.match(lit.text, /PMID unknown - No PMID: third/);
  assert.equal(lit.text.split('PMID 123').length - 1, 1);
  assert.throws(() => formatLiteratureSnippets('nope'), /array/);
  assert.throws(() => formatLiteratureSnippets([{}]), /pmid or title/);
});

test('composeStageContext orders by stage and honors the token budget', () => {
  const entries = [
    { stage: 'A4_interaction_analysis', text: 'interaction' },
    { stage: 'A1_retrieval', text: 'retrieval' },
    { stage: 'A2_molecule_analysis', text: 'analysis' },
  ];
  const composed = composeStageContext(entries);
  assert.equal(composed.stageCount, 3);
  assert.ok(composed.text.indexOf('A1 Retrieval') >= 0);
  assert.ok(composed.text.indexOf('A1 Retrieval') < composed.text.indexOf('A2 Molecule Analysis'));
  assert.ok(composed.text.indexOf('A2 Molecule Analysis') < composed.text.indexOf('A4 Interaction Analysis'));
  assert.equal(composed.truncated, false);
  const clipped = composeStageContext(entries, { tokenBudget: 20 });
  assert.equal(clipped.truncated, true);
  assert.match(clipped.text, /\[truncated\]$/);
  assert.ok(clipped.text.length <= 20);
  assert.throws(() => composeStageContext([{ stage: 'BOGUS', text: 'x' }]), /unknown stage/);
  assert.throws(() => composeStageContext(entries, { tokenBudget: -1 }), /non-negative/);
});

test('summarizeLedger reports missing stages', () => {
  const summary = summarizeLedger([{ stage: 'A1_retrieval', text: 'x' }, { stage: 'A1_retrieval', text: 'y' }]);
  assert.equal(summary.counts.A1_retrieval, 2);
  assert.equal(summary.total, 2);
  assert.deepEqual(summary.missingStages, ['A2_molecule_analysis', 'A3_molecule_selection', 'A4_interaction_analysis', 'A5_protein_selection', 'A6_end']);
  assert.throws(() => summarizeLedger([{ stage: 'nope', text: 'x' }]), /unknown stage/);
});

test('apply registers prefixed section and dynamic context', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section(spec) { sections.push(spec); },
      context(spec) { contexts.push(spec); },
    },
    provide(key, value) { provided[key] = value; },
  };
  const service = apply(fakeCtx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION_NAME);
  assert.match(sections[0].text, /Scientific data/);
  assert.match(sections[0].text, /Hybrid scientific-general data/);
  assert.match(sections[0].text, /General data/);
  assert.match(sections[0].text, /Never invent property values/);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, SERVICE_NAME);
  assert.equal(typeof contexts[0].text, 'function');
  assert.equal(provided[SERVICE_NAME], service);
  assert.match(contexts[0].text(), /empty/);
  service.append('A1_retrieval', 'candidate molecules: CCO, CCC');
  const rendered = contexts[0].text();
  assert.match(rendered, /candidate molecules: CCO, CCC/);
  assert.match(rendered, /## A1 Retrieval/);
  service.clear();
  assert.match(contexts[0].text(), /empty/);
  assert.throws(() => service.append('BOGUS', 'x'), /unknown stage/);
  assert.throws(() => service.append('A1_retrieval', ''), /non-empty/);
  assert.throws(() => apply(fakeCtx, { tokenBudget: -5 }), /non-negative/);
});

/**
 * Native-contract self-test against the real, already-installed host.
 * `SystemPrompt.assemble` is async, so every assembly must be awaited before its
 * resolved contexts are inspected. The dynamic ledger context is re-read on each
 * assembly; nothing here may re-apply the plugin or fabricate a ctx.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'real DSH ctx is required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real ctx.systemPrompt.assemble is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get is required');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'installed plugin must provide ' + SERVICE_NAME);
  for (const method of ['append', 'appendMoleculeReport', 'appendPocketParagraph', 'appendLiterature', 'snapshot', 'summary', 'entries', 'clear']) {
    assert.equal(typeof service[method], 'function', 'ledger service must expose ' + method);
  }
  assert.deepEqual(service.stages, STAGES);

  service.clear();
  const empty = await ctx.systemPrompt.assemble({});
  const section = empty.sections.find((candidate) => candidate.name === SECTION_NAME);
  assert.ok(section, 'real prompt must register ' + SECTION_NAME);
  assert.match(section.text, /Scientific data/);
  assert.match(section.text, /Hybrid scientific-general data/);
  assert.match(section.text, /General data/);
  assert.match(section.text, /Never invent property values/);
  const emptyContext = empty.contexts.find((candidate) => candidate.name === SERVICE_NAME);
  assert.ok(emptyContext, 'real prompt must register the dynamic ledger context');
  assert.match(emptyContext.text, /empty/);
  assert.ok(!emptyContext.text.includes('runtime-check-marker'));

  // A2 and A4 are appended before A1: assembly must still follow A1..A6 order.
  service.appendMoleculeReport('A2_molecule_analysis', {
    smiles: 'CCO',
    properties: { molecularWeight: 46.06844, logP: -0.31, hBondDonors: 1, hBondAcceptors: 1, heavyAtomCount: 3 },
  });
  service.appendPocketParagraph('A4_interaction_analysis', {
    proteinId: 'CXCR3',
    pdbId: '8K2W',
    contacts: [{ residue: 'TYR-60', interactionType: 'hydrogen bond', distance: 2.876 }],
  });
  service.append('A1_retrieval', 'runtime-check-marker candidate molecules: CCO');

  const after = await ctx.systemPrompt.assemble({});
  const context = after.contexts.find((candidate) => candidate.name === SERVICE_NAME);
  assert.ok(context, 'ledger context must remain registered after appends');
  const text = context.text;
  assert.match(text, /runtime-check-marker/);
  assert.equal(text.split('runtime-check-marker').length - 1, 1);
  assert.match(text, /Layered context ledger: 3 record\(s\)/);
  assert.match(text, /## A1 Retrieval[\s\S]*## A2 Molecule Analysis[\s\S]*## A4 Interaction Analysis/);
  assert.match(text, /Murcko scaffold: unknown/);
  assert.match(text, /Binding pocket of CXCR3 \(PDB 8K2W\)\./);
  assert.match(text, /TYR-60 via hydrogen bond at 2\.88 A/);

  const summary = service.summary();
  assert.equal(summary.total, 3);
  assert.equal(summary.counts.A1_retrieval, 1);
  assert.equal(summary.counts.A2_molecule_analysis, 1);
  assert.equal(summary.counts.A4_interaction_analysis, 1);
  assert.deepEqual(summary.missingStages, ['A3_molecule_selection', 'A5_protein_selection', 'A6_end']);

  const snapshot = service.snapshot({ tokenBudget: 80 });
  assert.equal(snapshot.truncated, true);
  assert.ok(snapshot.text.length <= 80);
  assert.match(snapshot.text, /\[truncated\]$/);
  assert.ok(text.includes(snapshot.text.replace(/\n\[truncated\]$/, '')));

  assert.throws(() => service.append('NOT_A_STAGE', 'x'), /unknown stage/);
  assert.throws(() => service.append('A1_retrieval', '   '), /non-empty/);
  assert.throws(() => service.snapshot({ tokenBudget: -1 }), /non-negative/);
  assert.equal(service.summary().total, 3, 'rejected inputs must not mutate the ledger');

  service.clear();
  const afterClear = await ctx.systemPrompt.assemble({});
  const cleared = afterClear.contexts.find((candidate) => candidate.name === SERVICE_NAME);
  assert.ok(cleared, 'ledger context must stay registered after clear');
  assert.match(cleared.text, /empty/);
  assert.ok(!cleared.text.includes('runtime-check-marker'), 'dynamic context must re-read the ledger on every assemble');
}