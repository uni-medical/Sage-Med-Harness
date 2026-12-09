// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTaskContext,
  recordStep,
  recordReview,
  buildPlanningView,
  buildReviewView,
  buildDomainView,
  storeApprovedSnippet,
  retrieveSnippet,
  reviseSnippet,
  replaceSnippet,
  memoryStats,
  renderContextText,
  apply,
} from './index.mjs';

test('recordStep assigns sequential indices and distinguishes debug attempts', () => {
  const store = createTaskContext();
  const a = recordStep(store, { actionUnit: 'load', instruction: 'load data', code: 'x=1', output: 'ok' });
  const b = recordStep(store, { type: 'debug', actionUnit: 'load', instruction: 'fix load', code: 'x=2', errors: ['NameError'] });
  assert.equal(a.index, 0);
  assert.equal(b.index, 1);
  assert.equal(a.type, 'regular');
  assert.equal(b.type, 'debug');
  assert.equal(b.isDebugAttempt, true);
  assert.deepEqual(b.errors, ['NameError']);
});

test('recordStep rejects invalid input', () => {
  const store = createTaskContext();
  assert.throws(() => recordStep(store, { actionUnit: '', instruction: 'x' }), TypeError);
  assert.throws(() => recordStep(store, { actionUnit: 'a', instruction: 'x', type: 'weird' }), TypeError);
  assert.throws(() => recordStep(store, { actionUnit: 'a', instruction: 'x', errors: [42] }), TypeError);
});

test('planning view keeps full history and truncates long code with marker', () => {
  const store = createTaskContext({ codeLimit: 10 });
  recordStep(store, { actionUnit: 'load', instruction: 'load', code: 'A'.repeat(50), output: 'done' });
  const view = buildPlanningView(store);
  assert.equal(view.mode, 'all');
  assert.ok(view.text.includes('truncated'));
  assert.ok(view.text.includes('40 chars omitted'));
  assert.ok(view.text.includes('Output: done'));
});

test('planning view preserves complete error traces even when code truncated', () => {
  const store = createTaskContext({ codeLimit: 5 });
  const longErr = 'E'.repeat(300);
  recordStep(store, { actionUnit: 'load', instruction: 'load', code: 'B'.repeat(100), errors: [longErr] });
  const view = buildPlanningView(store);
  assert.ok(view.text.includes(longErr));
});

test('review view excludes prior reviews of the current step', () => {
  const store = createTaskContext();
  recordStep(store, { actionUnit: 'load', instruction: 'load', code: 'x=1' });
  recordStep(store, { actionUnit: 'load', instruction: 'load again', code: 'x=2' });
  recordReview(store, { stepIndex: 1, approved: false, feedback: 'SECRET_FEEDBACK' });
  const view = buildReviewView(store, 1);
  assert.equal(view.mode, 'past');
  assert.equal(view.excludedPriorReviews, 1);
  assert.ok(!view.text.includes('SECRET_FEEDBACK'));
  assert.ok(view.text.includes('Current attempt'));
});

test('review view rejects out-of-range index', () => {
  const store = createTaskContext();
  recordStep(store, { actionUnit: 'a', instruction: 'i' });
  assert.throws(() => buildReviewView(store, 5), RangeError);
});

test('domain view omits code but keeps outputs and errors', () => {
  const store = createTaskContext();
  recordStep(store, { actionUnit: 'map', instruction: 'map probes', code: 'UNIQUE_CODE_TOKEN', output: 'mapped 90%', errors: ['warn'] });
  const view = buildDomainView(store);
  assert.equal(view.mode, 'domain');
  assert.ok(!view.text.includes('UNIQUE_CODE_TOKEN'));
  assert.ok(view.text.includes('mapped 90%'));
  assert.ok(view.text.includes('warn'));
});

