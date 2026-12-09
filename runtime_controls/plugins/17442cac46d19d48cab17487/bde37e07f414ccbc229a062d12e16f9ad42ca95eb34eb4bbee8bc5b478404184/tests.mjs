// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  buildRubricContext,
  renderRubricContext,
  validateScoreRecord,
  computeFinalScore,
  dispositionForScore,
  createAuditHistory,
  apply,
} from './index.mjs';

const SERVICE_NAME = 'medskill-rubric-context/rubric';
const SECTION_NAME = 'medskill-rubric-context/rubric';
const CONTEXT_NAME = 'medskill-rubric-context/audit-history';

test('exports name and inject', () => {
  assert.equal(name, 'medskill-rubric-context');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('buildRubricContext returns 40 base + 60 specialized points', () => {
  const ctx = buildRubricContext({ category: 'evidence-insight', executionMode: 'A' });
  assert.equal(ctx.baseTotal, 40);
  assert.equal(ctx.specializedTotal, 60);
  assert.equal(ctx.totalPoints, 100);
  assert.equal(ctx.categoryId, 1);
  assert.equal(ctx.agentFirst, false);
});

test('protocol-design carries three scene overrides', () => {
  const ctx = buildRubricContext({ category: 'protocol-design', executionMode: 'B' });
  assert.equal(ctx.overrides.length, 3);
  const keys = ctx.overrides.map((o) => o.overrideKey).sort();
  assert.deepEqual(keys, ['fault-tolerance', 'forgiveness', 'recoverability']);
});

test('data-analysis carries three scene overrides', () => {
  const ctx = buildRubricContext({ category: 'data-analysis', executionMode: 'D' });
  assert.equal(ctx.overrides.length, 3);
});

test('evidence-insight has no scene overrides', () => {
  const ctx = buildRubricContext({ category: 'evidence-insight', executionMode: 'B' });
  assert.equal(ctx.overrides.length, 0);
});

test('other category gets execution mode awareness only in agent-first modes', () => {
  const a = buildRubricContext({ category: 'other', executionMode: 'A' });
  assert.equal(a.notes.length, 0);
  const b = buildRubricContext({ category: 'other', executionMode: 'B' });
  assert.equal(b.notes.length, 1);
  assert.match(b.notes[0], /Execution Mode Awareness/);
  const d = buildRubricContext({ category: 'other', executionMode: 'D' });
  assert.equal(d.notes.length, 1);
});

test('non-other categories never get execution mode awareness note', () => {
  const ctx = buildRubricContext({ category: 'data-analysis', executionMode: 'B' });
  assert.equal(ctx.notes.length, 0);
});

test('category and mode are normalized case-insensitively', () => {
  const ctx = buildRubricContext({ category: '  Data-Analysis ', executionMode: ' b ' });
  assert.equal(ctx.category, 'data-analysis');
  assert.equal(ctx.executionMode, 'B');
});

test('unknown category throws RangeError', () => {
  assert.throws(() => buildRubricContext({ category: 'nope', executionMode: 'A' }), RangeError);
});

test('unknown execution mode throws RangeError', () => {
  assert.throws(() => buildRubricContext({ category: 'other', executionMode: 'Z' }), RangeError);
});

test('non-object input throws TypeError', () => {
  assert.throws(() => buildRubricContext(null), TypeError);
  assert.throws(() => buildRubricContext('x'), TypeError);
});

test('renderRubricContext includes overrides for protocol-design', () => {
  const text = renderRubricContext(buildRubricContext({ category: 'protocol-design', executionMode: 'B' }));
  assert.match(text, /Scene Override/);
  assert.match(text, /fault-tolerance/);
  assert.match(text, /Layer-1 shared base rubric \(40 points\)/);
  assert.match(text, /Layer-2 category rubric \(60 points\)/);
});

test('renderRubricContext omits override section when none exist', () => {
  const text = renderRubricContext(buildRubricContext({ category: 'academic-writing', executionMode: 'A' }));
  assert.doesNotMatch(text, /Scene Override/);
});

test('validateScoreRecord accepts a complete in-range record', () => {
  const ctx = buildRubricContext({ category: 'evidence-insight', executionMode: 'A' });
  const record = {
    'functional-correctness': 8,
    reliability: 9,
    efficiency: 7,
    'scope-adherence': 10,
    'search-strategy-rigor': 25,
    'appraisal-synthesis': 28,
  };
  const result = validateScoreRecord(ctx, record);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
});

test('validateScoreRecord rejects out-of-range and missing dimensions', () => {
  const ctx = buildRubricContext({ category: 'evidence-insight', executionMode: 'A' });
  const result = validateScoreRecord(ctx, { 'functional-correctness': 11 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('out of range')));
  assert.ok(result.errors.some((e) => e.includes('missing dimension')));
});

test('validateScoreRecord rejects unknown dimensions', () => {
  const ctx = buildRubricContext({ category: 'other', executionMode: 'A' });
  const result = validateScoreRecord(ctx, { bogus: 1 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('unknown dimension')));
});

test('computeFinalScore applies 0.4/0.6 weighting', () => {
  assert.equal(computeFinalScore(100, 100), 100);
  assert.equal(computeFinalScore(0, 0), 0);
  assert.equal(computeFinalScore(50, 100), 80);
  assert.equal(computeFinalScore(100, 50), 70);
});

test('computeFinalScore rejects out-of-range and non-numeric input', () => {
  assert.throws(() => computeFinalScore(-1, 50), RangeError);
  assert.throws(() => computeFinalScore(50, 101), RangeError);
  assert.throws(() => computeFinalScore('50', 50), TypeError);
});

test('dispositionForScore maps thresholds', () => {
  assert.equal(dispositionForScore(85), 'Production Ready');
  assert.equal(dispositionForScore(84.9), 'Limited Release');
  assert.equal(dispositionForScore(75), 'Limited Release');
  assert.equal(dispositionForScore(74.9), 'Beta Only');
  assert.equal(dispositionForScore(60), 'Beta Only');
  assert.equal(dispositionForScore(59.9), 'Reject');
  assert.equal(dispositionForScore(0), 'Reject');
});

test('dispositionForScore rejects invalid input', () => {
  assert.throws(() => dispositionForScore(-1), RangeError);
  assert.throws(() => dispositionForScore(101), RangeError);
  assert.throws(() => dispositionForScore(NaN), TypeError);
});

test('audit history is append-only and ordered', () => {
  const h = createAuditHistory();
  assert.equal(h.size(), 0);
  assert.equal(h.latest(), null);
  const a = h.append({ skill: 'S001', score: 70 });
  const b = h.append({ skill: 'S002', score: 80 });
  assert.equal(h.size(), 2);
  assert.equal(h.latest().skill, 'S002');
  assert.notEqual(a.id, b.id);
  const list = h.list();
  assert.equal(list.length, 2);
  assert.equal(list[0].skill, 'S001');
  // Mutating the returned copy must not affect the store.
  list[0].skill = 'MUTATED';
  assert.equal(h.list()[0].skill, 'S001');
});

test('audit history rejects non-object entries', () => {
  const h = createAuditHistory();
  assert.throws(() => h.append(null), TypeError);
});

// ---------------------------------------------------------------------------
// apply(): registration contract (pure recorder, not a fake DSH Profile).
// ---------------------------------------------------------------------------
test('apply provides the rubric service and registers one section and one context', () => {
  const provided = new Map();
  const sections = [];
  const contexts = [];
  const recorder = {
    provide(serviceName, value) {
      provided.set(serviceName, value);
    },
    systemPrompt: {
      section(descriptor) {
        sections.push(descriptor);
      },
      context(descriptor) {
        contexts.push(descriptor);
      },
    },
  };

  const service = apply(recorder, {});
  assert.equal(provided.get(SERVICE_NAME), service, 'apply must provide the rubric service under its public name');
  assert.equal(sections.length, 1, 'apply must register exactly one rubric prompt section');
  assert.equal(contexts.length, 1, 'apply must register exactly one audit-history prompt context');
  assert.equal(sections[0].name, SECTION_NAME);
  assert.equal(sections[0].order, 40);
  assert.equal(contexts[0].name, CONTEXT_NAME);
  assert.equal(contexts[0].order, 41);
  assert.match(sections[0].text(), /Layer-1 shared base rubric \(40 points\)/);
  assert.match(contexts[0].text(), /No prior audit records/);

  // text() must read live state rather than a captured string.
  service.setContext('data-analysis', 'B');
  assert.match(sections[0].text(), /Scene Override/);
  service.recordAudit({ skillId: 'S-LIVE' });
  assert.match(contexts[0].text(), /S-LIVE/);
});

// ---------------------------------------------------------------------------
// runtimeCheck: runs against the already-installed plugin in a real DSH Profile.
// The host assembles the plugin through its Profile patch, so this function only
// reads the registered service; calling apply() again would re-register the
// service and the prompt contributors.
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // A generated Plugin entry is registered with the contextMemory role. The host
  // helper is optional at install time, so assert it only when it is supplied.
  if (role !== undefined) {
    assert.equal(role, 'contextMemory', 'this plugin is registered for the contextMemory role');
  }
  if (entryId !== undefined) {
    assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string');
  }
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt is required');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    service,
    `the installed plugin must provide ${SERVICE_NAME} (the Profile patch already calls apply; runtimeCheck must not re-apply the plugin)`,
  );
  for (const method of ['setContext', 'getContext', 'render', 'recordAudit']) {
    assert.equal(typeof service[method], 'function', `the rubric service must expose ${method}`);
  }
  for (const method of ['append', 'list', 'latest', 'size']) {
    assert.equal(typeof service.history[method], 'function', `audit history must expose ${method}`);
  }

  // 1. Default context is Other / Mode A: no overrides, no notes.
  const initial = service.getContext();
  assert.equal(initial.category, 'other');
  assert.equal(initial.executionMode, 'A');
  assert.equal(initial.overrides.length, 0);
  assert.equal(initial.notes.length, 0);
  assert.equal(initial.baseTotal, 40);
  assert.equal(initial.specializedTotal, 60);
  assert.equal(initial.totalPoints, 100);

  // 2. Assemble the real prompt and confirm the default rubric text is present
  //    through the declared prompt contributors.
  const before = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(before.sections), 'assemble must return the registered sections');
  assert.ok(Array.isArray(before.contexts), 'assemble must return the registered contexts');
  const beforeSection = before.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(beforeSection, `the assembled prompt must contain the section ${SECTION_NAME}`);
  const beforeContext = before.contexts.find((c) => c.name === CONTEXT_NAME);
  assert.ok(beforeContext, `the assembled prompt must contain the context ${CONTEXT_NAME}`);
  assert.equal(typeof beforeSection.text, 'string');
  assert.equal(typeof beforeContext.text, 'string');
  assert.ok(beforeSection.text.includes('Layer-1 shared base rubric (40 points)'), 'base rubric must appear in assembled prompt');
  assert.ok(beforeSection.text.includes('Other'), 'default category label must appear');
  assert.ok(!beforeSection.text.includes('Scene Override'), 'default context must not contain scene overrides');
  assert.ok(beforeContext.text.includes('No prior audit records'), 'empty history must render its explicit empty state');

  // 3. Switch to Protocol Design / Mode B and confirm the assembled prompt changes.
  const switched = service.setContext('protocol-design', 'B');
  assert.equal(switched.category, 'protocol-design');
  assert.equal(switched.executionMode, 'B');
  const after = await ctx.systemPrompt.assemble({});
  const afterSection = after.sections.find((s) => s.name === SECTION_NAME);
  const afterText = afterSection.text;
  assert.ok(afterText.includes('Scene Override'), 'protocol-design must inject scene overrides');
  assert.ok(afterText.includes('fault-tolerance'), 'override key must appear');
  assert.ok(afterText.includes('machine-parseable error codes'), 'agent-first error-code requirement must appear');
  assert.ok(afterText.includes('Category 2'), 'category number must update');
  assert.ok(afterText.includes('Layer-2 category rubric (60 points)'), 'specialized rubric must appear');
  assert.notEqual(afterSection.text, beforeSection.text, 'assembled prompt must differ after context switch');

  // 4. Record an audit entry and confirm it is surfaced as structured JSON in the
  //    declared prompt context, and that it survives a rubric context switch.
  const stored = service.recordAudit({ skillId: 'S999', finalScore: 72.5, disposition: 'Beta Only' });
  assert.equal(stored.skillId, 'S999');
  assert.equal(typeof stored.id, 'string');
  assert.ok(!Number.isNaN(Date.parse(stored.recordedAt)), 'audit records need a parseable timestamp');
  assert.equal(service.history.size(), 1);
  const withHistory = await ctx.systemPrompt.assemble({});
  const historyText = withHistory.contexts.find((c) => c.name === CONTEXT_NAME).text;
  assert.ok(historyText.includes('S999'), 'audit record must appear in the audit context');
  assert.ok(historyText.includes('"finalScore":72.5'), 'audit context must carry the structured score');
  assert.ok(historyText.includes('"disposition":"Beta Only"'), 'audit disposition must appear');
  assert.ok(!withHistory.sections.find((s) => s.name === SECTION_NAME).text.includes('S999'), 'the audit record belongs to the audit context, not the rubric section');

  service.setContext('academic-writing', 'A');
  const reSwitched = await ctx.systemPrompt.assemble({});
  const reSwitchedContext = reSwitched.contexts.find((c) => c.name === CONTEXT_NAME);
  assert.ok(reSwitchedContext.text.includes('S999'), 'audit history must survive a rubric context switch');
  const reSwitchedSection = reSwitched.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(!reSwitchedSection.text.includes('Scene Override'), 'academic-writing must not render overrides');
  assert.ok(!reSwitchedSection.text.includes('Execution Mode Awareness'), 'Mode A must not render the execution-mode note');

  // 5. Rejection path: refused mutations must not change the injected prompt.
  const stableCategory = service.getContext().category;
  const stableMode = service.getContext().executionMode;
  const stableText = reSwitchedSection.text;
  assert.throws(() => service.setContext('not-a-category', 'A'), RangeError);
  assert.throws(() => service.setContext('other', 'Q'), RangeError);
  assert.throws(() => service.recordAudit(null), TypeError);
  assert.equal(service.getContext().category, stableCategory);
  assert.equal(service.getContext().executionMode, stableMode);
  assert.equal(service.history.size(), 1, 'a refused audit record must not be stored');
  const afterReject = await ctx.systemPrompt.assemble({});
  assert.equal(
    afterReject.sections.find((s) => s.name === SECTION_NAME).text,
    stableText,
    'a refused mutation must not change the injected prompt',
  );

  // 6. Normalisation is a service behaviour, not a prompt trick.
  service.setContext('  data-analysis ', ' d ');
  assert.equal(service.getContext().category, 'data-analysis');
  assert.equal(service.getContext().executionMode, 'D');
  const normalised = await ctx.systemPrompt.assemble({});
  assert.ok(
    normalised.sections.find((s) => s.name === SECTION_NAME).text.includes('Halting at the source of a malformed sample ID'),
    'normalised agent-first data analysis must render its own override',
  );

  // 7. Invalid score records are reported, not silently accepted.
  const invalid = validateScoreRecord(service.getContext(), { 'functional-correctness': 999 });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.length > 0);

  return { ok: true, entryId, role };
}