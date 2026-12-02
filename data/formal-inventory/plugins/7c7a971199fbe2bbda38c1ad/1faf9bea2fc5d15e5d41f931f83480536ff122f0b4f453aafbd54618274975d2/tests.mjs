// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STAGES,
  normalizeStage,
  makeEntry,
  dedupeById,
  sortEntries,
  applyLimits,
  filterEntries,
  renderContext,
  summarize,
  insightToEntry,
  createStore,
  apply,
  serviceKey,
  sectionName,
  contextName,
} from './index.mjs';

test('normalizeStage accepts known stages case-insensitively', () => {
  assert.equal(normalizeStage('Crow_Review'), 'crow_review');
  assert.equal(normalizeStage(' finch_insight '), 'finch_insight');
});

test('normalizeStage rejects unknown and empty stages', () => {
  assert.throws(() => normalizeStage('unknown'), RangeError);
  assert.throws(() => normalizeStage(''), TypeError);
  assert.throws(() => normalizeStage(42), TypeError);
});

test('makeEntry normalizes fields and clamps long text', () => {
  const long = 'x'.repeat(5000);
  const e = makeEntry({ stage: 'crow_review', text: long, round: 2, tags: ['a', '', 'b'] });
  assert.equal(e.stage, 'crow_review');
  assert.equal(e.round, 2);
  assert.deepEqual([...e.tags], ['a', 'b']);
  assert.ok(e.text.length < long.length);
  assert.ok(e.text.includes('truncated'));
  assert.ok(Object.isFrozen(e));
});

test('makeEntry rejects invalid input', () => {
  assert.throws(() => makeEntry(null), TypeError);
  assert.throws(() => makeEntry({ stage: 'crow_review' }), TypeError);
  assert.throws(() => makeEntry({ stage: 'nope', text: 'x' }), RangeError);
});