test('code memory stores, retrieves, revises and replaces snippets', () => {
  const store = createTaskContext();
  storeApprovedSnippet(store, { actionUnit: 'normalize', code: 'v1' });
  const hit = retrieveSnippet(store, 'normalize');
  assert.equal(hit.code, 'v1');
  assert.equal(hit.hits, 1);
  const miss = retrieveSnippet(store, 'unknown');
  assert.equal(miss, null);
  const revised = reviseSnippet(store, 'normalize', 'v2');
  assert.equal(revised.code, 'v2');
  assert.equal(revised.revision, 1);
  const replaced = replaceSnippet(store, 'normalize', 'v3');
  assert.equal(replaced.code, 'v3');
  assert.equal(replaced.revision, 0);
  const stats = memoryStats(store);
  assert.equal(stats.size, 1);
  assert.equal(stats.reuseHits, 1);
  assert.equal(stats.reuseMisses, 1);
  assert.equal(stats.reuseRate, 0.5);
});

test('revise/replace reject unknown action units', () => {
  const store = createTaskContext();
  assert.throws(() => reviseSnippet(store, 'nope', 'x'), RangeError);
  assert.throws(() => replaceSnippet(store, 'nope', 'x'), RangeError);
});

test('renderContextText reports counts deterministically', () => {
  const store = createTaskContext();
  recordStep(store, { actionUnit: 'a', instruction: 'i' });
  recordStep(store, { type: 'debug', actionUnit: 'a', instruction: 'i2' });
  const text = renderContextText(store);
  assert.ok(text.includes('recorded steps: 2'));
  assert.ok(text.includes('debug attempts: 1'));
});

test('apply registers service and dynamic context that reflects updates', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    provide: (n, s) => { provided[n] = s; },
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided.genomasContextMemory);
  assert.equal(sections.length, 1);
  assert.equal(contexts.length, 1);
  const before = contexts[0].text();
  assert.ok(before.includes('recorded steps: 0'));
  svc.recordStep({ actionUnit: 'load', instruction: 'load' });
  const after = contexts[0].text();
  assert.ok(after.includes('recorded steps: 1'));
  assert.notEqual(before, after);
});

export async function runtimeCheck(ctx, assert, meta) {
  const entryId = meta && meta.entryId;
  assert.ok(ctx, 'ctx required');
  const svc = ctx.genomasContextMemory;
  assert.ok(svc, `service genomasContextMemory must be provided (entry ${entryId})`);

  const before = await ctx.systemPrompt.assemble({});
  const beforeTexts = (before.contexts || []).map((c) => String(c.text)).join('\n');
  assert.ok(beforeTexts.includes('recorded steps: 0'), 'initial context should report zero steps');

  svc.recordStep({ actionUnit: 'load_geo', instruction: 'load series matrix', code: 'df = load()', output: 'shape=(10,3)' });
  svc.recordStep({ type: 'debug', actionUnit: 'load_geo', instruction: 'fix load', code: 'df = load2()', errors: ['KeyError: ID_REF'] });
  svc.recordReview({ stepIndex: 1, approved: false, feedback: 'REVIEW_SECRET' });
  svc.storeApprovedSnippet({ actionUnit: 'load_geo', code: 'df = load()' });
  const hit = svc.retrieveSnippet('load_geo');
  assert.equal(hit.code, 'df = load()');

  const after = await ctx.systemPrompt.assemble({});
  const afterTexts = (after.contexts || []).map((c) => String(c.text)).join('\n');
  assert.ok(afterTexts.includes('recorded steps: 2'), 'context must reflect recorded steps after update');
  assert.ok(afterTexts.includes('debug attempts: 1'), 'context must reflect debug attempts');
  assert.ok(afterTexts.includes('load_geo'), 'context must list code memory units');

  const reviewView = svc.reviewView(1);
  assert.ok(!reviewView.text.includes('REVIEW_SECRET'), 'review view must exclude prior reviews of current step');
  assert.equal(reviewView.excludedPriorReviews, 1);

  const domainView = svc.domainView();
  assert.ok(!domainView.text.includes('df = load2()'), 'domain view must omit implementation code');

  assert.throws(() => svc.recordStep({ actionUnit: '', instruction: 'x' }), TypeError);
  assert.throws(() => svc.reviewView(99), RangeError);
}
