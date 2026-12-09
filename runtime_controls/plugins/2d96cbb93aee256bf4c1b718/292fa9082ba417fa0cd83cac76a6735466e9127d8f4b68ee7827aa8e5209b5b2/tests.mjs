// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createState,
  appendEntry,
  appendLog,
  queryEntries,
  supersedeHypothesis,
  activeHypotheses,
  renderKnowledgeState,
  buildReportSkeleton,
  serializeState,
  deserializeState,
  normalizeEntry,
  contentHash,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'ksds-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeEntry rejects bad input', () => {
  assert.throws(() => normalizeEntry(null), TypeError);
  assert.throws(() => normalizeEntry({ kind: 'finding' }), TypeError);
  assert.throws(() => normalizeEntry({ kind: 'bogus', text: 'x' }), RangeError);
  assert.throws(() => normalizeEntry({ kind: 'finding', text: 'x', iteration: -1 }), TypeError);
  assert.throws(() => normalizeEntry({ kind: 'finding', text: 'x', iteration: 1.5 }), TypeError);
  assert.throws(() => normalizeEntry({ kind: 'finding', text: 'x', provenance: '' }), TypeError);
  assert.throws(() => normalizeEntry({ kind: 'finding', text: 'x', supersededBy: '' }), TypeError);
});

test('normalizeEntry fills deterministic id', () => {
  const a = normalizeEntry({ kind: 'finding', text: 'V-ATPase up' });
  const b = normalizeEntry({ kind: 'finding', text: 'V-ATPase up' });
  assert.equal(a.id, b.id);
  assert.equal(a.id, contentHash('finding', 'V-ATPase up'));
  assert.equal(a.iteration, 0);
});

test('normalizeEntry accepts null optional references from JSON', () => {
  const e = normalizeEntry({ kind: 'finding', text: 'x', provenance: null, supersedes: null, supersededBy: null });
  assert.equal(e.provenance, null);
  assert.equal(e.supersedes, null);
  assert.equal(e.supersededBy, null);
});

test('appendEntry is idempotent by id', () => {
  let s = createState();
  const r1 = appendEntry(s, { kind: 'finding', text: 'f1', iteration: 1 });
  assert.equal(r1.added, true);
  const r2 = appendEntry(r1.state, { kind: 'finding', text: 'f1', iteration: 1 });
  assert.equal(r2.added, false);
  assert.equal(r2.state.entries.length, 1);
});

test('appendEntry does not mutate input state', () => {
  const s = createState();
  const r = appendEntry(s, { kind: 'finding', text: 'f1' });
  assert.equal(s.entries.length, 0);
  assert.equal(r.state.entries.length, 1);
});

test('queryEntries filters by kind and iteration', () => {
  let s = createState();
  s = appendEntry(s, { kind: 'finding', text: 'a', iteration: 1 }).state;
  s = appendEntry(s, { kind: 'hypothesis', text: 'b', iteration: 1 }).state;
  s = appendEntry(s, { kind: 'finding', text: 'c', iteration: 2 }).state;
  assert.equal(queryEntries(s, { kind: 'finding' }).length, 2);
  assert.equal(queryEntries(s, { iteration: 1 }).length, 2);
  assert.equal(queryEntries(s, { kind: 'finding', iteration: 2 }).length, 1);
  assert.throws(() => queryEntries(s, { kind: 'nope' }), RangeError);
});

test('supersedeHypothesis marks old and rejects unknown ids', () => {
  let s = createState();
  s = appendEntry(s, { kind: 'hypothesis', text: 'H1', id: 'h1' }).state;
  s = appendEntry(s, { kind: 'hypothesis', text: 'H2', id: 'h2' }).state;
  const s2 = supersedeHypothesis(s, 'h1', 'h2');
  assert.equal(activeHypotheses(s2).length, 1);
  assert.equal(activeHypotheses(s2)[0].id, 'h2');
  assert.equal(queryEntries(s2, { kind: 'hypothesis' }).find((e) => e.id === 'h1').supersededBy, 'h2');
  assert.throws(() => supersedeHypothesis(s, 'missing', 'h2'), RangeError);
  assert.throws(() => supersedeHypothesis(s, 'h1', 'h1'), RangeError);
});