test('dedupeById keeps last occurrence', () => {
  const out = dedupeById([
    { id: 'a', stage: 'crow_review', text: 'first' },
    { id: 'b', stage: 'mechanism', text: 'b' },
    { id: 'a', stage: 'crow_review', text: 'second' },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out.find((e) => e.id === 'a').text, 'second');
});

test('sortEntries orders by stage then round', () => {
  const entries = [
    { id: '1', stage: 'finch_insight', round: 0, createdAt: '2020-01-01' },
    { id: '2', stage: 'crow_review', round: 1, createdAt: '2020-01-01' },
    { id: '3', stage: 'crow_review', round: 0, createdAt: '2020-01-01' },
  ];
  const sorted = sortEntries(entries);
  assert.deepEqual(sorted.map((e) => e.id), ['3', '2', '1']);
});

test('applyLimits enforces per-stage and total caps', () => {
  const entries = [];
  for (let i = 0; i < 5; i += 1) {
    entries.push({ id: `c${i}`, stage: 'crow_review', round: i, createdAt: `2020-01-0${i + 1}` });
  }
  for (let i = 0; i < 3; i += 1) {
    entries.push({ id: `m${i}`, stage: 'mechanism', round: i, createdAt: `2020-01-0${i + 1}` });
  }
  const limited = applyLimits(entries, { perStage: 2, total: 3 });
  assert.equal(limited.length, 3);
  const stages = limited.map((e) => e.stage);
  assert.ok(stages.includes('mechanism'));
});

test('applyLimits rejects invalid caps', () => {
  assert.throws(() => applyLimits([], { perStage: 0 }), RangeError);
  assert.throws(() => applyLimits([], { total: -1 }), RangeError);
});

test('filterEntries filters by stage, round and tag', () => {
  const entries = [
    { id: '1', stage: 'crow_review', round: 0, tags: ['x'] },
    { id: '2', stage: 'crow_review', round: 1, tags: ['y'] },
    { id: '3', stage: 'mechanism', round: 1, tags: ['x'] },
  ];
  assert.deepEqual(filterEntries(entries, { stage: 'crow_review' }).map((e) => e.id), ['1', '2']);
  assert.deepEqual(filterEntries(entries, { round: 1 }).map((e) => e.id), ['2', '3']);
  assert.deepEqual(filterEntries(entries, { tag: 'x' }).map((e) => e.id), ['1', '3']);
});

test('renderContext returns empty string for no entries', () => {
  assert.equal(renderContext([]), '');
});

test('renderContext respects maxChars', () => {
  const entries = [
    { id: '1', stage: 'crow_review', round: 0, text: 'a'.repeat(100), createdAt: '2020-01-01' },
    { id: '2', stage: 'mechanism', round: 0, text: 'b'.repeat(100), createdAt: '2020-01-02' },
  ];
  const out = renderContext(entries, { maxChars: 60 });
  assert.ok(out.length <= 61);
  assert.ok(out.startsWith('[crow_review r0]'));
});

test('summarize counts per stage', () => {
  const s = summarize([
    { stage: 'crow_review' },
    { stage: 'crow_review' },
    { stage: 'finch_insight' },
  ]);
  assert.equal(s.total, 3);
  assert.equal(s.counts.crow_review, 2);
  assert.equal(s.counts.finch_insight, 1);
  assert.equal(s.counts.mechanism, 0);
});

test('insightToEntry extracts structured fields', () => {
  const e = insightToEntry({
    dataInterpretation: 'ROCK inhibition raises phagocytosis',
    mechanisticInsights: ['actin remodeling'],
    questionsRaised: ['does ABCA1 matter?'],
    followUpAssays: ['RNA-seq'],
  }, { round: 2 });
  assert.equal(e.stage, 'finch_insight');
  assert.equal(e.round, 2);
  assert.ok(e.text.includes('ROCK inhibition'));
  assert.ok(e.text.includes('actin remodeling'));
  assert.ok(e.text.includes('ABCA1'));
  assert.ok(e.text.includes('RNA-seq'));
});

test('insightToEntry rejects empty payloads', () => {
  assert.throws(() => insightToEntry({}), TypeError);
  assert.throws(() => insightToEntry(null), TypeError);
});

test('createStore add/list/render/summary round trip', () => {
  const store = createStore();
  store.add({ stage: 'crow_review', text: 'crow report', round: 0 });
  store.addInsight({ dataInterpretation: 'insight one' }, { round: 1 });
  assert.equal(store.summary().total, 2);
  assert.equal(store.list({ stage: 'finch_insight' }).length, 1);
  const rendered = store.render();
  assert.ok(rendered.includes('crow report'));
  assert.ok(rendered.includes('insight one'));
});

test('createStore notifies subscribers and supports unsubscribe', () => {
  const store = createStore();
  let calls = 0;
  const off = store.subscribe(() => { calls += 1; });
  store.add({ stage: 'mechanism', text: 'm' });
  assert.equal(calls, 1);
  off();
  store.add({ stage: 'mechanism', text: 'm2' });
  assert.equal(calls, 1);
});

test('apply registers a prefixed section and provides a service', () => {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    provide: (k, v) => provided.set(k, v),
  };
  const svc = apply(fakeCtx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, sectionName);
  assert.ok(sectionName.startsWith('robinStageCtx'));
  assert.equal(sections[0].interpolate, false);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, contextName);
  assert.ok(contextName.startsWith('robinStageCtx'));
  assert.equal(contexts[0].interpolate, false);
  assert.ok(provided.has(serviceKey));
  assert.equal(provided.get(serviceKey), svc);
  const before = sections[0].text();
  assert.ok(before.includes('No stage context recorded yet'));
  const beforeContext = contexts[0].text();
  assert.ok(beforeContext.includes('No Finch insights recorded yet'));
  svc.add({ stage: 'crow_review', text: 'crow says X' });
  const after = sections[0].text();
  assert.ok(after.includes('crow says X'));
  assert.notEqual(before, after);
  // The context surface tracks Finch insights only and refreshes on each assembly.
  assert.equal(contexts[0].text(), beforeContext);
  svc.addInsight({ dataInterpretation: 'finch says Y' }, { round: 2 });
  const afterContext = contexts[0].text();
  assert.equal(afterContext, 'Finch insights (1):\n[finch_insight r2] interpretation: finch says Y');
  assert.notEqual(beforeContext, afterContext);
  const afterInsight = sections[0].text();
  assert.ok(afterInsight.includes('crow says X'));
  assert.ok(afterInsight.includes('finch says Y'));
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx, 'ctx is required');
  // The native install contract probes the generated plugin with `{}` (no role),
  // while an independent entry check passes the declared harness role. Only
  // enforce the role when the caller actually declares one.
  if (role !== undefined) {
    assert.equal(role, 'contextMemory', 'runtimeCheck only supports the contextMemory role');
  }
  assert.ok(ctx.systemPrompt, 'systemPrompt service must exist');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'assemble must exist');

  const svc = ctx[serviceKey] ?? (typeof ctx.get === 'function' ? ctx.get(serviceKey) : undefined);
  assert.ok(svc, `service ${serviceKey} must be provided by the plugin`);

  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(baseline && Array.isArray(baseline.sections), 'assemble must return sections');
  const baselineText = baseline.sections.map((s) => (typeof s.text === 'string' ? s.text : '')).join('\n');
  assert.ok(!baselineText.includes('RUNTIME_CHECK_CROW_MARKER'), 'marker must not pre-exist');

  const marker = 'RUNTIME_CHECK_CROW_MARKER';
  svc.add({ stage: 'crow_review', text: `${marker} crow literature summary`, round: 0 });
  svc.addInsight({ dataInterpretation: 'RUNTIME_CHECK_FINCH_MARKER insight' }, { round: 1 });

  const after = await ctx.systemPrompt.assemble({});
  const afterText = after.sections.map((s) => (typeof s.text === 'string' ? s.text : '')).join('\n');
  assert.ok(afterText.includes(marker), 'added crow context must appear in assembled prompt');
  assert.ok(afterText.includes('RUNTIME_CHECK_FINCH_MARKER'), 'finch insight must appear in assembled prompt');
  assert.notEqual(baselineText, afterText, 'assembled prompt must change after adding context');

  const contextsText = Array.isArray(after.contexts)
    ? after.contexts.map((c) => (typeof c.text === 'string' ? c.text : '')).join('\n')
    : '';
  assert.ok(contextsText.includes('RUNTIME_CHECK_FINCH_MARKER'), 'finch insight must appear in contexts');

  const summary = svc.summary();
  assert.equal(summary.counts.crow_review >= 1, true);
  assert.equal(summary.counts.finch_insight >= 1, true);

  let rejected = false;
  try {
    svc.add({ stage: 'not_a_stage', text: 'x' });
  } catch (err) {
    rejected = err instanceof RangeError;
  }
  assert.equal(rejected, true, 'invalid stage must be rejected');

  let rejectedEmpty = false;
  try {
    svc.add({ stage: 'crow_review', text: '' });
  } catch (err) {
    rejectedEmpty = err instanceof TypeError;
  }
  assert.equal(rejectedEmpty, true, 'empty text must be rejected');

  svc.clear();
  const cleared = await ctx.systemPrompt.assemble({});
  const clearedText = cleared.sections.map((s) => (typeof s.text === 'string' ? s.text : '')).join('\n');
  assert.ok(!clearedText.includes(marker), 'cleared context must not appear in assembled prompt');
}
