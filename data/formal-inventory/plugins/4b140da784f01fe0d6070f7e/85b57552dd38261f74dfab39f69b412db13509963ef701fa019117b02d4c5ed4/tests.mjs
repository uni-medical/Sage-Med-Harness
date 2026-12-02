// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSummary,
  renderSummary,
  renderPreviousMeetings,
  renderMergeInput,
  appendSummary,
  createSummaryStore,
  apply,
  name,
  inject,
} from './index.mjs';

const SAMPLE = {
  title: 'Project specification',
  agenda: 'Decide nanobody design approach.',
  teamMemberInput: 'Immunologist prefers modification.',
  recommendation: 'Modify existing nanobodies.',
  answers: '1. Nanobodies. 2. Modify existing.',
  nextSteps: 'Select tools.',
};

test('normalizeSummary accepts a complete record', () => {
  const out = normalizeSummary(SAMPLE);
  assert.equal(out.agenda, SAMPLE.agenda);
  assert.equal(out.title, SAMPLE.title);
});

test('normalizeSummary rejects missing fields', () => {
  assert.throws(() => normalizeSummary({ agenda: 'x' }), TypeError);
});

test('normalizeSummary rejects empty strings', () => {
  assert.throws(() => normalizeSummary({ ...SAMPLE, agenda: '   ' }), TypeError);
});

test('normalizeSummary rejects non-object input', () => {
  assert.throws(() => normalizeSummary(null), TypeError);
  assert.throws(() => normalizeSummary('x'), TypeError);
});

test('normalizeSummary rejects oversized fields', () => {
  assert.throws(() => normalizeSummary({ ...SAMPLE, agenda: 'a'.repeat(5000) }), RangeError);
});

test('renderSummary uses the fixed template order', () => {
  const text = renderSummary(SAMPLE);
  const idxAgenda = text.indexOf('#### Agenda');
  const idxInput = text.indexOf('#### Team Member Input');
  const idxRec = text.indexOf('#### Recommendation');
  const idxAns = text.indexOf('#### Answers');
  const idxNext = text.indexOf('#### Next Steps');
  assert.ok(idxAgenda >= 0 && idxInput > idxAgenda && idxRec > idxInput && idxAns > idxRec && idxNext > idxAns);
});

test('renderPreviousMeetings returns empty string for no summaries', () => {
  assert.equal(renderPreviousMeetings([]), '');
});

test('renderPreviousMeetings includes header and each summary', () => {
  const text = renderPreviousMeetings([SAMPLE, { ...SAMPLE, title: 'Tools selection' }]);
  assert.ok(text.startsWith('Here are summaries of the previous meetings:'));
  assert.ok(text.includes('## Previous meeting 1'));
  assert.ok(text.includes('## Previous meeting 2'));
  assert.ok(text.includes('Tools selection'));
});

test('renderPreviousMeetings rejects non-array', () => {
  assert.throws(() => renderPreviousMeetings('x'), TypeError);
});

test('renderMergeInput requires at least one summary', () => {
  assert.throws(() => renderMergeInput([]), RangeError);
});

test('renderMergeInput labels parallel meetings', () => {
  const text = renderMergeInput([SAMPLE, SAMPLE]);
  assert.ok(text.includes('## Parallel meeting 1'));
  assert.ok(text.includes('## Parallel meeting 2'));
});

test('appendSummary bounds the list', () => {
  let list = [];
  for (let i = 0; i < 70; i += 1) {
    list = appendSummary(list, { ...SAMPLE, title: `m${i}` });
  }
  assert.equal(list.length, 64);
  assert.equal(list[list.length - 1].title, 'm69');
});

test('appendSummary rejects invalid summary', () => {
  assert.throws(() => appendSummary([], { agenda: 'x' }), TypeError);
});

test('createSummaryStore add/list/clear', () => {
  const store = createSummaryStore();
  assert.equal(store.render(), '');
  store.add(SAMPLE);
  assert.equal(store.list().length, 1);
  assert.ok(store.render().includes('Project specification'));
  store.clear();
  assert.equal(store.list().length, 0);
});

test('plugin exports name and inject', () => {
  assert.equal(name, 'med-context-meeting-summary');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('apply registers a prefixed context section', () => {
  const registered = [];
  const fakeCtx = {
    systemPrompt: {
      context(spec) {
        registered.push(spec);
      },
    },
    provide() {},
  };
  const service = apply(fakeCtx, {});
  assert.equal(registered.length, 1);
  assert.ok(registered[0].name.startsWith('med-context-meeting-summary:'));
  assert.equal(typeof registered[0].text, 'function');
  assert.equal(registered[0].text(), '');
  service.add(SAMPLE);
  assert.ok(registered[0].text().includes('Project specification'));
});

test('apply rejects ctx without systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt is required');
  const service = ctx.medContextMeetingSummary;
  assert.ok(service, 'medContextMeetingSummary service must be provided');

  const before = await ctx.systemPrompt.assemble({});
  const beforeText = JSON.stringify(before.contexts ?? []);
  assert.ok(!beforeText.includes('Runtime check meeting'), 'context must not contain the marker before adding');

  service.add({
    title: 'Runtime check meeting',
    agenda: 'Verify that meeting summaries are injected into the assembled prompt.',
    teamMemberInput: 'Members agreed the summary store must be visible.',
    recommendation: 'Inject previous meeting summaries.',
    answers: '1. Yes.',
    nextSteps: 'Assemble again.',
  });

  const after = await ctx.systemPrompt.assemble({});
  const afterText = JSON.stringify(after.contexts ?? []);
  assert.ok(afterText.includes('Runtime check meeting'), 'assembled contexts must include the added summary');
  assert.ok(afterText.includes('Here are summaries of the previous meetings:'), 'assembled contexts must include the header');

  assert.throws(() => service.add({ agenda: 'missing fields' }), TypeError);
  assert.throws(() => service.renderMerge([]), RangeError);
}
