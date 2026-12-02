// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  buildArbitrationContext,
  describeInjectedSignals,
} from './index.mjs';

const SAMPLE = {
  stage: 'detection',
  sourceText: 'Patient was treated for sepsis, present on admission.',
  candidates: [
    { agentId: 'det-1', result: 'INCORRECT', reasoning: 'antifungal vs antibiotic mismatch', confidence: 0.9 },
    { agentId: 'det-2', result: 'CORRECT', reasoning: 'no obvious error', confidence: 0.6 },
  ],
};

test('name and inject are declared', () => {
  assert.equal(name, 'medguards-arbiter-context');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('buildArbitrationContext includes source text and both candidates', () => {
  const out = buildArbitrationContext(SAMPLE);
  assert.ok(out.includes(SAMPLE.sourceText));
  assert.ok(out.includes('det-1'));
  assert.ok(out.includes('det-2'));
  assert.ok(out.includes('INCORRECT'));
  assert.ok(out.includes('CORRECT'));
  assert.ok(out.includes('stage=detection'));
});

test('detection stage injects confidence and reasoning by default', () => {
  const out = buildArbitrationContext(SAMPLE);
  assert.ok(out.includes('confidence: 0.90'));
  assert.ok(out.includes('confidence: 0.60'));
  assert.ok(out.includes('reasoning: antifungal vs antibiotic mismatch'));
});

test('disabling detection confidence removes confidence lines', () => {
  const out = buildArbitrationContext({ ...SAMPLE, signals: { detectionConfidence: false } });
  assert.ok(!out.includes('confidence: 0.90'));
  assert.ok(out.includes('reasoning: antifungal vs antibiotic mismatch'));
});

test('localization stage omits confidence by default but keeps reasoning', () => {
  const out = buildArbitrationContext({
    stage: 'localization',
    sourceText: 'Some note.',
    candidates: [{ agentId: 'loc-1', result: 'Sentence A', reasoning: 'conclusion sentence', confidence: 0.7 }],
  });
  assert.ok(out.includes('reasoning: conclusion sentence'));
  assert.ok(!out.includes('confidence: 0.70'));
});

test('localization confidence can be enabled', () => {
  const out = buildArbitrationContext({
    stage: 'localization',
    sourceText: 'Some note.',
    candidates: [{ agentId: 'loc-1', result: 'Sentence A', reasoning: 'r', confidence: 0.7 }],
    signals: { localizationConfidence: true },
  });
  assert.ok(out.includes('confidence: 0.70'));
});

test('empty candidates yields empty string', () => {
  assert.equal(buildArbitrationContext({ stage: 'detection', sourceText: 'x', candidates: [] }), '');
});

test('missing confidence renders n/a when enabled', () => {
  const out = buildArbitrationContext({
    stage: 'detection',
    sourceText: 'x',
    candidates: [{ agentId: 'a', result: 'CORRECT', reasoning: 'r' }],
  });
  assert.ok(out.includes('confidence: n/a'));
});

test('invalid stage rejected', () => {
  assert.throws(() => buildArbitrationContext({ ...SAMPLE, stage: 'bogus' }), RangeError);
});

test('empty source text rejected', () => {
  assert.throws(() => buildArbitrationContext({ ...SAMPLE, sourceText: '   ' }), TypeError);
});

test('out-of-range confidence rejected', () => {
  assert.throws(
    () => buildArbitrationContext({
      ...SAMPLE,
      candidates: [{ agentId: 'a', result: 'CORRECT', reasoning: 'r', confidence: 1.5 }],
    }),
    RangeError,
  );
});

test('unknown signal key rejected', () => {
  assert.throws(() => buildArbitrationContext({ ...SAMPLE, signals: { bogus: true } }), TypeError);
});

test('describeInjectedSignals reflects stage defaults', () => {
  assert.deepEqual(describeInjectedSignals('detection'), { stage: 'detection', confidence: true, reasoning: true });
  assert.deepEqual(describeInjectedSignals('localization'), { stage: 'localization', confidence: false, reasoning: true });
  assert.deepEqual(describeInjectedSignals('correction'), { stage: 'correction', confidence: false, reasoning: false });
});

test('apply registers a dynamic context and service', () => {
  const contexts = [];
  const provided = new Map();
  const fakeCtx = {
    provide(key, value) { provided.set(key, value); },
    systemPrompt: {
      context(entry) { contexts.push(entry); },
    },
  };
  const service = apply(fakeCtx, {});
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'medguardsArbiter.arbitration');
  assert.equal(typeof contexts[0].text, 'function');
  assert.equal(contexts[0].text(), '');
  assert.ok(provided.has('medguardsArbiterContext'));
  service.setSourceText('note');
  service.setCandidates([{ agentId: 'a', result: 'CORRECT', reasoning: 'r', confidence: 0.5 }]);
  const rendered = contexts[0].text();
  assert.ok(rendered.includes('note'));
  assert.ok(rendered.includes('CORRECT'));
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function', 'systemPrompt.context required');

  const service = ctx[`medguardsArbiterContext`];
  assert.ok(service, 'medguardsArbiterContext service must be provided');

  const before = await ctx.systemPrompt.assemble({});
  const beforeTexts = (before.contexts || []).map((c) => c.text);
  assert.ok(beforeTexts.every((t) => typeof t === 'string'), 'context texts must be strings');

  service.setStage('detection');
  service.setSourceText('Patient was treated for sepsis, present on admission.');
  service.setCandidates([
    { agentId: 'det-1', result: 'INCORRECT', reasoning: 'antifungal vs antibiotic mismatch', confidence: 0.9 },
    { agentId: 'det-2', result: 'CORRECT', reasoning: 'no obvious error', confidence: 0.6 },
  ]);

  const after = await ctx.systemPrompt.assemble({});
  const entry = (after.contexts || []).find((c) => c.name === 'medguardsArbiter.arbitration');
  assert.ok(entry, 'arbitration context must appear in assembled prompt');
  assert.equal(typeof entry.text, 'string');
  assert.ok(entry.text.includes('Patient was treated for sepsis'), 'source text must be present');
  assert.ok(entry.text.includes('det-1'), 'candidate 1 must be present');
  assert.ok(entry.text.includes('det-2'), 'candidate 2 must be present');
  assert.ok(entry.text.includes('confidence: 0.90'), 'detection confidence must be injected');

  service.setSignals({ detectionConfidence: false });
  const after2 = await ctx.systemPrompt.assemble({});
  const entry2 = (after2.contexts || []).find((c) => c.name === 'medguardsArbiter.arbitration');
  assert.ok(entry2, 'arbitration context must still appear');
  assert.ok(!entry2.text.includes('confidence: 0.90'), 'disabled confidence must be absent after update');

  let rejected = false;
  try {
    service.setStage('bogus');
  } catch (err) {
    rejected = err instanceof RangeError;
  }
  assert.ok(rejected, 'invalid stage must be rejected');

  service.reset();
  const after3 = await ctx.systemPrompt.assemble({});
  const entry3 = (after3.contexts || []).find((c) => c.name === 'medguardsArbiter.arbitration');
  assert.ok(entry3, 'arbitration context must remain registered after reset');
  assert.equal(entry3.text, '', 'reset must clear rendered context');
}
