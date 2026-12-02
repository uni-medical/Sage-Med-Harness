// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  tokenizeTitle,
  keywordScore,
  cosineSimilarity,
  rankGuidelines,
  retrieveGuidelines,
  buildStepContext,
  expandGuidelines,
  competitiveGuidelines,
  labelMatches,
  createContextMemoryService,
  __internal,
} from './index.mjs';

const GUIDELINES = [
  {
    id: 'g-diverticulitis',
    title: 'Acute Diverticulitis Diagnosis and Management',
    body: 'Assess abdominal tenderness and fever; CT imaging confirms diagnosis.',
    tags: ['diverticulitis'],
    embedding: [1, 0, 0],
  },
  {
    id: 'g-cholecystitis',
    title: 'Acute Cholecystitis Clinical Practice Guideline',
    body: 'Right upper quadrant pain and Murphy sign; ultrasound first line.',
    tags: ['cholecystitis'],
    embedding: [0, 1, 0],
  },
  {
    id: 'g-pancreatitis',
    title: 'Acute Pancreatitis Management Protocol',
    body: 'Lipase elevation and epigastric pain; fluid resuscitation.',
    tags: ['pancreatitis'],
    embedding: [0, 0, 1],
  },
];

test('plugin metadata is stable', () => {
  assert.equal(name, 'glean-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(__internal.CONTEXT_NAME, 'glean-context:guideline-evidence');
  assert.equal(__internal.SERVICE_NAME, 'gleanContextMemory');
});

test('tokenizeTitle normalizes case and punctuation', () => {
  assert.deepEqual(tokenizeTitle('Acute Diverticulitis: Diagnosis & Management!'), [
    'acute',
    'diverticulitis',
    'diagnosis',
    'management',
  ]);
  assert.deepEqual(tokenizeTitle('   '), []);
  assert.throws(() => tokenizeTitle(42), TypeError);
});

test('keywordScore counts unique query token hits', () => {
  assert.equal(keywordScore('Acute Diverticulitis Diagnosis', 'diverticulitis diagnosis'), 1);
  assert.equal(keywordScore('Acute Diverticulitis Diagnosis', 'diverticulitis pancreatitis'), 0.5);
  assert.equal(keywordScore('Acute Diverticulitis Diagnosis', ''), 0);
  assert.throws(() => keywordScore(null, 'x'), TypeError);
});

test('cosineSimilarity handles orthogonal, identical and zero vectors', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
  assert.throws(() => cosineSimilarity([1, 0], [1]), RangeError);
  assert.throws(() => cosineSimilarity([], []), RangeError);
  assert.throws(() => cosineSimilarity([1, 'x'], [1, 2]), TypeError);
});

test('retrieveGuidelines ranks by keyword then embedding then id', () => {
  const ranked = retrieveGuidelines(GUIDELINES, 'acute diverticulitis', { topK: 2 });
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].id, 'g-diverticulitis');
  assert.ok(ranked[0].keywordScore > ranked[1].keywordScore);

  const tie = retrieveGuidelines(
    [
      { id: 'b', title: 'Acute Pancreatitis', body: '', tags: [], embedding: [0, 0, 1] },
      { id: 'a', title: 'Acute Pancreatitis', body: '', tags: [], embedding: [0, 0, 1] },
    ],
    'acute pancreatitis',
    { topK: 2 },
  );
  assert.deepEqual(tie.map((entry) => entry.id), ['a', 'b']);

  const byEmbedding = retrieveGuidelines(GUIDELINES, 'acute', {
    topK: 1,
    queryEmbedding: [0, 1, 0],
  });
  assert.equal(byEmbedding[0].id, 'g-cholecystitis');

  assert.throws(() => retrieveGuidelines(GUIDELINES, 'x', { topK: 0 }), TypeError);
  assert.throws(() => retrieveGuidelines('nope', 'x'), TypeError);
});