test('appendLog keeps bounded tail', () => {
  let s = createState();
  for (let i = 0; i < 30; i += 1) s = appendLog(s, `line ${i}`, 1);
  assert.equal(s.log.length, 20);
  assert.equal(s.log[19].text, 'line 29');
});

test('renderKnowledgeState includes entries and log', () => {
  let s = createState();
  s = appendEntry(s, { kind: 'finding', text: 'V-ATPase subunits up', iteration: 3, provenance: 'tool:python' }).state;
  s = appendLog(s, 'ran python script', 3);
  const out = renderKnowledgeState(s);
  assert.match(out, /V-ATPase subunits up/);
  assert.match(out, /ran python script/);
  assert.match(out, /it3/);
  assert.match(out, /src=tool:python/);
});

test('renderKnowledgeState empty state', () => {
  const out = renderKnowledgeState(createState());
  assert.match(out, /empty/);
});

test('renderKnowledgeState respects maxEntries', () => {
  let s = createState();
  for (let i = 0; i < 5; i += 1) s = appendEntry(s, { kind: 'finding', text: `f${i}` }).state;
  const out = renderKnowledgeState(s, { maxEntries: 2, includeLog: false });
  assert.match(out, /3 earlier entries omitted/);
  assert.match(out, /f4/);
  assert.doesNotMatch(out, /f0/);
});

test('buildReportSkeleton groups by kind', () => {
  let s = createState();
  s = appendEntry(s, { kind: 'finding', text: 'F1' }).state;
  s = appendEntry(s, { kind: 'hypothesis', text: 'H1', id: 'h1' }).state;
  s = appendEntry(s, { kind: 'hypothesis', text: 'H2', id: 'h2' }).state;
  s = supersedeHypothesis(s, 'h1', 'h2');
  const rep = buildReportSkeleton(s);
  assert.match(rep, /## Findings/);
  assert.match(rep, /F1/);
  assert.match(rep, /H2/);
  assert.doesNotMatch(rep, /H1/);
});

test('serialize/deserialize round-trip preserves provenance and supersession', () => {
  let s = createState();
  s = appendEntry(s, { kind: 'finding', text: 'x', iteration: 2, provenance: 'tool:python' }).state;
  s = appendEntry(s, { kind: 'hypothesis', text: 'H1', id: 'h1' }).state;
  s = appendEntry(s, { kind: 'hypothesis', text: 'H2', id: 'h2' }).state;
  s = supersedeHypothesis(s, 'h1', 'h2');
  s = appendLog(s, 'log line', 2);
  const json = serializeState(s);
  const back = deserializeState(json);
  assert.equal(back.entries.length, 3);
  assert.equal(back.entries[0].provenance, 'tool:python');
  assert.equal(back.entries[1].supersededBy, 'h2');
  assert.equal(back.log.length, 1);
  assert.equal(activeHypotheses(back).length, 1);
  assert.match(renderKnowledgeState(back), /superseded by h2/);
  const bare = deserializeState(JSON.stringify({ entries: [{ kind: 'finding', text: 'y' }], log: [] }));
  assert.equal(bare.entries[0].provenance, null);
  assert.equal(bare.entries[0].supersededBy, null);
  assert.throws(() => deserializeState('not json'), SyntaxError);
  assert.throws(() => deserializeState('{}'), TypeError);
});

test('deserializeState rejects malformed serialized entries', () => {
  assert.throws(() => deserializeState(JSON.stringify({ entries: [{ kind: 'finding', text: '' }] })), TypeError);
  assert.throws(() => deserializeState(JSON.stringify({ entries: [{ kind: 'bogus', text: 'x' }] })), RangeError);
  assert.throws(() => deserializeState(JSON.stringify({ entries: [], log: [{ text: '' }] })), TypeError);
});

test('apply registers prefixed section and dynamic context', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    provide: (k, v) => { provided[k] = v; },
  };
  const svc = apply(fakeCtx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'ksdsContextMemory.knowledgeState');
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'ksdsContextMemory.knowledgeStateDynamic');
  assert.equal(typeof contexts[0].text, 'function');
  assert.ok(provided.ksdsContextMemoryService);
  svc.append({ kind: 'finding', text: 'live update', iteration: 1 });
  const rendered = contexts[0].text();
  assert.match(rendered, /live update/);
});

