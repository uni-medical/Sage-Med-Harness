// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  classifyTask,
  selectModels,
  buildPlan,
  __internals,
} from './index.mjs';

test('exports plugin metadata', () => {
  assert.equal(name, 'wsi-task-router');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('classifyTask honors explicit taskType', () => {
  const result = classifyTask('anything at all', { taskType: 'diagnosis' });
  assert.equal(result.taskType, 'diagnosis');
  assert.equal(result.source, 'explicit');
  assert.deepEqual(result.matched, []);
});

test('classifyTask rejects unknown explicit taskType', () => {
  assert.throws(() => classifyTask('x', { taskType: 'nonsense' }), RangeError);
});

test('classifyTask matches diagnosis keywords', () => {
  const result = classifyTask(
    'What is the histological classification of this tumor type?',
  );
  assert.equal(result.taskType, 'diagnosis');
  assert.equal(result.source, 'keyword');
  assert.ok(result.matched.includes('classification'));
});

test('classifyTask matches morphology keywords', () => {
  const result = classifyTask('Please describe the tissue structure and stroma');
  assert.equal(result.taskType, 'morphology');
});

test('classifyTask returns unknown for empty question', () => {
  const result = classifyTask('   ');
  assert.equal(result.taskType, 'unknown');
  assert.equal(result.source, 'empty');
});

test('classifyTask returns unknown when nothing matches', () => {
  const result = classifyTask('zzz qqq');
  assert.equal(result.taskType, 'unknown');
  assert.equal(result.source, 'no-match');
});

test('classifyTask is case and whitespace insensitive', () => {
  const a = classifyTask('TREATMENT   recommendation');
  const b = classifyTask('treatment recommendation');
  assert.equal(a.taskType, b.taskType);
  assert.equal(a.taskType, 'treatment');
});

test('selectModels filters by task and sorts by priority then id', () => {
  const models = [
    { id: 'b-model', tasks: ['diagnosis'], priority: 1 },
    { id: 'a-model', tasks: ['diagnosis'], priority: 1 },
    { id: 'c-model', tasks: ['diagnosis'], priority: 5 },
    { id: 'd-model', tasks: ['report'], priority: 9 },
  ];
  const picked = selectModels(models, 'diagnosis', 3);
  assert.deepEqual(picked, ['c-model', 'a-model', 'b-model']);
});

test('selectModels respects maxModels limit', () => {
  const models = [
    { id: 'm1', tasks: ['vqa'], priority: 3 },
    { id: 'm2', tasks: ['vqa'], priority: 2 },
    { id: 'm3', tasks: ['vqa'], priority: 1 },
  ];
  assert.deepEqual(selectModels(models, 'vqa', 2), ['m1', 'm2']);
  assert.deepEqual(selectModels(models, 'vqa', 1), ['m1']);
});

test('selectModels returns empty list when no model matches', () => {
  const models = [{ id: 'm1', tasks: ['report'], priority: 1 }];
  assert.deepEqual(selectModels(models, 'diagnosis', 3), []);
});

test('selectModels rejects invalid maxModels', () => {
  assert.throws(() => selectModels([], 'diagnosis', 0), RangeError);
  assert.throws(() => selectModels([], 'diagnosis', 1.5), RangeError);
});

test('selectModels rejects duplicate model ids', () => {
  const models = [
    { id: 'dup', tasks: ['diagnosis'], priority: 1 },
    { id: 'dup', tasks: ['report'], priority: 1 },
  ];
  assert.throws(() => selectModels(models, 'diagnosis', 1), RangeError);
});

test('selectModels rejects model with empty tasks', () => {
  assert.throws(
    () => selectModels([{ id: 'x', tasks: [] }], 'diagnosis', 1),
    RangeError,
  );
});

test('buildPlan wires classification, expert and models together', () => {
  const plan = buildPlan(
    { question: 'What is the histological classification?', hasImage: true },
    {
      models: [
        { id: 'diag-a', tasks: ['diagnosis'], priority: 2 },
        { id: 'diag-b', tasks: ['diagnosis'], priority: 1 },
        { id: 'rep-a', tasks: ['report'], priority: 9 },
      ],
      maxModels: 2,
    },
  );
  assert.equal(plan.taskType, 'diagnosis');
  assert.equal(plan.expert, 'diagnosis-expert');
  assert.deepEqual(plan.models, ['diag-a', 'diag-b']);
  assert.equal(plan.parallel, true);
  assert.equal(plan.hasImage, true);
});

test('buildPlan marks single model as non-parallel', () => {
  const plan = buildPlan(
    { question: 'generate a report' },
    { models: [{ id: 'rep-a', tasks: ['report'], priority: 1 }] },
  );
  assert.equal(plan.taskType, 'report');
  assert.equal(plan.expert, 'report-expert');
  assert.deepEqual(plan.models, ['rep-a']);
  assert.equal(plan.parallel, false);
});

test('buildPlan falls back to general expert for unknown task', () => {
  const plan = buildPlan({ question: 'zzz' }, { models: [] });
  assert.equal(plan.taskType, 'unknown');
  assert.equal(plan.expert, 'general-expert');
  assert.deepEqual(plan.models, []);
  assert.equal(plan.parallel, false);
});

test('buildPlan rejects non-object input', () => {
  assert.throws(() => buildPlan(null), TypeError);
  assert.throws(() => buildPlan('question'), TypeError);
});

test('buildPlan rejects non-string question', () => {
  assert.throws(() => buildPlan({ question: 42 }), TypeError);
});

test('buildPlan honors custom expertMap override', () => {
  const plan = buildPlan(
    { question: 'treatment recommendation' },
    { expertMap: { treatment: 'onco-expert' } },
  );
  assert.equal(plan.expert, 'onco-expert');
});

test('router service registers models and rejects duplicates', () => {
  const { service } = __internals.createRouter({});
  service.registerModel({ id: 'm1', tasks: ['diagnosis'], priority: 1 });
  assert.throws(
    () => service.registerModel({ id: 'm1', tasks: ['report'], priority: 1 }),
    RangeError,
  );
  assert.deepEqual(service.listModels(), [
    { id: 'm1', tasks: ['diagnosis'], priority: 1 },
  ]);
});

test('router service plan records lastPlan', () => {
  const { service } = __internals.createRouter({
    models: [{ id: 'm1', tasks: ['vqa'], priority: 1 }],
  });
  assert.equal(service.lastPlan(), null);
  const plan = service.plan({ question: 'is there tumor?' });
  assert.equal(plan.taskType, 'vqa');
  assert.deepEqual(service.lastPlan().models, ['m1']);
});

test('apply rejects missing ctx', () => {
  assert.throws(() => apply(null), TypeError);
});

test('apply registers service and prompt hooks on a stub ctx', () => {
  const provided = new Map();
  const contexts = [];
  const sections = [];
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
      section(spec) {
        sections.push(spec);
      },
    },
  };
  const service = apply(ctx, {
    models: [{ id: 'm1', tasks: ['diagnosis'], priority: 1 }],
  });
  assert.equal(provided.get(__internals.SERVICE_KEY), service);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, __internals.CONTEXT_NAME);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, __internals.SECTION_NAME);
  assert.match(contexts[0].text(), /No routing plan/);
  service.plan({ question: 'histological classification' });
  const rendered = contexts[0].text();
  assert.match(rendered, /Task type: diagnosis/);
  assert.match(rendered, /Assigned expert: diagnosis-expert/);
  assert.match(rendered, /Candidate models: m1/);
});