test('buildStepContext includes history, current step and guidelines', () => {
  const text = buildStepContext(
    {
      index: 2,
      observation: 'fever 38.5C',
      action: 'order CT abdomen',
      history: [{ observation: 'abdominal pain', action: 'take history' }],
    },
    [{ title: 'Acute Diverticulitis', body: 'CT confirms.' }],
  );
  assert.match(text, /Current step index: 2/);
  assert.match(text, /step 1: observation=abdominal pain/);
  assert.match(text, /Observation\(s\): fever 38.5C/);
  assert.match(text, /Rationale & Action: order CT abdomen/);
  assert.match(text, /### Acute Diverticulitis/);
  assert.throws(() => buildStepContext(null, []), TypeError);
  assert.throws(() => buildStepContext({ history: 'x' }, []), TypeError);
});

test('expandGuidelines skips used ids and respects count', () => {
  const ranked = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(expandGuidelines(ranked, ['a'], 1).map((entry) => entry.id), ['b']);
  assert.deepEqual(expandGuidelines(ranked, ['a', 'b'], 5).map((entry) => entry.id), ['c']);
  assert.deepEqual(expandGuidelines(ranked, ['a', 'b', 'c'], 1), []);
  assert.throws(() => expandGuidelines(ranked, [], 0), TypeError);
});

test('competitiveGuidelines returns competitor-tagged guidelines only', () => {
  const picked = competitiveGuidelines(GUIDELINES, 'diverticulitis', ['cholecystitis', 'pancreatitis'], 2);
  assert.deepEqual(picked.map((entry) => entry.id), ['g-cholecystitis', 'g-pancreatitis']);
  const none = competitiveGuidelines(GUIDELINES, 'diverticulitis', ['diverticulitis'], 2);
  assert.deepEqual(none, []);
  assert.throws(() => competitiveGuidelines(GUIDELINES, 'x', 'nope'), TypeError);
});

test('competitiveGuidelines never returns the answer guideline for a free-text answer', () => {
  // The service stores the raw answer ("acute diverticulitis"), while guideline
  // tags are disease names ("diverticulitis"): the answer guideline must still
  // be excluded, otherwise the plugin fabricates counter-evidence for y itself.
  const picked = competitiveGuidelines(GUIDELINES, 'acute diverticulitis', ['cholecystitis', 'pancreatitis'], 2);
  assert.deepEqual(picked.map((entry) => entry.id), ['g-cholecystitis', 'g-pancreatitis']);
  const answerOnly = competitiveGuidelines(GUIDELINES, 'acute diverticulitis', ['diverticulitis'], 2);
  assert.deepEqual(answerOnly, []);
  const both = competitiveGuidelines(GUIDELINES, 'acute diverticulitis', ['diverticulitis', 'pancreatitis'], 2);
  assert.deepEqual(both.map((entry) => entry.id), ['g-pancreatitis']);
});

test('labelMatches normalizes case, punctuation and single-token containment', () => {
  assert.equal(labelMatches('Acute Diverticulitis', 'acute diverticulitis'), true);
  assert.equal(labelMatches('diverticulitis', 'acute diverticulitis'), true);
  assert.equal(labelMatches('acute diverticulitis', 'diverticulitis'), true);
  assert.equal(labelMatches('cholecystitis', 'acute diverticulitis'), false);
  assert.equal(labelMatches('', 'diverticulitis'), false);
  assert.throws(() => labelMatches(7, 'x'), TypeError);
});

test('expandGuidelines walks the full ranking, not only the retrieved head', () => {
  const full = [
    { id: 'g-diverticulitis' },
    { id: 'g-cholecystitis' },
    { id: 'g-pancreatitis' },
    { id: 'g-appendicitis' },
  ];
  assert.deepEqual(expandGuidelines(full, ['g-diverticulitis', 'g-cholecystitis'], 1).map((entry) => entry.id), [
    'g-pancreatitis',
  ]);
});

test('service records answer, steps and renders deterministic context', () => {
  const service = createContextMemoryService({ topK: 2, maxSteps: 4 });
  assert.equal(service.registerGuidelines(GUIDELINES), 3);
  assert.deepEqual(service.recordAnswer('acute diverticulitis'), ['g-diverticulitis', 'g-cholecystitis']);
  assert.equal(service.recordStep({ observation: 'pain', action: 'history', alignment: 0.8 }), 1);
  assert.equal(service.recordStep({ observation: 'fever', action: 'ct' }), 2);
  const context = service.stepContext(1);
  assert.match(context, /Observation\(s\): fever/);
  assert.match(context, /step 1: observation=pain/);
  assert.deepEqual(service.expand(1), ['g-pancreatitis']);
  assert.deepEqual(service.expand(1), []);
  service.setCompetitors(['cholecystitis']);
  assert.deepEqual(service.competitive(1).map((entry) => entry.id), ['g-cholecystitis']);
  const rendered = service.renderContext();
  assert.match(rendered, /Final answer under verification: acute diverticulitis/);
  assert.match(rendered, /Recorded steps: 2/);
  assert.match(rendered, /Latest step observation: fever/);
  assert.doesNotMatch(rendered, /Latest step alignment/, 'a step recorded without alignment must not invent one');
  service.recordStep({ observation: 'ct read', action: 'confirm diagnosis', alignment: 0.8 });
  const withAlignment = service.renderContext();
  assert.match(withAlignment, /Recorded steps: 3/);
  assert.match(withAlignment, /Latest step alignment: 0\.800/);
  assert.notEqual(withAlignment, rendered, 'context text follows the accumulated trajectory');
  assert.throws(() => service.recordStep({ observation: 'x', action: 'y', alignment: 1.5 }), RangeError);
  assert.throws(() => service.stepContext(9), RangeError);
});

test('service expansion reaches guidelines ranked below the retrieved top-K', () => {
  const library = [
    ...GUIDELINES,
    { id: 'g-appendicitis', title: 'Acute Appendicitis Diagnostic Pathway', body: 'RLQ pain.', tags: ['appendicitis'] },
    { id: 'g-cholangitis', title: 'Acute Cholangitis Biliary Sepsis Protocol', body: 'Charcot triad.', tags: ['cholangitis'] },
    { id: 'g-gastritis', title: 'Acute Gastritis Evaluation Note', body: 'Epigastric discomfort.', tags: ['gastritis'] },
  ];
  const service = createContextMemoryService({ topK: 3, maxSteps: 8 });
  assert.equal(service.registerGuidelines(library), library.length);
  const rankedIds = service.recordAnswer('acute diverticulitis');
  assert.equal(rankedIds.length, 3, 'retrieval honours the configured top-K');
  assert.equal(new Set(rankedIds).size, rankedIds.length);

  const libraryIds = new Set(library.map((entry) => entry.id));
  const expanded = [];
  for (let i = 0; i < library.length + 2; i += 1) {
    const picked = service.expand(1);
    if (picked.length === 0) break;
    assert.equal(picked.length, 1);
    const id = picked[0];
    assert.ok(libraryIds.has(id), 'expanded guideline must come from the registered library');
    assert.ok(!rankedIds.includes(id), 'expansion must not repeat a retrieved guideline');
    assert.ok(!expanded.includes(id), 'expansion must not repeat itself');
    expanded.push(id);
  }
  assert.equal(expanded.length, library.length - rankedIds.length, 'every unused library guideline is reachable');
  assert.deepEqual(service.snapshot().expansions, expanded);
  assert.deepEqual(service.expand(1), [], 'expansion stops once the library is exhausted');
});

test('service competitive excludes the recorded answer guideline', () => {
  const service = createContextMemoryService({ topK: 2 });
  service.registerGuidelines(GUIDELINES);
  service.recordAnswer('acute diverticulitis');
  service.setCompetitors(['diverticulitis']);
  assert.deepEqual(service.competitive(2), [], 'the answer disease is not a competing outcome');
  service.setCompetitors(['cholecystitis', 'pancreatitis']);
  assert.deepEqual(service.competitive(2).map((entry) => entry.id), ['g-cholecystitis', 'g-pancreatitis']);
});

test('service enforces step budget', () => {
  const service = createContextMemoryService({ maxSteps: 1 });
  service.recordStep({ observation: 'a', action: 'b' });
  assert.throws(() => service.recordStep({ observation: 'c', action: 'd' }), RangeError);
});

test('apply registers a prefixed dynamic context and provides service', () => {
  const registered = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      context(spec) {
        registered.push(spec);
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
  };
  const service = apply(fakeCtx, { topK: 1 });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, 'glean-context:guideline-evidence');
  assert.equal(typeof registered[0].text, 'function');
  assert.equal(provided.get('gleanContextMemory'), service);
  assert.match(registered[0].text(), /No final answer recorded yet/);
  service.registerGuidelines(GUIDELINES);
  service.recordAnswer('acute pancreatitis');
  assert.match(registered[0].text(), /Final answer under verification: acute pancreatitis/);
  assert.throws(() => apply({}, {}), Error);
});