test('apply rejects bad config', () => {
  assert.throws(() => apply(null), TypeError);
  assert.throws(() => apply({}, { maxEntries: -1 }), TypeError);
});

const tag = () => 'KSDSCK-RT-' + Math.random().toString(36).slice(2, 10);

/**
 * Real DSH Profile runtime check. Runs inside the probe profile where this
 * plugin is already mounted, so it reuses the host-provided service and the
 * host prompt registry instead of calling apply() or building a fake ctx.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // Native self-tests call runtimeCheck(ctx, assert) without metadata.
  if (role !== undefined) assert.equal(role, 'contextMemory');
  if (entryId !== undefined) assert.equal(typeof entryId, 'string');
  assert.ok(ctx && typeof ctx === 'object', 'ctx required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get required to reach the installed service');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'ctx.systemPrompt.assemble required');

  const service = ctx.reflect.get('ksdsContextMemoryService');
  assert.ok(service && typeof service.append === 'function', 'installed ksdsContextMemoryService required; do not call apply() from runtimeCheck');
  for (const fn of ['getState', 'append', 'appendLog', 'query', 'activeHypotheses', 'supersede', 'render', 'report', 'serialize', 'load', 'reset']) {
    assert.equal(typeof service[fn], 'function', `installed service must expose ${fn}`);
  }
  service.reset();

  const assembleOwn = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const sections = (assembled.sections ?? []).filter((s) => String(s?.name ?? '').startsWith('ksdsContextMemory.'));
    const contexts = (assembled.contexts ?? []).filter((c) => String(c?.name ?? '').startsWith('ksdsContextMemory.'));
    assert.equal(sections.length, 1, 'exactly one KSDS section must be registered');
    assert.equal(contexts.length, 1, 'exactly one KSDS dynamic context must be registered');
    assert.equal(sections[0].name, 'ksdsContextMemory.knowledgeState');
    assert.equal(contexts[0].name, 'ksdsContextMemory.knowledgeStateDynamic');
    assert.equal(typeof sections[0].text, 'string');
    assert.equal(typeof contexts[0].text, 'string');
    return { sections, contexts, text: sections[0].text + '\n' + contexts[0].text };
  };

  // Empty state must not leak content into the assembled prompt.
  const baseline = await assembleOwn();
  assert.match(baseline.text, /empty/i, 'reset state must render the empty marker');
  const marker = tag();
  assert.ok(!baseline.text.includes(marker), 'marker absent before append');

  // Mutate the live state through the mounted service.
  const finding = marker + ' finding recorded by runtime check';
  const hypOld = marker + '-hyp-old';
  const hypNew = marker + '-hyp-new';
  const hypTextOld = marker + ' hypothesis old';
  const hypTextNew = marker + ' hypothesis new';
  const logLine = marker + ' log line from runtime check';
  assert.equal(service.append({ kind: 'finding', text: finding, iteration: 1, provenance: 'tool:python' }), true);
  assert.equal(service.append({ kind: 'finding', text: finding, iteration: 1, provenance: 'tool:python' }), false, 'identical entry must dedupe');
  assert.equal(service.append({ kind: 'hypothesis', text: hypTextOld, iteration: 1, id: hypOld }), true);
  assert.equal(service.append({ kind: 'hypothesis', text: hypTextNew, iteration: 2, id: hypNew }), true);
  service.supersede(hypOld, hypNew);
  service.appendLog(logLine, 1);

  const live = await assembleOwn();
  assert.equal(live.text.split(finding).length - 1, 1, 'finding must appear exactly once');
  assert.match(live.text, /src=tool:python/);
  assert.ok(live.text.includes(`superseded by ${hypNew}`), 'supersession must be visible in the dynamic context');
  assert.ok(live.text.includes(logLine), 'raw log tail must be visible in the dynamic context');

  // Query and report views derive from the same state.
  assert.equal(service.query({}).length, 3);
  assert.equal(service.query({ kind: 'finding' }).length, 1);
  assert.equal(service.activeHypotheses().length, 1);
  assert.equal(service.activeHypotheses()[0].id, hypNew);
  const report = service.report();
  assert.match(report, /# Analysis report/);
  assert.match(report, /## Findings/);
  assert.match(report, /## Active hypotheses/);
  assert.ok(report.includes(finding));
  assert.ok(report.includes(hypTextNew));
  assert.ok(!report.includes(hypTextOld), 'superseded hypothesis must not be reported as active');
  assert.match(service.render(), /Knowledge state \(KSDS\)/);

  // Rejection paths must throw and leave the state untouched.
  assert.throws(() => service.append({ kind: 'bogus', text: marker + '-bad-kind' }), RangeError);
  assert.throws(() => service.append({ kind: 'finding', text: '   ' }), TypeError);
  assert.throws(() => service.append({ kind: 'finding', text: marker + '-bad-it', iteration: -1 }), TypeError);
  assert.throws(() => service.query({ kind: 'bogus' }), RangeError);
  assert.throws(() => service.appendLog('   ', 1), TypeError);
  assert.throws(() => service.supersede('missing-hypothesis', hypNew), RangeError);
  assert.throws(() => service.supersede(hypNew, hypNew), RangeError);
  const afterInvalid = await assembleOwn();
  assert.ok(!afterInvalid.text.includes(marker + '-bad-kind'));
  assert.ok(!afterInvalid.text.includes(marker + '-bad-it'));
  assert.equal(service.getState().entries.length, 3, 'rejected entries must not be stored');

  // The raw-log fallback channel remains bounded and drops the oldest line.
  for (let i = 0; i < 25; i += 1) service.appendLog(`KSDSCK-CAP-${String(i).padStart(2, '0')}`, 2);
  const capped = await assembleOwn();
  assert.equal((capped.text.match(/KSDSCK-CAP-/g) ?? []).length, 20, 'log tail must be capped at 20 lines');
  assert.match(capped.text, /KSDSCK-CAP-24/);
  assert.ok(!capped.text.includes('KSDSCK-CAP-04'), 'oldest log lines must be dropped');
  assert.ok(!capped.text.includes(logLine), 'the earlier log line must fall out of the bounded tail');
  assert.equal(service.query({}).length, 3, 'log capping must not drop KSDS entries');
  // Re-add a recent fallback line so the persistence round-trip can check it.
  service.appendLog(logLine, 2);

  // JSON round-trip must restore entries, provenance and supersession.
  const snapshot = service.serialize();
  assert.equal(typeof snapshot, 'string');
  service.reset();
  const emptied = await assembleOwn();
  assert.ok(!emptied.text.includes(finding), 'reset must clear rendered entries');
  assert.throws(() => service.load('{not json'), SyntaxError);
  assert.equal(service.getState().entries.length, 0, 'failed load must not corrupt state');
  service.load(snapshot);
  assert.equal(service.getState().entries.length, 3);
  const restored = await assembleOwn();
  assert.ok(restored.text.includes(finding));
  assert.ok(restored.text.includes(`superseded by ${hypNew}`), 'supersession must survive the round-trip');
  assert.ok(restored.text.includes(logLine));

  service.reset();
}