/**
 * Native-profile self-check. The host invokes this export without meta.role or
 * meta.entryId, while the independent acceptance check supplies them; the
 * routing behaviour below must therefore not depend on either field.
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  const service =
    ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get(__internals.SERVICE_KEY)
      : ctx && ctx[__internals.SERVICE_KEY];
  assert.ok(service, 'wsiTaskRouter service must be provided by the plugin');
  for (const method of [
    'registerModel',
    'listModels',
    'classify',
    'plan',
    'lastPlan',
  ]) {
    assert.equal(
      typeof service[method],
      'function',
      `wsiTaskRouter.${method} must be a function`,
    );
  }

  const suffix = __internals.randomUUID().slice(0, 12);
  const diagHigh = `runtime-diag-high-${suffix}`;
  const diagLow = `runtime-diag-low-${suffix}`;
  const treatment = `runtime-treat-${suffix}`;

  const registered = service.registerModel({
    id: diagHigh,
    tasks: ['diagnosis', 'diagnosis'],
    priority: 7,
  });
  assert.equal(registered.id, diagHigh);
  assert.equal(registered.tasks.join(','), 'diagnosis');
  service.registerModel({ id: diagLow, tasks: ['diagnosis'], priority: 2 });
  service.registerModel({ id: treatment, tasks: ['treatment'], priority: 5 });

  const listed = service.listModels().map((model) => model.id);
  assert.ok(listed.includes(diagHigh));
  assert.ok(listed.includes(treatment));

  const plan = service.plan({
    question: 'What is the histological classification of this slide?',
    hasImage: true,
  });
  assert.equal(plan.taskType, 'diagnosis');
  assert.equal(plan.classificationSource, 'keyword');
  assert.equal(plan.expert, 'diagnosis-expert');
  assert.equal(plan.models.join(','), [diagHigh, diagLow].join(','));
  assert.equal(plan.parallel, true);
  assert.equal(plan.hasImage, true);

  // Real dynamic context: the same registered context must change with state.
  const assembledDiagnosis = await ctx.systemPrompt.assemble({});
  const diagContext = assembledDiagnosis.contexts.find(
    (item) => item && item.name === __internals.CONTEXT_NAME,
  );
  assert.ok(diagContext, 'router context must appear in assembled prompt');
  assert.match(diagContext.text, /Task type: diagnosis \(source: keyword\)/);
  assert.match(diagContext.text, new RegExp(`Candidate models: ${diagHigh}, ${diagLow}`));

  const explicitPlan = service.plan({
    question: 'zzz qqq',
    taskType: 'treatment',
  });
  assert.equal(explicitPlan.taskType, 'treatment');
  assert.equal(explicitPlan.classificationSource, 'explicit');
  assert.equal(explicitPlan.expert, 'treatment-expert');
  assert.equal(explicitPlan.models.join(','), treatment);
  assert.equal(explicitPlan.parallel, false);

  const unknownPlan = service.plan({ question: 'zzz qqq' });
  assert.equal(unknownPlan.taskType, 'unknown');
  assert.equal(unknownPlan.classificationSource, 'no-match');
  assert.equal(unknownPlan.expert, 'general-expert');
  assert.equal(unknownPlan.models.length, 0);
  assert.equal(unknownPlan.parallel, false);
  assert.equal(service.lastPlan().taskType, 'unknown');

  let rejected = false;
  try {
    service.registerModel({ id: diagHigh, tasks: ['report'] });
  } catch (error) {
    rejected = error instanceof RangeError;
  }
  assert.equal(rejected, true, 'duplicate model registration must be rejected');

  let badInputRejected = false;
  try {
    service.plan({ question: 123 });
  } catch (error) {
    badInputRejected = error instanceof TypeError;
  }
  assert.equal(badInputRejected, true, 'non-string question must be rejected');

  let badTaskRejected = false;
  try {
    service.plan({ question: 'x', taskType: 'bogus' });
  } catch (error) {
    badTaskRejected = error instanceof RangeError;
  }
  assert.equal(badTaskRejected, true, 'unsupported task type must be rejected');

  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const match = contexts.find(
    (item) => item && item.name === __internals.CONTEXT_NAME,
  );
  assert.ok(match, 'router context must appear in assembled prompt');
  assert.equal(typeof match.text, 'string');
  assert.match(match.text, /Task type: unknown \(source: no-match\)/);
  assert.match(match.text, /Assigned expert: general-expert/);
  assert.match(match.text, /Candidate models: none/);
  assert.match(match.text, /Parallel dispatch: no/);

  const sections = Array.isArray(assembled.sections) ? assembled.sections : [];
  const guidance = sections.find(
    (item) => item && item.name === __internals.SECTION_NAME,
  );
  assert.ok(guidance, 'router guidance must appear in assembled prompt');
  assert.match(guidance.text, /task router/i);
}