export async function runtimeCheck(ctx, assertFn) {
  const assert = assertFn || assert;
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx is required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function', 'systemPrompt.context is required');
  const service = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get(__internal.SERVICE_NAME) ?? ctx.gleanContextMemory
    : ctx.gleanContextMemory;
  assert.ok(service && typeof service.registerGuidelines === 'function', 'gleanContextMemory service must be provided');

  // systemPrompt.assemble is asynchronous: the host resolves the live context
  // text at assembly time, so the promise must be awaited before reading it.
  const before = await ctx.systemPrompt.assemble({});
  const beforeContexts = Array.isArray(before?.contexts) ? before.contexts : [];
  assert.ok(beforeContexts.length > 0, 'assembled prompt must contain at least one context');
  const beforeTexts = beforeContexts.map((entry) => entry.text);
  assert.ok(
    beforeTexts.every((text) => typeof text === 'string'),
    'all assembled context texts must be strings',
  );
  const named = beforeContexts.find((entry) => entry && entry.name === __internal.CONTEXT_NAME);
  assert.ok(named, 'plugin context must be registered under its declared name');
  const beforeJoined = beforeTexts.join('\n');
  assert.ok(
    beforeJoined.includes('glean-context') || beforeJoined.includes('GLEAN guideline-grounded verification context'),
    'plugin context must appear in assembled prompt',
  );

  service.registerGuidelines(GUIDELINES);
  const rankedIds = service.recordAnswer('acute diverticulitis');
  assert.ok(Array.isArray(rankedIds) && rankedIds.length > 0, 'retrieval must return at least one guideline');
  assert.equal(rankedIds[0], 'g-diverticulitis');
  service.recordStep({ observation: 'abdominal tenderness', action: 'order CT', alignment: 0.7 });

  const after = await ctx.systemPrompt.assemble({});
  const afterContexts = Array.isArray(after?.contexts) ? after.contexts : [];
  const afterTexts = afterContexts.map((entry) => entry.text);
  assert.ok(afterTexts.every((text) => typeof text === 'string'), 'assembled context texts stay strings');
  const afterJoined = afterTexts.join('\n');
  assert.ok(afterJoined.includes('acute diverticulitis'), 'updated answer must appear in assembled prompt');
  assert.ok(afterJoined.includes('Recorded steps: 1'), 'recorded step count must appear in assembled prompt');
  assert.notEqual(afterJoined, beforeJoined, 'assembled prompt must change after state update');

  let rejected = false;
  try {
    service.recordStep({ observation: 'x', action: 'y', alignment: 2 });
  } catch (error) {
    rejected = error instanceof RangeError;
  }
  assert.ok(rejected, 'out-of-range alignment must be rejected');

  let missingRejected = false;
  try {
    service.stepContext(99);
  } catch (error) {
    missingRejected = error instanceof RangeError;
  }
  assert.ok(missingRejected, 'missing step index must be rejected');
}
